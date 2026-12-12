/**
 * relay - the host (and guest) CLI: push, verify, sign, status, rollback, ham.
 *
 *   relay verify --manifest manifests/good.json --payload manifests/slot_b.img
 *   relay push   --slot B --manifest manifests/good.json --payload manifests/slot_b.img
 *   relay sign   --key dev.pem --image manifests/slot_b.img --slot B
 *   relay status [--slot-cfg slot.cfg]
 *   relay rollback --reason=health_timeout [--slot-cfg slot.cfg] [--rollback-log rollback.log]
 *   relay ham    --misses 3 [--slot-cfg slot.cfg] [--rollback-log rollback.log]
 *
 * `push` writes the manifest and payload path to /pps/relay/update, exactly
 * like a client of relayd; on this host the PPS object is the local
 * implementation in src/pps.ts served by an in-process relayd. Exit codes:
 * 0 accepted / PASS, 1 rejected / FAIL, 2 usage error.
 *
 * `ham` is the supervisor's driver: it watches the heartbeat (or counts
 * misses fed to it) and, at exactly 3 misses, runs the same rollback as
 * `relay rollback --reason=health_timeout`. HAM never selects the boot slot:
 * the rollback only clears the candidate's ok flag, the boot path decides.
 *
 * The CLI never prints or stores key material: `sign` reads a private key
 * from a file the user manages, and only the public key is ever pinned.
 */
import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { attestFleet, renderJson, renderMarkdown } from './attestation';
import { HamSupervisor } from './ham';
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
import { bootDecision } from './boothistory';
import { createRelayd, reportedUpdateState } from './relayd';
import { readSlotCfg } from './slotcfg';
import {
  activeSlot,
  appendRollbackEvent,
  bootCount,
  formatRollbackEvent,
  lastRollbackReason,
  readRollbackLog,
  rollback,
  slotOk,
} from './slotstate';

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
  rollback --reason <reason> [--slot-cfg <file>] [--rollback-log <file>]
                                                  mark the active slot unbootable, record the event
  ham [--misses <n>] [--slot-cfg <file>] [--rollback-log <file>]
                                                  HAM watchdog: roll back after 3 missed heartbeats
  attest --fleet <dir> [--json] [--rollback-log <file>]
                                                  fleet attestation report (Markdown or JSON)

options:
  --key-dir <dir>   signer public keys (default keys/)
  --slot-cfg <file> slot.cfg to read and ack (push, status, rollback, ham)
  --root <dir>      base directory for relative manifest/payload paths (push)
  --rollback-log <file>  RollbackEvent log appended by rollback (default rollback.log)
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
  // Progress is the write itself: every bytes_written the daemon publishes is
  // printed as it happens, so a slow link shows the image streaming in.
  relayd.pps.onPublish((delta) => {
    if (delta.bytes_written !== undefined) {
      io.stdout(`progress bytes_written=${delta.bytes_written}`);
    }
  });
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

/**
 * `relay status [--slot-cfg <file>]`: what the device is running and what the
 * last update/rollback did to it, read from slot.cfg alone. The lines are
 * key=value so a script can grep them; the last line is the same summary the
 * serial console prints at boot.
 */
function statusCommand(options: Record<string, string>, io: CliIo): number {
  const path = options['slot-cfg'] ?? 'slot.cfg';
  const result = readSlotCfg(path);
  const cfg = result.cfg;
  // The state as the device really is: a non-final update_state means the
  // device stopped mid-update (a power cut leaves writing/verifying), so it is
  // reported as incomplete_write - exactly what relayd says on start.
  const updateState = reportedUpdateState(cfg.update_state);
  io.stdout(`slot_a_ok=${cfg.slot_a_ok}`);
  io.stdout(`slot_b_ok=${cfg.slot_b_ok}`);
  io.stdout(`active_slot=${cfg.active_slot}`);
  io.stdout(`boot_count_a=${cfg.boot_count_a} boot_count_b=${cfg.boot_count_b}`);
  io.stdout(`last_boot_result=${cfg.last_boot_result}`);
  io.stdout(`manifest_hash=${cfg.manifest_hash ?? 'none'}`);
  io.stdout(`signature_status=${cfg.signature_status ?? 'NONE'}`);
  io.stdout(`update_state=${updateState} bytes_written=${cfg.bytes_written ?? '0'}`);
  // What the next boot will show on serial: the slot the boot path selects
  // from these flags (B only when it is acked and under its boot limit, a
  // torn file means A), why it is there and how many times it was booted.
  const next = bootDecision(path).slot;
  const reason = lastRollbackReason(cfg);
  io.stdout(`last_rollback_reason=${reason ?? 'none'}`);
  // Same shape as the U-Boot selector's "slot metadata:" line, so the CLI and
  // the serial console say the same thing about the same slot.cfg.
  io.stdout(
    `boot_info: slot=${next}${reason !== undefined ? ` rollback_reason=${reason}` : ''} boot_count_${next.toLowerCase()}=${bootCount(cfg, next)} slot_${next.toLowerCase()}_ok=${slotOk(cfg, next)}`,
  );
  if (!result.ok) {
    io.stderr(
      `relay status: ${path} unreadable (${result.reason}: ${result.detail}), reporting the safe default`,
    );
  }
  return 0;
}

/**
 * `relay rollback --reason=<reason>`: the failed slot loses its ok flag and
 * the event is appended to rollback.log. It does not boot anything - the
 * next boot reads the flag change from slot.cfg.
 */
function rollbackCommand(options: Record<string, string>, io: CliIo): number {
  const reason = options.reason;
  if (reason === undefined || reason === 'true') {
    throw new Error('missing --reason');
  }
  const slotCfgPath = options['slot-cfg'] ?? 'slot.cfg';
  const event = rollback(slotCfgPath, reason);
  const logPath = options['rollback-log'] ?? 'rollback.log';
  appendRollbackEvent(logPath, event);

  const after = readSlotCfg(slotCfgPath).cfg;
  io.stdout(`rollback ${formatRollbackEvent(event)}`);
  io.stdout(
    `slot_${event.from_slot.toLowerCase()}_ok=${slotOk(after, event.from_slot)} next_boot=${event.to_slot}`,
  );
  return 0;
}

/**
 * `relay ham`: the HAM watchdog driver. Without a heartbeat source it counts
 * `--misses <n>` misses (the console path of a device whose relayd stopped);
 * at exactly 3 misses it runs the rollback, through the same code path as
 * `relay rollback --reason=health_timeout`.
 */
function hamCommand(options: Record<string, string>, io: CliIo): number {
  const misses = Number(options.misses ?? '0');
  if (!Number.isInteger(misses) || misses < 0) {
    throw new Error(`invalid --misses ${options.misses}`);
  }
  const slotCfgPath = options['slot-cfg'] ?? 'slot.cfg';
  const logPath = options['rollback-log'] ?? 'rollback.log';

  const ham = new HamSupervisor({
    rollback: (reason) => {
      const event = rollback(slotCfgPath, reason);
      appendRollbackEvent(logPath, event);
      io.stdout(`rollback ${formatRollbackEvent(event)}`);
      io.stdout(`next_boot=${event.to_slot}`);
    },
    log: (line) => io.stdout(line),
  });
  // The watchdog starts at t=0 (the first tick only arms it); every miss
  // after that is a full heartbeat period with no beat.
  ham.tick(0);
  for (let i = 0; i < misses; i += 1) {
    ham.tick((i + 1) * ham.periodMs);
  }
  io.stdout(`ham: misses=${ham.status.misses} rolled_back=${ham.status.rolledBack}`);
  return 0;
}

/**
 * relay attest --fleet <dir> [--json]: the fleet attestation report.
 * Reads the AttestationRecords in the directory plus rollback.log (when
 * given) and prints Markdown or JSON. Exit 0 when every record is PASS,
 * 1 when any record is FAIL (or there is nothing to attest), 2 on usage
 * errors - the same exit-code contract as the rest of the CLI.
 */
function attestCommand(options: Record<string, string>, io: CliIo): number {
  const dir = required(options, "fleet");
  // The demo runs one command: the rollback log lives next to the records
  // unless another path is given.
  const logPath = options["rollback-log"] ?? join(dir, "rollback.log");
  const rollbackLog = readRollbackLog(logPath);
  const report = attestFleet(dir, rollbackLog);
  const json = options.json === "true";
  io.stdout((json ? renderJson(report) : renderMarkdown(report)).trimEnd());
  for (const warning of report.warnings) {
    io.stderr(`relay attest: ${warning}`);
  }
  return report.exitCode;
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
      case 'rollback':
        return rollbackCommand(options, io);
      case 'ham':
        return hamCommand(options, io);
      case 'attest':
        return attestCommand(options, io);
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
