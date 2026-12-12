/**
 * relayd - the update daemon: a PPS resource manager for /pps/relay/update.
 *
 * relayd owns the update object and walks the update state machine:
 *
 *   idle --write--> writing --image written--> verifying --verified--> ready
 *                                        \--rejected / incomplete--> ...
 *
 * The manifest is verified while the update is still `writing`, before a byte
 * reaches the slot; `verifying` is the post-write re-read and re-hash of what
 * the slot really holds. So every bytes_written progress delta is published
 * under state=writing, and a power cut mid-write is durably recorded as
 * `writing`, never as `verifying`.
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
 *
 * Only a verified manifest is written (S6): the image is streamed into the
 * candidate slot in chunks, `bytes_written` is published as the progress of
 * that write, and the slot is re-read and re-hashed afterwards. slot_b_ok=1
 * is set last, and only when the re-read bytes hash to the manifest's
 * image_hash. A truncated write, a slot error or a client disconnect ends in
 * `incomplete_write` with slot_b_ok=0.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { imageHash, verifyManifest } from './manifest';
import { parsePpsPayload, PpsObject, PPS_UPDATE_PATH, type PpsAttributes } from './pps';
import { readSlotCfg, writeSlotCfg } from './slotcfg';
import { FileSlotDevice, type SlotDevice } from './slotwriter';

export const UPDATE_STATES = ['idle', 'writing', 'verifying', 'ready'] as const;

export type UpdateState = (typeof UPDATE_STATES)[number] | 'rejected' | 'incomplete_write';

export type SignatureStatus = 'NONE' | 'PENDING' | 'PASS' | 'FAIL';

/**
 * Update states an update never leaves again. Anything else in slot.cfg on
 * start means the device stopped while an update was running.
 */
export const FINAL_UPDATE_STATES = ['ready', 'rejected', 'incomplete_write'] as const;

const FINAL_UPDATE_STATE_SET = new Set<string>(FINAL_UPDATE_STATES);

/**
 * The update state as a reader (relayd on start, `relay status`) should
 * report it: a state that is not final belongs to an update that did not
 * finish - a power cut leaves `writing` or `verifying` behind - so it is
 * reported as incomplete_write. An absent state means no update ever ran.
 */
export function reportedUpdateState(state: string | undefined): string {
  if (state === undefined || state === '') {
    return 'none';
  }
  return FINAL_UPDATE_STATE_SET.has(state) ? state : 'incomplete_write';
}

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
  /**
   * The candidate slot the image is written into. Without it a file-backed
   * slot lives at `<root>/slots/slot_<slot>.img` - the local harness device.
   */
  slotDevice?: SlotDevice;
  /** Chunk size of the streamed write, default 512 bytes (one sector). */
  chunkSize?: number;
  /**
   * Persist bytes_written to slot.cfg on every chunk, not only on state
   * changes. A power cut then leaves the exact progress on disk, which the
   * power-fail harness reads on restart. Off by default: one durable write per
   * chunk is a real cost on a device.
   */
  persistProgress?: boolean;
  /** Called on every heartbeat: HAM's beat. Without it no heartbeat runs. */
  onHeartbeat?: () => void;
  /** Heartbeat period in ms, default 1000 (the 1 s heartbeat HAM supervises). */
  heartbeatMs?: number;
}

export interface UpdateRequest extends PpsAttributes {
  manifest: string;
  payload: string;
}

/** Default chunk of the streamed write: one 512-byte sector. */
export const DEFAULT_CHUNK_SIZE = 512;

/** Heartbeat period: relayd beats once a second, HAM expects it. */
export const HEARTBEAT_MS = 1_000;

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
  private readonly slotDevice?: SlotDevice;
  private readonly chunkSize: number;
  private readonly persistProgress: boolean;
  private readonly onHeartbeat?: () => void;
  private readonly heartbeatMs: number;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  /** slot_b_ok when no slot.cfg path is configured (the in-memory device). */
  private localSlotBok: '0' | '1' = '0';

  constructor(options: RelaydOptions = {}) {
    this.slot = options.slot ?? 'B';
    this.log = options.log ?? ((line) => console.log(line));
    this.keyDir = options.keyDir;
    this.root = options.root ?? process.cwd();
    this.slotCfgPath = options.slotCfgPath;
    this.slotDevice = options.slotDevice;
    this.chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
    this.persistProgress = options.persistProgress ?? false;
    this.onHeartbeat = options.onHeartbeat;
    this.heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
    this.pps = new PpsObject(options.ppsPath ?? PPS_UPDATE_PATH, initialAttributes(this.slot));
    this.pps.onWrite((payload) => this.handleWrite(payload));
  }

  /**
   * Start the 1 s heartbeat HAM supervises. A miss is a period with no beat,
   * so the beat has to keep coming while relayd is alive - it is not tied to
   * an update being in flight.
   */
  startHeartbeat(): void {
    if (this.onHeartbeat === undefined || this.heartbeatTimer !== undefined) {
      return;
    }
    this.onHeartbeat();
    this.heartbeatTimer = setInterval(() => this.onHeartbeat?.(), this.heartbeatMs);
    // The heartbeat never keeps the host process alive on its own.
    (this.heartbeatTimer as { unref?: () => void }).unref?.();
  }

  /** Stop beating: from here on HAM's miss count grows. */
  stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  /** The candidate slot, created on first use at `<root>/slots/slot_<slot>.img`. */
  private candidateSlot(): SlotDevice {
    if (this.slotDevice !== undefined) {
      return this.slotDevice;
    }
    const dir = resolve(this.root, 'slots');
    mkdirSync(dir, { recursive: true });
    return new FileSlotDevice(join(dir, `slot_${this.slot.toLowerCase()}.img`));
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

  /**
   * Start serving the object: log the registration.
   *
   * With a slot.cfg path, the durable update metadata is read first. An
   * update that was running when the device lost power left `update_state`
   * non-final: that update did not finish, so the slot it was writing is not
   * bootable and the object reports incomplete_write. This is a read of the
   * metadata, not a repair pass - nothing on the boot partition is rewritten.
   */
  start(): void {
    this.log(`relayd: registered ${this.pps.path}`);
    const interrupted = this.startedWithInterruptedUpdate();
    if (interrupted) {
      this.log(`relayd: incomplete_write: update was ${interrupted.state} at ${interrupted.bytesWritten} bytes when the device stopped`);
      this.markSlotUnbootable();
      this.pps.publish({
        state: 'incomplete_write',
        signature_status: interrupted.signatureStatus,
        bytes_written: interrupted.bytesWritten,
      });
    }
    this.log(`relayd: state ${this.state}`);
    this.startHeartbeat();
  }

  /** The unfinished update left in slot.cfg, if any. */
  private startedWithInterruptedUpdate():
    | { state: string; bytesWritten: string; signatureStatus: SignatureStatus }
    | undefined {
    if (this.slotCfgPath === undefined) {
      return undefined;
    }
    const { cfg } = readSlotCfg(this.slotCfgPath);
    const state = cfg.update_state;
    if (state === undefined || state === '' || FINAL_UPDATE_STATE_SET.has(state)) {
      return undefined;
    }
    const status = cfg.signature_status;
    return {
      state,
      bytesWritten: cfg.bytes_written ?? '0',
      signatureStatus: status === 'PASS' || status === 'FAIL' || status === 'PENDING' ? status : 'NONE',
    };
  }

  /** Durably record the update state and progress in slot.cfg (power-fail harness). */
  private persist(delta: PpsAttributes): void {
    if (this.slotCfgPath === undefined) {
      return;
    }
    const current = readSlotCfg(this.slotCfgPath);
    const next: Record<string, string> = { ...current.cfg };
    for (const [key, value] of Object.entries(delta)) {
      next[key] = value;
    }
    writeSlotCfg(this.slotCfgPath, next);
  }

  /** Move to a new state, publish the delta and log the transition. */
  private transition(to: UpdateState, delta: PpsAttributes = {}): void {
    const from = this.state;
    this.pps.publish({ state: to, ...delta });
    this.persist({
      update_state: to,
      ...(delta.bytes_written !== undefined ? { bytes_written: delta.bytes_written } : {}),
      ...(delta.signature_status !== undefined ? { signature_status: delta.signature_status } : {}),
    });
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
   * Abort a write that was already accepted: the candidate slot stays
   * unbootable and the state says why. Never called after a successful ack.
   */
  private incomplete(reason: string): void {
    this.log(`relayd: incomplete_write: ${reason}`);
    this.markSlotUnbootable();
    this.transition('incomplete_write');
  }

  /** Mark the candidate slot bootable - the last step of a verified write. */
  private markSlotBootable(): void {
    const key = `slot_${this.slot.toLowerCase()}_ok`;
    if (this.slotCfgPath === undefined) {
      this.localSlotBok = '1';
      return;
    }
    const current = readSlotCfg(this.slotCfgPath);
    // A newly acked candidate gets a fresh boot budget: the boots an earlier,
    // rolled-back image used must not count against it.
    const countKey = `boot_count_${this.slot.toLowerCase()}`;
    writeSlotCfg(this.slotCfgPath, { ...current.cfg, [key]: '1', [countKey]: '0' });
  }

  /**
   * Stream the image into the candidate slot, publishing bytes_written after
   * every chunk. Returns the number of bytes the slot accepted; a short
   * accept is the caller's signal that the write is incomplete.
   */
  private streamToSlot(slot: SlotDevice, image: Buffer): number {
    let written = 0;
    while (written < image.length) {
      const chunk = image.subarray(written, Math.min(written + this.chunkSize, image.length));
      const accepted = slot.write(written, chunk);
      if (accepted !== chunk.length) {
        written += accepted;
        break;
      }
      written += accepted;
      this.pps.publish({ bytes_written: String(written) });
      if (this.persistProgress) {
        this.persist({ bytes_written: String(written) });
      }
    }
    return written;
  }

  /**
   * A client write to /pps/relay/update. The write starts an update job:
   * idle -> writing, then verifying once the image is written, then ready
   * (manifest verified, image written and re-verified) or rejected
   * (attestation mismatch). A write that dies after it was accepted ends in
   * incomplete_write.
   *
   * The order is the claim: the manifest is verified before anything is
   * written (an unverified image never reaches a slot), the image is streamed
   * and journaled as `writing` progress, and only a completed write moves to
   * `verifying` for the post-write re-hash.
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

    let manifestText: string;
    try {
      manifestText = readManifestInput(fields.manifest, this.root);
    } catch (err) {
      this.reject(`rejected write: ${(err as Error).message}`);
      return;
    }

    // Verify before writing anything: an unverified image never reaches a slot.
    // The update is still `writing` here - the state only says what relayd is
    // really doing, so a progress delta is never published as `verifying`.
    this.pps.publish({ signature_status: 'PENDING' });
    const outcome = verifyManifest(manifestText, { payload: image, keyDir: this.keyDir });
    if (!outcome.ok) {
      this.reject(`attestation mismatch (${outcome.reason}: ${outcome.detail})`);
      return;
    }
    // The manifest hash is durable metadata too: `relay status` and the
    // attestation report name the image the device was updated with.
    this.pps.publish({ signature_status: 'PASS' });
    this.persist({ signature_status: 'PASS', manifest_hash: outcome.manifest.image_hash });

    let slot: SlotDevice;
    try {
      slot = this.candidateSlot();
    } catch (err) {
      this.incomplete(`cannot open the target slot: ${(err as Error).message}`);
      return;
    }

    // A slot acked by an earlier update is no longer bootable once it is
    // being overwritten: a power cut mid-write must not boot a half image.
    // It is acked again only after the post-write re-hash below.
    this.markSlotUnbootable();

    let written: number;
    try {
      written = this.streamToSlot(slot, image);
    } catch (err) {
      // A slot error or a client disconnect mid-write: the slot is partial.
      this.incomplete(`write aborted after ${this.pps.read('bytes_written')} bytes: ${(err as Error).message}`);
      return;
    }
    if (written !== image.length) {
      this.incomplete(`truncated write: ${written}/${image.length} bytes accepted`);
      return;
    }

    // The write finished: what is now on the slot is checked against the image.
    this.transition('verifying');

    // Post-write verification: read the slot back and hash what is really there.
    const expected = imageHash(image);
    let actual: string;
    try {
      actual = imageHash(slot.read().subarray(0, image.length));
    } catch (err) {
      this.incomplete(`cannot re-read the slot: ${(err as Error).message}`);
      return;
    }
    if (actual !== expected) {
      this.incomplete(`post-write verification failed: slot holds ${actual}, manifest declares ${expected}`);
      return;
    }
    this.log(`relayd: post-write verification OK (${expected})`);

    // Only now is the slot allowed to be marked bootable.
    this.markSlotBootable();
    this.transition('ready', { slot: this.slot });
  }
}

/** Build a relayd instance served on the default object path. */
export function createRelayd(options: RelaydOptions = {}): Relayd {
  return new Relayd(options);
}
