import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serializeSlotCfg } from '../../src/slotcfg';
import { repoRoot } from '../helpers/boot';

/**
 * stage1.S on the real QEMU boot path.
 *
 * The boot sector decides the slot from slot.cfg alone. Its rule is
 * structural: keys only count at the START of a line, slot_b_ok=1 must appear
 * exactly once, and the LAST non-empty line must be checksum=<16 hex>.
 * Anything else is slot A - the same safe default as boot/uboot/boot.cmd.
 *
 * The published bargain: a torn write loses the tail of the file, and the
 * tail is the checksum line, so a torn slot.cfg never selects B. The full
 * SHA-256 is not recomputed in 512 bytes of real mode; src/slotcfg.ts does
 * that on the device before the rename.
 */

let seq = 0;

/** Boot a disk whose LBA 1 is exactly `slotCfg`, and return the serial log. */
function bootWith(slotCfg: string, expected: 'A' | 'B' = 'A'): string {
  seq += 1;
  const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-stage1-'));
  const disk = join(dir, 'boot-disk.img');
  const serial = join(dir, `serial-${seq}.log`);
  execFileSync('bash', [join(repoRoot, 'scripts', 'build_boot_disk.sh'), disk, '0'], { cwd: repoRoot, stdio: 'pipe' });

  const data = Buffer.from(slotCfg, 'latin1').subarray(0, 512);
  const padded = Buffer.concat([data, Buffer.alloc(512 - data.length)]);
  const fd = readFileSync(disk);
  padded.copy(fd, 512);
  writeFileSync(disk, fd);

  try {
    execFileSync('bash', [join(repoRoot, 'scripts', 'smoke_boot.sh'), serial, expected], {
      cwd: repoRoot,
      env: { ...process.env, ROLLBACK_RELAY_DISK: disk, ROLLBACK_RELAY_REBUILD_DISK: '0', BOOT_TIMEOUT: '20' },
      stdio: 'pipe',
    });
  } catch {
    // The assertion is on the serial log below, not on the exit code.
  }
  return readFileSync(serial, 'utf8');
}

const good = (): string => serializeSlotCfg({ slot_a_ok: '1', slot_b_ok: '1', active_slot: 'A' });

describe('stage1: slot.cfg structure decides the boot slot', () => {
  it('boots B for a complete slot.cfg with slot_b_ok=1 and a trailing checksum', () => {
    const serial = bootWith(good(), 'B');

    expect(serial).toContain('Booting slot B');
  });

  it('boots A when the checksum line is torn off', () => {
    const torn = good().slice(0, good().length - 5);
    const serial = bootWith(torn);

    expect(serial).toContain('Booting slot A');
    expect(serial).not.toContain('Booting slot B');
  });

  it('boots A when the checksum line is not the last line', () => {
    const text = good();
    const moved = text.replace(/checksum=[0-9a-f]+\n/, '') + 'slot_b_ok=1\n' + /checksum=[0-9a-f]+\n/.exec(text)![0];
    const serial = bootWith(moved);

    expect(serial).toContain('Booting slot A');
  });

  it('boots A when slot_b_ok=1 appears twice', () => {
    const text = good().replace('slot_b_ok=1\n', 'slot_b_ok=1\nslot_b_ok=1\n');
    const serial = bootWith(text);

    expect(serial).toContain('Booting slot A');
  });

  it('ignores a key name that appears inside a value, not at a line start', () => {
    // last_boot_result=rollback:slot_b_ok=1 must not count as slot_b_ok=1:
    // with the real slot_b_ok=1 removed, a line-start parser still boots A
    // (a substring search anywhere in the sector would find it and boot B).
    const text = good()
      .replace('slot_b_ok=1\n', '')
      .replace('active_slot=A', 'last_boot_result=rollback:slot_b_ok=1');
    const serial = bootWith(text);

    expect(serial).toContain('Booting slot A');
  });

  it('boots A for a checksum line that is not 16 hex digits', () => {
    const text = good().replace(/checksum=[0-9a-f]+/, 'checksum=abcXYZ');

    expect(bootWith(text)).toContain('Booting slot A');
  });
});
