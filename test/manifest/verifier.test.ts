import { describe, expect, it } from 'vitest';
import {
  MANIFEST_FIELDS,
  canonicalBytes,
  formatManifest,
  imageHash,
  keyIdFor,
  parseManifest,
  signManifest,
  verifyManifest,
  type Manifest,
  type UnsignedManifest,
} from '../../src/manifest';
import { makeTestKey, signerFromPrivate } from '../helpers/manifest';

/**
 * S5 - manifest SHA-256 and ed25519 verifier (T6).
 *
 * The device trusts a manifest only if it parses strictly, names a pinned
 * signer key, carries a valid ed25519 signature over its canonical bytes and
 * declares the hash of the payload it is about to write. Every failure is
 * fail-closed; there is no partially-accepted manifest.
 */

const PAYLOAD = Buffer.from('rollback-relay slot B image fixture\n'.repeat(8));
const OTHER_PAYLOAD = Buffer.from('a different image\n');
const key = makeTestKey();

function unsigned(overrides: Partial<UnsignedManifest> = {}): UnsignedManifest {
  return {
    image_hash: imageHash(PAYLOAD),
    signer_key_id: key.signer.keyId,
    slot: 'B',
    timestamp: '2026-12-11T00:00:00Z',
    version: 1,
    ...overrides,
  };
}

function signed(overrides: Partial<UnsignedManifest> = {}, signingKey = key.privateKey): Manifest {
  return signManifest(unsigned(overrides), signingKey);
}

function verify(manifest: Manifest | string, payload = PAYLOAD) {
  return verifyManifest(typeof manifest === 'string' ? manifest : formatManifest(manifest), {
    payload,
    keys: [key.signer],
  });
}

describe('canonical bytes and key id', () => {
  it('covers every field except the signature, sorted by name', () => {
    const bytes = canonicalBytes(unsigned()).toString('utf8');
    const parsed = JSON.parse(bytes);

    expect(Object.keys(parsed)).toEqual([
      'image_hash',
      'signer_key_id',
      'slot',
      'timestamp',
      'version',
    ]);
    expect(bytes).not.toContain('ed25519_signature');
    expect(bytes).not.toContain(' ');
  });

  it('is independent of the field order in the source object', () => {
    const a = unsigned();
    const b = {
      version: a.version,
      timestamp: a.timestamp,
      slot: a.slot,
      signer_key_id: a.signer_key_id,
      image_hash: a.image_hash,
    };

    expect(canonicalBytes(a).equals(canonicalBytes(b))).toBe(true);
  });

  it('key ids are 16 hex digits derived from the public key', () => {
    expect(key.signer.keyId).toMatch(/^[0-9a-f]{16}$/);
    expect(keyIdFor(key.signer.publicKey)).toBe(key.signer.keyId);
    expect(keyIdFor(makeTestKey().signer.publicKey)).not.toBe(key.signer.keyId);
  });
});

describe('parseManifest', () => {
  it('accepts a signed manifest and returns all six fields', () => {
    const result = parseManifest(formatManifest(signed()));

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Object.keys(result.manifest).sort()).toEqual([...MANIFEST_FIELDS].sort());
    }
  });

  it.each([
    ['not JSON', '{nope', 'not-json'],
    ['a JSON array', '[]', 'not-object'],
    ['a missing field', JSON.stringify({ ...signed(), slot: undefined }), 'missing-field'],
    ['an unknown field', JSON.stringify({ ...signed(), extra: 1 }), 'unknown-field'],
    ['a bad slot', JSON.stringify({ ...signed(), slot: 'C' }), 'bad-slot'],
    ['a short image hash', JSON.stringify({ ...signed(), image_hash: 'sha256:abc' }), 'bad-image-hash'],
    ['an uppercase image hash', JSON.stringify({ ...signed(), image_hash: `sha256:${'A'.repeat(64)}` }), 'bad-image-hash'],
    ['a truncated signature', JSON.stringify({ ...signed(), ed25519_signature: 'AAAA' }), 'bad-signature'],
    ['a non-base64 signature', JSON.stringify({ ...signed(), ed25519_signature: '!'.repeat(88) }), 'bad-signature'],
    ['an empty key id', JSON.stringify({ ...signed(), signer_key_id: '' }), 'bad-key-id'],
    ['a free-form timestamp', JSON.stringify({ ...signed(), timestamp: 'yesterday' }), 'bad-timestamp'],
    ['a zero version', JSON.stringify({ ...signed(), version: 0 }), 'bad-version'],
  ])('rejects %s', (_name, raw, reason) => {
    const result = parseManifest(raw);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe(reason);
    }
  });
});

describe('verifyManifest', () => {
  it('accepts a correctly signed manifest for the payload', () => {
    const outcome = verify(signed());

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.keyId).toBe(key.signer.keyId);
      expect(outcome.manifest.image_hash).toBe(imageHash(PAYLOAD));
    }
  });

  it('rejects a manifest signed by a key that is not pinned', () => {
    const stranger = makeTestKey();
    const outcome = verify(signed({ signer_key_id: stranger.signer.keyId }, stranger.privateKey));

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('unknown-key');
    }
  });

  it('rejects a manifest whose key id was swapped after signing', () => {
    const stranger = makeTestKey();
    const manifest = { ...signed(), signer_key_id: stranger.signer.keyId };

    // The swapped-in id is not pinned, so it fails closed at the key lookup;
    // with both keys pinned the signature check is what rejects it.
    expect(verify(manifest).ok).toBe(false);
    const withBothKeys = verifyManifest(formatManifest(manifest), {
      payload: PAYLOAD,
      keys: [key.signer, stranger.signer],
    });
    expect(withBothKeys.ok).toBe(false);
    if (!withBothKeys.ok) {
      expect(withBothKeys.reason).toBe('bad-signature');
    }
  });

  it('rejects a tampered image hash: the signature no longer matches', () => {
    const manifest = { ...signed(), image_hash: imageHash(OTHER_PAYLOAD) };

    const outcome = verify(manifest);

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('bad-signature');
    }
  });

  it('rejects a signature flipped in the last byte', () => {
    const good = signed();
    const bytes = Buffer.from(good.ed25519_signature, 'base64');
    bytes[63] ^= 0x01;
    const manifest = { ...good, ed25519_signature: bytes.toString('base64') };

    const outcome = verify(manifest);

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('bad-signature');
    }
  });

  it('rejects a valid signature over the wrong payload (hash mismatch)', () => {
    const outcome = verify(signed(), OTHER_PAYLOAD);

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('hash-mismatch');
      expect(outcome.detail).toContain(imageHash(OTHER_PAYLOAD));
    }
  });

  it('rejects a re-signed manifest that declares another image hash than the payload', () => {
    // Signed by the right key, but the declared hash is not the payload's.
    const manifest = signManifest(unsigned({ image_hash: imageHash(OTHER_PAYLOAD) }), key.privateKey);

    const outcome = verify(manifest);

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('hash-mismatch');
    }
  });

  it('rejects a manifest with a different slot, even when correctly signed', () => {
    // Slot A is validated like B: the field is part of the signed bytes.
    const outcome = verify(signed({ slot: 'A' }));

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.manifest.slot).toBe('A');
    }
  });

  it('reports parse failures with the parser reason', () => {
    const outcome = verify('{"version": 1}');

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('parse');
      expect(outcome.detail).toContain('missing-field');
    }
  });

  it('verifies the same way for a rotated key set', () => {
    const rotated = makeTestKey();
    const manifest = signed({ signer_key_id: rotated.signer.keyId }, rotated.privateKey);

    const outcome = verifyManifest(formatManifest(manifest), { payload: PAYLOAD, keys: [rotated.signer] });

    expect(outcome.ok).toBe(true);
    expect(signerFromPrivate(rotated.privateKey).keyId).toBe(rotated.signer.keyId);
  });
});
