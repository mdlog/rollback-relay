import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { attestFleet, renderJson, renderMarkdown } from '../../src/attestation';
import { readSlotCfg, writeSlotCfg } from '../../src/slotcfg';
import { repoRoot } from '../helpers/boot';
import { runRelayCli } from '../helpers/manifest';


/**
 * S5 in the relay CLI: `relay verify` and `relay push` run the same verifier
 * as relayd, and their exit codes are what a script or the demo relies on.
 */

const fixture = (name: string) => join(repoRoot, 'manifests', name);
const payload = fixture('slot_b.img');

describe('relay verify', () => {
  it('exits 0 and reports PASS for good.json', () => {
    const result = runRelayCli(['verify', '--manifest', fixture('good.json'), '--payload', payload]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('signature_status=PASS');
  });

  it('exits 1 and prints attestation mismatch for a tampered hash', () => {
    const result = runRelayCli(['verify', '--manifest', fixture('tampered-hash.json'), '--payload', payload]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('attestation mismatch');
  });

  it('exits 1 and prints attestation mismatch for a bad signature', () => {
    const result = runRelayCli(['verify', '--manifest', fixture('bad-signature.json'), '--payload', payload]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('attestation mismatch');
  });

  it('exits 2 on usage errors', () => {
    expect(runRelayCli(['verify', '--manifest', fixture('good.json')]).status).toBe(2);
    expect(runRelayCli(['no-such-command']).status).toBe(2);
    expect(runRelayCli([]).status).toBe(2);
  });
});

describe('relay push', () => {
  it('exits 0 and acks slot B only after the write is re-verified', () => {
    // Since S6 a push writes the image and sets slot_b_ok=1, so it runs
    // against a throwaway slot.cfg - never a real device's boot partition.
    const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-push-'));
    const slotCfg = join(dir, 'slot.cfg');
    writeSlotCfg(slotCfg, { slot_a_ok: '1', slot_b_ok: '0', active_slot: 'A' });

    const result = runRelayCli([
      'push', '--slot', 'B',
      '--manifest', fixture('good.json'),
      '--payload', payload,
      '--slot-cfg', slotCfg,
      '--root', dir,
    ]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('signature_status=PASS');
    expect(result.stdout).toContain('state=ready');
    expect(result.stdout).toContain('slot_b_ok=1');
    expect(readSlotCfg(slotCfg).cfg.slot_b_ok).toBe('1');
  });

  it('exits 1 with attestation mismatch for a bad signature', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-push-'));
    const slotCfg = join(dir, 'slot.cfg');
    writeSlotCfg(slotCfg, { slot_a_ok: '1', slot_b_ok: '1', active_slot: 'A' });

    const result = runRelayCli([
      'push', '--slot', 'B',
      '--manifest', fixture('bad-signature.json'),
      '--payload', payload,
      '--slot-cfg', slotCfg,
      '--root', dir,
    ]);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('attestation mismatch');
    expect(result.stdout).toContain('slot_b_ok=0');
    expect(readSlotCfg(slotCfg).cfg.slot_b_ok).toBe('0');
  });
});

describe('attestation report of a rollback record', () => {
  /** A copy of the all-pass fleet whose qnx-dev-01 just rolled back off B. */
  function rolledBackFleet(): string {
    const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-attest-'));
    const record = {
      device_id: 'qnx-dev-01',
      active_slot: 'A',
      candidate_slot: 'B',
      manifest_hash: `sha256:${'d4'.repeat(32)}`,
      signature_status: 'PASS',
      boot_count: 1,
      last_rollback: {
        from_slot: 'B',
        to_slot: 'A',
        reason: 'health_timeout',
        boot_count_at_failure: 1,
        timestamp: '2026-12-12T00:00:00Z',
      },
      update_state: 'ready',
      rolled_back_from: 'B',
      source: 'live',
    };
    writeFileSync(join(dir, 'qnx-dev-01.json'), `${JSON.stringify(record)}\n`);
    return dir;
  }

  it('keeps the rollback visible: it is in the table, the JSON and the report', () => {
    const report = attestFleet(rolledBackFleet());
    const record = report.records[0];

    // The PRD rule: a device that is not running the candidate is not FAIL
    // for it...
    expect(record.verdict).toBe('PASS');
    // ...but the record says it gave up on B, in both renderings - a PASS
    // right after a rollback is never silent.
    expect(record.rolled_back_from).toBe('B');
    expect(renderJson(report)).toContain('"rolled_back_from": "B"');
    expect(renderMarkdown(report)).toContain('| B->A (health_timeout) |');
    expect(renderMarkdown(report)).toContain('$ relay attest --fleet ' + report.fleetDir);
  });
});
