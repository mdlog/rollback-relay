import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PPS_UPDATE_PATH, UPDATE_ATTRIBUTES, parsePpsPayload } from '../../src/pps';
import { UPDATE_STATES, createRelayd } from '../../src/relayd';

const TIMEOUT_MS = 10_000;

/** A payload file the manifest verification in relayd can read. */
const PAYLOAD = 'boot/slot_b.bin';

/**
 * relayd rooted in a temp dir with a short payload file. Since S5 a write is
 * verified (SHA-256 + ed25519), so the manifest here is deliberately not a
 * valid signed manifest: these tests cover the PPS object and the state
 * machine, and a rejected write is the honest outcome for this input.
 * The signed-manifest paths are covered in test/manifest.
 */
function makeRelayd() {
  const lines: string[] = [];
  const root = mkdtempSync(join(tmpdir(), 'rollback-relay-pps-'));
  mkdirSync(join(root, 'boot'));
  writeFileSync(join(root, PAYLOAD), 'short payload');
  const relayd = createRelayd({ log: (line) => lines.push(line), root });
  return { relayd, lines, root };
}

// The manifest path does not exist in the temp root, so the write is
// rejected before anything is streamed into the slot (S6: verification comes
// first), and bytes_written stays at 0.
const GOOD_WRITE = `manifest=manifests/4a1e.json\npayload=${PAYLOAD}\nslot=B\n`;

describe('relayd PPS resource manager', () => {
  it('registers /pps/relay/update with the update attributes', () => {
    const { relayd } = makeRelayd();

    expect(relayd.pps.path).toBe('/pps/relay/update');
    expect(PPS_UPDATE_PATH).toBe('/pps/relay/update');
    for (const name of UPDATE_ATTRIBUTES) {
      expect(relayd.pps.has(name)).toBe(true);
      expect(() => relayd.pps.read(name)).not.toThrow();
    }
    expect(relayd.pps.read('state')).toBe('idle');
    expect(relayd.pps.read('bytes_written')).toBe('0');
    expect(relayd.pps.read('signature_status')).toBe('NONE');
    expect(relayd.pps.read('slot')).toBe('B');
  });

  it('reading an attribute that was never published is an error', () => {
    const { relayd } = makeRelayd();

    expect(() => relayd.pps.read('no_such_attribute')).toThrow(/no attribute/);
  });

  it('a write to the object drives idle -> writing -> rejected when the manifest is unreadable', () => {
    const { relayd, lines } = makeRelayd();
    relayd.start();

    relayd.pps.write(GOOD_WRITE);

    expect(relayd.state).toBe('rejected');
    // Nothing was written: an unverified image never reaches the slot.
    expect(relayd.pps.read('bytes_written')).toBe('0');
    expect(relayd.pps.read('signature_status')).toBe('FAIL');

    const transitions = lines.filter((line) => line.includes('state') && line.includes('->'));
    expect(transitions).toEqual([
      'relayd: state idle -> writing',
      'relayd: state writing -> rejected',
    ]);
  });

  it('a write with a readable manifest is verified while still writing', () => {
    const { relayd, lines, root } = makeRelayd();
    writeFileSync(join(root, 'manifests.json'), '{"version": 1}\n');

    relayd.pps.write('manifest=manifests.json\npayload=boot/slot_b.bin\n');

    // A manifest that parses but does not verify: the verifier ran, before
    // anything was written - so the update never claimed to be verifying.
    expect(relayd.state).toBe('rejected');
    expect(relayd.pps.read('signature_status')).toBe('FAIL');
    expect(lines.join('\n')).toContain('attestation mismatch');
    expect(lines.join('\n')).not.toContain('writing -> verifying');
  });

  it('completes the transitions within a 10 s timeout', () => {
    const { relayd, lines, root } = makeRelayd();
    writeFileSync(join(root, 'manifests.json'), '{"version": 1}\n');
    expect([...UPDATE_STATES]).toEqual(['idle', 'writing', 'verifying', 'ready']);
    const started = Date.now();

    relayd.pps.write('manifest=manifests.json\npayload=boot/slot_b.bin\n');

    expect(Date.now() - started).toBeLessThan(TIMEOUT_MS);
    const transitions = lines
      .filter((line) => line.includes('->'))
      .map((line) => line.replace('relayd: state ', ''));
    expect(transitions).toEqual(['idle -> writing', 'writing -> rejected']);
  });

  it('publishes only changed attributes, in order', () => {
    const { relayd, root } = makeRelayd();
    writeFileSync(join(root, 'manifests.json'), '{"version": 1}\n');

    relayd.pps.write('manifest=manifests.json\npayload=boot/slot_b.bin\n');

    expect(relayd.pps.published).toEqual([
      { state: 'writing' },
      { signature_status: 'PENDING' },
      { signature_status: 'FAIL' },
      { state: 'rejected' },
    ]);
  });

  it('records the raw write on the object', () => {
    const { relayd } = makeRelayd();

    relayd.pps.write(GOOD_WRITE);

    expect(relayd.pps.writes).toEqual([GOOD_WRITE]);
  });

  it('rejects a write without manifest or payload', () => {
    const { relayd, lines } = makeRelayd();

    relayd.pps.write('slot=B\n');

    expect(relayd.state).toBe('rejected');
    expect(lines.join('\n')).toMatch(/rejected write/);
  });

  it('a second write runs the state machine again', () => {
    const { relayd, root } = makeRelayd();
    writeFileSync(join(root, 'other.bin'), 'a much longer payload than before');

    relayd.pps.write(GOOD_WRITE);
    expect(relayd.state).toBe('rejected');

    relayd.pps.write(`manifest=manifests/77b0.json\npayload=other.bin\n`);
    expect(relayd.state).toBe('rejected');
    // A rejected write resets progress: the counter belongs to one attempt.
    expect(relayd.pps.read('bytes_written')).toBe('0');
  });
});

describe('PPS write payload', () => {
  it('parses key=value fields and ignores blank lines and comments', () => {
    expect(parsePpsPayload('# relay push\nmanifest=a.json\n\npayload=b.bin\n')).toEqual({
      manifest: 'a.json',
      payload: 'b.bin',
    });
  });

  it('keeps everything after the first = in the value', () => {
    expect(parsePpsPayload('image_hash=sha256:4a1e\n')).toEqual({ image_hash: 'sha256:4a1e' });
  });

  it('rejects a malformed field', () => {
    expect(() => parsePpsPayload('not-a-field\n')).toThrow(/malformed field/);
  });
});
