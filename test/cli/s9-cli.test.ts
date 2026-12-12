import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeSlotCfg } from '../../src/slotcfg';
import { appendRollbackEvent, rollback } from '../../src/slotstate';
import { repoRoot } from '../helpers/boot';

/**
 * S9 through the real CLI: `relay status`, `relay rollback` and
 * `relay attest --fleet` run as a user runs them (bin/relay via vite-node),
 * and their exit codes are the contract: 0 all PASS, 1 any FAIL, 2 usage.
 */

const bin = join(repoRoot, 'bin', 'relay');

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

function relay(args: string[]): CliResult {
  // The entry point as a user runs it: ./bin/relay is a shim that runs the
  // TypeScript sources through vite-node (plain node cannot import .ts here).
  const result = spawnSync('bash', [bin, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

const fixture = (name: string) => join(repoRoot, 'test', 'fixtures', 'attestations', name);
const hash = 'sha256:' + 'd4'.repeat(32);

/** A throwaway slot.cfg, so no test touches a real one. */
function slotCfgFile(fields: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-s9-'));
  const path = join(dir, 'slot.cfg');
  writeSlotCfg(path, { slot_a_ok: '1', slot_b_ok: '0', active_slot: 'A', ...fields });
  return path;
}

/** Lines of `key=value` output as an object (`boot_count_a=0 boot_count_b=1` too). */
function kv(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of stdout.split('\n')) {
    for (const token of line.split(' ')) {
      const eq = token.indexOf('=');
      if (eq > 0) {
        out[token.slice(0, eq)] = token.slice(eq + 1);
      }
    }
  }
  return out;
}

describe('the entry point', () => {
  it('runs under plain node: ./bin/relay is a shim, not a .ts import', () => {
    // Node cannot import .ts on every version this repo supports, so the
    // shebang is bash and the TypeScript is run through vite-node.
    const binText = readFileSync(bin, 'utf8');
    expect(binText.startsWith('#!/usr/bin/env bash')).toBe(true);
    expect(binText).toContain('vite-node');

    const result = relay(['status', '--slot-cfg', slotCfgFile({})]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('active_slot=A');
  });
});

describe('relay status', () => {
  it('names the active slot, manifest hash, signature, boot count and rollback reason', () => {
    const slotCfg = slotCfgFile({
      active_slot: 'B',
      slot_b_ok: '1',
      boot_count_b: '2',
      manifest_hash: hash,
      signature_status: 'PASS',
      update_state: 'ready',
      rollback_reason: 'health_timeout',
    });

    const result = relay(['status', '--slot-cfg', slotCfg]);
    const fields = kv(result.stdout);

    expect(result.status).toBe(0);
    expect(fields.active_slot).toBe('B');
    expect(fields.manifest_hash).toBe(hash);
    expect(fields.signature_status).toBe('PASS');
    expect(fields.boot_count_b).toBe('2');
    expect(fields.last_rollback_reason).toBe('health_timeout');
    expect(result.stdout).toContain('boot_info: slot=B rollback_reason=health_timeout');
  });

  it('says none for the update fields of a fresh slot.cfg', () => {
    const fields = kv(relay(['status', '--slot-cfg', slotCfgFile({})]).stdout);
    expect(fields.active_slot).toBe('A');
    expect(fields.manifest_hash).toBe('none');
    expect(fields.signature_status).toBe('NONE');
    expect(fields.update_state).toBe('none');
    expect(fields.last_rollback_reason).toBe('none');
  });

  it.each(['writing', 'verifying'])(
    'reports a non-final update_state=%s as incomplete_write after a power cut',
    (state) => {
      // A power cut leaves the state relayd was in: the update did not finish.
      const fields = kv(relay(['status', '--slot-cfg', slotCfgFile({ update_state: state, slot_b_ok: '0', bytes_written: '1536' })]).stdout);
      expect(fields.update_state).toBe('incomplete_write');
      // The progress of the cut is still reported, not hidden.
      expect(fields.bytes_written).toBe('1536');
    },
  );

  it.each(['ready', 'rejected', 'incomplete_write'])('keeps the final update_state=%s', (state) => {
    const fields = kv(relay(['status', '--slot-cfg', slotCfgFile({ update_state: state })]).stdout);
    expect(fields.update_state).toBe(state);
  });

  it('boot_info names the slot the boot path would pick, not the active_slot field', () => {
    // The device may still say active_slot=B while B is no longer bootable
    // (a rollback or a power cut cleared its ack): the next boot is A.
    const out = relay(['status', '--slot-cfg', slotCfgFile({ active_slot: 'B', slot_b_ok: '0' })]).stdout;
    expect(kv(out).active_slot).toBe('B');
    expect(out).toContain('boot_info: slot=A');
    // With B acked, the same metadata boots B.
    expect(relay(['status', '--slot-cfg', slotCfgFile({ active_slot: 'B', slot_b_ok: '1' })]).stdout).toContain(
      'boot_info: slot=B',
    );
  });

  it('reports the safe default (slot A) for an unreadable slot.cfg, on stderr', () => {
    const missing = join(mkdtempSync(join(tmpdir(), 'rollback-relay-s9-')), 'missing.cfg');
    const result = relay(['status', '--slot-cfg', missing]);
    expect(result.status).toBe(0);
    expect(kv(result.stdout).active_slot).toBe('A');
    expect(result.stderr).toContain('relay status:');
  });
});

describe('relay rollback', () => {
  it('clears the failed slot and appends the event to rollback.log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-s9-'));
    const slotCfg = join(dir, 'slot.cfg');
    const log = join(dir, 'rollback.log');
    writeSlotCfg(slotCfg, { slot_a_ok: '1', slot_b_ok: '1', active_slot: 'B', boot_count_b: '3' });

    const result = relay(['rollback', '--reason=health_timeout', '--slot-cfg', slotCfg, '--rollback-log', log]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('from_slot=B to_slot=A reason=health_timeout');
    expect(result.stdout).toContain('next_boot=A');
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('reason=health_timeout');
    expect(lines[0]).toContain('boot_count_at_failure=3');

    // The next boot reads the flag change: slot B is no longer bootable.
    expect(kv(relay(['status', '--slot-cfg', slotCfg]).stdout).active_slot).toBe('A');
  });
});

describe('relay push after a rollback', () => {
  it('a newly acked update gets a fresh boot budget, so it is booted again', () => {
    // Slot B already used its 3 boots on an earlier image that was rolled back.
    const slotCfg = slotCfgFile({ boot_count_b: '3', rollback_reason: 'health_timeout' });
    const push = relay(['push', '--slot', 'B', '--manifest', 'manifests/good.json', '--payload', 'manifests/slot_b.img', '--slot-cfg', slotCfg]);
    expect(push.status, push.stderr).toBe(0);
    const status = kv(relay(['status', '--slot-cfg', slotCfg]).stdout);
    expect(status.slot_b_ok).toBe('1');
    expect(status.boot_count_b).toBe('0');
    expect(status.slot).toBe('B');
  });
});

describe('relay ham', () => {
  function bootedB(): { slotCfg: string; log: string } {
    const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-s9-'));
    const slotCfg = join(dir, 'slot.cfg');
    writeSlotCfg(slotCfg, { slot_a_ok: '1', slot_b_ok: '1', active_slot: 'B', boot_count_b: '1' });
    return { slotCfg, log: join(dir, 'rollback.log') };
  }

  it('rolls back to A at exactly 3 missed heartbeats', () => {
    const { slotCfg, log } = bootedB();

    const result = relay(['ham', '--misses', '3', '--slot-cfg', slotCfg, '--rollback-log', log]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('ham: missed heartbeat 3/3');
    expect(result.stdout).toContain('from_slot=B to_slot=A reason=health_timeout');
    expect(result.stdout).toContain('ham: misses=3 rolled_back=true');
    expect(readFileSync(log, 'utf8')).toContain('reason=health_timeout');
    expect(kv(relay(['status', '--slot-cfg', slotCfg]).stdout).active_slot).toBe('A');
  });

  it('does not roll back at 2 missed heartbeats', () => {
    const { slotCfg, log } = bootedB();

    const result = relay(['ham', '--misses', '2', '--slot-cfg', slotCfg, '--rollback-log', log]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('ham: misses=2 rolled_back=false');
    expect(kv(relay(['status', '--slot-cfg', slotCfg]).stdout).active_slot).toBe('B');
  });
});

describe('relay attest --fleet', () => {
  it('exits 0 for the all-PASS fleet and names every device', () => {
    const result = relay(['attest', '--fleet', fixture('all-pass')]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('2 records: 2 PASS, 0 FAIL -> exit 0');
    expect(result.stdout).toContain('qnx-dev-01');
    expect(result.stdout).toContain('qnx-dev-04');
    expect(result.stdout).toContain('=== PASS ===');
    // The command echo names the directory the report was really read from.
    expect(result.stdout).toContain(`$ relay attest --fleet ${fixture('all-pass')}`);
  });

  it('exits 1 for the bad-signature replay and labels it source: replay', () => {
    const result = relay(['attest', '--fleet', fixture('bad-signature')]);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('attestation mismatch');
    expect(result.stdout).toContain('| replay |');
    expect(result.stdout).toContain('1 of 1 records are replays');
  });

  it('exits 1 for the incomplete-write replay and names the failure', () => {
    const result = relay(['attest', '--fleet', fixture('incomplete-write')]);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('incomplete_write');
    expect(result.stdout).toContain('| B->A (health_timeout) |');
    expect(result.stdout).toContain('3');
  });

  it('prints the JSON report with --json', () => {
    const result = relay(['attest', '--fleet', fixture('bad-signature'), '--json']);

    expect(result.status).toBe(1);
    const json = JSON.parse(result.stdout);
    expect(json.exit_code).toBe(1);
    expect(json.verdict).toBe('FAIL');
    expect(json.summary).toEqual({ total: 1, pass: 0, fail: 1, live: 0, replay: 1 });
    const record = json.records[0];
    expect(record.device_id).toBe('qnx-dev-02');
    expect(record.active_slot).toBe('A');
    expect(record.candidate_slot).toBe('B');
    expect(record.signature_status).toBe('FAIL');
    expect(record.source).toBe('replay');
    expect(record.last_rollback.reason).toBe('signature_mismatch');
    expect(json.rollback_log[0].reason).toBe('signature_mismatch');
  });

  it('merges rollback.log into both outputs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-s9-'));
    cpSync(fixture('all-pass'), dir, { recursive: true });
    const slotCfg = slotCfgFile({ active_slot: 'B', slot_b_ok: '1' });
    const event = rollback(slotCfg, 'boot_failure');
    const log = join(dir, 'rollback.log');
    appendRollbackEvent(log, event);

    const md = relay(['attest', '--fleet', dir]);
    expect(md.stdout).toContain('| B -> A | boot_failure |');
    const json = JSON.parse(relay(['attest', '--fleet', dir, '--json']).stdout);
    expect(json.rollback_log.map((e: { reason: string }) => e.reason)).toContain('boot_failure');
  });

  it('exits 1 with a warning when the fleet directory has no records', () => {
    const empty = mkdtempSync(join(tmpdir(), 'rollback-relay-s9-'));
    const result = relay(['attest', '--fleet', empty]);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('=== FAIL ===');
    expect(result.stderr).toContain('no attestation records found');
  });

  it('warns about and skips a malformed record instead of guessing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-s9-'));
    cpSync(fixture('all-pass'), dir, { recursive: true });
    writeFileSync(join(dir, 'broken.json'), '{"device_id": "qnx-dev-99", "active_slot": "C"}');

    const result = relay(['attest', '--fleet', dir]);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('broken.json');
    expect(result.stdout).toContain('2 records: 2 PASS');
    expect(result.stdout).not.toContain('qnx-dev-99');
  });

  it('exits 2 without --fleet', () => {
    const result = relay(['attest']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('missing --fleet');
  });
});

describe('attestation performance', () => {
  /**
   * Benchmark for the report path: 20 runs of the whole CLI over the fixture
   * fleet, p95 must stay under 2 s. Each run is a fresh process (vite-node
   * starting the TypeScript sources), so the budget covers startup too.
   */
  it('p95 of 20 runs is under 2 s', () => {
    const runs = 20;
    const timings: number[] = [];
    for (let i = 0; i < runs; i += 1) {
      const started = performance.now();
      const result = relay(['attest', '--fleet', fixture('all-pass'), '--json']);
      timings.push(performance.now() - started);
      expect(result.status).toBe(0);
    }
    timings.sort((a, b) => a - b);
    // p95 of 20 samples: the nearest-rank 95th percentile is the 19th value.
    const p95 = timings[Math.ceil(0.95 * runs) - 1];
    expect(p95).toBeLessThan(2000);
  });
});
