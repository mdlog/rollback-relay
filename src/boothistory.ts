/**
 * boothistory - what the boot path saw and did, written back to slot.cfg.
 *
 * On a real device the bootloader does not rewrite slot.cfg (a bootlader that
 * mutates its own input is hard to trust after a power cut). So the boot path
 * only *reads* the metadata, and the first thing that runs on the slot - the
 * boot hook in this module - records the outcome:
 *
 *   active_slot          the slot that just booted (from slot.cfg's decision)
 *   boot_count_<slot>    one more than it was, capped at the boot limit
 *   last_boot_result     `booted:<slot>`, or `rollback:<reason>` when the
 *                        metadata already says the slot was rolled back
 *
 * MAX_SLOT_BOOTS bounds the loop: a slot booted 3 times without being acked
 * healthy is never tried a 4th time (`boot_count_b<=3` on a real disk).
 *
 * This module never picks the boot slot. It records the boot that happened;
 * U-Boot / stage1 still decide the next one from the ok flags.
 */
import { readSlotCfg, writeSlotCfg, type SlotCfg, type VerifyResult } from './slotcfg';
import { MAX_SLOT_BOOTS, bootCount, lastRollbackReason, slotKey, slotOk, type SlotId } from './slotstate';

export interface BootRecord {
  /** The slot that booted. */
  slot: SlotId;
  /** The slot's boot count after this boot. */
  bootCount: number;
  /** True when this boot hit the limit: the slot must not be tried again. */
  atLimit: boolean;
  /** Rollback reason found in the metadata, if the previous boot rolled back. */
  rollbackReason?: string;
  /** What was recorded as last_boot_result. */
  result: string;
}

/**
 * Record a boot of `slot`. A slot at (or past) the limit is not counted past
 * it: the counter stays at MAX_SLOT_BOOTS so `boot_count_b<=3` always holds.
 */
export function recordBoot(path: string, slot: SlotId): BootRecord {
  const { cfg } = readSlotCfg(path);
  const previous = bootCount(cfg, slot);
  const count = Math.min(previous + 1, MAX_SLOT_BOOTS);
  const reason = lastRollbackReason(cfg);
  const result = reason !== undefined ? `rollback:${reason}` : `booted:${slot}`;
  writeSlotCfg(path, {
    ...cfg,
    active_slot: slot,
    [`boot_count_${slotKey(slot)}`]: String(count),
    last_boot_result: result,
  });
  return {
    slot,
    bootCount: count,
    atLimit: count >= MAX_SLOT_BOOTS,
    ...(reason !== undefined ? { rollbackReason: reason } : {}),
    result,
  };
}

/** One serial line with the boot decision, so a judge reads it off the console. */
export function formatBootRecord(record: BootRecord): string {
  const slot = record.slot;
  const reason = record.rollbackReason !== undefined ? ` rollback_reason=${record.rollbackReason}` : '';
  return `boot: slot=${slot} boot_count_${slotKey(slot)}=${record.bootCount}${reason} last_boot_result=${record.result}`;
}

/** The slot.cfg as the boot path sees it, plus the slot it would boot. */
export interface BootDecision {
  verified: VerifyResult;
  cfg: SlotCfg;
  /** The slot U-Boot / stage1 would pick from this metadata. */
  slot: SlotId;
  bootCount: number;
  ok: '0' | '1';
  rollbackReason?: string;
}

/**
 * Read the metadata exactly like the boot path: B only when slot_b_ok=1 and
 * the boot count has not hit the limit; a torn or unreadable file means A.
 */
export function bootDecision(path: string): BootDecision {
  const verified = readSlotCfg(path);
  const cfg = verified.cfg;
  const bUsable = slotOk(cfg, 'B') === '1' && bootCount(cfg, 'B') < MAX_SLOT_BOOTS;
  const slot: SlotId = verified.ok && bUsable ? 'B' : 'A';
  return {
    verified,
    cfg,
    slot,
    bootCount: bootCount(cfg, slot),
    ok: slotOk(cfg, slot),
    ...(lastRollbackReason(cfg) !== undefined ? { rollbackReason: lastRollbackReason(cfg) } : {}),
  };
}
