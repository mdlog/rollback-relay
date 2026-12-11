/**
 * powerfail-writer - the device process a power cut kills (S7).
 *
 * Runs relayd against a slot.cfg and a candidate slot on disk and pushes one
 * update through /pps/relay/update. A power cut is a SIGKILL from the parent:
 * no cleanup, no flush, no chance to finish the update - exactly a device
 * losing power mid-write.
 *
 * Every bytes_written publish is appended to the progress journal with a
 * single append write, so what the parent finds in the journal after the kill
 * is what the device had really published when the power went away. relayd
 * also persists bytes_written to slot.cfg (persistProgress), which is the
 * durable copy the restarted device reads.
 *
 * Bundled to plain JS by powerfail.ts and run with node; never run by vitest.
 *
 * Usage: node writer.mjs <job.json>
 *   job.json: { slotCfg, slotPath, slotSize, manifest, payload, keyDir,
 *               chunkSize, journal, delayMs }
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { createRelayd } from '../../src/relayd';
import { FileSlotDevice, type SlotDevice } from '../../src/slotwriter';

interface Job {
  slotCfg: string;
  slotPath: string;
  slotSize: number;
  manifest: string;
  payload: string;
  keyDir: string;
  chunkSize: number;
  journal: string;
  /** Pause before each chunk write: a slow device, never a busy one. */
  delayMs: number;
}

const job = JSON.parse(readFileSync(process.argv[2], 'utf8')) as Job;

function journal(line: string): void {
  appendFileSync(job.journal, `${line}\n`);
}

/** Blocking sleep that yields the CPU - a busy wait would starve the parent's poll. */
function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * A slot that is slow on purpose. The pause comes before the write, so the
 * window between the ack being cleared (B unbootable, zero bytes written) and
 * the first chunk landing is as wide as the pause - the 0 % cut point.
 */
class SlowSlot implements SlotDevice {
  readonly path: string;
  readonly size: number;
  private readonly inner: FileSlotDevice;

  constructor(path: string, size: number, private readonly delayMs: number) {
    this.inner = new FileSlotDevice(path, size);
    this.path = path;
    this.size = size;
  }

  write(offset: number, chunk: Buffer): number {
    if (this.delayMs > 0) {
      sleep(this.delayMs);
    }
    return this.inner.write(offset, chunk);
  }

  read(): Buffer {
    return this.inner.read();
  }
}

const relayd = createRelayd({
  keyDir: job.keyDir,
  slotCfgPath: job.slotCfg,
  slotDevice: new SlowSlot(job.slotPath, job.slotSize, job.delayMs),
  chunkSize: job.chunkSize,
  persistProgress: true,
  log: (line) => journal(`log ${line}`),
});
relayd.start();

// The pps object is where bytes_written is published: mirror every delta.
relayd.pps.onPublish((delta) => {
  if (delta.bytes_written !== undefined) {
    journal(`progress ${delta.bytes_written}`);
  }
});

const manifest = readFileSync(job.manifest, 'utf8').replace(/\s*\n\s*/g, ' ').trim();
journal('begin');
relayd.pps.write(`manifest=${manifest}\npayload=${job.payload}\nslot=B\n`);
journal(`end state=${relayd.state} bytes_written=${relayd.pps.read('bytes_written')}`);

// Stay alive until the parent kills the process.
setInterval(() => {}, 1_000);
