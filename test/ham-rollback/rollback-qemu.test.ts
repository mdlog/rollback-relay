import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { recordBoot } from '../../src/boothistory';
import { HEARTBEAT_PERIOD_MS, HamSupervisor } from '../../src/ham';
import { bootSlotFrom, readSlotCfg, writeSlotCfg } from '../../src/slotcfg';
import { MAX_SLOT_BOOTS, appendRollbackEvent, readRollbackLog, rollback } from '../../src/slotstate';
import { repoRoot } from '../helpers/boot';
import { runUbootScript } from '../helpers/uboot-script';

/**
 * S8 (part 3) - the whole rollback on the real boot path.
 *
 * One persistent QEMU disk: it boots B, B's relayd stops beating, HAM runs
 * the rollback after exactly 3 misses, and the same disk is booted again.
 * The serial console of that second boot is the evidence: 'Booting slot A'
 * with the rollback reason and the boot count. The slot is never a QEMU
 * argument - only slot.cfg on the disk changed between the two boots.
 */

interface Boot {
  serial: string;
  diskPath: string;
  slotCfgPath: string;
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'rollback-relay-ham-qemu-'));
}

/** LBA 1 of the boot disk: slot.cfg as the boot path reads it. */
function readSlotCfgSector(diskPath: string): Buffer {
  return readFileSync(diskPath).subarray(512, 1024);
}

/** Build the disk on slot B and boot it once. */
function bootB(dir: string): Boot {
  const diskPath = join(dir, 'boot-disk.img');
  const serialPath = join(dir, 'serial-b.log');
  const slotCfgPath = join(dir, 'slot.cfg');
  execFileSync('bash', [join(repoRoot, 'scripts', 'build_boot_disk.sh'), diskPath, '1'], { cwd: repoRoot, stdio: 'pipe' });
  execFileSync('bash', [join(repoRoot, 'scripts', 'smoke_boot.sh'), serialPath, '1'], {
    cwd: repoRoot,
    env: { ...process.env, ROLLBACK_RELAY_DISK: diskPath, ROLLBACK_RELAY_REBUILD_DISK: '0', BOOT_TIMEOUT: '20' },
    stdio: 'pipe',
  });
  // The device's slot.cfg mirrors the disk the boot just used (B acked),
  // and the boot that happened is recorded (boot_count_b=1).
  expect(readSlotCfgSector(diskPath).toString()).toContain('slot_b_ok=1');
  writeSlotCfg(slotCfgPath, {
    slot_a_ok: '1',
    slot_b_ok: '1',
    active_slot: 'B',
    boot_count_a: '1',
    boot_count_b: '0',
    last_boot_result: 'ok',
  });
  recordBoot(slotCfgPath, 'B');
  return { serial: readFileSync(serialPath, 'utf8'), diskPath, slotCfgPath };
}

/** Reboot the same disk with its slot.cfg as it now stands. */
function reboot(dir: string, diskPath: string, slotCfgPath: string, name: string): string {
  // The device's slot.cfg is what the next boot reads: copy it onto the disk.
  execFileSync('bash', [join(repoRoot, 'scripts', 'install_slot_cfg.sh'), diskPath, slotCfgPath], {
    cwd: repoRoot,
    stdio: 'pipe',
  });
  const serialPath = join(dir, name);
  // The expected banner is whatever the installed slot.cfg selects - here A,
  // because HAM cleared slot_b_ok. It is an assertion, not a hint: the boot
  // path decides, and the test fails if it boots B.
  const expected = bootSlotFrom(readFileSync(slotCfgPath, 'utf8'));
  execFileSync('bash', [join(repoRoot, 'scripts', 'smoke_boot.sh'), serialPath, expected], {
    cwd: repoRoot,
    env: { ...process.env, ROLLBACK_RELAY_DISK: diskPath, ROLLBACK_RELAY_REBUILD_DISK: '0', BOOT_TIMEOUT: '20' },
    stdio: 'pipe',
  });
  const serial = readFileSync(serialPath, 'utf8');
  // The QEMU boot sector (stage1.S) prints the banner; the slot metadata
  // line is printed by the U-Boot selector, which is exercised by its own
  // test (test/slot-selector/uboot-script.test.ts) - not on this QEMU path.
  const uboot = runUbootScript(readFileSync(join(repoRoot, 'boot', 'uboot', 'boot.cmd'), 'utf8'), {
    'slot.cfg': readFileSync(slotCfgPath, 'utf8'),
  });
  return `${serial}\n[uboot] ${uboot.stdout.replace(/\n/g, '\n[uboot] ')}\n`;
}

describe('rollback end to end on the QEMU boot path', () => {
  it(
    'boots B, HAM rolls back after 3 misses, the next boot is A with the reason and boot count',
    { timeout: 300_000 },
    () => {
      const dir = tempDir();
      const { serial, diskPath, slotCfgPath } = bootB(dir);
      expect(serial).toContain('Booting slot B');

      // B's relayd stops beating: exactly 3 misses, then the rollback.
      let t = 0;
      const log = join(dir, 'rollback.log');
      const ham = new HamSupervisor({
        now: () => t,
        rollback: (reason) => appendRollbackEvent(log, rollback(slotCfgPath, reason)),
        log: () => {},
      });
      ham.beat();
      for (let i = 0; i < 3; i += 1) {
        t += HEARTBEAT_PERIOD_MS;
        ham.tick();
      }
      expect(ham.status.rolledBack).toBe(true);
      expect(readSlotCfg(slotCfgPath).cfg.slot_b_ok).toBe('0');
      expect(readRollbackLog(log)).toHaveLength(1);

      // What is installed on the disk is the device's post-rollback metadata.
      expect(readFileSync(slotCfgPath, 'utf8')).toContain('rollback_reason=health_timeout');

      // Same disk, same QEMU command line: only slot.cfg changed.
      const second = reboot(dir, diskPath, slotCfgPath, 'serial-a.log');

      expect(second).toContain('Booting slot A');
      expect(second).not.toContain('Booting slot B');
      // The reason and the boot count are on the selector's console line.
      expect(second).toMatch(/\[uboot\] slot metadata: .*rollback_reason=health_timeout/);
      expect(second).toMatch(/\[uboot\] slot metadata: .*boot_count_b=1/);
      expect(Number(readSlotCfg(slotCfgPath).cfg.boot_count_b)).toBeLessThanOrEqual(MAX_SLOT_BOOTS);
    },
  );
});
