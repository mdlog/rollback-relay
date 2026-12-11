import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { verifySlotCfg } from '../../src/slotcfg';
import { POWER_FAIL_TARGETS, payloadSize, powerFailAt, targetBytes } from '../helpers/powerfail';

/**
 * S7 - power-fail harness at 0/50/90 % (T8).
 *
 * The host harness kills the device at the three byte-count targets and
 * restarts the VM, keeping the serial and status logs. It retries until each
 * target is actually hit, then asserts: serial 'Booting slot A', relay status
 * incomplete_write, and no manual fsck or reflash.
 */

const SIZE = payloadSize();
const TARGETS = POWER_FAIL_TARGETS.map((fraction) => ({ fraction, bytes: targetBytes(fraction, SIZE) }));

describe('target byte counts', () => {
  it('are 0, half and nine tenths of the write, chunk aligned', () => {
    expect(TARGETS[0].bytes).toBe(0);
    expect(TARGETS[1].bytes).toBe(SIZE / 2);
    // 90 % is strictly inside the write: the last chunk is still missing.
    expect(TARGETS[2].bytes).toBeLessThan(SIZE);
    expect(TARGETS[2].bytes).toBeGreaterThanOrEqual(Math.floor((SIZE * 0.9) / 512) * 512);
  });
});

describe('retry until the target is actually hit', () => {
  it('keeps every attempt and accepts none when the target is never exact', { timeout: 300_000 }, async () => {
    // 1000 is not a chunk multiple: the device only ever publishes multiples
    // of 512, so no attempt can land on it - the harness must retry, not
    // accept the nearest cut.
    const run = await powerFailAt(1000, { maxAttempts: 2 });

    expect(run.accepted).toBeUndefined();
    expect(run.attempts).toHaveLength(2);
    for (const attempt of run.attempts) {
      expect(attempt.hit).toBe(false);
      expect(attempt.hitAt).not.toBe(1000);
    }
    // Retries run a slower device: a wider window for the kill.
    expect(run.attempts[1].delayMs).toBeGreaterThan(run.attempts[0].delayMs);
    // A miss is still a full capture: the restart boots A and reports the
    // interrupted update, never a bootable B.
    for (const attempt of run.attempts) {
      expect(attempt.serial).toContain('Booting slot A');
      expect(attempt.relay.state).toBe('incomplete_write');
      expect(attempt.relay.slot_b_ok).toBe('0');
    }
  });
});

describe.each(TARGETS)('power cut at $fraction of the slot B write', ({ bytes }) => {
  it(`kills at ${bytes} bytes, restarts, and boots A with no repair`, { timeout: 300_000 }, async () => {
    const run = await powerFailAt(bytes);

    // The harness retried until the target was actually hit...
    expect(
      run.accepted,
      `no attempt hit ${bytes} bytes; attempts hit: ${JSON.stringify(run.attempts.map((a) => a.hitAt))} (captures in ${run.workDir})`,
    ).toBeDefined();
    const hit = run.accepted!;
    expect(hit.hitAt).toBe(bytes);
    expect(hit.hit).toBe(true);

    // ...the captures are kept...
    expect(run.attempts.length).toBeGreaterThanOrEqual(1);
    expect(join(run.workDir)).toContain('rollback-relay-powerfail');

    // ...and the restarted VM boots the known-good slot A from slot.cfg.
    expect(hit.serial).toContain('Booting slot A');
    expect(hit.serial).toContain('relayd: ready');

    // The relay status reports the update as incomplete, B not bootable.
    expect(hit.relay.state).toBe('incomplete_write');
    expect(hit.relay.slot_b_ok).toBe('0');

    // No manual step: the cut left B unbootable and slot.cfg still verifies
    // (checksum intact) - the restart needed no fsck and no reflash.
    expect(hit.slotBokAfterCut).toBe('0');
    expect(hit.slotCfgVerified).toBe(true);
    expect(verifySlotCfg(hit.slotCfgText).ok).toBe(true);
    expect(hit.deviceLog.join('\n')).not.toContain('fsck');
  });
});
