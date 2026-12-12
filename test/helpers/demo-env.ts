/**
 * demo-env - the host environment the demo runner needs (S10).
 *
 * src/demo.ts is the demo itself and never boots anything: this file is the
 * machine it runs on. It provides the two things only a host can do:
 *
 * - `boot(slotBok, slotCfgPath?)`: boot QEMU on a persistent raw disk. When a
 *   device slot.cfg is given, it is installed on LBA 1 first - the same bytes
 *   the running device wrote - and the disk is booted with the QEMU command
 *   line unchanged. The slot is decided by stage1 reading slot.cfg, never by
 *   a launcher argument;
 * - `powerFail(0.5)`: the S7 harness cuts the power at 50 % of the slot B
 *   write and restarts the same disk.
 *
 * It is used by test/demo and by scripts/demo.ts; it is not production code.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BootCapture, DemoDeps, PowerFailCapture } from '../../src/demo';
import { qemuArgsFor, repoRoot } from './boot';
import { payloadSize, powerFailAt, targetBytes } from './powerfail';

/** How many boots this process has done: every boot gets its own serial log. */
let bootSeq = 0;

/**
 * Boot the persistent disk once and return its serial log.
 *
 * Each boot writes a fresh serial file: smoke_boot.sh stops QEMU as soon as
 * the log says 'relayd: ready', so a reused file would stop the next boot
 * before it started.
 */
function bootDisk(dir: string, diskPath: string, slotBok: 0 | 1, slotCfgPath?: string): BootCapture {
  if (slotCfgPath !== undefined) {
    // The device's slot.cfg is what the boot path reads: copy it onto LBA 1.
    execFileSync('bash', [join(repoRoot, 'scripts', 'install_slot_cfg.sh'), diskPath, slotCfgPath], {
      cwd: repoRoot,
      stdio: 'pipe',
    });
  }
  bootSeq += 1;
  const serialPath = join(dir, `serial-${bootSeq}.log`);
  execFileSync('bash', [join(repoRoot, 'scripts', 'smoke_boot.sh'), serialPath, String(slotBok)], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ROLLBACK_RELAY_DISK: diskPath,
      ROLLBACK_RELAY_REBUILD_DISK: '0',
      BOOT_TIMEOUT: '20',
    },
    stdio: 'pipe',
  });
  return { serial: readFileSync(serialPath, 'utf8'), qemuArgs: qemuArgsFor(diskPath) };
}

/** Build the demo environment on a fresh persistent disk. */
export function createLiveDemoDeps(workDir: string = mkdtempSync(join(tmpdir(), 'rollback-relay-demo-'))): DemoDeps {
  const diskPath = join(workDir, 'boot-disk.img');
  execFileSync('bash', [join(repoRoot, 'scripts', 'build_boot_disk.sh'), diskPath, '0'], {
    cwd: repoRoot,
    stdio: 'pipe',
  });

  return {
    root: repoRoot,
    workDir,
    boot: (slotBok, slotCfgPath) => bootDisk(workDir, diskPath, slotBok, slotCfgPath),
    powerFail: async (fraction): Promise<PowerFailCapture> => {
      const target = targetBytes(fraction, payloadSize());
      const run = await powerFailAt(target);
      const accepted = run.accepted ?? run.attempts.at(-1);
      if (accepted === undefined) {
        throw new Error(`power-fail harness did not run at ${target} bytes`);
      }
      return {
        targetBytes: target,
        hitAt: accepted.hitAt,
        serial: accepted.serial,
        relay: { state: accepted.relay.state, slot_b_ok: accepted.relay.slot_b_ok },
      };
    },
  };
}
