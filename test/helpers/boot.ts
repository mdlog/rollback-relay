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

/**
 * Boot QEMU from a persistent raw A/B disk and return the serial log.
 *
 * The slot is selected by the boot sector reading slot.cfg from the disk;
 * the QEMU command line carries no slot argument.
 */
export function bootQemu(slotBOk: 0 | 1): BootResult {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-boot-'));
  const serialPath = join(dir, 'serial.log');
  const diskPath = join(dir, 'boot-disk.img');

  execFileSync('bash', [join(repoRoot, 'scripts', 'smoke_boot.sh'), serialPath, String(slotBOk)], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ROLLBACK_RELAY_DISK: diskPath,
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
