import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEMO_BEATS,
  DEMO_BUDGET_MS,
  DEMO_LIMITATIONS,
  FALLBACK_DIR,
  findMockDataImports,
  readFallback,
  runDemo,
  writeFallback,
  type BeatOutcome,
  type DemoDeps,
  type DemoRun,
  type PowerFailCapture,
} from '../../src/demo';
import { repoRoot } from '../helpers/boot';
import { createLiveDemoDeps } from '../helpers/demo-env';

/**
 * S10 - demo integration and fallbacks (T12).
 *
 * The 7-step demo runs end to end on the real QEMU boot path, under 90 s,
 * and saves serial, Markdown and JSON artifacts. Every live step has a
 * labeled fallback recording, the real slice imports no mock data, and the
 * single-live-device limitation is documented.
 */

function workDir(prefix = 'rollback-relay-demo-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** A deps stub for the beats that need no QEMU: boot and power fail are refused. */
function noQemuDeps(work: string): DemoDeps {
  return {
    root: repoRoot,
    workDir: work,
    boot: () => {
      throw new Error('this beat must not boot QEMU');
    },
    powerFail: async (): Promise<PowerFailCapture> => {
      throw new Error('this beat must not cut the power');
    },
  };
}

/** Every beat of the 7-step demo, in order, with its expected source. */
function expectAllBeats(run: DemoRun, source: 'live' | 'fallback'): void {
  expect(run.beats.map((beat) => beat.id)).toEqual(DEMO_BEATS.map((beat) => beat.id));
  for (const beat of run.beats) {
    expect(beat.ok, `step ${beat.id} (${beat.source}): ${JSON.stringify(beat.status)}`).toBe(true);
    expect(beat.source).toBe(source);
  }
}

describe('the 7-step demo end to end on QEMU', () => {
  it('plays all seven beats live, under 90 s, and saves serial, Markdown and JSON', { timeout: 300_000 }, async () => {
    const outDir = workDir('rollback-relay-demo-out-');
    const run = await runDemo(createLiveDemoDeps(workDir()), { outDir });

    expectAllBeats(run, 'live');
    expect(run.ok).toBe(true);
    // The budget is wall time of the whole scripted demo.
    expect(run.elapsedMs).toBeLessThan(DEMO_BUDGET_MS);

    // Three artifacts: the serial evidence, the Markdown and the JSON.
    expect(run.artifacts).toBeDefined();
    const { serial, markdown, json } = run.artifacts!;
    expect(existsSync(serial) && existsSync(markdown) && existsSync(json)).toBe(true);

    // serial.log carries the boot evidence of the steps that booted.
    const serialLog = readFileSync(serial, 'utf8');
    expect(serialLog).toContain('Booting slot A');
    expect(serialLog).toContain('Booting slot B');
    expect(serialLog).toContain('relayd: ready');

    // demo.md: every step, its source and the limits.
    const md = readFileSync(markdown, 'utf8');
    expect(md).toContain('7 steps in');
    for (let id = 1; id <= 7; id += 1) {
      expect(md).toContain(`## step ${id} -`);
    }
    expect(md).toContain('| replay |');

    // demo.json: the machine-readable run, with the attestation report inside.
    const doc = JSON.parse(readFileSync(json, 'utf8'));
    expect(doc.ok).toBe(true);
    expect(doc.under_budget).toBe(true);
    expect(doc.beats).toHaveLength(7);
    // The device state carries across beats: the power cut (step 3) took the
    // ack away, so step 4 boots a B that is already unbootable - not a reset
    // device that claims slot_b_ok=1 again.
    const step = (id: number) => doc.beats.find((beat: { id: number }) => beat.id === id);
    expect(step(3).status.slot_b_ok).toBe('0');
    expect(step(4).status.slot_b_ok_before).toBe('0');
    const attest = doc.beats.find((beat: { id: number }) => beat.id === 7);
    expect(attest.report.summary).toEqual({ total: 3, pass: 1, fail: 2, live: 1, replay: 2 });
    expect(attest.report.records.filter((r: { source: string }) => r.source === 'replay')).toHaveLength(2);
  });

  it('keeps the console evidence of a beat that also has a serial log', { timeout: 300_000 }, async () => {
    const run = await runDemo(createLiveDemoDeps(workDir()), { beats: [4, 6] });
    const byId = Object.fromEntries(run.beats.map((beat) => [beat.id, beat]));

    // Both beats boot (serial) and both ran something beside the boot
    // (console). The artifact must carry the two together.
    for (const id of [4, 6]) {
      expect(byId[id].source).toBe('live');
      expect(byId[id].serial).toContain('Booting slot');
      expect(byId[id].serial).toContain('--- console ---');
    }
    // relayd's own rejection line, not just a status field.
    expect(byId[4].serial).toContain('attestation mismatch');
    // HAM's exact miss count and the event it produced.
    expect(byId[6].serial).toContain('ham: missed heartbeat 1/3');
    expect(byId[6].serial).toContain('ham: missed heartbeat 3/3');
    expect(byId[6].serial).toContain('rollback B->A health_timeout');
  });

  it('does the real device work: the good write acks B, the bad manifest clears it, HAM rolls back', { timeout: 300_000 }, async () => {
    const deps = createLiveDemoDeps(workDir());
    const run = await runDemo(deps, { beats: [2, 4, 6] });

    const byId = Object.fromEntries(run.beats.map((beat) => [beat.id, beat]));
    // Step 2: the signed write finished and B is bootable.
    expect(byId[2].status.state).toBe('ready');
    expect(byId[2].status.signature_status).toBe('PASS');
    expect(byId[2].status.slot_b_ok).toBe('1');
    // Step 4: the bad signature is rejected and takes the ack away. This
    // subset skips the power cut, so B is still acked from step 2.
    expect(byId[4].status.attestation).toBe('mismatch');
    expect(byId[4].status.slot_b_ok_before).toBe('1');
    expect(byId[4].status.slot_b_ok_after).toBe('0');
    expect(byId[4].status.next_boot).toBe('A');
    // Step 6: exactly three misses, then the rollback, and the next boot is A.
    expect(byId[6].status.misses).toBe('3');
    expect(byId[6].status.rolled_back).toBe('true');
    expect(byId[6].status.rollback_reason).toBe('health_timeout');
    expect(byId[6].status.next_boot).toBe('A');
    expect(byId[6].status.status_rollback_reason).toBe('health_timeout');
    expect(Number(byId[6].status.status_boot_count_b)).toBeLessThanOrEqual(3);
  });
});

describe('fallback recordings', () => {
  it('has one captured, labeled recording for each of the 7 beats', () => {
    for (const beat of DEMO_BEATS) {
      const recording = readFallback(repoRoot, beat.id);
      expect(recording, `missing fallback for step ${beat.id}`).toBeDefined();
      expect(recording!.beat).toBe(beat.id);
      expect(recording!.title).toBe(beat.title);
      // A recording is never passed off as a live capture.
      expect(recording!.source).toBe('fallback');
      expect(recording!.ok).toBe(true);
      // A recording carries whatever the step produced: a serial log for the
      // boot steps, the Markdown + JSON report for the attestation.
      const evidence = recording!.serial.length > 0 || recording!.markdown !== undefined;
      expect(evidence).toBe(true);
    }
  });

  it('plays the whole demo from the recordings and labels every step', async () => {
    const run = await runDemo(noQemuDeps(workDir()), { mode: 'fallback' });

    expectAllBeats(run, 'fallback');
    for (const beat of run.beats) {
      expect(beat.fallbackReason).toBeDefined();
      expect(beat.status.fallback_file).toMatch(/^demo\/fallbacks\/\d\d\.json$/);
    }
  });

  it('never lets a recording hide a failing live step', { timeout: 300_000 }, async () => {
    // A real live run where one beat cannot hold (beat 1 boots a disk whose
    // slot.cfg selects B, but the beat expects A): that beat is played from
    // its recording, is labeled fallback, and carries the reason - the run
    // is never reported as all-live.
    const deps = createLiveDemoDeps(workDir());
    const broken: DemoDeps = {
      ...deps,
      boot: (slotCfgPath) => {
        const capture = deps.boot(slotCfgPath);
        return { ...capture, serial: capture.serial.replace(/Booting slot A/, 'Booting slot Z') };
      },
    };
    const run = await runDemo(broken, { beats: [1] });

    expect(run.beats[0].source).toBe('fallback');
    expect(run.beats[0].fallbackReason).toContain('live step did not hold');
    expect(run.beats[0].status.fallback_file).toBe('demo/fallbacks/01.json');
  });

  it('captures a recording only from a real, passing live step', async () => {
    const root = workDir('rollback-relay-demo-capture-');
    // A throwaway repo view: the fallback dir is under test, the rest is a copy of what the beat reads.
    mkdirSync(join(root, 'manifests'), { recursive: true });
    for (const name of ['good.json', 'bad-signature.json', 'slot_b.img']) {
      writeFileSync(join(root, 'manifests', name), readFileSync(join(repoRoot, 'manifests', name)));
    }
    const outcome: BeatOutcome = {
      id: 2,
      title: DEMO_BEATS[1].title,
      source: 'live',
      ok: true,
      elapsedMs: 1,
      status: { state: 'ready' },
      serial: 'Booting slot A\n',
    };
    writeFallback(root, outcome);
    const recording = JSON.parse(readFileSync(join(root, FALLBACK_DIR, '02.json'), 'utf8'));
    expect(recording.source).toBe('fallback');
    expect(recording.status.state).toBe('ready');

    // A live step that does not hold is never captured: capture mode fails.
    const failing: DemoDeps = { ...noQemuDeps(workDir()), boot: () => ({ serial: 'nothing useful', qemuArgs: [] }) };
    await expect(runDemo(failing, { mode: 'capture', beats: [1] })).rejects.toThrow(/beat 1 failed while capturing/);
  });

  it('fails loudly when a live step breaks and no recording exists', async () => {
    const root = workDir('rollback-relay-demo-nofallback-');
    const deps: DemoDeps = { ...noQemuDeps(workDir()), root, boot: () => ({ serial: 'nothing useful', qemuArgs: [] }) };
    await expect(runDemo(deps, { beats: [1] })).rejects.toThrow(/no fallback recording/);
  });
});

describe('the real slice imports no mock data', () => {
  it('finds no import of src/lib/mock-data in the real slice (src, bin, scripts)', () => {
    // The tests are not scanned: this file contains mock-data import
    // strings on purpose, to prove the detector works.
    expect(findMockDataImports(repoRoot, ['src', 'bin', 'scripts'])).toEqual([]);
  });

  it('does detect one when a file imports it', () => {
    const root = workDir('rollback-relay-demo-mock-');
    mkdirSync(join(root, 'src', 'lib'), { recursive: true });
    writeFileSync(join(root, 'src', 'lib', 'fake.ts'), "import { devices } from './mock-data';\n");
    expect(findMockDataImports(root)).toHaveLength(1);
    // A mention in a comment or a string is not an import.
    writeFileSync(join(root, 'src', 'lib', 'fake.ts'), "// the demo never reads ./mock-data\nconst name = 'mock-data';\n");
    expect(findMockDataImports(root)).toEqual([]);
  });
});

describe('the single-live-device limitation is documented', () => {
  it('is stated in every demo artifact and in the README', async () => {
    const outDir = workDir('rollback-relay-demo-limits-');
    const run = await runDemo(noQemuDeps(workDir()), { mode: 'fallback', outDir });

    expect(run.limitations).toEqual(DEMO_LIMITATIONS);
    expect(run.limitations.join('\n')).toContain('one live QEMU device');
    const md = readFileSync(run.artifacts!.markdown, 'utf8');
    expect(md).toContain('## Limits');
    expect(md).toContain('one live QEMU device');
    const doc = JSON.parse(readFileSync(run.artifacts!.json, 'utf8'));
    expect(doc.limitations).toContain(DEMO_LIMITATIONS[0]);

    const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
    expect(readme).toContain('one live QEMU device');
    expect(readme).toContain('source: replay');
  });
});
