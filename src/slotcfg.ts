/**
 * slotcfg - the durable A/B metadata store behind slot.cfg.
 *
 * slot.cfg lives on the boot partition as checked `key=value` text and is read
 * by the U-Boot selector before QNX starts. It has to survive a power loss in
 * the middle of a write, so:
 *
 * - every write is a complete temp file (`slot.cfg.tmp`) that is fsynced,
 *   renamed over slot.cfg and followed by a directory fsync;
 * - the file carries a `checksum=<hex>` line covering everything before it, so
 *   a torn or truncated file is detected on read;
 * - a reader that finds no checksum, a bad checksum or garbage falls back to
 *   the safe default: slot A.
 *
 * The U-Boot side of the same rule lives in boot/uboot/boot.cmd (see
 * verifySlotCfg there); both must agree on the format.
 */
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';

export const SLOT_CFG_TMP = 'slot.cfg.tmp';
export const CHECKSUM_KEY = 'checksum';

export type SlotId = 'A' | 'B';

export interface SlotCfg {
  slot_a_ok: string;
  slot_b_ok: string;
  active_slot: string;
  boot_count_a: string;
  boot_count_b: string;
  last_boot_result: string;
  [key: string]: string;
}

export type VerifyResult =
  | { ok: true; cfg: SlotCfg }
  | { ok: false; reason: 'empty' | 'no-checksum' | 'bad-checksum' | 'bad-line'; detail: string };

/** Checksum line for a payload: `checksum=<first 16 hex of sha256(payload)>`. */
export function checksumLine(payload: string): string {
  const digest = createHash('sha256').update(payload).digest('hex');
  return `${CHECKSUM_KEY}=${digest.slice(0, 16)}\n`;
}

/** Serialize metadata to the on-disk format: payload lines, then the checksum. */
export function serializeSlotCfg(cfg: Record<string, string>): string {
  const payload = Object.entries(cfg)
    .filter(([key]) => key !== CHECKSUM_KEY)
    .map(([key, value]) => `${key}=${value}\n`)
    .join('');
  return payload + checksumLine(payload);
}

function defaultCfg(): SlotCfg {
  return {
    slot_a_ok: '1',
    slot_b_ok: '0',
    active_slot: 'A',
    boot_count_a: '0',
    boot_count_b: '0',
    last_boot_result: 'none',
  };
}

/**
 * Validate raw slot.cfg bytes. A file is accepted only when every line is
 * key=value, a checksum line is present and it matches the payload.
 */
export function verifySlotCfg(raw: string): VerifyResult {
  const text = raw.replace(/\0+$/g, '');
  if (text.trim() === '') {
    return { ok: false, reason: 'empty', detail: 'slot.cfg is empty' };
  }

  const lines = text.split('\n').filter((line) => line !== '');
  const entries: Record<string, string> = {};
  const payloadLines: string[] = [];
  let checksum: string | undefined;

  for (const line of lines) {
    const match = /^([A-Za-z0-9_]+)=(.*)$/.exec(line);
    if (!match) {
      return { ok: false, reason: 'bad-line', detail: `malformed line: ${JSON.stringify(line)}` };
    }
    const [, key, value] = match;
    if (key === CHECKSUM_KEY) {
      checksum = value;
      continue;
    }
    entries[key] = value;
    payloadLines.push(line);
  }

  if (checksum === undefined) {
    return { ok: false, reason: 'no-checksum', detail: 'slot.cfg has no checksum line' };
  }

  const payload = payloadLines.map((line) => `${line}\n`).join('');
  const expected = checksumLine(payload).split('=')[1].trim();
  if (checksum !== expected) {
    return { ok: false, reason: 'bad-checksum', detail: `checksum ${checksum} != ${expected}` };
  }

  return { ok: true, cfg: { ...defaultCfg(), ...entries } };
}

/** Read slot.cfg. A missing, torn or unreadable file yields the safe default (slot A). */
export function readSlotCfg(path: string): VerifyResult & { cfg: SlotCfg } {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    return { ok: false, reason: 'empty', detail: `cannot read ${path}: ${(err as Error).message}`, cfg: defaultCfg() };
  }
  const result = verifySlotCfg(raw);
  if (result.ok) {
    return result;
  }
  return { ...result, cfg: defaultCfg() };
}

/**
 * Write slot.cfg durably: full temp file, fsync, rename, directory fsync.
 *
 * `hooks.afterWrite` runs after the temp file is on disk but before the
 * rename; the power-loss test uses it to SIGKILL the process exactly in the
 * window where a naive in-place writer would leave a torn slot.cfg.
 */
export function writeSlotCfg(
  path: string,
  cfg: Record<string, string>,
  hooks: { afterWrite?: () => void } = {},
): void {
  const dir = path.slice(0, path.lastIndexOf('/')) || '.';
  const tmp = `${dir}/${SLOT_CFG_TMP}`;
  const data = serializeSlotCfg(cfg);

  // A leftover temp file from an interrupted write is never trusted: it is
  // truncated and rewritten from scratch.
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

  hooks.afterWrite?.();

  renameSync(tmp, path);

  const dirFd = openSync(dir, 'r');
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

/**
 * Remove a stale temp file left by an interrupted write (boot recovery).
 * It is a single unlink of a file that was never trusted - no repair pass
 * over the boot partition.
 */
export function discardPendingWrite(path: string): boolean {
  const tmp = `${path.slice(0, path.lastIndexOf('/')) || '.'}/${SLOT_CFG_TMP}`;
  try {
    unlinkSync(tmp);
    return true;
  } catch {
    return false;
  }
}

/** The boot slot a (possibly torn) slot.cfg selects: B only when slot_b_ok=1 and verified. */
export function bootSlotFrom(raw: string): SlotId {
  const result = verifySlotCfg(raw);
  if (!result.ok) {
    return 'A';
  }
  return result.cfg.slot_b_ok === '1' ? 'B' : 'A';
}
