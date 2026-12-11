import { describe, expect, it } from 'vitest';
import { formatManifest, imageHash, signManifest, verifyManifest } from '../../src/manifest';
import { makeTestKey } from '../helpers/manifest';

/**
 * S5 - fuzzed mutations. Twenty single-change mutations of a valid manifest
 * (and its payload) are all rejected: a byte flip, a truncation, a field swap
 * or a payload change never verifies.
 */

const PAYLOAD = Buffer.from('rollback-relay slot B image fixture\n'.repeat(8));
const key = makeTestKey();

const GOOD = formatManifest(
  signManifest(
    {
      image_hash: imageHash(PAYLOAD),
      signer_key_id: key.signer.keyId,
      slot: 'B',
      timestamp: '2026-12-11T00:00:00Z',
      version: 1,
    },
    key.privateKey,
  ),
);

function verify(raw: string, payload = PAYLOAD) {
  return verifyManifest(raw, { payload, keys: [key.signer] });
}

/** Flip one hex digit of a 64-hex hash inside the JSON text. */
function flipHash(raw: string, index: number): string {
  const hash = /sha256:([0-9a-f]{64})/.exec(raw)?.[1] ?? '';
  const digit = hash[index] === '0' ? '1' : '0';
  return raw.replace(`sha256:${hash}`, `sha256:${hash.slice(0, index)}${digit}${hash.slice(index + 1)}`);
}

/** Flip one base64 character of the signature inside the JSON text. */
function flipSignature(raw: string, index: number): string {
  const signature = /"ed25519_signature": "([^"]+)"/.exec(raw)?.[1] ?? '';
  const char = signature[index] === 'A' ? 'B' : 'A';
  return raw.replace(signature, `${signature.slice(0, index)}${char}${signature.slice(index + 1)}`);
}

function payloadMutation(index: number): Buffer {
  const mutated = Buffer.from(PAYLOAD);
  mutated[index] ^= 0xff;
  return mutated;
}

interface Mutation {
  name: string;
  raw?: string;
  payload?: Buffer;
}

const MUTATIONS: Mutation[] = [
  { name: 'version 1 -> 2', raw: GOOD.replace('"version": 1', '"version": 2') },
  { name: 'slot B -> A', raw: GOOD.replace('"slot": "B"', '"slot": "A"') },
  { name: 'image hash digit 0 flipped', raw: flipHash(GOOD, 0) },
  { name: 'image hash digit 31 flipped', raw: flipHash(GOOD, 31) },
  { name: 'image hash digit 63 flipped', raw: flipHash(GOOD, 63) },
  { name: 'image hash prefix changed', raw: GOOD.replace('sha256:', 'sha255:') },
  { name: 'signature char 0 flipped', raw: flipSignature(GOOD, 0) },
  { name: 'signature char 21 flipped', raw: flipSignature(GOOD, 21) },
  { name: 'signature char 42 flipped', raw: flipSignature(GOOD, 42) },
  { name: 'signature truncated by 4 chars', raw: GOOD.replace(/"ed25519_signature": "([^"]{4})[^"]*"/, '"ed25519_signature": "$1"') },
  { name: 'signer key id flipped', raw: GOOD.replace(key.signer.keyId, `${key.signer.keyId.slice(0, 15)}${key.signer.keyId.endsWith('0') ? '1' : '0'}`) },
  { name: 'signer key id emptied', raw: GOOD.replace(key.signer.keyId, '') },
  { name: 'timestamp changed', raw: GOOD.replace('2026-12-11T00:00:00Z', '2026-12-12T00:00:00Z') },
  { name: 'timestamp dropped', raw: GOOD.replace(/,\n {2}"timestamp": "[^"]+"/, '') },
  { name: 'extra field appended', raw: GOOD.replace(/\n}\n$/, ',\n  "power_fail_injected": true\n}\n') },
  { name: 'trailing byte appended', raw: `${GOOD}x` },
  { name: 'truncated JSON', raw: GOOD.slice(0, GOOD.length - 10) },
  { name: 'empty document', raw: '' },
  { name: 'payload byte 0 flipped', payload: payloadMutation(0) },
  { name: 'payload byte 200 flipped', payload: payloadMutation(200) },
];

describe('20 fuzzed mutations are all rejected', () => {
  it('has exactly 20 mutations, each different from the good manifest', () => {
    expect(MUTATIONS).toHaveLength(20);
    for (const mutation of MUTATIONS) {
      expect(mutation.raw !== GOOD || mutation.payload !== undefined, mutation.name).toBe(true);
    }
  });

  it('the unmutated manifest still verifies', () => {
    expect(verify(GOOD).ok).toBe(true);
  });

  it.each(MUTATIONS.map((mutation, index) => [index + 1, mutation] as const))(
    'mutation %i (%s) is rejected',
    (_index, mutation) => {
      const outcome = verify(mutation.raw ?? GOOD, mutation.payload ?? PAYLOAD);

      expect(outcome.ok, mutation.name).toBe(false);
    },
  );
});
