import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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
  it('exits 0 and leaves slot_b_ok unchanged for a good manifest', () => {
    const result = runRelayCli(['push', '--slot', 'B', '--manifest', fixture('good.json'), '--payload', payload]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('signature_status=PASS');
    expect(result.stdout).toContain('slot_b_ok=0');
  });

  it('exits 1 with attestation mismatch for a bad signature', () => {
    const result = runRelayCli(['push', '--slot', 'B', '--manifest', fixture('bad-signature.json'), '--payload', payload]);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('attestation mismatch');
    expect(result.stdout).toContain('slot_b_ok=0');
  });
});
