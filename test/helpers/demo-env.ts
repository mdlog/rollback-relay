/**
 * demo-env - the host environment the demo runner needs (S10).
 *
 * src/demo.ts is the demo itself and never boots anything: this file is the
 * machine it runs on. It provides the two things only a host can do:
 *
 * - `boot(slotCfgPath?)`: boot QEMU on a persistent raw disk. The device's
 *   slot.cfg is installed on LBA 1 first - the same bytes the running device
 *   wrote - and the disk is booted with the QEMU command line unchanged. The
 *   expected banner is DERIVED from that slot.cfg with the boot rule
 *   (bootSlotFrom), and smoke_boot.sh only asserts it: it never rewrites
 *   slot.cfg, so the slot is decided by stage1 reading the disk;
 * - `powerFail(0.5)` + `applyPowerFail(capture)`: the S7 harness cuts the
 *   power at 50 % of the slot B write. The capture carries the post-cut
 *   slot.cfg, which `applyPowerFail` installs as the device state - so the
 *   next boot in the demo sees what the power cut left behind.
 *
 * It is used by test/demo and by scripts/demo.ts; it is not production code.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BootCapture, DemoDeps, PowerFailCapture } from '../../src/demo';
import { createRelayd } from '../../src/relayd';
import { bootSlotFrom, readSlotCfg } from '../../src/slotcfg';
import { FileSlotDevice } from '../../src/slotwriter';
import { qemuArgsFor, repoRoot } from './boot';
import { POWER_FAIL_SLOT_SIZE, payloadSize, powerFailAt, targetBytes } from './powerfail';

/** How many boots this process has done: every boot gets its own serial log. */
let bootSeq = 0;

/** Boot the persistent disk once and return its serial log. */
function bootDisk(dir: string, diskPath: string, slotCfgPath: string, slotImage: string): BootCapture {
  // The device's slot.cfg is what the boot path reads: copy it onto LBA 1.
  execFileSync('bash', [join(repoRoot, 'scripts', 'install_slot_cfg.sh'), diskPath, slotCfgPath], {
    cwd: repoRoot,
    stdio: 'pipe',
  });
  // The expected banner comes from the same slot.cfg, through the boot rule.
  const expected = bootSlotFrom(readFileSync(slotCfgPath, 'utf8'));
  bootSeq += 1;
  const serialPath = join(dir, `serial-${bootSeq}.log`);
  execFileSync('bash', [join(repoRoot, 'scripts', 'smoke_boot.sh'), serialPath, expected], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ROLLBACK_RELAY_DISK: diskPath,
      ROLLBACK_RELAY_REBUILD_DISK: '0',
      BOOT_TIMEOUT: '20',
    },
    stdio: 'pipe',
  });

  // The booted slot's own relayd and its PPS object: the evidence the serial
  // log cannot carry. It is read only - `start()` is never called, so a fresh
  // daemon does not see an interrupted update and rewrite slot.cfg
  // (incomplete_write), which would be a side effect, not the booted state.
  // The object is seeded from what the device persisted, so it shows the
  // update the slot really accepted (ready/PASS) instead of a bare daemon's
  // idle/NONE, which would read as "B was never verified".
  const cfg = readSlotCfg(slotCfgPath).cfg;
  const relayd = createRelayd({ slotCfgPath, slotDevice: new FileSlotDevice(slotImage, POWER_FAIL_SLOT_SIZE), log: () => {} });
  relayd.pps.publish({
    state: cfg.update_state ?? 'idle',
    signature_status: cfg.signature_status ?? 'NONE',
    bytes_written: cfg.bytes_written ?? '0',
  });
  const pps = `pps ${relayd.pps.path}: state=${relayd.pps.read('state')} signature_status=${relayd.pps.read('signature_status')} bytes_written=${relayd.pps.read('bytes_written')} slot_b_ok=${relayd.slotBok}`;

  const serial = `${readFileSync(serialPath, 'utf8').replace(/\r\n/g, '\n').replace(/\n$/, '')}\n${pps}\n`;
  return { serial, qemuArgs: qemuArgsFor(diskPath) };
}

/** Build the demo environment on a fresh persistent disk. */
export function createLiveDemoDeps(workDir: string = mkdtempSync(join(tmpdir(), 'rollback-relay-demo-'))): DemoDeps {
  mkdirSync(workDir, { recursive: true });
  const diskPath = join(workDir, 'boot-disk.img');
  // The same slot.cfg the demo device (src/demo.ts DemoDevice) reads and
  // writes: a power cut has to land on the device state, not on a copy.
  const deviceSlotCfg = join(workDir, 'device', 'slot.cfg');
  const deviceSlotImage = join(workDir, 'device-slot-b.raw');
  // The disk exists once; every boot installs the device's slot.cfg on it and
  // reboots it unchanged. Its initial slot.cfg is never read - the first boot
  // overwrites LBA 1 before QEMU starts.
  execFileSync('bash', [join(repoRoot, 'scripts', 'build_boot_disk.sh'), diskPath, '0'], {
    cwd: repoRoot,
    stdio: 'pipe',
  });

  return {
    root: repoRoot,
    workDir,
    boot: (slotCfgPath) => bootDisk(workDir, diskPath, slotCfgPath, deviceSlotImage),
    powerFail: async (fraction): Promise<PowerFailCapture> => {
      const target = targetBytes(fraction, payloadSize());
      const run = await powerFailAt(target);
      const accepted = run.accepted ?? run.attempts.at(-1);
      if (accepted === undefined) {
        throw new Error(`power-fail harness did not run at ${target} bytes`);
      }
      // The durable state the cut left: the device's slot.cfg after the kill.
      const slotCfgPath = join(accepted.dir, 'slot.cfg');
      return {
        targetBytes: target,
        hitAt: accepted.hitAt,
        serial: accepted.serial,
        relay: { state: accepted.relay.state, slot_b_ok: accepted.relay.slot_b_ok },
        slotCfgPath,
        slotCfgVerified: accepted.slotCfgVerified,
      };
    },
    applyPowerFail: (capture) => {
      // The post-cut slot.cfg becomes the device state - the file DemoDevice
      // reads - so the next demo boot reads exactly what the power cut left
      // behind (slot_b_ok=0, the unfinished update_state).
      mkdirSync(join(workDir, 'device'), { recursive: true });
      copyFileSync(capture.slotCfgPath, deviceSlotCfg);
    },
  };
}
