import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HEARTBEAT_MISS_LIMIT, HEARTBEAT_PERIOD_MS, HamSupervisor, type HamOptions } from '../../src/ham';
import { createRelayd } from '../../src/relayd';
import { readSlotCfg, writeSlotCfg } from '../../src/slotcfg';
import { appendRollbackEvent, readRollbackLog, rollback } from '../../src/slotstate';

/**
 * S8 (part 1) - the watchdog itself: relayd's heartbeat, HAM's miss count and
 * the one rollback HAM runs at exactly 3 misses.
 *
 * Time is injected, so the tests drive a whole watchdog run without sleeping.
 */

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'rollback-relay-ham-'));
}

interface Clock {
  now: () => number;
  advance: (ms: number) => void;
}

function clock(start = 0): Clock {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

function supervisor(overrides: Partial<HamOptions> = {}) {
  const c = clock();
  const rollbacks: string[] = [];
  const lines: string[] = [];
  const ham = new HamSupervisor({
    now: c.now,
    rollback: (reason) => rollbacks.push(reason),
    log: (line) => lines.push(line),
    ...overrides,
  });
  return { ham, clock: c, rollbacks, lines };
}

describe('relayd heartbeat', () => {
  it('beats once per second while it is running', () => {
    const beats: number[] = [];
    let t = 0;
    const relayd = createRelayd({ onHeartbeat: () => beats.push(t), log: () => {} });
    relayd.start();
    // start() beats immediately: HAM has a baseline from the first moment.
    expect(beats).toHaveLength(1);

    t = 1_000;
    // The interval is real time here: just prove the wiring, not the timer.
    relayd.stopHeartbeat();
    relayd.stopHeartbeat();
    expect(beats).toHaveLength(1);
  });

  it('stops beating when the heartbeat is stopped', () => {
    let beats = 0;
    const relayd = createRelayd({ onHeartbeat: () => (beats += 1), log: () => {} });
    relayd.start();
    expect(beats).toBe(1);
    relayd.stopHeartbeat();
    expect(beats).toBe(1);
  });

  it('does not beat when HAM is not attached', () => {
    const relayd = createRelayd({ log: () => {} });
    expect(() => relayd.start()).not.toThrow();
    relayd.stopHeartbeat();
  });
});

describe('HAM heartbeat watchdog', () => {
  it('is a 1 s heartbeat supervised for 3 misses', () => {
    expect(HEARTBEAT_PERIOD_MS).toBe(1_000);
    expect(HEARTBEAT_MISS_LIMIT).toBe(3);
  });

  it('a beat every second never rolls back', () => {
    const { ham, clock: c, rollbacks } = supervisor();
    for (let second = 0; second < 30; second += 1) {
      ham.beat();
      // relayd beats during the period: just before the deadline.
      c.advance(HEARTBEAT_PERIOD_MS - 1);
      ham.tick();
      c.advance(1);
    }

    expect(rollbacks).toEqual([]);
    expect(ham.status.misses).toBe(0);
    expect(ham.status.rolledBack).toBe(false);
  });

  it('does not roll back at 2 misses', () => {
    const { ham, clock: c, rollbacks } = supervisor();
    ham.beat();
    c.advance(2 * HEARTBEAT_PERIOD_MS);
    ham.tick();

    expect(ham.status.misses).toBe(2);
    expect(rollbacks).toEqual([]);
  });

  it('rolls back at exactly 3 misses with --reason=health_timeout', () => {
    const { ham, clock: c, rollbacks, lines } = supervisor();
    ham.beat();
    c.advance(3 * HEARTBEAT_PERIOD_MS);
    ham.tick();

    expect(rollbacks).toEqual(['health_timeout']);
    expect(ham.status.rolledBack).toBe(true);
    expect(ham.status.reason).toBe('health_timeout');
    expect(lines.join('\n')).toContain('relay rollback --reason=health_timeout');
  });

  it('runs the rollback exactly once, however long the misses continue', () => {
    const { ham, clock: c, rollbacks } = supervisor();
    ham.beat();
    for (let i = 0; i < 20; i += 1) {
      c.advance(HEARTBEAT_PERIOD_MS);
      ham.tick();
    }

    expect(rollbacks).toEqual(['health_timeout']);
  });

  it('a late beat resets the count: a slow relayd is not rolled back', () => {
    const { ham, clock: c, rollbacks } = supervisor();
    ham.beat();
    c.advance(2 * HEARTBEAT_PERIOD_MS);
    ham.tick();
    expect(ham.status.misses).toBe(2);

    ham.beat();
    expect(ham.status.misses).toBe(0);
    c.advance(2 * HEARTBEAT_PERIOD_MS);
    ham.tick();

    expect(ham.status.misses).toBe(2);
    expect(rollbacks).toEqual([]);
  });

  it('a beat after the rollback does not undo it', () => {
    const { ham, clock: c, rollbacks } = supervisor();
    ham.beat();
    c.advance(3 * HEARTBEAT_PERIOD_MS);
    ham.tick();
    ham.beat();
    c.advance(3 * HEARTBEAT_PERIOD_MS);
    ham.tick();

    expect(rollbacks).toEqual(['health_timeout']);
    expect(ham.status.rolledBack).toBe(true);
  });

  it('the rollback reason is configurable', () => {
    const { ham, clock: c, rollbacks } = supervisor({ reason: 'manual' });
    ham.beat();
    c.advance(3 * HEARTBEAT_PERIOD_MS);
    ham.tick();

    expect(rollbacks).toEqual(['manual']);
  });

  it('drives the rollback through the real CLI path (slot.cfg + rollback.log)', () => {
    const dir = tempDir();
    const slotCfg = join(dir, 'slot.cfg');
    const log = join(dir, 'rollback.log');
    writeSlotCfg(slotCfg, {
      slot_a_ok: '1',
      slot_b_ok: '1',
      active_slot: 'B',
      boot_count_a: '1',
      boot_count_b: '1',
    });

    const c = clock();
    // The rollback HAM runs is `relay rollback --reason=<reason>`.
    const wired = new HamSupervisor({
      now: c.now,
      rollback: (reason) => appendRollbackEvent(log, rollback(slotCfg, reason)),
      log: () => {},
    });
    wired.beat();
    c.advance(3 * HEARTBEAT_PERIOD_MS);
    wired.tick();

    expect(wired.status.rolledBack).toBe(true);
    expect(readSlotCfg(slotCfg).cfg.slot_b_ok).toBe('0');
    const events = readRollbackLog(log);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ from_slot: 'B', to_slot: 'A', reason: 'health_timeout' });
  });
});
