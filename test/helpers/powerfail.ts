/**
 * Power-fail harness (S7): cut the power of a device mid-update at a chosen
 * byte count, restart the VM, and keep the serial and status logs.
 *
 * The device is the writer process (powerfail-writer.ts) running relayd on a
 * disk-backed slot.cfg and slot B. The power cut is a SIGKILL: no cleanup, no
 * flush, no chance to ack the slot. The parent polls the progress journal and
 * kills the device at the first byte count at or past the target.
 *
 * Restart is the same persistent QEMU boot disk: the selector reads slot.cfg
 * from the disk (LBA 1), never from the QEMU command line. The device's
 * slot.cfg - exactly as the power cut left it - is installed on the disk
 * before the boot, and the disk is booted unchanged: the boot path decides,
 * the harness only asserts what it expects. After the boot, a fresh relayd
 * starts on that slot.cfg for the PPS capture, and the real `relay status`
 * CLI is run on it as well.
 *
 * The 0/50/90 % targets are wall-clock points in a write, so a single kill can
 * land late. Attempts are retried - each slower than the last, to widen the
 * write window - until the target is actually hit; every attempt is kept.
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  cpSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { createRelayd } from '../../src/relayd';
import { bootSlotFrom, readSlotCfg, writeSlotCfg } from '../../src/slotcfg';
import { FileSlotDevice } from '../../src/slotwriter';
import { repoRoot } from './boot';

export const POWER_FAIL_TARGETS = [0, 0.5, 0.9] as const;

/** Candidate slot size: 2x the dev image, so the slot itself never truncates. */
export const POWER_FAIL_SLOT_SIZE = 8 * 1024;
/** Sector-sized chunks, the relayd default. */
export const POWER_FAIL_CHUNK = 512;
/** Per-attempt cap: an attempt that misses is retried, never left hanging. */
const ATTEMPT_TIMEOUT_MS = 60_000;

export interface RelayStatus {
  state: string;
  signature_status: string;
  bytes_written: string;
  slot_b_ok: string;
}

export interface Attempt {
  target: number;
  attempt: number;
  /** Per-chunk pause of this attempt's device, in ms. */
  delayMs: number;
  /** bytes_written the device had published when the power was cut. */
  hitAt: number;
  /** True when the cut landed exactly on the target byte count. */
  hit: boolean;
  /** Where this attempt's device state and captures were kept. */
  dir: string;
  /** relayd log lines the device wrote before it died. */
  deviceLog: string[];
  /** slot_b_ok in the device's slot.cfg right after the cut. */
  slotBokAfterCut: string;
  /** bytes_written the cut left persisted in slot.cfg. */
  persistedBytes: string;
  /** Serial console of the restart of the same persistent disk. */
  serial: string;
  /** slot.cfg the restarted device read (checksum verdict + raw text). */
  slotCfgVerified: boolean;
  slotCfgText: string;
  /** What the restarted device reports over /pps/relay/update. */
  relay: RelayStatus;
  /** stdout of the real `relay status --slot-cfg` CLI run on the post-cut slot.cfg. */
  relayStatusCli: string;
}

export interface PowerFailRun {
  /** Where the attempts and captures were kept. */
  workDir: string;
  /** bytes_written of the target, in bytes. */
  targetBytes: number;
  /** Every attempt, misses included - the captures are kept. */
  attempts: Attempt[];
  /** The first attempt that actually hit the target, if any. */
  accepted?: Attempt;
}

let writerPath: string | undefined;
function writerModule(): string {
  if (writerPath === undefined) {
    const out = join(mkdtempSync(join(tmpdir(), 'rollback-relay-powerfail-writer-')), 'writer.mjs');
    buildSync({
      entryPoints: [new URL('./powerfail-writer.ts', import.meta.url).pathname],
      outfile: out,
      bundle: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'silent',
    });
    writerPath = out;
  }
  return writerPath;
}

/** Payload size of the dev image: the 100 % of the write. */
export function payloadSize(): number {
  return readFileSync(join(repoRoot, 'manifests', 'slot_b.img')).length;
}

/** Target byte count for a fraction of the write (0.9 -> one chunk under 100 %). */
export function targetBytes(fraction: number, size: number = payloadSize()): number {
  if (fraction <= 0) {
    return 0;
  }
  const raw = Math.floor(size * fraction);
  // The last chunk is partial: keep 90 % strictly inside the write.
  const aligned = Math.floor(raw / POWER_FAIL_CHUNK) * POWER_FAIL_CHUNK;
  return Math.min(Math.max(aligned, POWER_FAIL_CHUNK), size - POWER_FAIL_CHUNK);
}

/** A fresh device: A active, B bootable from an earlier update. */
function newDeviceDir(workDir: string, round: number): { dir: string; slotCfg: string; slotPath: string } {
  const dir = join(workDir, `attempt-${round}`);
  mkdirSync(dir, { recursive: true });
  cpSync(join(repoRoot, 'keys'), join(dir, 'keys'), { recursive: true });
  const slotCfg = join(dir, 'slot.cfg');
  // B is bootable when the write starts (it was acked by an earlier update):
  // the write clears that ack before streaming, so a cut mid-write must never
  // leave B bootable - and the restart boots whatever slot.cfg really says.
  writeSlotCfg(slotCfg, {
    slot_a_ok: '1',
    slot_b_ok: '1',
    active_slot: 'B',
    boot_count_a: '1',
    boot_count_b: '0',
    last_boot_result: 'ok',
  });
  const slotPath = join(dir, 'slot_b.raw');
  new FileSlotDevice(slotPath, POWER_FAIL_SLOT_SIZE);
  return { dir, slotCfg, slotPath };
}

interface Journal {
  log: string[];
  progress: number[];
  /** The client write to /pps/relay/update was issued. */
  began: boolean;
  ended: boolean;
}

function readJournal(path: string): Journal {
  const log: string[] = [];
  const progress: number[] = [];
  let began = false;
  let ended = false;
  if (!existsSync(path)) {
    return { log, progress, began, ended };
  }
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.startsWith('log ')) {
      log.push(line.slice(4));
    } else if (line.startsWith('progress ')) {
      progress.push(Number(line.slice('progress '.length)));
    } else if (line === 'begin') {
      began = true;
    } else if (line.startsWith('end ')) {
      ended = true;
    }
  }
  return { log, progress, began, ended };
}

/**
 * Run the device and SIGKILL it at the requested byte count.
 *
 * - target > 0: at the first published bytes_written >= target;
 * - target = 0: as soon as slot.cfg says slot B is no longer bootable, i.e.
 *   the write is armed on disk and not one chunk has been streamed yet.
 *
 * A cut is a SIGKILL: the device gets no cleanup, no flush and no chance to
 * finish. The kill is sent once, at the first poll that sees the target; the
 * device may still persist a chunk or two while the signal is delivered, and
 * those bytes are counted against this attempt - so it is a hit only when the
 * durable state ends exactly on the target. A miss is retried on a slower
 * device, which widens the window between two chunks.
 */
function runDevice(
  job: Record<string, unknown>,
  journalPath: string,
  slotCfgPath: string,
  target: number,
): Promise<void> {
  const jobPath = `${journalPath}.job.json`;
  writeFileSync(jobPath, JSON.stringify(job));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [writerModule(), jobPath], { stdio: 'ignore' });
    let done = false;
    const finish = (): void => {
      if (!done) {
        done = true;
        clearInterval(poll);
        clearTimeout(timer);
        resolve();
      }
    };
    const timer = setTimeout(() => {
      // A hung device is still a cut: kill it and wait for the exit.
      child.kill('SIGKILL');
    }, ATTEMPT_TIMEOUT_MS);
    // Polling the journal alone lags the device by a scheduler slice, which
    // is more than a whole fast write: the durable slot.cfg copy is polled
    // too, so the cut lands on the byte count the device actually persisted.
    let killedAt: number | undefined;
    const poll = setInterval(() => {
      const { progress, ended, began } = readJournal(journalPath);
      const durable = readSlotCfg(slotCfgPath).cfg;
      const last = Math.max(progress.at(-1) ?? 0, Number(durable.bytes_written ?? '0'));
      // 0 % is the start of the write itself: the update is in flight (the
      // client write was issued, the state left idle), the ack is already
      // cleared on disk (B unbootable) and not one chunk has been published.
      const armed =
        target === 0 &&
        began &&
        last === 0 &&
        durable.update_state !== undefined &&
        durable.update_state !== 'idle' &&
        durable.slot_b_ok === '0';
      const reached = target > 0 && last >= target;
      if (killedAt === undefined && (armed || reached || ended)) {
        // The kill is sent once: the device keeps running for a few more
        // instructions, and those bytes belong to this attempt too. The
        // promise settles on the exit, never on the signal, so the disk is
        // quiescent when the caller reads it.
        killedAt = last;
        clearInterval(poll);
        child.kill('SIGKILL');
      }
    }, 1);
    child.on('exit', finish);
  });
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: repoRoot }, (err) => (err ? reject(err) : resolve()));
  });
}

/**
 * Boot the persistent disk once; the serial log is the evidence, not the
 * exit code.
 *
 * The expected banner is the one the disk's OWN slot.cfg selects, through the
 * boot rule (bootSlotFrom). It is an assertion, never a write: the restart
 * boots exactly the metadata the power cut left, so if the cut had kept B
 * bootable the serial would say 'Booting slot B' and smoke_boot.sh would
 * fail - that failure is the bug the harness is looking for, not something
 * it forces away.
 */
function bootOnce(diskPath: string, serialPath: string, slotCfgPath: string): Promise<string> {
  const slotCfgSector = readFileSync(diskPath).subarray(512, 1024).toString('latin1').replace(/\0+$/, '');
  const expected = bootSlotFrom(slotCfgSector);
  return new Promise((resolve, reject) => {
    execFile(
      'bash',
      [join(repoRoot, 'scripts', 'smoke_boot.sh'), serialPath, expected],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          ROLLBACK_RELAY_DISK: diskPath,
          ROLLBACK_RELAY_REBUILD_DISK: '0',
          BOOT_TIMEOUT: '20',
        },
      },
      () => {
        try {
          resolve(readFileSync(serialPath, 'utf8'));
        } catch (err) {
          reject(err);
        }
      },
    );
  });
}

/** Run the real `relay status` CLI (through vite-node) on a slot.cfg. */
function relayStatusCli(slotCfgPath: string): string {
  const result = spawnSync(
    process.execPath,
    [join(repoRoot, 'node_modules', 'vite-node', 'vite-node.mjs'), join(repoRoot, 'bin', 'relay'), 'status', '--slot-cfg', slotCfgPath],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  return `${result.stdout ?? ''}${result.stderr ?? ''}`;
}

async function restart(
  diskPath: string,
  dir: string,
  serialPath: string,
  round: number,
): Promise<Pick<Attempt, 'serial' | 'slotCfgVerified' | 'slotCfgText' | 'relay' | 'relayStatusCli'>> {
  const serial = await bootOnce(diskPath, serialPath, join(dir, 'slot.cfg'));
  const cli = relayStatusCli(join(dir, 'slot.cfg'));
  const verified = readSlotCfg(join(dir, 'slot.cfg'));
  const slotCfgText = existsSync(join(dir, 'slot.cfg')) ? readFileSync(join(dir, 'slot.cfg'), 'utf8') : '';

  // The restarted device: relayd starts on the slot.cfg the power cut left.
  const restarted = createRelayd({ slotCfgPath: join(dir, 'slot.cfg'), log: () => {}, slotDevice: new FileSlotDevice(join(dir, 'slot_b.raw'), POWER_FAIL_SLOT_SIZE) });
  restarted.start();
  const relay: RelayStatus = {
    state: restarted.pps.read('state'),
    signature_status: restarted.pps.read('signature_status'),
    bytes_written: restarted.pps.read('bytes_written'),
    slot_b_ok: restarted.slotBok,
  };

  writeFileSync(
    join(dir, `status-${round}.log`),
    [
      ...cli
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => `relay_status ${line}`),
      `state=${relay.state}`,
      `signature_status=${relay.signature_status}`,
      `bytes_written=${relay.bytes_written}`,
      `slot_b_ok=${relay.slot_b_ok}`,
      `slot_cfg_verified=${verified.ok}`,
      ...slotCfgText
        .replace(/\0+$/, '')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => `slot_cfg ${line}`),
      ...serial
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => `serial ${line.replace(/\r$/, '')}`),
    ].join('\n') + '\n',
  );

  return { serial, slotCfgVerified: verified.ok, slotCfgText, relay, relayStatusCli: cli };
}

export interface PowerFailOptions {
  maxAttempts?: number;
  workDir?: string;
}

/**
 * Cut the power at `target` bytes, restart, and retry until the cut actually
 * lands on the target. Each attempt after the first runs a slower device, so
 * the kill has a wider window to land exactly.
 */
export async function powerFailAt(target: number, options: PowerFailOptions = {}): Promise<PowerFailRun> {
  const workDir = options.workDir ?? mkdtempSync(join(tmpdir(), 'rollback-relay-powerfail-'));
  const maxAttempts = options.maxAttempts ?? 6;
  const attempts: Attempt[] = [];

  for (let round = 0; round < maxAttempts; round += 1) {
    const { dir, slotCfg, slotPath } = newDeviceDir(workDir, round);
    const journal = join(dir, 'progress.log');
    const diskPath = join(dir, 'boot-disk.img');
    const serialPath = join(dir, 'serial.log');
    // A fast write finishes inside one poll tick, so the cut needs a window
    // wider than that: slow the device down until the kill can land exactly.
    // The 0 % cut lands in the pause before the first chunk.
    // The window before the first chunk is the narrowest of the three cut
    // points, so the 0 % device is slow from the first attempt.
    const delayMs = target === 0 ? 50 : round === 0 ? 0 : round * 20;

    // The boot disk starts on B: the restart only ends on A if the cut took
    // the ack away - exactly the claim under test.
    await run('bash', [join(repoRoot, 'scripts', 'build_boot_disk.sh'), diskPath, '1']);

    await runDevice(
      {
        slotCfg,
        slotPath,
        slotSize: POWER_FAIL_SLOT_SIZE,
        manifest: join(repoRoot, 'manifests', 'good.json'),
        payload: join(repoRoot, 'manifests', 'slot_b.img'),
        keyDir: join(dir, 'keys'),
        chunkSize: POWER_FAIL_CHUNK,
        journal,
        delayMs,
      },
      journal,
      slotCfg,
      target,
    );

    const { log, progress } = readJournal(journal);
    // The power cut is now: whatever slot.cfg holds is the durable state, and
    // the highest byte count either source saw is where the cut landed.
    const afterCut = readSlotCfg(slotCfg);
    const hitAt = Math.max(progress.at(-1) ?? 0, Number(afterCut.cfg.bytes_written ?? '0'));
    appendFileSync(join(dir, 'cut-slot.cfg'), existsSync(slotCfg) ? readFileSync(slotCfg) : '');
    // fsync the capture directory: the logs are the evidence, keep them.
    const dirFd = openSync(dir, 'r');
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }

    // Restart: the device's slot.cfg - exactly as the cut left it - is what
    // the disk carries. Nothing is rewritten to a convenient value first.
    await run('bash', [join(repoRoot, 'scripts', 'install_slot_cfg.sh'), diskPath, slotCfg]);
    const restarted = await restart(diskPath, dir, serialPath, round);

    attempts.push({
      target,
      attempt: round + 1,
      delayMs,
      hitAt,
      hit: hitAt === target && hitAt < payloadSize(),
      dir,
      deviceLog: log,
      slotBokAfterCut: afterCut.cfg.slot_b_ok,
      persistedBytes: afterCut.cfg.bytes_written ?? '0',
      ...restarted,
    });

    // A cut that lands after the whole image was written is not a cut at all.
    if (hitAt === target && hitAt < payloadSize()) {
      break;
    }
  }

  // The accepted attempt is the first one that hit; misses stay in `attempts`.
  const accepted = attempts.find((attempt) => attempt.hit);
  return { workDir, targetBytes: target, attempts, accepted };
}
