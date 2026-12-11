/**
 * relay - the host (and guest) CLI: push, verify, sign and status.
 *
 *   relay verify --manifest manifests/good.json --payload manifests/slot_b.img
 *   relay push   --slot B --manifest manifests/good.json --payload manifests/slot_b.img
 *   relay sign   --key dev.pem --image manifests/slot_b.img --slot B
 *   relay status [--slot-cfg slot.cfg]
 *
 * `push` writes the manifest and payload path to /pps/relay/update, exactly
 * like a client of relayd; on this host the PPS object is the local
 * implementation in src/pps.ts served by an in-process relayd. Exit codes:
 * 0 accepted / PASS, 1 rejected / FAIL, 2 usage error.
 *
 * The CLI never prints or stores key material: `sign` reads a private key
 * from a file the user manages, and only the public key is ever pinned.
 */
import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DEFAULT_KEY_DIR,
  formatManifest,
  imageHash,
  keyIdFor,
  loadSignerKeys,
  signManifest,
  verifyManifest,
  type SlotId,
} from './manifest';
import { createRelayd } from './relayd';
import { readSlotCfg } from './slotcfg';

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

const defaultIo: CliIo = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
};

export const USAGE = `usage: relay <command> [options]

commands:
  verify --manifest <file|json> --payload <file>   verify a manifest against an image
  push   --slot <A|B> --manifest <file|json> --payload <file>
                                                  write the update to /pps/relay/update
  sign   --key <private-key.pem> --image <file> --slot <A|B>
                                                  sign a manifest for an image
  status [--slot-cfg <file>]                       show slot state from slot.cfg

options:
  --key-dir <dir>   signer public keys (default keys/)
  --slot-cfg <file> slot.cfg to read and ack (push, status)
  --root <dir>      base directory for relative manifest/payload paths (push)
`;

interface Args {
  command: string;
  options: Record<string, string>;
}

/** Parse `--name value` and `--name=value`; bare flags become 'true'. */
export function parseArgs(argv: string[]): Args {
  const [command = '', ...rest] = argv;
  const options: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith('--')) {
      throw new Error(`unexpected argument ${JSON.stringify(token)}`);
    }
    const eq = token.indexOf('=');
    if (eq >= 0) {
      options[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const name = token.slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      options[name] = next;
      i += 1;
    } else {
      options[name] = 'true';
    }
  }
  return { command, options };
}

function required(options: Record<string, string>, name: string): string {
  const value = options[name];
  if (value === undefined || value === 'true') {
    throw new Error(`missing --${name}`);
  }
  return value;
}

function readManifestInput(value: string): string {
  if (value.trimStart().startsWith('{')) {
    return value;
  }
  return readFileSync(resolve(value), 'utf8');
}

function verifyCommand(options: Record<string, string>, io: CliIo): number {
  const manifest = readManifestInput(required(options, 'manifest'));
  const payload = readFileSync(resolve(required(options, 'payload')));
  const outcome = verifyManifest(manifest, { payload, keyDir: options['key-dir'] ?? DEFAULT_KEY_DIR });

  if (!outcome.ok) {
    io.stderr('attestation mismatch');
    io.stderr(`  reason: ${outcome.reason}`);
    io.stderr(`  detail: ${outcome.detail}`);
    return 1;
  }
  io.stdout(`signature_status=PASS key=${outcome.keyId}`);
  io.stdout(`image_hash=${outcome.manifest.image_hash}`);
  io.stdout(`slot=${outcome.manifest.slot} version=${outcome.manifest.version}`);
  return 0;
}

function pushCommand(options: Record<string, string>, io: CliIo): number {
  const slot = (options.slot ?? 'B').toUpperCase() as SlotId;
  if (slot !== 'A' && slot !== 'B') {
    throw new Error(`invalid --slot ${options.slot}`);
  }
  const manifest = required(options, 'manifest');
  const payload = required(options, 'payload');

  const relayd = createRelayd({
    slot,
    log: (line) => io.stdout(line),
    keyDir: options['key-dir'] ?? DEFAULT_KEY_DIR,
    slotCfgPath: options['slot-cfg'],
    root: options.root ?? process.cwd(),
  });
  relayd.start();
  relayd.pps.write(`manifest=${manifest}\npayload=${payload}\nslot=${slot}\n`);

  const state = relayd.pps.read('state');
  const status = relayd.pps.read('signature_status');
  io.stdout(`state=${state} signature_status=${status} bytes_written=${relayd.pps.read('bytes_written')}`);
  io.stdout(`slot_${slot.toLowerCase()}_ok=${relayd.slotBok}`);
  // Only a fully written and re-verified slot exits 0.
  return state === 'ready' && status === 'PASS' ? 0 : 1;
}

function signCommand(options: Record<string, string>, io: CliIo): number {
  const keyPath = required(options, 'key');
  const image = readFileSync(resolve(required(options, 'image')));
  const slot = required(options, 'slot').toUpperCase() as SlotId;
  if (slot !== 'A' && slot !== 'B') {
    throw new Error(`invalid --slot ${options.slot}`);
  }

  const privateKey: KeyObject = createPrivateKey(readFileSync(resolve(keyPath)));
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`key is ${privateKey.asymmetricKeyType}, expected ed25519`);
  }
  // The key id names the public half; it is the same id relayd looks up in keys/.
  const keyId = keyIdFor(createPublicKey(privateKey));
  const manifest = signManifest(
    {
      image_hash: imageHash(image),
      signer_key_id: keyId,
      slot,
      timestamp: options.timestamp ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      version: Number(options.version ?? '1'),
    },
    privateKey,
  );
  io.stdout(formatManifest(manifest).trimEnd());
  return 0;
}

function statusCommand(options: Record<string, string>, io: CliIo): number {
  const path = options['slot-cfg'] ?? 'slot.cfg';
  const result = readSlotCfg(path);
  io.stdout(`slot_a_ok=${result.cfg.slot_a_ok}`);
  io.stdout(`slot_b_ok=${result.cfg.slot_b_ok}`);
  io.stdout(`active_slot=${result.cfg.active_slot}`);
  io.stdout(`boot_count_a=${result.cfg.boot_count_a} boot_count_b=${result.cfg.boot_count_b}`);
  io.stdout(`last_boot_result=${result.cfg.last_boot_result}`);
  if (!result.ok) {
    io.stderr(`relay status: ${path} unreadable (${result.reason}: ${result.detail}), reporting the safe default`);
  }
  return 0;
}

/** Run the CLI and return its exit code. Exported so tests call it directly. */
export function runCli(argv: string[], io: CliIo = defaultIo): number {
  try {
    const { command, options } = parseArgs(argv);
    switch (command) {
      case 'verify':
        return verifyCommand(options, io);
      case 'push':
        return pushCommand(options, io);
      case 'sign':
        return signCommand(options, io);
      case 'status':
        return statusCommand(options, io);
      case '':
      case '--help':
      case 'help':
        io.stdout(USAGE.trimEnd());
        return command === '' ? 2 : 0;
      default:
        io.stderr(`relay: unknown command ${JSON.stringify(command)}`);
        io.stderr(USAGE.trimEnd());
        return 2;
    }
  } catch (err) {
    io.stderr(`relay: ${(err as Error).message}`);
    return 2;
  }
}
