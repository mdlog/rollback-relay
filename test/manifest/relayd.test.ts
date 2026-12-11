import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { imageHash, keyIdFor, loadSignerKeys } from '../../src/manifest';
import { createRelayd } from '../../src/relayd';
import { readSlotCfg, writeSlotCfg } from '../../src/slotcfg';
import { repoRoot } from '../helpers/boot';

/**
 * S5 in relayd: a write carrying a manifest drives verification.
 *
 * good.json (signed by the checked-in dev key) -> signature_status=PASS.
 * A tampered hash or a bad signature -> `attestation mismatch`,
 * signature_status=FAIL, state=rejected and slot_b_ok stays 0.
 */

const devKeys = loadSignerKeys(join(repoRoot, 'keys'));
const PAYLOAD = readFileSync(join(repoRoot, 'manifests', 'slot_b.img'));
const GOOD = readFileSync(join(repoRoot, 'manifests', 'good.json'), 'utf8');
const TAMPERED = readFileSync(join(repoRoot, 'manifests', 'tampered-hash.json'), 'utf8');
const BAD_SIGNATURE = readFileSync(join(repoRoot, 'manifests', 'bad-signature.json'), 'utf8');

function device(): { dir: string; slotCfg: string; payload: string; lines: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-relayd-'));
  cpSync(join(repoRoot, 'keys'), join(dir, 'keys'), { recursive: true });
  const payload = join(dir, 'slot_b.img');
  writeFileSync(payload, PAYLOAD);
  const slotCfg = join(dir, 'slot.cfg');
  // B was acked in an earlier update: a rejected manifest must clear it.
  writeSlotCfg(slotCfg, { slot_a_ok: '1', slot_b_ok: '1', active_slot: 'B' });
  return { dir, slotCfg, payload, lines: [] };
}

/**
 * Write an update to the object. `manifest` is a path or inline JSON; a PPS
 * write is line-oriented, so inline JSON is sent on one line.
 */
function push(dir: string, slotCfg: string, payload: string, manifest: string) {
  const lines: string[] = [];
  const relayd = createRelayd({
    root: dir,
    keyDir: join(dir, 'keys'),
    slotCfgPath: slotCfg,
    log: (line) => lines.push(line),
  });
  relayd.start();
  const value = manifest.trimStart().startsWith('{') ? JSON.stringify(JSON.parse(manifest)) : manifest;
  relayd.pps.write(`manifest=${value}\npayload=${payload}\nslot=B\n`);
  return { relayd, lines };
}

describe('relayd manifest verification', () => {
  it('good.json yields signature_status=PASS and leaves slot_b_ok alone', () => {
    const { dir, slotCfg, payload } = device();
    const { relayd, lines } = push(dir, slotCfg, payload, GOOD);

    expect(relayd.pps.read('signature_status')).toBe('PASS');
    expect(relayd.state).toBe('ready');
    expect(relayd.slotBok).toBe('1');
    expect(readSlotCfg(slotCfg).cfg.slot_b_ok).toBe('1');
    expect(lines.join('\n')).not.toContain('attestation mismatch');
  });

  it.each([
    ['a tampered hash', 'tampered-hash.json', TAMPERED],
    ['a bad signature', 'bad-signature.json', BAD_SIGNATURE],
  ])('%s leaves slot_b_ok=0 and prints attestation mismatch', (_name, _file, manifest) => {
    const { dir, slotCfg, payload } = device();
    const { relayd, lines } = push(dir, slotCfg, payload, manifest);

    expect(relayd.pps.read('signature_status')).toBe('FAIL');
    expect(relayd.state).toBe('rejected');
    expect(relayd.slotBok).toBe('0');
    expect(readSlotCfg(slotCfg).cfg.slot_b_ok).toBe('0');
    expect(lines.join('\n')).toContain('attestation mismatch');
  });

  it('a manifest for another payload is rejected', () => {
    const { dir, slotCfg } = device();
    const other = join(dir, 'other.img');
    writeFileSync(other, 'not the image the manifest describes\n');

    const { relayd, lines } = push(dir, slotCfg, other, GOOD);

    expect(relayd.pps.read('signature_status')).toBe('FAIL');
    expect(relayd.slotBok).toBe('0');
    expect(lines.join('\n')).toContain('attestation mismatch');
  });

  it('a manifest from an unpinned key is rejected', () => {
    const { dir, slotCfg, payload } = device();
    const strangerId = '0'.repeat(16);
    const manifest = join(dir, 'stranger.json');
    writeFileSync(manifest, GOOD.replace(devKeys[0].keyId, strangerId));

    const { relayd, lines } = push(dir, slotCfg, payload, manifest);

    expect(relayd.pps.read('signature_status')).toBe('FAIL');
    expect(relayd.slotBok).toBe('0');
    expect(lines.join('\n')).toContain('attestation mismatch');
  });

  it('a missing manifest or payload file is rejected without passing', () => {
    const { dir, slotCfg, payload } = device();
    const { relayd, lines } = push(dir, slotCfg, payload, join(dir, 'nope.json'));

    expect(relayd.pps.read('signature_status')).toBe('FAIL');
    expect(relayd.state).toBe('rejected');
    expect(relayd.slotBok).toBe('0');
    expect(lines.join('\n')).toContain('rejected write');
  });

  it('accepts a manifest passed as inline JSON', () => {
    const { dir, slotCfg, payload } = device();
    const { relayd } = push(dir, slotCfg, payload, GOOD);

    expect(relayd.pps.read('signature_status')).toBe('PASS');
  });

  it('rejects a malformed write instead of crashing', () => {
    const { dir, slotCfg, payload } = device();
    const lines: string[] = [];
    const relayd = createRelayd({
      root: dir,
      keyDir: join(dir, 'keys'),
      slotCfgPath: slotCfg,
      log: (line) => lines.push(line),
    });

    // A pretty-printed manifest written raw: the second line is not key=value.
    expect(() => relayd.pps.write(`manifest=${GOOD}\npayload=${payload}\n`)).not.toThrow();

    expect(relayd.state).toBe('rejected');
    expect(relayd.pps.read('signature_status')).toBe('FAIL');
    expect(relayd.slotBok).toBe('0');
    expect(lines.join('\n')).toContain('malformed field');
  });

  it('the write reports the payload size and the dev key id is stable', () => {
    const { dir, slotCfg, payload } = device();
    const { relayd } = push(dir, slotCfg, payload, GOOD);

    expect(relayd.pps.read('bytes_written')).toBe(String(PAYLOAD.length));
    expect(keyIdFor(devKeys[0].publicKey)).toBe(devKeys[0].keyId);
    expect(imageHash(PAYLOAD)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});
