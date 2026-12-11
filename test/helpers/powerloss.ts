/**
 * Power-loss harness: a slot.cfg writer runs in a child process, and the
 * parent SIGKILLs it at a random moment - the closest local stand-in for the
 * power being cut in the middle of a write. The child dies without any
 * cleanup (no unlink, no rename, no flush of user-space buffers), so whatever
 * is on disk afterwards is exactly what a device would find on restart.
 */
import { fork } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';

/** Bundle the writer to plain JS in a temp dir, once per test process. */
let writerPath: string | undefined;
function writerModule(): string {
  if (writerPath === undefined) {
    const out = join(mkdtempSync(join(tmpdir(), 'rollback-relay-writer-')), 'slotcfg-writer.mjs');
    buildSync({
      entryPoints: [new URL('./slotcfg-writer.ts', import.meta.url).pathname],
      outfile: out,
      bundle: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'silent',
    });
    writerPath = out;
  }
  return writerPath;
}

export interface KillResult {
  /** True when the child was SIGKILLed (it never exited on its own). */
  killed: boolean;
  signal: string | null;
  /** Delay between fork and SIGKILL, in milliseconds. */
  delayMs: number;
}

/**
 * Start the writer and SIGKILL it after `delayMs`. The caller checks the
 * on-disk state afterwards; this function never repairs anything.
 *
 * The writer (slotcfg-writer.ts) is bundled to plain JS with esbuild first:
 * a child node process cannot run TypeScript, and it must do the real writes.
 */
export async function writeThenKill(path: string, round: number, delayMs: number): Promise<KillResult> {
  const child = fork(writerModule(), [path, String(round)], { stdio: 'ignore' });

  const exit = new Promise<[number | null, string | null]>((resolve) => {
    child.on('exit', (code, signal) => resolve([code, signal]));
  });

  await new Promise((resolve) => setTimeout(resolve, delayMs));
  child.kill('SIGKILL');
  const [code, signal] = await exit;

  // A normal exit means the writer crashed, which would make the power-loss
  // assertion meaningless - the caller fails the round on it.
  return { killed: code === null && signal === 'SIGKILL', signal, delayMs };
}

/** Raw slot.cfg bytes as a device would read them on restart, or null when absent. */
export function readRaw(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}
