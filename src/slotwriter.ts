/**
 * slotwriter - the target slot relayd streams an update image into.
 *
 * On the device a slot is a raw partition; in the local harness it is a file
 * of fixed size. Both expose the same small interface:
 *
 * - `write(offset, chunk)` returns how many bytes the slot accepted. A short
 *   count means the slot is full or damaged - relayd must treat that as an
 *   incomplete write, never as success;
 * - `read()` returns what the slot actually holds, so relayd can re-read the
 *   bytes it wrote and re-hash them before marking the slot bootable.
 *
 * A client that disconnects mid-write surfaces as a throw from `write` (or as
 * an aborted PPS write, see src/pps.ts); relayd turns both into
 * `incomplete_write` with the slot left unbootable.
 */
import { closeSync, fsyncSync, ftruncateSync, openSync, readFileSync, writeSync } from 'node:fs';

/** Default slot partition size (bytes) for the file-backed harness device. */
export const DEFAULT_SLOT_SIZE = 64 * 1024;

export interface SlotDevice {
  /** Where the slot lives, for logs and error messages. */
  readonly path: string;
  /** Capacity in bytes: a write past the end is refused, not wrapped. */
  readonly size: number;
  /** Write `chunk` at `offset`; returns the number of bytes accepted. */
  write(offset: number, chunk: Buffer): number;
  /** The whole slot content, for the post-write re-read and re-hash. */
  read(): Buffer;
}

/**
 * A slot backed by a fixed-size file.
 *
 * Every chunk is written at its offset and fsynced before the call returns, so
 * a power cut can leave at most the current chunk half-written - and the
 * post-write hash check catches that. The file is created (or extended) to the
 * slot size up front; it is never truncated by a write.
 */
export class FileSlotDevice implements SlotDevice {
  readonly path: string;
  readonly size: number;

  constructor(path: string, size: number = DEFAULT_SLOT_SIZE) {
    if (!Number.isInteger(size) || size <= 0) {
      throw new Error(`slot ${path}: size must be a positive integer, got ${size}`);
    }
    this.path = path;
    this.size = size;
    const fd = openSync(path, 'a+');
    try {
      ftruncateSync(fd, size);
    } finally {
      closeSync(fd);
    }
  }

  write(offset: number, chunk: Buffer): number {
    if (offset < 0 || offset + chunk.length > this.size) {
      throw new Error(
        `slot ${this.path}: write of ${chunk.length} bytes at ${offset} is past the ${this.size}-byte end`,
      );
    }
    const fd = openSync(this.path, 'r+');
    try {
      const accepted = writeSync(fd, chunk, 0, chunk.length, offset);
      fsyncSync(fd);
      return accepted;
    } finally {
      closeSync(fd);
    }
  }

  read(): Buffer {
    return readFileSync(this.path);
  }
}
