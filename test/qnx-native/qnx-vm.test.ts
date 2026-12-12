import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoRoot } from '../helpers/boot';

/**
 * End to end on the real QNX 8.0 target: builds the mkqnximage QEMU image with
 * qcc-built binaries and runs scripts/qnx/demo_qnx.sh against it.
 *
 * Needs QNX SDP 8.0 (with the HAM package) and KVM, so it only runs when
 * RELAY_QNX_E2E=1; the C core it runs is covered on every run by parity.test.ts.
 */
const sdp = process.env.QNX_SDP ?? join(homedir(), 'qnx800');
const enabled = process.env.RELAY_QNX_E2E === '1' && existsSync(join(sdp, 'qnxsdp-env.sh'));

describe.skipIf(!enabled)('QNX 8.0 VM demo (RELAY_QNX_E2E=1)', () => {
  it('boots QNX, rejects the tampered update, rolls the defective one back through HAM, attests', () => {
    const out = mkdtempSync(join(tmpdir(), 'rollback-relay-qnx-'));
    const run = spawnSync('bash', [join(repoRoot, 'scripts', 'qnx', 'demo_qnx.sh'), '--out', out], {
      encoding: 'utf8',
      timeout: 540_000,
    });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(run.stdout).toMatch(/7 steps in \d+ ms on QNX 8\.0/);

    const consoleLog = readFileSync(join(out, 'console.log'), 'utf8').replace(/\r/g, '');
    expect(consoleLog).toMatch(/^QNX relay-qnx-01 8\.0\.0 .* x86_64$/m);
    const boots = [...consoleLog.matchAll(/^Booting slot ([AB])$/gm)].map((m) => m[1]);
    expect(boots).toEqual(['A', 'B', 'A']);
    expect(consoleLog).toMatch(/^rollback from_slot=B to_slot=A reason=health_timeout /m);

    const record = JSON.parse(readFileSync(join(out, 'fleet', 'relay-qnx-01.json'), 'utf8'));
    expect(record).toMatchObject({ active_slot: 'A', rolled_back_from: 'B', signature_status: 'PASS', source: 'live' });
  }, 600_000);
});
