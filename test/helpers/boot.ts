import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const repoRoot = resolve(__dirname, '..', '..');

export interface BootResult {
  serial: string;
  qemuArgs: string[];
  exitCode: number;
}

export interface DiskSession {
  diskPath: string;
  /**
   * Rewrite slot.cfg on the SAME persistent disk (scripts/set_slot_cfg.sh,
   * the device changing one flag between boots) and boot it again. The QEMU
   * command line never changes.
   */
  reboot: (slotBok: 0 | 1) => BootResult;
}

function runBoot(diskPath: string, expected: 0 | 1, rebuild: boolean, rewrite = false): BootResult {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-boot-'));
  const serialPath = join(dir, 'serial.log');

  if (rewrite) {
    // Changing slot.cfg is the caller's act, not the boot's: smoke_boot.sh
    // never writes slot.cfg.
    execFileSync('bash', [join(repoRoot, 'scripts', 'set_slot_cfg.sh'), diskPath, String(expected)], {
      cwd: repoRoot,
      stdio: 'pipe',
    });
  }

  execFileSync('bash', [join(repoRoot, 'scripts', 'smoke_boot.sh'), serialPath, String(expected)], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ROLLBACK_RELAY_DISK: diskPath,
      ROLLBACK_RELAY_REBUILD_DISK: rebuild ? '1' : '0',
      BOOT_TIMEOUT: '20',
    },
    stdio: 'pipe',
  });

  return {
    serial: readFileSync(serialPath, 'utf8'),
    qemuArgs: qemuArgsFor(diskPath),
    exitCode: 0,
  };
}

/**
 * Boot QEMU from a persistent raw A/B disk and return the serial log.
 *
 * The slot is selected by the boot sector reading slot.cfg from the disk;
 * the QEMU command line carries no slot argument.
 */
export function bootQemu(slotBOk: 0 | 1): BootResult {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-disk-'));
  return runBoot(join(dir, 'boot-disk.img'), slotBOk, true);
}

/**
 * One persistent disk, booted several times. Each reboot rewrites slot.cfg
 * on the disk - the same disk image, the same QEMU command line - so the
 * assertions prove the slot came from the on-disk metadata.
 */
export function bootSession(): DiskSession {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-session-'));
  const diskPath = join(dir, 'boot-disk.img');

  const reboot = (slotBok: 0 | 1): BootResult => runBoot(diskPath, slotBok, false, true);

  // First boot creates the disk image.
  runBoot(diskPath, 0, true);

  return { diskPath, reboot };
}

/** The exact QEMU argv the smoke script uses, mirrored for the no-slot-arg assertion. */
export function qemuArgsFor(diskPath: string): string[] {
  return [
    'qemu-system-x86_64',
    '-drive',
    `file=${diskPath},format=raw,if=ide`,
    '-display',
    'none',
    '-serial',
    'file:serial.log',
    '-monitor',
    'none',
    '-no-reboot',
    '-device',
    'isa-debug-exit,iobase=0xf4,iosize=0x04',
  ];
}
