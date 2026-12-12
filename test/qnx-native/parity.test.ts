import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { repoRoot } from '../helpers/boot';

/**
 * The QNX target runs the C implementation in qnx/src; the host tooling and
 * the rest of this suite run the TypeScript one. They share slot.cfg,
 * manifests, rollback.log and the CLI's output, so they must agree byte for
 * byte. These tests build the portable C core with the host compiler (the
 * same sources qcc builds for QNX 8.0) and compare the two on the same inputs.
 */

const qnxDir = join(repoRoot, 'qnx');
const cRelay = join(qnxDir, 'build', 'host', 'relay');
const tsRelay = join(repoRoot, 'bin', 'relay');

interface Run {
  status: number;
  stdout: string;
  stderr: string;
}

function run(cmd: string, args: string[]): Run {
  const r = spawnSync(cmd, args, { cwd: repoRoot, encoding: 'utf8' });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const ts = (args: string[]) => run('bash', [tsRelay, ...args]);
const c = (args: string[]) => run(cRelay, args);

const dropTimestamps = (s: string) => s.replace(/timestamp=\S+/g, 'timestamp=<t>');

beforeAll(() => {
  const build = spawnSync('make', ['-C', qnxDir, 'host-test'], { encoding: 'utf8' });
  if (build.status !== 0) {
    throw new Error(`make host-test failed:\n${build.stdout}\n${build.stderr}`);
  }
}, 120_000);

describe('C core unit tests (qnx/test/host_test.c)', () => {
  it('pass against the TypeScript vectors', () => {
    const r = run(join(qnxDir, 'build', 'host', 'host_test'), [repoRoot]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/0 failures/);
  });
});

describe('relay verify: C and TypeScript agree', () => {
  for (const name of ['good', 'tampered-hash', 'bad-signature']) {
    it(`${name}.json`, () => {
      const args = ['verify', '--manifest', `manifests/${name}.json`, '--payload', 'manifests/slot_b.img', '--key-dir', 'keys'];
      const a = ts(args);
      const b = c(args);
      expect(b.status).toBe(a.status);
      expect(b.stdout).toBe(a.stdout);
      expect(b.stderr).toBe(a.stderr);
    });
  }
});

describe('slot.cfg written by one is read identically by the other', () => {
  it('status after a TypeScript push, rollback by both, byte-identical slot.cfg', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-parity-'));
    const tsCfg = join(dir, 'ts.cfg');
    const cCfg = join(dir, 'c.cfg');

    const push = ts(['push', '--slot', 'B', '--manifest', 'manifests/good.json', '--payload', 'manifests/slot_b.img', '--slot-cfg', tsCfg]);
    expect(push.status, push.stderr).toBe(0);
    expect(c(['status', '--slot-cfg', tsCfg]).stdout).toBe(ts(['status', '--slot-cfg', tsCfg]).stdout);

    copyFileSync(tsCfg, cCfg);
    const a = ts(['rollback', '--reason', 'health_timeout', '--slot-cfg', tsCfg, '--rollback-log', join(dir, 'ts.log')]);
    const b = c(['rollback', '--reason', 'health_timeout', '--slot-cfg', cCfg, '--rollback-log', join(dir, 'c.log')]);
    expect(b.status).toBe(a.status);
    expect(dropTimestamps(b.stdout)).toBe(dropTimestamps(a.stdout));
    expect(readFileSync(cCfg, 'utf8')).toBe(readFileSync(tsCfg, 'utf8'));
    expect(dropTimestamps(readFileSync(join(dir, 'c.log'), 'utf8'))).toBe(
      dropTimestamps(readFileSync(join(dir, 'ts.log'), 'utf8')),
    );
    expect(c(['status', '--slot-cfg', cCfg]).stdout).toBe(ts(['status', '--slot-cfg', tsCfg]).stdout);
  });

  it('a C attestation record is accepted by relay attest --fleet', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-parity-'));
    const cfg = join(dir, 'slot.cfg');
    const log = join(dir, 'rollback.log');
    expect(ts(['push', '--slot', 'B', '--manifest', 'manifests/good.json', '--payload', 'manifests/slot_b.img', '--slot-cfg', cfg]).status).toBe(0);
    c(['rollback', '--reason', 'health_timeout', '--slot-cfg', cfg, '--rollback-log', log]);

    const fleet = mkdtempSync(join(tmpdir(), 'rollback-relay-fleet-'));
    const record = c(['attest', '--device-id', 'qnx-vm-01', '--slot-cfg', cfg, '--rollback-log', log]);
    expect(record.status).toBe(0);
    const parsed = JSON.parse(record.stdout);
    expect(parsed).toMatchObject({ device_id: 'qnx-vm-01', source: 'live', update_state: 'ready', signature_status: 'PASS' });
    spawnSync('bash', ['-c', `cat > ${join(fleet, 'qnx-vm-01.json')}`], { input: record.stdout });

    const report = ts(['attest', '--fleet', fleet, '--json']);
    expect(report.stderr).toBe('');
    const json = JSON.parse(report.stdout);
    expect(json.records[0].device_id).toBe('qnx-vm-01');
  });
});
