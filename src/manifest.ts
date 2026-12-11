/**
 * manifest - parsing and verification of the signed update manifest.
 *
 * A manifest is the only thing relayd trusts before it writes a slot:
 *
 *   { version, slot, image_hash, ed25519_signature, signer_key_id, timestamp }
 *
 * - `image_hash` is `sha256:<64 lowercase hex>` over the payload image;
 * - `ed25519_signature` is base64 over the canonical bytes of the manifest
 *   (every field except the signature, sorted by name, JSON without
 *   whitespace) - see canonicalBytes;
 * - `signer_key_id` names the signer key: the first 16 hex digits of the
 *   SHA-256 of the key's DER-encoded public key.
 *
 * Verification is fail-closed and ordered: parse, look the key up, check the
 * signature, then compare the payload hash. A manifest that cannot be parsed,
 * names an unknown key, carries a bad signature or does not match the image
 * is rejected - there is no "warn and continue" path.
 *
 * The checked-in dev key lives in keys/signer.pub. It is a demo key: the
 * private half is deliberately not in the repo, and production would use an
 * HSM-backed key (explicit non-goal, see PRD).
 */
import {
  createHash,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Checked-in signer keys; overridable for tests and for a rotated key set. */
export const DEFAULT_KEY_DIR = fileURLToPath(new URL('../keys/', import.meta.url));

export const MANIFEST_FIELDS = [
  'version',
  'slot',
  'image_hash',
  'ed25519_signature',
  'signer_key_id',
  'timestamp',
] as const;

export const IMAGE_HASH_RE = /^sha256:[0-9a-f]{64}$/;
export const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
export const KEY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const SIGNATURE_BYTES = 64;

export type SlotId = 'A' | 'B';

export interface Manifest {
  version: number;
  slot: SlotId;
  image_hash: string;
  ed25519_signature: string;
  signer_key_id: string;
  timestamp: string;
}

export type UnsignedManifest = Omit<Manifest, 'ed25519_signature'>;

export interface SignerKey {
  keyId: string;
  publicKey: KeyObject;
  path: string;
}

function toBytes(data: string | Buffer): Uint8Array {
  return typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(toBytes(data)).digest('hex');
}

/** The `image_hash` value of an image: `sha256:<64 hex>`. */
export function imageHash(data: string | Buffer): string {
  return `sha256:${sha256Hex(data)}`;
}

/**
 * The bytes the signature covers: every field except the signature, sorted
 * by name, JSON-encoded without whitespace. The object literal below is
 * already in sorted order and JSON.stringify preserves insertion order, so the
 * encoding is byte-for-byte reproducible.
 */
export function canonicalBytes(manifest: UnsignedManifest): Buffer {
  const canonical = {
    image_hash: manifest.image_hash,
    signer_key_id: manifest.signer_key_id,
    slot: manifest.slot,
    timestamp: manifest.timestamp,
    version: manifest.version,
  };
  return Buffer.from(JSON.stringify(canonical), 'utf8');
}

/** Key id of a public key: first 16 hex digits of sha256(SPKI DER). */
export function keyIdFor(publicKey: KeyObject): string {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(new Uint8Array(der)).digest('hex').slice(0, 16);
}

/** Load every `*.pub` key in a key directory. */
export function loadSignerKeys(dir: string = DEFAULT_KEY_DIR): SignerKey[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.pub'))
    .sort()
    .map((name) => {
      const path = join(dir, name);
      const publicKey = createPublicKey(readFileSync(path));
      return { keyId: keyIdFor(publicKey), publicKey, path };
    });
}

export function findSignerKey(keyId: string, keys: SignerKey[]): SignerKey | undefined {
  return keys.find((key) => key.keyId === keyId);
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

export type ParseFailure =
  | 'not-json'
  | 'not-object'
  | 'unknown-field'
  | 'missing-field'
  | 'bad-version'
  | 'bad-slot'
  | 'bad-image-hash'
  | 'bad-signature'
  | 'bad-key-id'
  | 'bad-timestamp';

export type ParseResult =
  | { ok: true; manifest: Manifest }
  | { ok: false; reason: ParseFailure; detail: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Strict base64 that must decode to exactly 64 signature bytes. */
function isSignature(value: string): boolean {
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length !== SIGNATURE_BYTES) {
    return false;
  }
  return decoded.toString('base64').replace(/=+$/, '') === value.replace(/=+$/, '');
}

/**
 * Parse and validate a manifest document. Unknown fields are rejected: the
 * device fails closed rather than guessing what a newer field means.
 */
export function parseManifest(raw: string): ParseResult {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (err) {
    return { ok: false, reason: 'not-json', detail: (err as Error).message };
  }
  if (!isPlainObject(value)) {
    return { ok: false, reason: 'not-object', detail: 'manifest must be a JSON object' };
  }

  const known = new Set<string>(MANIFEST_FIELDS);
  for (const name of Object.keys(value)) {
    if (!known.has(name)) {
      return { ok: false, reason: 'unknown-field', detail: `unknown field ${JSON.stringify(name)}` };
    }
  }
  for (const name of MANIFEST_FIELDS) {
    if (!(name in value)) {
      return { ok: false, reason: 'missing-field', detail: `missing field ${name}` };
    }
  }

  const { version, slot, image_hash, ed25519_signature, signer_key_id, timestamp } = value;

  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return { ok: false, reason: 'bad-version', detail: `version ${JSON.stringify(version)} is not a positive integer` };
  }
  if (slot !== 'A' && slot !== 'B') {
    return { ok: false, reason: 'bad-slot', detail: `slot ${JSON.stringify(slot)} is not A or B` };
  }
  if (typeof image_hash !== 'string' || !IMAGE_HASH_RE.test(image_hash)) {
    return { ok: false, reason: 'bad-image-hash', detail: `image_hash ${JSON.stringify(image_hash)} is not sha256:<64 hex>` };
  }
  if (typeof ed25519_signature !== 'string' || !isSignature(ed25519_signature)) {
    return { ok: false, reason: 'bad-signature', detail: 'ed25519_signature is not 64 base64-encoded bytes' };
  }
  if (typeof signer_key_id !== 'string' || !KEY_ID_RE.test(signer_key_id)) {
    return { ok: false, reason: 'bad-key-id', detail: `signer_key_id ${JSON.stringify(signer_key_id)} is malformed` };
  }
  if (typeof timestamp !== 'string' || !TIMESTAMP_RE.test(timestamp) || Number.isNaN(Date.parse(timestamp))) {
    return { ok: false, reason: 'bad-timestamp', detail: `timestamp ${JSON.stringify(timestamp)} is not an ISO-8601 UTC instant` };
  }

  return {
    ok: true,
    manifest: { version, slot, image_hash, ed25519_signature, signer_key_id, timestamp },
  };
}

// ---------------------------------------------------------------------------
// Signing (host side: relay sign) and verification (device side: relayd)
// ---------------------------------------------------------------------------

/** Sign the canonical bytes of a manifest with an ed25519 private key. */
export function signManifest(unsigned: UnsignedManifest, privateKey: KeyObject): Manifest {
  const signature = cryptoSign(null, new Uint8Array(canonicalBytes(unsigned)), privateKey);
  return { ...unsigned, ed25519_signature: signature.toString('base64') };
}

/** Serialize a manifest in the documented field order, for `relay sign`. */
export function formatManifest(manifest: Manifest): string {
  const ordered = {
    version: manifest.version,
    slot: manifest.slot,
    image_hash: manifest.image_hash,
    ed25519_signature: manifest.ed25519_signature,
    signer_key_id: manifest.signer_key_id,
    timestamp: manifest.timestamp,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

export type VerifyFailure = 'parse' | 'unknown-key' | 'bad-signature' | 'hash-mismatch';

export type VerifyOutcome =
  | { ok: true; manifest: Manifest; keyId: string }
  | { ok: false; reason: VerifyFailure; detail: string };

export interface VerifyOptions {
  /** The payload image the manifest claims to describe. */
  payload: string | Buffer;
  /** Key directory, default keys/. */
  keyDir?: string;
  /** Already-loaded keys (tests, rotated key sets); wins over keyDir. */
  keys?: SignerKey[];
}

/**
 * Verify a manifest against the payload image and the signer key store.
 *
 * The signature is checked before the hash: the manifest's claim about the
 * image is only worth comparing once the claim itself is authentic.
 */
export function verifyManifest(raw: string, options: VerifyOptions): VerifyOutcome {
  const parsed = parseManifest(raw);
  if (!parsed.ok) {
    return { ok: false, reason: 'parse', detail: `${parsed.reason}: ${parsed.detail}` };
  }
  const manifest = parsed.manifest;

  const keys = options.keys ?? loadSignerKeys(options.keyDir ?? DEFAULT_KEY_DIR);
  const signer = findSignerKey(manifest.signer_key_id, keys);
  if (!signer) {
    return {
      ok: false,
      reason: 'unknown-key',
      detail: `no signer key ${manifest.signer_key_id} in ${options.keyDir ?? DEFAULT_KEY_DIR}`,
    };
  }

  const signature = Buffer.from(manifest.ed25519_signature, 'base64');
  let signatureOk = false;
  try {
    signatureOk = cryptoVerify(
      null,
      new Uint8Array(canonicalBytes(manifest)),
      signer.publicKey,
      new Uint8Array(signature),
    );
  } catch (err) {
    return { ok: false, reason: 'bad-signature', detail: (err as Error).message };
  }
  if (!signatureOk) {
    return { ok: false, reason: 'bad-signature', detail: `signature does not verify with key ${manifest.signer_key_id}` };
  }

  const actual = imageHash(options.payload);
  if (actual !== manifest.image_hash) {
    return { ok: false, reason: 'hash-mismatch', detail: `image is ${actual}, manifest declares ${manifest.image_hash}` };
  }

  return { ok: true, manifest, keyId: manifest.signer_key_id };
}
