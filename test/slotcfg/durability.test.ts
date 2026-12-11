import { mkdtempSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  bootSlotFrom,
  checksumLine,
  discardPendingWrite,
  readSlotCfg,
  serializeSlotCfg,
  verifySlotCfg,
  writeSlotCfg,
  SLOT_CFG_TMP,
} from '../../src/slotcfg';
import { repoRoot } from '../helpers/boot';
import { readRaw, writeThenKill } from '../helpers/powerloss';
import { runUbootScript } from '../helpers/uboot-script';

/**
 * S3 - durable slot.cfg metadata with torn-write fallback (T4).
 *
 * slot.cfg is the only state that decides which slot boots, so a power loss
 * in the middle of a write must never make the device unbootable: the write
 * is temp-file + fsync + rename, the file carries a checksum, and U-Boot
 * treats a torn or unreadable file exactly like a missing one - it boots A.
 */

const ubootScript = readFileSync(join(repoRoot, 'boot', 'uboot', 'boot.cmd'), 'utf8');

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'rollback-relay-slotcfg-'));
}

describe('slot.cfg format and checksum', () => {
  it('round-trips through serialize and verify', () => {
    const raw = serializeSlotCfg({ slot_a_ok: '1', slot_b_ok: '1', active_slot: 'B' });
    const result = verifySlotCfg(raw);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.cfg.slot_b_ok).toBe('1');
      expect(result.cfg.active_slot).toBe('B');
    }
  });

  it('rejects a torn write (truncated checksum)', () => {
    const raw = serializeSlotCfg({ slot_a_ok: '1', slot_b_ok: '1' });
    const result = verifySlotCfg(raw.slice(0, raw.length - 4));

    expect(result.ok).toBe(false);
  });

  it('rejects a flipped byte in the payload', () => {
    const raw = serializeSlotCfg({ slot_a_ok: '1', slot_b_ok: '1' });
    const tampered = raw.replace('slot_b_ok=1', 'slot_b_ok=0');

    expect(verifySlotCfg(tampered).ok).toBe(false);
  });

  it('rejects a file without a checksum', () => {
    const result = verifySlotCfg('slot_a_ok=1\nslot_b_ok=1\n');

    expect(result).toEqual(expect.objectContaining({ ok: false, reason: 'no-checksum' }));
  });

  it('rejects an empty or all-NUL file', () => {
    expect(verifySlotCfg('').ok).toBe(false);
    expect(verifySlotCfg('\0\0\0\0').ok).toBe(false);
  });

  it('uses the first 16 hex digits of sha256 as the checksum', () => {
    const payload = 'slot_a_ok=1\n';
    expect(checksumLine(payload)).toMatch(/^checksum=[0-9a-f]{16}\n$/);
  });

  it('boots slot B only from a verified file with slot_b_ok=1', () => {
    expect(bootSlotFrom(serializeSlotCfg({ slot_b_ok: '1' }))).toBe('B');
    expect(bootSlotFrom(serializeSlotCfg({ slot_b_ok: '0' }))).toBe('A');
    expect(bootSlotFrom('slot_b_ok=1\n')).toBe('A');
    expect(bootSlotFrom('')).toBe('A');
  });
});

describe('slot.cfg durable write', () => {
  it('writes atomically: no temp file is left behind', () => {
    const dir = tempDir();
    const path = join(dir, 'slot.cfg');

    writeSlotCfg(path, { slot_a_ok: '1', slot_b_ok: '1' });

    expect(existsSync(join(dir, SLOT_CFG_TMP))).toBe(false);
    expect(readSlotCfg(path).ok).toBe(true);
  });

  it('keeps the previous file when the process dies before the rename', () => {
    const dir = tempDir();
    const path = join(dir, 'slot.cfg');
    writeSlotCfg(path, { slot_a_ok: '1', slot_b_ok: '0' });
    const before = readFileSync(path, 'utf8');

    expect(() =>
      writeSlotCfg(path, { slot_a_ok: '1', slot_b_ok: '1' }, {
        afterWrite: () => {
          throw new Error('power cut');
        },
      }),
    ).toThrow('power cut');

    // The old, fully valid file is still in place; the temp file is stale.
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(verifySlotCfg(readFileSync(path, 'utf8')).ok).toBe(true);
    expect(existsSync(join(dir, SLOT_CFG_TMP))).toBe(true);

    // Boot recovery drops the stale temp file - no fsck.
    expect(discardPendingWrite(path)).toBe(true);
    expect(existsSync(join(dir, SLOT_CFG_TMP))).toBe(false);
  });

  it('reads a missing slot.cfg as the safe default (slot A)', () => {
    const result = readSlotCfg(join(tempDir(), 'slot.cfg'));

    expect(result.ok).toBe(false);
    expect(result.cfg.slot_b_ok).toBe('0');
  });
});

describe('power loss: 100 writes killed with SIGKILL', () => {
  it(
    'always leaves a valid slot.cfg (or a stale temp file) that boots A on a torn read',
    async () => {
      const dir = tempDir();
      const path = join(dir, 'slot.cfg');

      // Seed a good file that says slot B, so any fallback to A is caused by
      // the interruption and not by an absent file.
      writeSlotCfg(path, { slot_a_ok: '1', slot_b_ok: '1', active_slot: 'B' });

      let validAfterKill = 0;
      let tornAfterKill = 0;

      for (let round = 0; round < 100; round += 1) {
        // Kill somewhere between "just started" and "a few writes done".
        const result = await writeThenKill(path, round, 5 + (round % 40));
        expect(result.killed, `round ${round}: writer was not SIGKILLed`).toBe(true);

        const raw = readRaw(path);
        expect(raw, `round ${round}: slot.cfg disappeared`).not.toBeNull();

        const check = verifySlotCfg(raw ?? '');
        if (check.ok) {
          validAfterKill += 1;
          expect(bootSlotFrom(raw ?? '')).toBe('B');
        } else {
          tornAfterKill += 1;
          // A torn file is never trusted: the device boots A.
          expect(bootSlotFrom(raw ?? '')).toBe('A');
        }

        // U-Boot's view of the same bytes: a torn/unreadable config boots A,
        // a valid one boots B. Neither path can fail to boot.
        const run = runUbootScript(ubootScript, { 'slot.cfg': raw ?? '' });
        if (check.ok) {
          expect(run.stdout).toContain('Booting slot B');
        } else {
          expect(run.stdout).toContain('Booting slot A');
        }

        // Boot recovery: drop the interrupted temp file, never a fsck.
        discardPendingWrite(path);
        expect(existsSync(join(dir, SLOT_CFG_TMP))).toBe(false);
      }

      // With rename-then-checksum the committed file is never torn; every
      // kill leaves the previous or the new complete file.
      expect(validAfterKill).toBe(100);
      expect(tornAfterKill).toBe(0);
    },
    120_000,
  );

  it('detects a torn file after the kill and boots A without fsck', async () => {
    const dir = tempDir();
    const path = join(dir, 'slot.cfg');
    writeSlotCfg(path, { slot_a_ok: '1', slot_b_ok: '1' });

    // Simulate the worst case a filesystem can deliver on power loss: the
    // rename happened but the data blocks were not flushed, so the file is
    // half old, half new and its checksum does not match.
    const raw = readFileSync(path, 'utf8');
    writeFileSync(path, raw.slice(0, raw.length - 6));

    const check = verifySlotCfg(readFileSync(path, 'utf8'));
    expect(check.ok).toBe(false);

    const run = runUbootScript(ubootScript, { 'slot.cfg': readFileSync(path, 'utf8') });
    expect(run.stdout).toContain('Booting slot A');
  });

  it('has no fsck call anywhere on the boot or write path', () => {
    const files = [
      'boot/uboot/boot.cmd',
      'src/slotcfg.ts',
      'scripts/smoke_boot.sh',
      'scripts/build_boot_disk.sh',
    ];
    for (const file of files) {
      const text = readFileSync(join(repoRoot, file), 'utf8');
      expect(text, file).not.toMatch(/\bfsck\b/);
    }
  });
});

describe('slot.cfg is readable by the U-Boot selector', () => {
  it('exports exactly the keys U-Boot imports', () => {
    const raw = serializeSlotCfg({ slot_a_ok: '1', slot_b_ok: '1', active_slot: 'B' });
    const run = runUbootScript(ubootScript, { 'slot.cfg': raw });

    expect(run.env.slot_b_ok).toBe('1');
    expect(run.env.active_slot).toBe('B');
    expect(run.env.checksum).toMatch(/^[0-9a-f]{16}$/);
  });

  it('refuses an unchecked (legacy) slot.cfg even when it asks for slot B', () => {
    const legacy = 'slot_a_ok=1\nslot_b_ok=1\nactive_slot=A\n';
    const run = runUbootScript(ubootScript, { 'slot.cfg': legacy });

    expect(run.stdout).toContain('Booting slot A');
  });
});
