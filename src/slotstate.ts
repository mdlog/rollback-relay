/**
 * slotstate - the A/B metadata transitions written on top of slot.cfg.
 *
 * slot.cfg is a flat key=value store (src/slotcfg.ts). This module owns the
 * meaning of the keys the boot path, relayd, HAM and the relay CLI share:
 *
 *   active_slot        slot the device is running / booted from
 *   boot_count_a/b     how many times each slot has been booted
 *   last_boot_result   ok | rollback:<reason> | ... - what the last boot was
 *   rollback_reason    why the device last rolled back (health_timeout, ...)
 *
 * Every function here is a small read-modify-write through writeSlotCfg, so
 * each one is a single durable rename - a power cut leaves the old or the
 * new metadata, never half of each.
 *
 * HAM is NOT a boot-slot selector: nothing here makes a slot the boot slot.
 * It only clears a slot's `ok` flag (or increments a boot counter), and the
 * boot path (boot/uboot/boot.cmd, boot/stage1.S) decides from those flags.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { readSlotCfg, writeSlotCfg, type SlotCfg, type SlotId } from './slotcfg';

/**
 * How many times a slot may be booted before it is given up on. The PRD's
 * success metric is "B boot counter never exceeds 3": the third boot of a
 * still-unhealthy slot is the last one.
 */
export const MAX_SLOT_BOOTS = 3;

/** Slot ids in the lowercase form used for slot.cfg keys. */
export function slotKey(slot: SlotId): string {
  return slot.toLowerCase();
}

/** The slot the device booted from. A missing/unreadable slot.cfg is slot A. */
export function activeSlot(cfg: SlotCfg): SlotId {
  return cfg.active_slot === 'B' ? 'B' : 'A';
}

/** Boot count of a slot as stored (0 when absent or not a number). */
export function bootCount(cfg: SlotCfg, slot: SlotId): number {
  const value = Number(cfg[`boot_count_${slotKey(slot)}`] ?? '0');
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

/** The `ok` flag of a slot. */
export function slotOk(cfg: SlotCfg, slot: SlotId): '0' | '1' {
  return cfg[`slot_${slotKey(slot)}_ok`] === '1' ? '1' : '0';
}

/**
 * A boot of `slot` just happened: the boot path increments its counter and
 * records which slot is active. Returns the new boot count.
 *
 * The counter is what bounds the rollback loop: a slot is only tried
 * MAX_SLOT_BOOTS times before it is given up on.
 */
export function recordBoot(path: string, slot: SlotId): number {
  const { cfg } = readSlotCfg(path);
  const count = bootCount(cfg, slot) + 1;
  writeSlotCfg(path, {
    ...cfg,
    active_slot: slot,
    [`boot_count_${slotKey(slot)}`]: String(count),
  });
  return count;
}

/**
 * A slot booted but is not healthy. Its boot count is at or past
 * MAX_SLOT_BOOTS, so it is marked unbootable: the next boot has to take the
 * other slot. This is a flag change, not a boot-slot choice.
 */
export function exhaustSlot(path: string, slot: SlotId): SlotCfg {
  const { cfg } = readSlotCfg(path);
  const next = {
    ...cfg,
    [`slot_${slotKey(slot)}_ok`]: '0',
    last_boot_result: 'exhausted',
  };
  writeSlotCfg(path, next);
  return next;
}

export interface RollbackEvent {
  from_slot: SlotId;
  to_slot: SlotId;
  reason: string;
  boot_count_at_failure: number;
  timestamp: string;
}

/** Reasons `relay rollback` accepts without further detail. */
export const ROLLBACK_REASONS = ['health_timeout', 'manual', 'boot_failure'] as const;

/**
 * Roll back from the active slot to the other one:
 *
 * - the failed slot's `ok` flag is cleared, so the boot path stops picking it;
 * - the other slot is marked ok (it is the known-good slot) and becomes the
 *   active slot;
 * - rollback_reason / last_boot_result record why, for serial and `relay status`.
 *
 * A rollback never hands the boot path a slot that is not acked: if the other
 * slot is not ok (and it is not the base slot A), the flags are left alone and
 * only the event is recorded. The device then stays on the slot it is on
 * instead of being pointed at an unproven image.
 *
 * The event field order is the one ARCHITECTURE.md documents for rollback.log.
 */
export function rollback(path: string, reason: string, now: () => Date = () => new Date()): RollbackEvent {
  const { cfg } = readSlotCfg(path);
  const from = activeSlot(cfg);
  const target: SlotId = from === 'A' ? 'B' : 'A';
  // A is the retained known-good base slot; B is only a target when acked.
  const switchTo = target === 'A' || slotOk(cfg, target) === '1';
  const event: RollbackEvent = {
    from_slot: from,
    to_slot: switchTo ? target : from,
    reason,
    boot_count_at_failure: bootCount(cfg, from),
    timestamp: now().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
  const next: Record<string, string> = {
    ...cfg,
    rollback_reason: reason,
    last_boot_result: `rollback:${reason}`,
  };
  if (switchTo) {
    next[`slot_${slotKey(from)}_ok`] = '0';
    next[`slot_${slotKey(target)}_ok`] = '1';
    next.active_slot = target;
  }
  writeSlotCfg(path, next);
  return event;
}

/** One `rollback.log` line for an event: key=value, in the documented order. */
export function formatRollbackEvent(event: RollbackEvent): string {
  return [
    `from_slot=${event.from_slot}`,
    `to_slot=${event.to_slot}`,
    `reason=${event.reason}`,
    `boot_count_at_failure=${event.boot_count_at_failure}`,
    `timestamp=${event.timestamp}`,
  ].join(' ');
}

/** Append an event to rollback.log (one line per event, never rewritten). */
export function appendRollbackEvent(logPath: string, event: RollbackEvent, fs = rollbackLogFs): void {
  fs.append(logPath, `${formatRollbackEvent(event)}\n`);
}

/** Minimal file sink, injectable so tests can keep the log in memory. */
export interface RollbackLogSink {
  append: (path: string, line: string) => void;
  read: (path: string) => string;
}

const rollbackLogFs: RollbackLogSink = {
  append: (path, line) => appendFileSync(path, line),
  read: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : ''),
};

/** Parse rollback.log back into events (blank and unparsable lines are skipped). */
export function readRollbackLog(logPath: string, fs = rollbackLogFs): RollbackEvent[] {
  let text: string;
  try {
    text = fs.read(logPath);
  } catch {
    return [];
  }
  const events: RollbackEvent[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    const fields = Object.fromEntries(
      line
        .split(' ')
        .map((token) => token.split('='))
        .filter((pair) => pair.length >= 2)
        .map(([key, ...rest]) => [key, rest.join('=')]),
    );
    const from = fields.from_slot;
    const to = fields.to_slot;
    if ((from !== 'A' && from !== 'B') || (to !== 'A' && to !== 'B') || !fields.reason) {
      continue;
    }
    events.push({
      from_slot: from,
      to_slot: to,
      reason: fields.reason,
      boot_count_at_failure: Number(fields.boot_count_at_failure ?? '0'),
      timestamp: fields.timestamp ?? '',
    });
  }
  return events;
}

/** The last rollback reason recorded in slot.cfg, if any. */
export function lastRollbackReason(cfg: SlotCfg): string | undefined {
  const reason = cfg.rollback_reason;
  return reason === undefined || reason === '' ? undefined : reason;
}
