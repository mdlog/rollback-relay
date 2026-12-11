import { describe, expect, it } from 'vitest';
import { PPS_UPDATE_PATH, UPDATE_ATTRIBUTES, parsePpsPayload } from '../../src/pps';
import { UPDATE_STATES, createRelayd } from '../../src/relayd';

const TIMEOUT_MS = 10_000;

function makeRelayd() {
  const lines: string[] = [];
  const relayd = createRelayd({ log: (line) => lines.push(line) });
  return { relayd, lines };
}

const GOOD_WRITE = 'manifest=manifests/4a1e.json\npayload=boot/slot_b.bin\nslot=B\n';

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

  it('a write to the object drives idle -> writing -> verifying -> ready', () => {
    const { relayd, lines } = makeRelayd();
    relayd.start();

    relayd.pps.write(GOOD_WRITE);

    expect(relayd.state).toBe('ready');
    expect(relayd.pps.read('bytes_written')).toBe(String('boot/slot_b.bin'.length));
    expect(relayd.pps.read('signature_status')).toBe('PASS');

    const transitions = lines.filter((line) => line.includes('state') && line.includes('->'));
    expect(transitions).toEqual([
      'relayd: state idle -> writing',
      'relayd: state writing -> verifying',
      'relayd: state verifying -> ready',
    ]);
  });

  it('completes the transitions within a 10 s timeout', () => {
    const { relayd, lines } = makeRelayd();
    expect([...UPDATE_STATES]).toEqual(['idle', 'writing', 'verifying', 'ready']);
    const started = Date.now();

    relayd.pps.write(GOOD_WRITE);

    expect(Date.now() - started).toBeLessThan(TIMEOUT_MS);
    const transitions = lines
      .filter((line) => line.includes('->'))
      .map((line) => line.replace('relayd: state ', ''));
    expect(transitions).toEqual(['idle -> writing', 'writing -> verifying', 'verifying -> ready']);
  });

  it('publishes only changed attributes, in order', () => {
    const { relayd } = makeRelayd();

    relayd.pps.write(GOOD_WRITE);

    expect(relayd.pps.published).toEqual([
      { state: 'writing' },
      { bytes_written: String('boot/slot_b.bin'.length) },
      { state: 'verifying', signature_status: 'PENDING' },
      { signature_status: 'PASS' },
      { state: 'ready' },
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
    const { relayd } = makeRelayd();

    relayd.pps.write(GOOD_WRITE);
    expect(relayd.state).toBe('ready');

    relayd.pps.write('manifest=manifests/77b0.json\npayload=short.bin\n');
    expect(relayd.state).toBe('ready');
    expect(relayd.pps.read('bytes_written')).toBe(String('short.bin'.length));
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
