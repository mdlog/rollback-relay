import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findSignerKey, imageHash, loadSignerKeys, verifyManifest } from '../../src/manifest';
import { repoRoot } from '../helpers/boot';

/**
 * The checked-in demo material: keys/signer.pub and the manifests/ fixtures.
 * These are the files `relay verify` and the demo use, so they are verified
 * here exactly as a device would verify them.
 */

const devKeys = loadSignerKeys(join(repoRoot, 'keys'));
const payload = readFileSync(join(repoRoot, 'manifests', 'slot_b.img'));
const read = (name: string) => readFileSync(join(repoRoot, 'manifests', name), 'utf8');

describe('checked-in dev key and manifest fixtures', () => {
  it('loads exactly one ed25519 dev key with a stable id', () => {
    expect(devKeys).toHaveLength(1);
    expect(devKeys[0].keyId).toMatch(/^[0-9a-f]{16}$/);
    expect(devKeys[0].publicKey.asymmetricKeyType).toBe('ed25519');
  });

  it('ships no private key: only public *.pub material is pinned', () => {
    expect(devKeys[0].path.endsWith('signer.pub')).toBe(true);
    const pem = readFileSync(devKeys[0].path, 'utf8');
    expect(pem).toContain('BEGIN PUBLIC KEY');
    expect(pem).not.toMatch(/PRIVATE KEY/);
  });

  it('good.json verifies against the payload: signature_status=PASS', () => {
    const outcome = verifyManifest(read('good.json'), { payload, keys: devKeys });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.manifest.image_hash).toBe(imageHash(payload));
      expect(findSignerKey(outcome.manifest.signer_key_id, devKeys)).toBeDefined();
    }
  });

  it('tampered-hash.json is rejected: the declared hash is not the image hash', () => {
    const outcome = verifyManifest(read('tampered-hash.json'), { payload, keys: devKeys });

    // The hash was changed after signing, so the signature check fails first:
    // either way the manifest is never accepted for this image.
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(['bad-signature', 'hash-mismatch']).toContain(outcome.reason);
    }
  });

  it('bad-signature.json is rejected with a bad signature', () => {
    const outcome = verifyManifest(read('bad-signature.json'), { payload, keys: devKeys });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(['bad-signature', 'parse']).toContain(outcome.reason);
    }
  });

  it('a good manifest is rejected against a different payload', () => {
    const other = Buffer.from(payload);
    other[0] ^= 0xff;

    const outcome = verifyManifest(read('good.json'), { payload: other, keys: devKeys });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('hash-mismatch');
    }
  });

  it('verifyManifest loads keys from keyDir when none are passed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-keydir-'));
    writeFileSync(join(dir, 'signer.pub'), readFileSync(devKeys[0].path));

    expect(verifyManifest(read('good.json'), { payload, keyDir: dir }).ok).toBe(true);
  });
});
