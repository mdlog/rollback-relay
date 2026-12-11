/**
 * powerloss_slotcfg.ts - standalone power-loss check for slot.cfg (T4).
 *
 * Runs the same 100-round SIGKILL test as test/slotcfg: a child process
 * rewrites slot.cfg in a loop with the durable write-then-rename writer, the
 * parent kills it at a random point, and the file left on disk must always
 * verify (or be refused, in which case the device boots A).
 *
 * Usage: npx tsx scripts/powerloss_slotcfg.ts   (or via vitest, see README)
 *
 * The automated version lives in test/slotcfg/durability.test.ts; this file
 * exists so the check can be read as one script.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');

execFileSync('npx', ['vitest', 'run', 'test/slotcfg'], {
  cwd: root,
  stdio: 'inherit',
});
