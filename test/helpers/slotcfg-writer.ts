/**
 * Child process for the power-loss harness (test/helpers/powerloss.ts).
 *
 * Rewrites slot.cfg in a tight loop with the durable write-then-rename
 * writer. The parent SIGKILLs it at a random point; it is never meant to exit
 * on its own.
 */
import { writeSlotCfg } from '../../src/slotcfg';

const [path, round] = process.argv.slice(2);

for (let i = 0; ; i += 1) {
  writeSlotCfg(path, {
    slot_a_ok: '1',
    slot_b_ok: '1',
    active_slot: 'B',
    boot_count_a: String(round),
    // Well below the boot limit: B is acked in every written state, so a
    // valid file after a kill always selects B (see MAX_SLOT_BOOTS).
    boot_count_b: String(i % 3),
    last_boot_result: 'ok',
  });
}
