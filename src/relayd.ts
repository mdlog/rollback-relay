/**
 * relayd - the update daemon: a PPS resource manager for /pps/relay/update.
 *
 * relayd owns the update object and walks the update state machine:
 *
 *   idle --write--> writing --write done--> verifying --verified--> ready
 *                                        \--rejected--> rejected
 *
 * Every transition is published to the object (only changed attributes) and
 * logged as `relayd: state <from> -> <to>`, so a client polling
 * /pps/relay/update/state and the serial console see the same thing.
 *
 * A write carries a manifest and a payload path. Verification (S5) is the
 * SHA-256 + ed25519 check in src/manifest.ts against the pinned signer keys:
 * a manifest that does not parse, is signed by an unknown key, has a bad
 * signature or does not match the payload hash is rejected with
 * `attestation mismatch`, signature_status=FAIL and slot_b_ok forced to 0.
 * Slot B is never marked bootable here - that happens only after the full
 * write is re-verified (S6).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { verifyManifest } from './manifest';
import { parsePpsPayload, PpsObject, PPS_UPDATE_PATH, type PpsAttributes } from './pps';
import { readSlotCfg, writeSlotCfg } from './slotcfg';

export const UPDATE_STATES = ['idle', 'writing', 'verifying', 'ready'] as const;

export type UpdateState = (typeof UPDATE_STATES)[number] | 'rejected' | 'incomplete_write';

export type SignatureStatus = 'NONE' | 'PENDING' | 'PASS' | 'FAIL';

export interface RelaydOptions {
  /** Object path, default /pps/relay/update. */
  ppsPath?: string;
  /** Log sink, default console.log lines prefixed `relayd:`. */
  log?: (line: string) => void;
  /** Slot the update targets, default B (the candidate slot). */
  slot?: 'A' | 'B';
  /** Directory of trusted signer public keys, default keys/. */
  keyDir?: string;
  /** Base directory for relative manifest/payload paths, default cwd. */
  root?: string;
  /** Optional slot.cfg path: slot_b_ok is read here and forced to 0 on rejection. */
  slotCfgPath?: string;
}

export interface UpdateRequest extends PpsAttributes {
  manifest: string;
  payload: string;
}

/** The attributes /pps/relay/update starts with. */
export function initialAttributes(slot: 'A' | 'B' = 'B'): PpsAttributes {
  return {
    state: 'idle',
    bytes_written: '0',
    signature_status: 'NONE',
    slot,
  };
}

/** A manifest field is either raw JSON or a path to a manifest file. */
function readManifestInput(value: string, root: string): string {
  if (value.trimStart().startsWith('{')) {
    return value;
  }
  return readFileSync(resolve(root, value), 'utf8');
}

export class Relayd {
  readonly pps: PpsObject;
  readonly log: (line: string) => void;
  private readonly slot: 'A' | 'B';
  private readonly keyDir?: string;
  private readonly root: string;
  private readonly slotCfgPath?: string;
  /** slot_b_ok when no slot.cfg path is configured (the in-memory device). */
  private localSlotBok: '0' | '1' = '0';

  constructor(options: RelaydOptions = {}) {
    this.slot = options.slot ?? 'B';
    this.log = options.log ?? ((line) => console.log(line));
    this.keyDir = options.keyDir;
    this.root = options.root ?? process.cwd();
    this.slotCfgPath = options.slotCfgPath;
    this.pps = new PpsObject(options.ppsPath ?? PPS_UPDATE_PATH, initialAttributes(this.slot));
    this.pps.onWrite((payload) => this.handleWrite(payload));
  }

  get state(): UpdateState {
    return this.pps.read('state') as UpdateState;
  }

  /** Whether slot B is marked bootable in slot.cfg (always 0 until S6 acks a write). */
  get slotBok(): '0' | '1' {
    if (this.slotCfgPath === undefined) {
      return this.localSlotBok;
    }
    return readSlotCfg(this.slotCfgPath).cfg.slot_b_ok === '1' ? '1' : '0';
  }

  /** Start serving the object: log the registration. */
  start(): void {
    this.log(`relayd: registered ${this.pps.path}`);
    this.log(`relayd: state ${this.state}`);
  }

  /** Move to a new state, publish the delta and log the transition. */
  private transition(to: UpdateState, delta: PpsAttributes = {}): void {
    const from = this.state;
    this.pps.publish({ state: to, ...delta });
    this.log(`relayd: state ${from} -> ${to}`);
  }

  /**
   * Ensure the candidate slot is not bootable. A rejected manifest never
   * leaves a bootable B behind (PRD 5.2), so the ack is cleared, not kept.
   */
  private markSlotUnbootable(): void {
    if (this.slotCfgPath === undefined) {
      this.localSlotBok = '0';
      return;
    }
    const current = readSlotCfg(this.slotCfgPath);
    if (current.cfg.slot_b_ok === '0') {
      return;
    }
    writeSlotCfg(this.slotCfgPath, { ...current.cfg, slot_b_ok: '0' });
  }

  /** Reject a write: FAIL status, slot B never left bootable, state rejected. */
  private reject(reason: string): void {
    this.log(`relayd: ${reason}`);
    this.pps.publish({ signature_status: 'FAIL' });
    this.markSlotUnbootable();
    this.transition('rejected');
  }

  /**
   * A client write to /pps/relay/update. The write starts an update job:
   * idle -> writing -> verifying, then either ready (manifest verified) or
   * rejected (attestation mismatch). bytes_written tracks the payload size.
   */
  handleWrite(payload: string): void {
    let fields: PpsAttributes;
    try {
      fields = parsePpsPayload(payload);
    } catch (err) {
      // A client can write garbage: relayd rejects it, it does not crash.
      this.reject(`rejected write: ${(err as Error).message}`);
      return;
    }
    if (!fields.manifest || !fields.payload) {
      this.log('relayd: rejected write: manifest and payload are required');
      this.pps.publish({ state: 'rejected' });
      return;
    }

    this.transition('writing', { bytes_written: '0', signature_status: 'NONE' });

    // The payload is the thing being written: count it first, so progress is
    // reported even when the manifest turns out to be unusable.
    let image: Buffer;
    try {
      image = readFileSync(resolve(this.root, fields.payload));
    } catch (err) {
      this.reject(`rejected write: ${(err as Error).message}`);
      return;
    }
    this.pps.publish({ bytes_written: String(image.length) });

    let manifestText: string;
    try {
      manifestText = readManifestInput(fields.manifest, this.root);
    } catch (err) {
      this.reject(`rejected write: ${(err as Error).message}`);
      return;
    }

    this.transition('verifying', { signature_status: 'PENDING' });

    const outcome = verifyManifest(manifestText, { payload: image, keyDir: this.keyDir });
    if (!outcome.ok) {
      this.reject(`attestation mismatch (${outcome.reason}: ${outcome.detail})`);
      return;
    }

    this.pps.publish({ signature_status: 'PASS' });
    this.transition('ready', { slot: this.slot });
  }
}

/** Build a relayd instance served on the default object path. */
export function createRelayd(options: RelaydOptions = {}): Relayd {
  return new Relayd(options);
}
