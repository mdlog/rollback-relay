import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli';
import { imageHash, loadSignerKeys } from '../../src/manifest';
import { PpsDisconnectError } from '../../src/pps';
import { createRelayd, type Relayd } from '../../src/relayd';
import { readSlotCfg, writeSlotCfg } from '../../src/slotcfg';
import { FileSlotDevice, type SlotDevice } from '../../src/slotwriter';
import { repoRoot } from '../helpers/boot';

/**
 * S6 - A/B write with post-write verification and progress attributes (T7).
 *
 * relayd streams the image into slot B, re-reads and re-hashes it, and only
 * then sets slot_b_ok=1. /pps/relay/update exposes bytes_written while the
 * write runs. A truncated write or a client disconnect is incomplete_write
 * with slot_b_ok=0.
 */

const SLOT_SIZE = 16 * 1024;
const devKeys = loadSignerKeys(join(repoRoot, 'keys'));
const PAYLOAD = readFileSync(join(repoRoot, 'manifests', 'slot_b.img'));
const GOOD = readFileSync(join(repoRoot, 'manifests', 'good.json'), 'utf8');
const BAD_SIGNATURE = readFileSync(join(repoRoot, 'manifests', 'bad-signature.json'), 'utf8');

interface Device {
  dir: string;
  slotCfg: string;
  slotPath: string;
  payload: string;
  lines: string[];
}

function device(slotSize: number = SLOT_SIZE): Device {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-write-'));
  cpSync(join(repoRoot, 'keys'), join(dir, 'keys'), { recursive: true });
  const payload = join(dir, 'slot_b.img');
  writeFileSync(payload, PAYLOAD);
  const slotCfg = join(dir, 'slot.cfg');
  // B was bootable from an earlier update: only a re-verified write may keep it.
  writeSlotCfg(slotCfg, { slot_a_ok: '1', slot_b_ok: '1', active_slot: 'A' });
  const slotPath = join(dir, 'slot_b.raw');
  new FileSlotDevice(slotPath, slotSize);
  return { dir, slotCfg, slotPath, payload, lines: [] };
}

function relaydFor(d: Device, manifest: string, overrides: { slotDevice?: SlotDevice; chunkSize?: number } = {}) {
  const lines: string[] = [];
  const relayd = createRelayd({
    root: d.dir,
    keyDir: join(d.dir, 'keys'),
    slotCfgPath: d.slotCfg,
    slotDevice: overrides.slotDevice ?? new FileSlotDevice(d.slotPath, SLOT_SIZE),
    chunkSize: overrides.chunkSize,
    log: (line) => lines.push(line),
  });
  relayd.start();
  const value = manifest.trimStart().startsWith('{') ? JSON.stringify(JSON.parse(manifest)) : manifest;
  relayd.pps.write(`manifest=${value}\npayload=${d.payload}\nslot=B\n`);
  return { relayd, lines };
}

/** The bytes_written attribute after every publish, in order. */
function progress(relayd: { pps: { published: Record<string, string>[] } }): number[] {
  return relayd.pps.published
    .filter((delta) => 'bytes_written' in delta)
    .map((delta) => Number(delta.bytes_written));
}

/** A slot that accepts at most `limit` bytes - a full or damaged partition. */
class ShortSlot implements SlotDevice {
  readonly path = '<short-slot>';
  readonly size: number;
  private data = Buffer.alloc(0);
  constructor(private readonly limit: number) {
    this.size = limit;
  }
  write(offset: number, chunk: Buffer): number {
    const room = Math.max(0, Math.min(chunk.length, this.limit - offset));
    const next = Buffer.from(this.data);
    chunk.copy(next, offset, 0, room);
    this.data = next;
    return room;
  }
  read(): Buffer {
    return this.data;
  }
}

/** A slot that silently corrupts what it stores - the re-hash must catch it. */
class CorruptingSlot extends FileSlotDevice {
  write(offset: number, chunk: Buffer): number {
    const accepted = super.write(offset, chunk);
    if (offset === 0) {
      super.write(0, Buffer.from([chunk[0] ^ 0xff]));
    }
    return accepted;
  }
}

describe('relayd writes slot B and acks it only after re-hashing', () => {
  it('writes the full image, re-reads it, and sets slot_b_ok=1', () => {
    const d = device();
    const { relayd, lines } = relaydFor(d, GOOD);

    expect(relayd.state).toBe('ready');
    expect(relayd.pps.read('signature_status')).toBe('PASS');
    expect(relayd.pps.read('bytes_written')).toBe(String(PAYLOAD.length));
    expect(relayd.slotBok).toBe('1');
    expect(readSlotCfg(d.slotCfg).cfg.slot_b_ok).toBe('1');

    // What is on the slot is byte-for-byte the image...
    const stored = readFileSync(d.slotPath).subarray(0, PAYLOAD.length);
    expect(stored.equals(PAYLOAD)).toBe(true);
    // ...and the re-hash of the slot is the manifest's image_hash.
    expect(imageHash(stored)).toBe(imageHash(PAYLOAD));
    expect(lines.join('\n')).toContain('post-write verification OK');
  });

  it('every progress delta is published while the state is writing, not verifying', () => {
    const d = device();
    const statesAtProgress: string[] = [];
    const inner = new FileSlotDevice(d.slotPath, SLOT_SIZE);
    // The state the object really carries when each chunk lands.
    let relayd: Relayd | undefined;
    const probing: SlotDevice = {
      path: d.slotPath,
      size: SLOT_SIZE,
      write: (offset, chunk) => {
        statesAtProgress.push(String(relayd?.state));
        return inner.write(offset, chunk);
      },
      read: () => inner.read(),
    };
    relayd = createRelayd({
      root: d.dir,
      keyDir: join(d.dir, 'keys'),
      slotCfgPath: d.slotCfg,
      slotDevice: probing,
      log: () => {},
    });
    relayd.start();
    relayd.pps.write(`manifest=${GOOD.replace(/\n/g, ' ')}\npayload=${d.payload}\nslot=B\n`);

    // Progress belongs to the write: the state is `writing` until the image is
    // written, and only the post-write re-hash runs as `verifying`.
    expect(statesAtProgress.length).toBeGreaterThan(1);
    expect(new Set(statesAtProgress)).toEqual(new Set(['writing']));
    expect(relayd.state).toBe('ready');
  });

  it('publishes bytes_written as monotonic progress, one delta per chunk', () => {
    const d = device();
    const chunk = 512;
    const { relayd } = relaydFor(d, GOOD, { chunkSize: chunk });

    const steps = progress(relayd);
    const expected = Math.ceil(PAYLOAD.length / chunk);
    expect(steps).toHaveLength(expected);
    expect(steps[0]).toBe(chunk);
    for (let i = 1; i < steps.length; i += 1) {
      expect(steps[i]).toBeGreaterThan(steps[i - 1]);
    }
    expect(steps.at(-1)).toBe(PAYLOAD.length);
  });

  it('a smaller chunk size changes the progress granularity, not the result', () => {
    const d = device();
    const { relayd } = relaydFor(d, GOOD, { chunkSize: 64 });

    expect(progress(relayd)).toHaveLength(Math.ceil(PAYLOAD.length / 64));
    expect(relayd.slotBok).toBe('1');
  });

  it('keeps slot_b_ok=0 while the write is still running', () => {
    const d = device();
    const seen: string[] = [];
    const inner = new FileSlotDevice(d.slotPath, SLOT_SIZE);
    const probing: SlotDevice = {
      path: d.slotPath,
      size: SLOT_SIZE,
      write: (offset, chunk) => {
        seen.push(readSlotCfg(d.slotCfg).cfg.slot_b_ok);
        return inner.write(offset, chunk);
      },
      read: () => inner.read(),
    };

    relaydFor(d, GOOD, { slotDevice: probing });

    // Never bootable during the write, bootable after it - the ordering IS the claim.
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set(['0']));
    expect(readSlotCfg(d.slotCfg).cfg.slot_b_ok).toBe('1');
  });

  it('a bad signature never touches the slot and leaves slot_b_ok=0', () => {
    const d = device();
    const { relayd, lines } = relaydFor(d, BAD_SIGNATURE);

    expect(relayd.state).toBe('rejected');
    expect(relayd.pps.read('signature_status')).toBe('FAIL');
    expect(relayd.slotBok).toBe('0');
    expect(readSlotCfg(d.slotCfg).cfg.slot_b_ok).toBe('0');
    // Nothing was streamed: no progress beyond the initial 0.
    expect(progress(relayd)).toEqual([]);
    expect(readFileSync(d.slotPath).equals(Buffer.alloc(SLOT_SIZE))).toBe(true);
    expect(lines.join('\n')).toContain('attestation mismatch');
  });
});

describe('incomplete writes leave slot B unbootable', () => {
  it('a truncated write is incomplete_write with slot_b_ok=0', () => {
    const d = device();
    const short = new ShortSlot(PAYLOAD.length - 100);
    const { relayd, lines } = relaydFor(d, GOOD, { slotDevice: short });

    expect(relayd.state).toBe('incomplete_write');
    expect(relayd.slotBok).toBe('0');
    expect(readSlotCfg(d.slotCfg).cfg.slot_b_ok).toBe('0');
    expect(Number(relayd.pps.read('bytes_written'))).toBeLessThan(PAYLOAD.length);
    expect(lines.join('\n')).toMatch(/incomplete_write.*truncated write/);
  });

  it('a client disconnect mid-write is incomplete_write with slot_b_ok=0', () => {
    const d = device();
    const lines: string[] = [];
    const inner = new FileSlotDevice(d.slotPath, SLOT_SIZE);
    let chunks = 0;
    // The slot is where the client's disappearance is observed: the write
    // stops being fed half-way through, exactly like a dropped connection.
    const dropping: SlotDevice = {
      path: d.slotPath,
      size: SLOT_SIZE,
      write: (offset, chunk) => {
        chunks += 1;
        if (chunks > 2) {
          throw new PpsDisconnectError('/pps/relay/update');
        }
        return inner.write(offset, chunk);
      },
      read: () => inner.read(),
    };
    const relayd = createRelayd({
      root: d.dir,
      keyDir: join(d.dir, 'keys'),
      slotCfgPath: d.slotCfg,
      slotDevice: dropping,
      log: (line) => lines.push(line),
    });
    relayd.start();

    relayd.pps.write(`manifest=${GOOD.replace(/\n/g, ' ')}\npayload=${d.payload}\nslot=B\n`);

    expect(relayd.state).toBe('incomplete_write');
    expect(relayd.slotBok).toBe('0');
    expect(readSlotCfg(d.slotCfg).cfg.slot_b_ok).toBe('0');
    expect(Number(relayd.pps.read('bytes_written'))).toBeLessThan(PAYLOAD.length);
    expect(lines.join('\n')).toMatch(/incomplete_write.*client disconnected/);
  });

  it('the PPS object reports a disconnect to the client after the write', () => {
    const d = device();
    const relayd = createRelayd({
      root: d.dir,
      keyDir: join(d.dir, 'keys'),
      slotCfgPath: d.slotCfg,
      slotDevice: new FileSlotDevice(d.slotPath, SLOT_SIZE),
      log: () => {},
    });
    relayd.start();

    // The payload was delivered in full before the client went away: relayd
    // finishes the update, and the client is told its write was cut short.
    expect(() =>
      relayd.pps.write(`manifest=${GOOD.replace(/\n/g, ' ')}\npayload=${d.payload}\nslot=B\n`, {
        disconnect: true,
      }),
    ).toThrow(PpsDisconnectError);
    expect(relayd.state).toBe('ready');
  });

  it('a slot that corrupts the stored bytes fails post-write verification', () => {
    const d = device();
    const { relayd, lines } = relaydFor(d, GOOD, {
      slotDevice: new CorruptingSlot(d.slotPath, SLOT_SIZE),
    });

    expect(relayd.state).toBe('incomplete_write');
    expect(relayd.slotBok).toBe('0');
    expect(readSlotCfg(d.slotCfg).cfg.slot_b_ok).toBe('0');
    expect(lines.join('\n')).toContain('post-write verification failed');
  });

  it('a slot write error is incomplete_write, not a crash', () => {
    const d = device();
    const failing: SlotDevice = {
      path: '<failing>',
      size: SLOT_SIZE,
      write: () => {
        throw new Error('EIO');
      },
      read: () => Buffer.alloc(0),
    };

    expect(() => relaydFor(d, GOOD, { slotDevice: failing })).not.toThrow();

    const { relayd } = relaydFor(d, GOOD, { slotDevice: failing });
    expect(relayd.state).toBe('incomplete_write');
    expect(relayd.slotBok).toBe('0');
  });

  it('an image larger than the slot is incomplete_write', () => {
    const d = device();
    const { relayd } = relaydFor(d, GOOD, { slotDevice: new ShortSlot(1024) });

    expect(relayd.state).toBe('incomplete_write');
    expect(relayd.pps.read('bytes_written')).toBe('1024');
    expect(relayd.slotBok).toBe('0');
  });
});

describe('file-backed slot device', () => {
  it('refuses a write past the end instead of wrapping', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-slot-'));
    const slot = new FileSlotDevice(join(dir, 'slot_b.raw'), 512);

    expect(slot.write(0, Buffer.alloc(512))).toBe(512);
    expect(() => slot.write(0, Buffer.alloc(513))).toThrow(/past the 512-byte end/);
  });

  it('reads back exactly what it wrote', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-slot-'));
    const slot = new FileSlotDevice(join(dir, 'slot_b.raw'), 1024);
    slot.write(100, Buffer.from('relay'));

    expect(slot.read().subarray(100, 105).toString()).toBe('relay');
  });

  it('rejects a nonsensical size', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-slot-'));
    expect(() => new FileSlotDevice(join(dir, 'slot_b.raw'), 0)).toThrow(/positive integer/);
  });
});

describe('relay push exit code', () => {
  it('exits 0 only after the slot is written and acked', () => {
    const d = device();
    // The state a device is in before an update: A active, B not bootable.
    writeSlotCfg(d.slotCfg, { slot_a_ok: '1', slot_b_ok: '0', active_slot: 'A' });
    writeFileSync(join(d.dir, 'good.json'), GOOD);
    const out: string[] = [];
    const err: string[] = [];

    const code = runCli(
      [
        'push',
        '--slot', 'B',
        '--manifest', join(d.dir, 'good.json'),
        '--payload', d.payload,
        '--slot-cfg', d.slotCfg,
        '--root', d.dir,
        '--key-dir', join(d.dir, 'keys'),
      ],
      { stdout: (line) => out.push(line), stderr: (line) => err.push(line) },
    );

    expect(err.join('\n')).toBe('');
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('state=ready');
    expect(out.join('\n')).toContain(`bytes_written=${PAYLOAD.length}`);
    expect(out.join('\n')).toContain('slot_b_ok=1');
    expect(readSlotCfg(d.slotCfg).cfg.slot_b_ok).toBe('1');
  });

  it('exits 1 for a bad signature', () => {
    const d = device();
    writeFileSync(join(d.dir, 'bad.json'), BAD_SIGNATURE);
    const out: string[] = [];

    const code = runCli(
      [
        'push',
        '--slot', 'B',
        '--manifest', join(d.dir, 'bad.json'),
        '--payload', d.payload,
        '--slot-cfg', d.slotCfg,
        '--root', d.dir,
        '--key-dir', join(d.dir, 'keys'),
      ],
      { stdout: (line) => out.push(line), stderr: () => {} },
    );

    expect(code).toBe(1);
    expect(out.join('\n')).toContain('slot_b_ok=0');
  });
});

describe('dev key sanity', () => {
  it('the checked-in key id matches the manifest signer', () => {
    expect(JSON.parse(GOOD).signer_key_id).toBe(devKeys[0].keyId);
  });
});
