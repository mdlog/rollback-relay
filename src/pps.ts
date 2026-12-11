/**
 * pps - a local stand-in for the QNX PPS (Persistent Publish/Subscribe) object
 * that relayd serves at /pps/relay/update.
 *
 * On a QNX target a PPS object is a directory: every attribute is a file
 * inside it (`/pps/relay/update/state`, `.../bytes_written`, ...) and clients
 * write to the object itself (`/pps/relay/update`) with `key=value` deltas.
 * This module keeps exactly that shape in memory so relayd and its tests use
 * the same API without an SDP install:
 *
 * - `read(name)` is reading one attribute file;
 * - `publish(delta)` is what a server sends - only changed attributes;
 * - `write(payload)` is a client write to the object, handed to the handler
 *   relayd installed.
 *
 * The QNX build swaps this class for the resource-manager implementation; the
 * attribute names and the write format stay the same.
 */

export const PPS_UPDATE_PATH = '/pps/relay/update';

/** Attributes served on /pps/relay/update (see ARCHITECTURE.md data flow). */
export const UPDATE_ATTRIBUTES = ['state', 'bytes_written', 'signature_status', 'slot'] as const;

export type UpdateAttribute = (typeof UPDATE_ATTRIBUTES)[number];

export type PpsAttributes = Record<string, string>;

export type PpsWriteHandler = (payload: string) => void;

function formatDelta(delta: PpsAttributes): string {
  return Object.entries(delta)
    .map(([key, value]) => `${key}=${value}\n`)
    .join('');
}

/**
 * A client write cut short: `relay push` went away before relayd finished
 * with the update (Ctrl-C, a killed process, a dropped link). On QNX this is
 * a PPS write that ends without its terminating newline; here the client
 * signals it explicitly with `write(payload, { disconnect: true })`.
 */
export class PpsDisconnectError extends Error {
  constructor(path: string) {
    super(`pps: client disconnected from ${path}`);
    this.name = 'PpsDisconnectError';
  }
}

export class PpsObject {
  /** Absolute object path, e.g. /pps/relay/update. */
  readonly path: string;

  private readonly attributes = new Map<string, string>();
  private handler: PpsWriteHandler | undefined;
  private publishHook: ((delta: PpsAttributes) => void) | undefined;
  /** Every publish, as a delta, in order - what a PPS subscriber would see. */
  readonly published: PpsAttributes[] = [];
  /** Every client write, in order. */
  readonly writes: string[] = [];

  constructor(path: string, initial: PpsAttributes = {}) {
    this.path = path;
    for (const [name, value] of Object.entries(initial)) {
      this.attributes.set(name, value);
    }
  }

  /** Reading one attribute file. Unknown attributes are an error, as in PPS. */
  read(name: string): string {
    const value = this.attributes.get(name);
    if (value === undefined) {
      throw new Error(`pps: no attribute ${name} on ${this.path}`);
    }
    return value;
  }

  has(name: string): boolean {
    return this.attributes.has(name);
  }

  /** The whole object, as `relay status` reads it. */
  snapshot(): PpsAttributes {
    return Object.fromEntries(this.attributes);
  }

  /** Server side: update attributes and return the delta that was published. */
  publish(delta: PpsAttributes): string {
    const changed: PpsAttributes = {};
    for (const [name, value] of Object.entries(delta)) {
      if (this.attributes.get(name) !== value) {
        this.attributes.set(name, value);
        changed[name] = value;
      }
    }
    if (Object.keys(changed).length > 0) {
      this.published.push(changed);
      this.publishHook?.(changed);
    }
    return formatDelta(changed);
  }

  /** Server side: install the handler for client writes to the object. */
  onWrite(handler: PpsWriteHandler): void {
    this.handler = handler;
  }

  /**
   * Server side: observe every published delta - what a PPS subscriber sees.
   * Used by the power-fail harness to journal progress as it is published.
   */
  onPublish(handler: (delta: PpsAttributes) => void): void {
    this.publishHook = handler;
  }

  /**
   * Client side: write a payload to the object (`relay push`).
   *
   * `disconnect` models the client vanishing mid-write: relayd still sees the
   * partial payload, and the write ends with a PpsDisconnectError so a
   * half-applied update is reported instead of silently accepted.
   */
  write(payload: string, options: { disconnect?: boolean } = {}): void {
    if (!this.handler) {
      throw new Error(`pps: ${this.path} has no writer`);
    }
    this.writes.push(payload);
    this.handler(payload);
    if (options.disconnect) {
      throw new PpsDisconnectError(this.path);
    }
  }
}

/**
 * Parse a `key=value` PPS write payload. Blank lines and `#` comments are ignored.
 *
 * The format is line-oriented: a value never spans lines. A multi-line value
 * (a pretty-printed JSON manifest written raw) is rejected as a malformed
 * field instead of being silently split - `relay push` sends one-line values.
 */
export function parsePpsPayload(payload: string): PpsAttributes {
  const fields: PpsAttributes = {};
  for (const raw of payload.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) {
      throw new Error(`pps: malformed field ${JSON.stringify(line)}`);
    }
    fields[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return fields;
}
