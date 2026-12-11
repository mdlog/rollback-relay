/**
 * Manifest fixtures for the S5 verifier tests.
 *
 * The checked-in demo key (keys/signer.pub) has no private half in the repo,
 * so tests that need to sign use a throwaway key generated per run. The
 * deterministic fixtures in manifests/ (good.json, bad-signature.json,
 * tampered-hash.json) are the ones the demo and the CLI use.
 */
import { spawnSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keyIdFor, type SignerKey } from '../../src/manifest';
import { repoRoot } from './boot';

export interface TestKey {
  privateKey: KeyObject;
  signer: SignerKey;
  /** A temp key directory holding just this key, for loadSignerKeys(). */
  dir: string;
}

/** Generate an ed25519 pair and pin its public half in a temp key directory. */
export function makeTestKey(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-keys-'));
  const path = join(dir, 'test.pub');
  writeFileSync(path, publicKey.export({ type: 'spki', format: 'pem' }));
  return {
    privateKey,
    signer: { keyId: keyIdFor(publicKey), publicKey, path },
    dir,
  };
}

/** The public half of a private key, as a pinned signer. */
export function signerFromPrivate(privateKey: KeyObject): SignerKey {
  const publicKey = createPublicKey(privateKey);
  return { keyId: keyIdFor(publicKey), publicKey, path: '<generated>' };
}

/** A temp directory with a copy of the checked-in dev public key. */
export function devKeyDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-relay-devkeys-'));
  writeFileSync(join(dir, 'signer.pub'), readFileSync(join(repoRoot, 'keys', 'signer.pub')));
  return dir;
}

export interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

/**
 * Run the real relay CLI as a user would:
 * `relay verify --manifest <m> --payload <p>`, through vite-node so the
 * TypeScript sources run unmodified. Exit codes are the CLI's own.
 */
export function runRelayCli(args: string[]): CliResult {
  const result = spawnSync(
    process.execPath,
    [join(repoRoot, 'node_modules', 'vite-node', 'vite-node.mjs'), join(repoRoot, 'bin', 'relay'), ...args],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}
