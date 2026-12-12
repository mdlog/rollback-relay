/**
 * demo.ts - play the 7-step demo and write its artifacts.
 *
 *   npx vite-node scripts/demo.ts [--out demo/out] [--mode live|fallback]
 *                                 [--beats 1,2,3] [--capture 1,2,3]
 *
 * live (default) plays every beat on QEMU; a beat that does not hold is
 * replaced by its labeled fallback recording. fallback plays every beat from
 * its recording (a venue with no QEMU). --capture plays the listed beats live
 * and saves their fallback recordings - a recording is only ever a real
 * capture, so a capture run fails loudly instead of falling back.
 *
 * Exit: 0 when every beat passed and the run stayed under 90 s, 1 otherwise.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEMO_BUDGET_MS, runDemo, type DemoMode } from '../src/demo';
import { createLiveDemoDeps } from '../test/helpers/demo-env';
import { repoRoot } from '../test/helpers/boot';

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index >= 0) {
    return args[index + 1];
  }
  const inline = args.find((arg) => arg.startsWith(`--${name}=`));
  return inline?.slice(name.length + 3);
}

function beatList(value: string | undefined): number[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  return value.split(',').map((part) => Number(part.trim()));
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const outDir = join(repoRoot, flag(args, 'out') ?? 'demo/out');
  const capture = beatList(flag(args, 'capture'));
  const mode = (capture !== undefined ? 'capture' : (flag(args, 'mode') ?? 'live')) as DemoMode;
  const beats = capture ?? beatList(flag(args, 'beats'));

  // A fresh work dir per run: the device state (slot.cfg, slot image, keys)
  // must not leak from an earlier run into this one.
  const workDir = mkdtempSync(join(tmpdir(), 'rollback-relay-demo-'));
  const deps = createLiveDemoDeps(workDir);
  const run = await runDemo(deps, { mode, outDir, ...(beats !== undefined ? { beats } : {}) });

  for (const beat of run.beats) {
    console.log(`step ${beat.id} ${beat.ok ? 'PASS' : 'FAIL'} [${beat.source}] ${beat.title} (${beat.elapsedMs} ms)`);
  }
  console.log(
    `${run.beats.length} steps in ${run.elapsedMs} ms (budget ${DEMO_BUDGET_MS} ms), artifacts in ${outDir}`,
  );
  return run.ok && run.underBudget ? 0 : 1;
}

process.exitCode = await main();
