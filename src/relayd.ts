/**
 * relayd - the update daemon: a PPS resource manager for /pps/relay/update.
 *
 * relayd owns the update object and walks the update state machine:
 *
 *   idle --write--> writing --write done--> verifying --verified--> ready
 *
 * Every transition is published to the object (only changed attributes) and
 * logged as `relayd: state <from> -> <to>`, so a client polling
 * /pps/relay/update/state and the serial console see the same thing.
 *
 * This step is the skeleton: a write carrying manifest/payload fields drives
 * the state machine; signature and image verification land in S5/S6 behind
 * the same attributes (signature_status, bytes_written, slot).
 */
import { parsePpsPayload, PpsObject, PPS_UPDATE_PATH, type PpsAttributes } from './pps';

export const UPDATE_STATES = ['idle', 'writing', 'verifying', 'ready'] as const;

export type UpdateState = (typeof UPDATE_STATES)[number];

export type SignatureStatus = 'NONE' | 'PENDING' | 'PASS' | 'FAIL';

export interface RelaydOptions {
  /** Object path, default /pps/relay/update. */
  ppsPath?: string;
  /** Log sink, default console.log lines prefixed `relayd:`. */
  log?: (line: string) => void;
  /** Slot the update targets, default B (the candidate slot). */
  slot?: 'A' | 'B';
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

export class Relayd {
  readonly pps: PpsObject;
  readonly log: (line: string) => void;
  private readonly slot: 'A' | 'B';

  constructor(options: RelaydOptions = {}) {
    this.slot = options.slot ?? 'B';
    this.log = options.log ?? ((line) => console.log(line));
    this.pps = new PpsObject(options.ppsPath ?? PPS_UPDATE_PATH, initialAttributes(this.slot));
    this.pps.onWrite((payload) => this.handleWrite(payload));
  }

  get state(): UpdateState {
    return this.pps.read('state') as UpdateState;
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
   * A client write to /pps/relay/update. The write starts an update job:
   * idle -> writing -> verifying -> ready, with bytes_written tracking the
   * payload size, signature_status PENDING while verifying and PASS once the
   * whole payload has been accepted.
   */
  handleWrite(payload: string): void {
    const fields = parsePpsPayload(payload);
    if (!fields.manifest || !fields.payload) {
      this.log('relayd: rejected write: manifest and payload are required');
      this.pps.publish({ state: 'rejected' });
      return;
    }

    this.transition('writing', { bytes_written: '0', signature_status: 'NONE' });

    const bytes = fields.payload.length;
    this.pps.publish({ bytes_written: String(bytes) });

    this.transition('verifying', { signature_status: 'PENDING' });

    // S5 replaces this with the real SHA-256 + ed25519 verdict on the manifest.
    this.pps.publish({ signature_status: 'PASS' });

    this.transition('ready', { slot: this.slot });
  }
}

/** Build a relayd instance served on the default object path. */
export function createRelayd(options: RelaydOptions = {}): Relayd {
  return new Relayd(options);
}
