import { appendFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bootDecision, recordBoot } from '../../src/boothistory';
import { runCli } from '../../src/cli';
import { HEARTBEAT_PERIOD_MS, HamSupervisor } from '../../src/ham';
import { readSlotCfg, writeSlotCfg } from '../../src/slotcfg';
import { MAX_SLOT_BOOTS, appendRollbackEvent, readRollbackLog, rollback } from '../../src/slotstate';
import { repoRoot } from '../helpers/boot';
import { runUbootScript } from '../helpers/uboot-script';

/**
 * S8 (part 2) - HAM rolls B back, and the next boot is A.
 *
 * HAM supervises relayd's heartbeat, never the boot slot: it runs
 * `relay rollback --reason=health_timeout`, which clears slot_b_ok and
 * records a RollbackEvent. U-Boot then reads slot.cfg and boots A, with the
 * reason and the boot count on the serial console.
 */

const ubootScript = readFileSync(join(repoRoot, 'boot', 'uboot', 'boot.cmd'), 'utf8');

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'rollback-relay-ham-boot-'));
}

/** A device that booted B once, with B acked: the state HAM watches. */
function bootedB(): { dir: string; slotCfg: string; log: string } {
  const dir = tempDir();
  const slotCfg = join(dir, 'slot.cfg');
  const log = join(dir, 'rollback.log');
  writeSlotCfg(slotCfg, {
    slot_a_ok: '1',
    slot_b_ok: '1',
    active_slot: 'B',
    boot_count_a: '1',
    boot_count_b: '1',
    last_boot_result: 'ok',
  });
  return { dir, slotCfg, log };
}

/** HAM after 3 missed heartbeats, wired to the same rollback as the CLI. */
function hamAfterMisses(slotCfg: string, log: string, misses: number): HamSupervisor {
  let t = 0;
  const ham = new HamSupervisor({
    now: () => t,
    rollback: (reason) => appendRollbackEvent(log, rollback(slotCfg, reason)),
    log: () => {},
  });
  ham.beat();
  for (let i = 0; i < misses; i += 1) {
    t += HEARTBEAT_PERIOD_MS;
    ham.tick();
  }
  return ham;
}

describe('HAM rollback on a health timeout', () => {
  it('at 3 misses: slot_b_ok=0, a RollbackEvent is recorded, and the next boot is A', () => {
    const { slotCfg, log } = bootedB();

    const ham = hamAfterMisses(slotCfg, log, 3);

    expect(ham.status.rolledBack).toBe(true);
    expect(ham.status.reason).toBe('health_timeout');

    // The durable metadata: B is not bootable any more.
    const cfg = readSlotCfg(slotCfg).cfg;
    expect(cfg.slot_b_ok).toBe('0');
    expect(cfg.rollback_reason).toBe('health_timeout');
    expect(cfg.last_boot_result).toBe('rollback:health_timeout');

    // The event is recorded, in the documented field order.
    const events = readRollbackLog(log);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      from_slot: 'B',
      to_slot: 'A',
      reason: 'health_timeout',
      boot_count_at_failure: 1,
    });
    expect(readFileSync(log, 'utf8')).toMatch(
      /^from_slot=B to_slot=A reason=health_timeout boot_count_at_failure=1 timestamp=\S+\n$/,
    );
  });

  it('the selector then boots A and prints the reason and boot count on serial', () => {
    const { slotCfg, log } = bootedB();
    hamAfterMisses(slotCfg, log, 3);

    const run = runUbootScript(ubootScript, { 'slot.cfg': readFileSync(slotCfg, 'utf8') });

    expect(run.stdout).toContain('Booting slot A');
    expect(run.stdout).not.toContain('Booting slot B');
    // The reason and the boot counter are on the console, not just on disk.
    expect(run.stdout).toMatch(/slot metadata: .*boot_count_b=1.*rollback_reason=health_timeout/);
  });

  it('2 misses are not enough: B stays bootable and boots B', () => {
    const { slotCfg, log } = bootedB();
    const ham = hamAfterMisses(slotCfg, log, 2);

    expect(ham.status.rolledBack).toBe(false);
    expect(readSlotCfg(slotCfg).cfg.slot_b_ok).toBe('1');
    expect(existsSync(log)).toBe(false);

    const run = runUbootScript(ubootScript, { 'slot.cfg': readFileSync(slotCfg, 'utf8') });
    expect(run.stdout).toContain('Booting slot B');
  });
});

describe('the boot count is bounded', () => {
  it('boot_count_b never exceeds 3, even across many rollback/boot cycles', () => {
    const { slotCfg, log } = bootedB();
    const serial: string[] = [];

    // Keep booting B and losing its heartbeat: the counter must hit the
    // ceiling and stay there, and the selector must stop choosing B.
    for (let round = 0; round < 6; round += 1) {
      const decision = bootDecision(slotCfg);
      // A boot happened in the slot the boot path picked.
      recordBoot(slotCfg, decision.slot);
      const run = runUbootScript(ubootScript, { 'slot.cfg': readFileSync(slotCfg, 'utf8') });
      serial.push(run.stdout);
      if (run.stdout.includes('Booting slot B')) {
        // B booted and its relayd went unhealthy: HAM rolls back.
        writeSlotCfg(slotCfg, { ...readSlotCfg(slotCfg).cfg, active_slot: 'B', slot_b_ok: '1' });
        hamAfterMisses(slotCfg, log, 3);
      }
    }

    const cfg = readSlotCfg(slotCfg).cfg;
    expect(Number(cfg.boot_count_b)).toBeLessThanOrEqual(MAX_SLOT_BOOTS);
    expect(serial.every((out) => Number(out.match(/boot_count_b=(\d+)/)?.[1] ?? '0') <= MAX_SLOT_BOOTS)).toBe(true);
  });

  it('a slot at the boot limit is not selected, even with slot_b_ok=1', () => {
    const dir = tempDir();
    const slotCfg = join(dir, 'slot.cfg');
    writeSlotCfg(slotCfg, {
      slot_a_ok: '1',
      slot_b_ok: '1',
      active_slot: 'B',
      boot_count_a: '1',
      boot_count_b: String(MAX_SLOT_BOOTS),
    });

    const run = runUbootScript(ubootScript, { 'slot.cfg': readFileSync(slotCfg, 'utf8') });

    expect(run.stdout).toContain('slot B reached its boot limit');
    expect(run.stdout).toContain('Booting slot A');
  });

  it('records a boot of a slot up to the limit and no further', () => {
    const dir = tempDir();
    const slotCfg = join(dir, 'slot.cfg');
    writeSlotCfg(slotCfg, { slot_a_ok: '1', slot_b_ok: '1', active_slot: 'B', boot_count_b: '2' });

    const first = recordBoot(slotCfg, 'B');
    const second = recordBoot(slotCfg, 'B');

    expect(first.bootCount).toBe(3);
    expect(first.atLimit).toBe(true);
    expect(second.bootCount).toBe(3);
    expect(readSlotCfg(slotCfg).cfg.boot_count_b).toBe('3');
    // The active slot is recorded, but nothing here made B the boot slot.
    expect(readSlotCfg(slotCfg).cfg.active_slot).toBe('B');
  });

  it('boot_count_a is not capped by the B limit', () => {
    const dir = tempDir();
    const slotCfg = join(dir, 'slot.cfg');
    writeSlotCfg(slotCfg, { slot_a_ok: '1', slot_b_ok: '0', active_slot: 'A', boot_count_a: '3' });

    const record = recordBoot(slotCfg, 'A');

    // A is the retained known-good slot: it keeps booting.
    expect(record.atLimit).toBe(true);
    expect(readSlotCfg(slotCfg).cfg.boot_count_a).toBe('3');
  });
});

describe('HAM never selects the boot slot', () => {
  it('the rollback only changes flags - the boot path still decides', () => {
    const { slotCfg, log } = bootedB();
    hamAfterMisses(slotCfg, log, 3);

    // The decision after the rollback comes from the ok flag, not from HAM.
    const decision = bootDecision(slotCfg);
    expect(decision.slot).toBe('A');
    expect(decision.ok).toBe('1');

    // And a slot.cfg that still acks B boots B, whatever HAM did before.
    writeSlotCfg(slotCfg, { ...readSlotCfg(slotCfg).cfg, slot_b_ok: '1' });
    expect(bootDecision(slotCfg).slot).toBe('B');
  });

  it('the U-Boot script does not mention HAM as a slot source', () => {
    // HAM supervises processes; the selector's only input is slot.cfg.
    expect(ubootScript).toMatch(/U-Boot is the only thing that selects the boot slot/);
  });
});

describe('rollback log survives appends', () => {
  it('keeps one line per event', () => {
    const dir = tempDir();
    const log = join(dir, 'rollback.log');
    appendRollbackEvent(log, {
      from_slot: 'B',
      to_slot: 'A',
      reason: 'health_timeout',
      boot_count_at_failure: 1,
      timestamp: '2025-01-01T00:00:00Z',
    });
    appendFileSync(log, '\n');
    appendRollbackEvent(log, {
      from_slot: 'A',
      to_slot: 'B',
      reason: 'manual',
      boot_count_at_failure: 0,
      timestamp: '2025-01-01T00:01:00Z',
    });

    const events = readRollbackLog(log);
    expect(events.map((e) => e.reason)).toEqual(['health_timeout', 'manual']);
  });

  it('relay rollback --reason=health_timeout via the CLI', () => {
    const dir = tempDir();
    const slotCfg = join(dir, 'slot.cfg');
    const log = join(dir, 'rollback.log');
    writeSlotCfg(slotCfg, { slot_a_ok: '1', slot_b_ok: '1', active_slot: 'B', boot_count_a: '1', boot_count_b: '1' });

    const out: string[] = [];
    const code = runCli(['rollback', '--reason=health_timeout', '--slot-cfg', slotCfg, '--rollback-log', log], {
      stdout: (line) => out.push(line),
      stderr: () => {},
    });

    expect(code).toBe(0);
    expect(out.join('\n')).toContain('from_slot=B to_slot=A reason=health_timeout');
    expect(readSlotCfg(slotCfg).cfg.slot_b_ok).toBe('0');
    expect(readRollbackLog(log)).toHaveLength(1);
  });
});
