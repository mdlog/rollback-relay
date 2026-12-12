/**
 * demo - the seven-step demo, scripted end to end (T12).
 *
 * One `runDemo` call plays the demo path from BUILD_PLAN:
 *
 *   1 boot QEMU into slot A; serial shows "Booting slot A" and the slot's
 *     relayd serves a signed manifest on /pps/relay/update with PASS
 *   2 push the good manifest to slot B over PPS; bytes_written progresses
 *   3 cut the power at 50 % of the B write, restart; serial shows
 *     "Booting slot A" and `relay status` reports incomplete_write
 *   4 boot the state the cut left, push a bad-signature manifest; relayd
 *     says "attestation mismatch", slot_b_ok stays 0 and the next boot is A
 *   5 push the good manifest again; B boots and B's relayd keeps beating (a
 *     short period here - the 1 s period is proven by test/ham-rollback)
 *   6 stop the heartbeat; after exactly 3 misses HAM runs
 *     `relay rollback --reason=health_timeout`; the next boot is A
 *   7 attest the fleet: Markdown + JSON, replay records labeled
 *
 * What is real here, and what is not - because the honest limit is the point:
 *
 * - every beat drives the product's own modules: relayd and its PPS object,
 *   the manifest verifier, HAM, the slot state store, the attestation report;
 * - every console line that shows a CLI command is the CLI's real output:
 *   `relay push`, `relay status`, `relay rollback` and `relay attest` are run
 *   through bin/relay (vite-node) and their stdout is what the beat shows;
 * - booting QEMU and cutting the power belong to the host harness, injected
 *   through DemoDeps (see test/helpers/demo-env.ts);
 * - the QEMU guest is NOT QNX: it is the 16-bit fixture in boot/target.c that
 *   prints a QNX-style banner, and U-Boot is not executed on the QEMU path
 *   (boot/uboot/boot.cmd is exercised by its own test). This is stated in
 *   DEMO_LIMITATIONS and in every artifact.
 *
 * Every beat also has a fallback recording (demo/fallbacks/<beat>.json),
 * captured from a real run and labeled `source: fallback`. If a live step
 * fails at the venue, its recording is played instead - clearly labeled in
 * the artifacts. The demo never passes a replay off as a live step.
 *
 * One run writes three artifacts: serial.log (the console evidence of every
 * boot), demo.md and demo.json. The whole run has a 90 s budget.
 */
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  attestFleet,
  renderJson,
  renderMarkdown,
  sortKeys,
  type AttestationRecord,
} from './attestation';
import { recordBoot } from './boothistory';
import { HEARTBEAT_MISS_LIMIT, HamSupervisor } from './ham';
import { formatManifest, imageHash, keyIdFor, signManifest } from './manifest';
import { PPS_UPDATE_PATH, type PpsAttributes } from './pps';
import { HEARTBEAT_MS, createRelayd, type Relayd } from './relayd';
import { bootSlotFrom, readSlotCfg, writeSlotCfg } from './slotcfg';
import { FileSlotDevice, DEFAULT_SLOT_SIZE } from './slotwriter';
import { activeSlot, bootCount, readRollbackLog, rollback } from './slotstate';

/** Wall-time budget of the whole 7-step demo. */
export const DEMO_BUDGET_MS = 90_000;

/** Budget of the attestation report inside step 7 (ARCHITECTURE.md 5.5). */
export const ATTEST_BUDGET_MS = 2_000;

/** Where the fallback recordings of the live steps live, under the repo root. */
export const FALLBACK_DIR = 'demo/fallbacks';

/**
 * What the demo does NOT prove, stated in every artifact. The honest limit
 * matters more than the polish: there is one live QEMU device here, the guest
 * is a fixture and not QNX, and the fleet report has exactly one live record.
 */
export const DEMO_LIMITATIONS = [
  'the QEMU guest is NOT QNX: boot/target.c is a 16-bit fixture that prints a QNX-style banner (QNX SDP is not installed here); U-Boot is not executed on the QEMU path - boot/uboot/boot.cmd runs under its own test interpreter',
  'one live QEMU device: the fleet attestation has exactly 1 live record; the other records are replay captures labeled source: replay',
  'the fleet report is a CLI (Markdown + JSON), not a fleet server or dashboard',
  'the signer is a per-run dev ed25519 key pinned in a temp dir (the checked-in keys/signer.pub has no private half); production would keep it in an HSM',
  'HAM here is the supervisor in src/ham.ts on a fake clock, not the QNX HAM process; the boot chain is the local QEMU fixture, not Raspberry Pi hardware',
];

export interface DemoBeat {
  readonly id: number;
  readonly title: string;
}

/** The seven beats, in order. */
export const DEMO_BEATS: readonly DemoBeat[] = [
  { id: 1, title: 'boot slot A and accept the signed manifest' },
  { id: 2, title: 'push the signed manifest to slot B over PPS with progress' },
  { id: 3, title: 'cut the power at 50 % of the B write and boot A again' },
  { id: 4, title: 'reject a bad-signature manifest and stay on A' },
  { id: 5, title: 'boot the verified B and start the heartbeat' },
  { id: 6, title: 'HAM rolls back after exactly 3 missed heartbeats' },
  { id: 7, title: 'attest the fleet: Markdown + JSON with replays labeled' },
];

/** The serial log of one boot, plus the QEMU argv it was booted with. */
export interface BootCapture {
  serial: string;
  qemuArgs: string[];
}

/** A power cut in the middle of the B write, and the restart that followed. */
export interface PowerFailCapture {
  /** Byte count of the cut target (50 % of the write, chunk aligned). */
  targetBytes: number;
  /** bytes_written the device had when the power went away. */
  hitAt: number;
  /** Serial console of the restart of the same disk. */
  serial: string;
  /** What the restarted device reports over /pps/relay/update. */
  relay: { state: string; slot_b_ok: string };
  /** The device slot.cfg exactly as the power cut left it. */
  slotCfgPath: string;
  /** True when that slot.cfg still verifies (checksum intact). */
  slotCfgVerified: boolean;
}

/**
 * The environment the demo needs. The runner itself never boots anything:
 * the host harness (test/helpers/demo-env.ts) provides these.
 */
export interface DemoDeps {
  /** Repository root: manifests and the replay captures live here. */
  root: string;
  /** Scratch directory of this run (device state, keys, attestations, artifacts). */
  workDir: string;
  /**
   * Boot QEMU on a persistent disk with the given device slot.cfg installed.
   * The expected banner is derived from that slot.cfg - the boot never
   * rewrites it.
   */
  boot: (slotCfgPath: string) => BootCapture;
  /** Cut the power at `fraction` of the B write, restart, and report the capture. */
  powerFail: (fraction: number) => Promise<PowerFailCapture>;
  /** Make the post-cut state the device state (the following boots see it). */
  applyPowerFail: (capture: PowerFailCapture) => void;
}

export type DemoMode = 'live' | 'fallback' | 'capture';

export interface BeatOutcome {
  id: number;
  title: string;
  /** live = played now; fallback = a labeled recording was played. */
  source: 'live' | 'fallback';
  /** The beat's claims held (a fallback recording is a saved success). */
  ok: boolean;
  elapsedMs: number;
  status: Record<string, string>;
  serial: string;
  markdown?: string;
  json?: string;
  /** Why the live step was not used (fallback beats only). */
  fallbackReason?: string;
}

export interface DemoArtifacts {
  serial: string;
  markdown: string;
  json: string;
}

export interface DemoRun {
  startedAt: string;
  elapsedMs: number;
  budgetMs: number;
  underBudget: boolean;
  ok: boolean;
  beats: BeatOutcome[];
  limitations: string[];
  artifacts?: DemoArtifacts;
}

export interface DemoOptions {
  mode?: DemoMode;
  /** Restrict the run to these beats (tests, capture). */
  beats?: number[];
  /** Write serial.log, demo.md and demo.json here. */
  outDir?: string;
  /** Clock, injectable for tests. */
  now?: () => number;
}

// ---------------------------------------------------------------------------
// Fallback recordings
// ---------------------------------------------------------------------------

export interface FallbackRecording {
  beat: number;
  title: string;
  /** Always 'fallback': a recording is never presented as a live capture. */
  source: 'fallback';
  captured_at: string;
  ok: boolean;
  status: Record<string, string>;
  serial: string;
  markdown?: string;
  json?: string;
}

/** Path of the fallback recording of a beat. */
export function fallbackPath(root: string, beat: number): string {
  return join(root, FALLBACK_DIR, `${String(beat).padStart(2, '0')}.json`);
}

/** Read the fallback recording of a beat, if it was captured. */
export function readFallback(root: string, beat: number): FallbackRecording | undefined {
  const path = fallbackPath(root, beat);
  if (!existsSync(path)) {
    return undefined;
  }
  return JSON.parse(readFileSync(path, 'utf8')) as FallbackRecording;
}

/** Save the fallback recording of a beat from a live capture. */
export function writeFallback(root: string, outcome: BeatOutcome): string {
  const path = fallbackPath(root, outcome.id);
  mkdirSync(join(root, FALLBACK_DIR), { recursive: true });
  const recording: FallbackRecording = {
    beat: outcome.id,
    title: outcome.title,
    source: 'fallback',
    captured_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    ok: outcome.ok,
    status: outcome.status,
    serial: outcome.serial,
    ...(outcome.markdown !== undefined ? { markdown: outcome.markdown } : {}),
    ...(outcome.json !== undefined ? { json: outcome.json } : {}),
  };
  writeFileSync(path, `${JSON.stringify(sortKeys(recording), null, 2)}\n`);
  return path;
}

// ---------------------------------------------------------------------------
// The real CLI
// ---------------------------------------------------------------------------

/** One run of the real relay CLI (bin/relay, through vite-node). */
export interface CliRun {
  argv: string[];
  status: number;
  stdout: string;
  stderr: string;
}

/** The command line as the console shows it. */
export function cliLine(argv: string[], root: string): string {
  return `$ relay ${argv
    .map((arg) => {
      const rel = relative(root, arg);
      return rel.startsWith('..') || arg.startsWith('--') || !arg.includes('/') ? arg : rel;
    })
    .join(' ')}`;
}

/**
 * The console block of a CLI run: the command, then its real output.
 *
 * `workDir` is the run's scratch directory: it is shown as `work/` so a
 * checked-in recording never names a temp path from the machine that made it.
 */
export function cliBlock(run: CliRun, root: string, workDir?: string): string[] {
  const out = `${run.stdout}${run.stderr}`.replace(/\n+$/, '');
  const lines = [cliLine(run.argv, root), ...(out === '' ? [] : out.split('\n')), `(exit ${run.status})`];
  return workDir === undefined
    ? lines
    : lines.map((line) => line.split(workDir).join('work'));
}

// ---------------------------------------------------------------------------
// The demo device: one slot.cfg and one candidate slot, used by beats 2, 4-7
// ---------------------------------------------------------------------------

interface PushResult {
  state: string;
  signatureStatus: string;
  bytesWritten: string;
  /** Every bytes_written value relayd published, in order. */
  progress: string[];
  log: string[];
  relayd: Relayd;
}

/**
 * The device the demo updates: a durable slot.cfg and a file-backed slot B.
 * It is the same device across beats, so a later beat sees what an earlier
 * one did to it - exactly like a device that is updated, rolled back and
 * attested without a reflash.
 */
class DemoDevice {
  readonly dir: string;
  readonly slotCfg: string;
  readonly slotPath: string;

  constructor(workDir: string) {
    this.dir = join(workDir, 'device');
    mkdirSync(this.dir, { recursive: true });
    this.slotCfg = join(this.dir, 'slot.cfg');
    this.slotPath = join(this.dir, 'slot_b.raw');
    writeSlotCfg(this.slotCfg, {
      slot_a_ok: '1',
      slot_b_ok: '0',
      active_slot: 'A',
      boot_count_a: '1',
      boot_count_b: '0',
      last_boot_result: 'ok',
    });
    new FileSlotDevice(this.slotPath, DEFAULT_SLOT_SIZE);
  }

  /** Push one manifest through /pps/relay/update, as `relay push` does. */
  push(
    root: string,
    keyDir: string,
    manifest: string,
    payload: string,
    options: { heartbeatMs?: number; onHeartbeat?: () => void } = {},
  ): PushResult {
    const log: string[] = [];
    const progress: string[] = [];
    const relayd = createRelayd({
      slot: 'B',
      root,
      keyDir,
      slotCfgPath: this.slotCfg,
      slotDevice: new FileSlotDevice(this.slotPath, DEFAULT_SLOT_SIZE),
      log: (line) => log.push(line),
      ...options,
    });
    relayd.start();
    relayd.pps.onPublish((delta: PpsAttributes) => {
      if (delta.bytes_written !== undefined) {
        progress.push(delta.bytes_written);
      }
    });
    relayd.pps.write(`manifest=${manifest}\npayload=${payload}\nslot=B\n`);
    return {
      state: relayd.state,
      signatureStatus: relayd.pps.read('signature_status'),
      bytesWritten: relayd.pps.read('bytes_written'),
      progress,
      log,
      relayd,
    };
  }
}

// ---------------------------------------------------------------------------
// The beats
// ---------------------------------------------------------------------------

interface BeatCapture {
  ok: boolean;
  status: Record<string, string>;
  serial?: string;
  /** Console lines of a beat that boots nothing (relayd, HAM, attest). */
  console?: string[];
  markdown?: string;
  json?: string;
}

interface BeatContext {
  deps: DemoDeps;
  device: DemoDevice;
  /** Manifest and payload of the good update (signed by the run's dev key). */
  good: string;
  /** The same manifest with its signature corrupted. */
  bad: string;
  payload: string;
  keyDir: string;
  /** Scratch dir of this run (manifests, CLI output). */
  workDir: string;
  /** Run the real relay CLI with these arguments. */
  relay: (args: string[]) => CliRun;
}

/**
 * The manifests the demo pushes, signed for this run.
 *
 * keys/signer.pub is pinned but has no private half in the repo, so the run
 * generates a throwaway ed25519 pair, pins its public half in the run's key
 * dir and signs the good manifest with it. The bad manifest is the same
 * document with one base64 character of its signature changed: it parses,
 * names a pinned key, and only the signature check can reject it.
 */
function prepareManifests(deps: DemoDeps): { good: string; bad: string; keyDir: string; payload: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keyDir = join(deps.workDir, 'keys');
  mkdirSync(keyDir, { recursive: true });
  writeFileSync(join(keyDir, 'dev.pub'), publicKey.export({ type: 'spki', format: 'pem' }));

  const payloadPath = join(deps.root, 'manifests', 'slot_b.img');
  const payload = readFileSync(payloadPath);
  const signed = signManifest(
    {
      image_hash: imageHash(payload),
      signer_key_id: keyIdFor(publicKey),
      slot: 'B',
      timestamp: '2026-12-12T00:00:00Z',
      version: 1,
    },
    privateKey,
  );
  const good = join(deps.workDir, 'good.json');
  writeFileSync(good, formatManifest(signed));

  const first = signed.ed25519_signature[0];
  const tampered = { ...signed, ed25519_signature: (first === 'A' ? 'B' : 'A') + signed.ed25519_signature.slice(1) };
  const bad = join(deps.workDir, 'bad-signature.json');
  writeFileSync(bad, formatManifest(tampered));
  return { good, bad, keyDir, payload: payloadPath };
}

/** The slot a serial log says booted, if any. */
function serialSlot(serial: string): 'A' | 'B' | undefined {
  const match = /Booting slot ([AB])/.exec(serial);
  return match === null ? undefined : (match[1] as 'A' | 'B');
}

/** The `key=value` field of a CLI output, e.g. update_state=incomplete_write. */
function cliField(run: CliRun, key: string): string | undefined {
  return new RegExp(`(?:^|\\n)${key}=(\\S+)`).exec(run.stdout)?.[1];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function beat1(ctx: BeatContext): Promise<BeatCapture> {
  const boot = ctx.deps.boot(ctx.device.slotCfg);
  // The slot's own relayd serves the update object: that is where the
  // manifest is accepted or rejected, not in this host process.
  const push = ctx.device.push(ctx.deps.root, ctx.keyDir, ctx.good, ctx.payload);
  const slot = serialSlot(boot.serial);
  // The slot is never a launcher argument: the QEMU argv must not carry one.
  const slotArg = boot.qemuArgs.find((arg) => /^slot/i.test(arg));
  return {
    serial: boot.serial,
    status: {
      serial_slot: slot ?? 'none',
      pps_object: PPS_UPDATE_PATH,
      pps_state: push.state,
      signature_status: push.signatureStatus,
      // The run's own signed manifest: named by what it is, never by a temp path.
      manifest: 'good.json (signed for this run)',
      qemu_slot_argument: slotArg ?? 'none',
    },
    ok: slot === 'A' && push.state === 'ready' && push.signatureStatus === 'PASS' && slotArg === undefined,
  };
}

async function beat2(ctx: BeatContext): Promise<BeatCapture> {
  const push = ctx.device.push(ctx.deps.root, ctx.keyDir, ctx.good, ctx.payload);
  const cfg = readSlotCfg(ctx.device.slotCfg).cfg;
  // The same push through the real CLI, on a copy of the device state.
  const cliDir = join(ctx.workDir, 'beat2');
  mkdirSync(cliDir, { recursive: true });
  const cliCfg = join(cliDir, 'slot.cfg');
  writeSlotCfg(cliCfg, { slot_a_ok: '1', slot_b_ok: '0', active_slot: 'A', boot_count_a: '1', boot_count_b: '0', last_boot_result: 'ok' });
  const cli = ctx.relay(['push', '--slot', 'B', '--manifest', ctx.good, '--payload', ctx.payload, '--slot-cfg', cliCfg, '--root', ctx.deps.root, '--key-dir', ctx.keyDir]);
  const cliProgress = cli.stdout.split('\n').filter((line) => line.startsWith('progress bytes_written='));
  return {
    console: [
      ...cliBlock(cli, ctx.deps.root, ctx.workDir),
      `pps ${PPS_UPDATE_PATH}: state=${push.state} signature_status=${push.signatureStatus} bytes_written=${push.bytesWritten}`,
      `progress published: ${push.progress.join(',')}`,
    ],
    status: {
      pps_object: PPS_UPDATE_PATH,
      state: push.state,
      signature_status: push.signatureStatus,
      bytes_written: push.bytesWritten,
      progress: push.progress.join(','),
      cli_exit: String(cli.status),
      cli_progress_lines: String(cliProgress.length),
      slot_b_ok: cfg.slot_b_ok,
      manifest_hash: cfg.manifest_hash ?? 'none',
    },
    ok:
      push.state === 'ready' &&
      push.signatureStatus === 'PASS' &&
      cfg.slot_b_ok === '1' &&
      push.progress.length > 1 &&
      cli.status === 0 &&
      cliProgress.length > 1,
  };
}

async function beat3(ctx: BeatContext): Promise<BeatCapture> {
  const cut = await ctx.deps.powerFail(0.5);
  // The post-cut state becomes the device state: beat 4 boots it.
  ctx.deps.applyPowerFail(cut);
  // `relay status` is the real CLI, on a copy of the slot.cfg the cut left:
  // the CLI only reads, but the device state stays exactly as the cut left it.
  const cliDir = join(ctx.workDir, 'beat3');
  mkdirSync(cliDir, { recursive: true });
  const cliCfg = join(cliDir, 'slot.cfg');
  copyFileSync(cut.slotCfgPath, cliCfg);
  const status = ctx.relay(['status', '--slot-cfg', cliCfg]);
  const slot = serialSlot(cut.serial);
  const cliState = cliField(status, 'update_state');
  // The artifact names the slot.cfg by what it is, not by a temp path from
  // the machine that captured it.
  const statusLines = cliBlock(status, ctx.deps.root, ctx.workDir);
  statusLines[0] = statusLines[0].replace(cliCfg, 'slot.cfg (as the power cut left it)');
  return {
    serial: `${cut.serial}\n${statusLines.join('\n')}\n`,
    status: {
      target_bytes: String(cut.targetBytes),
      hit_at: String(cut.hitAt),
      serial_slot: slot ?? 'none',
      relay_state: cut.relay.state,
      cli_update_state: cliState ?? 'none',
      slot_b_ok: cut.relay.slot_b_ok,
      slot_cfg_verified: String(cut.slotCfgVerified),
      repair: 'none (no fsck, no reflash)',
    },
    ok:
      slot === 'A' &&
      cut.hitAt === cut.targetBytes &&
      cut.relay.state === 'incomplete_write' &&
      // The CLI reports the update as unfinished - the exact state word
      // depends on where the cut landed (verifying / writing / incomplete).
      cliState !== undefined &&
      cliState !== 'idle' &&
      cliState !== 'ready' &&
      cut.relay.slot_b_ok === '0' &&
      cut.slotCfgVerified,
  };
}

async function beat4(ctx: BeatContext): Promise<BeatCapture> {
  // The device state is what the earlier beats left: B was acked by beat 2.
  const before = readSlotCfg(ctx.device.slotCfg).cfg.slot_b_ok;
  const push = ctx.device.push(ctx.deps.root, ctx.keyDir, ctx.bad, ctx.payload);
  const after = readSlotCfg(ctx.device.slotCfg).cfg.slot_b_ok;
  const mismatch = push.log.some((line) => line.includes('attestation mismatch'));
  const boot = ctx.deps.boot(ctx.device.slotCfg);
  const slot = serialSlot(boot.serial);
  return {
    serial: boot.serial,
    status: {
      slot_b_ok_before: before,
      state: push.state,
      signature_status: push.signatureStatus,
      attestation: mismatch ? 'mismatch' : 'accepted',
      slot_b_ok_after: after,
      next_boot: slot ?? 'none',
    },
    ok:
      before === '1' &&
      mismatch &&
      push.state === 'rejected' &&
      push.signatureStatus === 'FAIL' &&
      after === '0' &&
      slot === 'A',
  };
}

async function beat5(ctx: BeatContext): Promise<BeatCapture> {
  let heartbeats = 0;
  // A short period so the demo does not wait a second per beat. The period
  // relayd promises on a device is HEARTBEAT_MS (1 s); the 1 s period itself
  // is proven by test/ham-rollback with a fake clock.
  const push = ctx.device.push(ctx.deps.root, ctx.keyDir, ctx.good, ctx.payload, {
    heartbeatMs: heartbeatMs(),
    onHeartbeat: () => {
      heartbeats += 1;
    },
  });
  // The boot happens while relayd is still beating: B's relayd is alive.
  const bootRecord = recordBoot(ctx.device.slotCfg, 'B');
  const boot = ctx.deps.boot(ctx.device.slotCfg);
  const slot = serialSlot(boot.serial);
  const beatsAtBoot = heartbeats;
  await sleep(60);
  const beatsAfterBoot = heartbeats;
  push.relayd.stopHeartbeat();
  return {
    serial: boot.serial,
    console: [
      `relayd: heartbeat every ${heartbeatMs()} ms (device period ${HEARTBEAT_MS} ms): ${beatsAtBoot} beats before the B boot, ${beatsAfterBoot} after it`,
      ...push.log,
    ],
    status: {
      state: push.state,
      slot_b_ok: readSlotCfg(ctx.device.slotCfg).cfg.slot_b_ok,
      heartbeat_period_ms: String(HEARTBEAT_MS),
      demo_heartbeat_period_ms: String(heartbeatMs()),
      heartbeats_before_boot: String(beatsAtBoot),
      heartbeats_after_boot: String(beatsAfterBoot),
      boot_count_b: String(bootRecord.bootCount),
      next_boot: slot ?? 'none',
    },
    ok:
      push.state === 'ready' &&
      slot === 'B' &&
      beatsAtBoot >= 1 &&
      beatsAfterBoot > beatsAtBoot &&
      HEARTBEAT_MS === 1_000,
  };
}

/** The demo's short heartbeat period (see beat 5). */
function heartbeatMs(): number {
  return 20;
}

async function beat6(ctx: BeatContext): Promise<BeatCapture> {
  const rollbackLog = join(ctx.device.dir, 'rollback.log');
  let t = 0;
  const ham = new HamSupervisor({
    now: () => t,
    rollback: (reason) => runRollback(ctx, reason, rollbackLog),
    log: () => {},
  });
  const hamLog: string[] = [];
  ham.beat();
  for (let i = 0; i < HEARTBEAT_MISS_LIMIT; i += 1) {
    t += HEARTBEAT_MS;
    const status = ham.tick();
    hamLog.push(`ham: t=${t} ms misses=${status.misses}/${HEARTBEAT_MISS_LIMIT} rolled_back=${status.rolledBack}`);
  }
  const bootCountB = Number(readSlotCfg(ctx.device.slotCfg).cfg.boot_count_b ?? '0');
  const cfg = readSlotCfg(ctx.device.slotCfg).cfg;
  const boot = ctx.deps.boot(ctx.device.slotCfg);
  const slot = serialSlot(boot.serial);
  // After a rollback the device boots A: the reason and B's boot count are
  // in slot.cfg, which `relay status` prints - the CLI is the reader here.
  const status = ctx.relay(['status', '--slot-cfg', ctx.device.slotCfg]);
  const reason = cliField(status, 'last_rollback_reason') ?? 'none';
  const serialBootCountB = /boot_count_b=(\d+)/.exec(status.stdout)?.[1] ?? 'none';
  const events = readRollbackLog(rollbackLog);
  const statusLines = cliBlock(status, ctx.deps.root, ctx.workDir);
  statusLines[0] = statusLines[0].replace(ctx.device.slotCfg, 'slot.cfg');
  return {
    serial: `${boot.serial}\n${statusLines.join('\n')}\n`,
    console: [
      ...hamLog,
      ...events.map((event) => `rollback ${event.from_slot}->${event.to_slot} ${event.reason}`),
    ],
    status: {
      misses: String(ham.status.misses),
      miss_limit: String(HEARTBEAT_MISS_LIMIT),
      rolled_back: String(ham.status.rolledBack),
      rollback_reason: ham.status.reason ?? 'none',
      slot_b_ok: cfg.slot_b_ok,
      active_slot: cfg.active_slot,
      rollback_events: String(events.length),
      next_boot: slot ?? 'none',
      serial_rollback_reason: reason,
      serial_boot_count_b: serialBootCountB,
    },
    ok:
      ham.status.rolledBack &&
      cfg.slot_b_ok === '0' &&
      slot === 'A' &&
      reason === 'health_timeout' &&
      events.length === 1 &&
      events[0].reason === 'health_timeout' &&
      // The boot count is bounded by the policy, not by "3 or less".
      bootCountB <= 3 &&
      Number(serialBootCountB) === bootCountB,
  };
}

/**
 * What HAM runs: `relay rollback --reason=<reason>` through the real CLI, on
 * the device's slot.cfg. (The CLI appends the event to rollback.log.)
 */
function runRollback(ctx: BeatContext, reason: string, rollbackLog: string): void {
  const run = ctx.relay(['rollback', `--reason=${reason}`, '--slot-cfg', ctx.device.slotCfg, '--rollback-log', rollbackLog]);
  if (run.status !== 0) {
    throw new Error(`relay rollback failed (exit ${run.status}): ${run.stderr}`);
  }
}

async function beat7(ctx: BeatContext): Promise<BeatCapture> {
  const fleetDir = join(ctx.deps.workDir, 'attestations');
  mkdirSync(fleetDir, { recursive: true });
  const cfg = readSlotCfg(ctx.device.slotCfg).cfg;
  const events = readRollbackLog(join(ctx.device.dir, 'rollback.log'));

  // The one live record: this demo device, as it stands after step 6. A
  // signature that is not PASS is FAIL when it was rejected and NONE when it
  // never verified - a rejection must not be reported as "no signature".
  const signature = cfg.signature_status === 'PASS' ? 'PASS' : cfg.signature_status === 'FAIL' ? 'FAIL' : 'NONE';
  const live: AttestationRecord = {
    device_id: 'qnx-dev-01',
    active_slot: activeSlot(cfg),
    candidate_slot: 'B',
    manifest_hash: cfg.manifest_hash ?? imageHash(readFileSync(ctx.payload)),
    signature_status: signature,
    boot_count: bootCount(cfg, activeSlot(cfg)),
    last_rollback: events.at(-1) ?? null,
    update_state: cfg.update_state ?? 'none',
    source: 'live',
  };
  writeFileSync(join(fleetDir, 'qnx-dev-01.json'), `${JSON.stringify(live, null, 2)}\n`);

  // The replay captures S9 saved: a bad signature and an incomplete write.
  // There is only one live device, so the rest of the fleet is labeled replay.
  const fixtures = join(ctx.deps.root, 'test', 'fixtures', 'attestations');
  copyFileSync(join(fixtures, 'bad-signature', 'qnx-dev-02.json'), join(fleetDir, 'qnx-dev-02.json'));
  copyFileSync(join(fixtures, 'incomplete-write', 'qnx-dev-03.json'), join(fleetDir, 'qnx-dev-03.json'));

  const started = performance.now();
  const md = ctx.relay(['attest', '--fleet', fleetDir]);
  const jsonRun = ctx.relay(['attest', '--fleet', fleetDir, '--json']);
  const elapsedMs = performance.now() - started;
  const markdown = md.stdout.trimEnd();
  const json = jsonRun.stdout.trimEnd();
  const report = attestFleet(fleetDir);
  const liveRecord = report.records.find((record) => record.device_id === 'qnx-dev-01');

  return {
    markdown,
    json,
    console: [
      ...cliBlock(md, ctx.deps.root).map((line) => line.replace(fleetDir, 'attestations')),
      `$ relay attest --fleet attestations --json`,
      `(${json.split('\n').length} lines of JSON, exit ${jsonRun.status})`,
    ],
    status: {
      // Relative to the run's scratch dir: the artifact is checked in and
      // must not name a temp path from the machine that captured it.
      fleet_dir: relative(ctx.deps.workDir, fleetDir),
      records: String(report.summary.total),
      pass: String(report.summary.pass),
      fail: String(report.summary.fail),
      live: String(report.summary.live),
      replay: String(report.summary.replay),
      live_signature: liveRecord?.signature_status ?? 'none',
      live_verdict: liveRecord?.verdict ?? 'none',
      exit_code: String(md.status),
      elapsed_ms: elapsedMs.toFixed(1),
      budget_ms: String(ATTEST_BUDGET_MS),
      replay_labeled: markdown.includes('| replay |') ? 'yes' : 'no',
    },
    ok:
      report.summary.total === 3 &&
      report.summary.live === 1 &&
      report.summary.replay === 2 &&
      markdown.includes('| replay |') &&
      md.status === report.exitCode &&
      jsonRun.status === report.exitCode &&
      elapsedMs < ATTEST_BUDGET_MS,
  };
}

const BEAT_PLAYERS: Record<number, (ctx: BeatContext) => Promise<BeatCapture>> = {
  1: beat1,
  2: beat2,
  3: beat3,
  4: beat4,
  5: beat5,
  6: beat6,
  7: beat7,
};

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

function fallbackOutcome(root: string, beat: DemoBeat, reason: string): BeatOutcome {
  const recording = readFallback(root, beat.id);
  if (recording === undefined) {
    throw new Error(
      `beat ${beat.id}: no fallback recording at ${fallbackPath(root, beat.id)} (${reason})`,
    );
  }
  return {
    id: beat.id,
    title: beat.title,
    source: 'fallback',
    ok: recording.ok,
    elapsedMs: 0,
    status: {
      ...recording.status,
      fallback_file: relative(root, fallbackPath(root, beat.id)),
      fallback_reason: reason,
    },
    serial: recording.serial,
    ...(recording.markdown !== undefined ? { markdown: recording.markdown } : {}),
    ...(recording.json !== undefined ? { json: recording.json } : {}),
    fallbackReason: reason,
  };
}

/**
 * Play the demo. `mode`:
 *
 * - `live` (default): play every beat for real; a beat whose claims do not
 *   hold - or that throws - is replaced by its labeled fallback recording;
 * - `fallback`: play every beat from its recording (a venue with no QEMU);
 * - `capture`: play live and save each beat's recording, failing loudly
 *   instead of falling back - a recording is only ever a real capture.
 */
export async function runDemo(deps: DemoDeps, options: DemoOptions = {}): Promise<DemoRun> {
  const mode = options.mode ?? 'live';
  const now = options.now ?? (() => Date.now());
  const selected = options.beats ?? DEMO_BEATS.map((beat) => beat.id);
  const startedAt = now();
  const selectedBeats = DEMO_BEATS.filter((candidate) => selected.includes(candidate.id));
  // In live mode a beat without a recording would fail at the end of the
  // run, after doing real device work: fail before anything runs instead.
  if (mode === 'live') {
    for (const beat of selectedBeats) {
      if (readFallback(deps.root, beat.id) === undefined) {
        throw new Error(`beat ${beat.id}: no fallback recording at ${fallbackPath(deps.root, beat.id)}`);
      }
    }
  }
  const device = new DemoDevice(deps.workDir);
  const manifests = prepareManifests(deps);
  const relay = (args: string[]): CliRun => {
    const result = spawnSync(
      process.execPath,
      [join(deps.root, 'node_modules', 'vite-node', 'vite-node.mjs'), join(deps.root, 'bin', 'relay.ts'), ...args],
      { cwd: deps.root, encoding: 'utf8' },
    );
    return { argv: args, status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
  const ctx: BeatContext = {
    deps,
    device,
    good: manifests.good,
    bad: manifests.bad,
    payload: manifests.payload,
    keyDir: manifests.keyDir,
    workDir: deps.workDir,
    relay,
  };

  const beats: BeatOutcome[] = [];
  for (const beat of selectedBeats) {
    const beatStarted = now();
    if (mode === 'fallback') {
      beats.push(fallbackOutcome(deps.root, beat, 'fallback mode: no live device'));
      continue;
    }

    let live: BeatCapture | undefined;
    let failure: string | undefined;
    try {
      live = await BEAT_PLAYERS[beat.id](ctx);
    } catch (err) {
      failure = (err as Error).message;
    }
    if (live !== undefined && live.ok) {
      const outcome: BeatOutcome = {
        id: beat.id,
        title: beat.title,
        source: 'live',
        ok: true,
        elapsedMs: now() - beatStarted,
        status: live.status,
        // Every beat has console evidence: a beat that boots nothing echoes
        // the device lines it ran (relayd, HAM, attest), so its recording is
        // readable on the serial artifact too.
        serial: live.serial ?? [`step ${beat.id} - ${beat.title}`, ...(live.console ?? [])].join('\n') + '\n',
        ...(live.markdown !== undefined ? { markdown: live.markdown } : {}),
        ...(live.json !== undefined ? { json: live.json } : {}),
      };
      if (mode === 'capture') {
        writeFallback(deps.root, outcome);
      }
      beats.push(outcome);
      continue;
    }

    const reason = failure ?? `live step did not hold: ${JSON.stringify(live?.status ?? {})}`;
    if (mode === 'capture') {
      throw new Error(`beat ${beat.id} failed while capturing a fallback: ${reason}`);
    }
    const outcome = fallbackOutcome(deps.root, beat, reason);
    outcome.elapsedMs = now() - beatStarted;
    beats.push(outcome);
  }

  const elapsedMs = now() - startedAt;
  const run: DemoRun = {
    startedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    elapsedMs,
    budgetMs: DEMO_BUDGET_MS,
    underBudget: elapsedMs < DEMO_BUDGET_MS,
    ok: beats.every((beat) => beat.ok),
    beats,
    limitations: [...DEMO_LIMITATIONS],
  };
  if (options.outDir !== undefined) {
    run.artifacts = writeArtifacts(run, options.outDir);
  }
  return run;
}

// ---------------------------------------------------------------------------
// Artifacts: serial.log, demo.md, demo.json
// ---------------------------------------------------------------------------

function beatHeading(beat: { id: number; title: string; source: 'live' | 'fallback' }): string {
  return `step ${beat.id} - ${beat.title} [${beat.source}]`;
}

/** The serial evidence of every boot, one block per beat. */
export function renderSerialLog(run: DemoRun): string {
  const blocks: string[] = [];
  for (const beat of run.beats) {
    if (beat.serial === '') {
      continue;
    }
    blocks.push(`=== ${beatHeading(beat)} ===`);
    blocks.push(beat.serial.replace(/\r\n/g, '\n').replace(/\n+$/, ''));
    blocks.push('');
  }
  return blocks.join('\n');
}

export function renderDemoMarkdown(run: DemoRun): string {
  const lines: string[] = [];
  const live = run.beats.filter((beat) => beat.source === 'live').length;
  const fallback = run.beats.length - live;
  lines.push('# Rollback Relay demo');
  lines.push('');
  lines.push(
    `${run.beats.length} steps in ${run.elapsedMs} ms (budget ${run.budgetMs} ms): ${run.ok ? 'PASS' : 'FAIL'} - ${live} live, ${fallback} fallback.`,
  );
  lines.push('');
  lines.push('| step | what | source | ok | ms |');
  lines.push('|---|---|---|---|---|');
  for (const beat of run.beats) {
    lines.push(
      `| ${beat.id} | ${beat.title} | ${beat.source} | ${beat.ok ? 'PASS' : 'FAIL'} | ${beat.elapsedMs} |`,
    );
  }
  lines.push('');
  for (const beat of run.beats) {
    lines.push(`## ${beatHeading(beat)}`);
    lines.push('');
    if (beat.fallbackReason !== undefined) {
      lines.push(`> Fallback: the live step was not used (${beat.fallbackReason}).`);
      lines.push('');
    }
    for (const [key, value] of Object.entries(beat.status)) {
      lines.push(`- ${key}: ${value}`);
    }
    if (beat.serial !== '') {
      lines.push('');
      lines.push('```');
      lines.push(beat.serial.replace(/\r\n/g, '\n').replace(/\n+$/, ''));
      lines.push('```');
    }
    if (beat.markdown !== undefined) {
      lines.push('');
      lines.push(beat.markdown.trimEnd());
    }
    lines.push('');
  }
  lines.push('## Limits');
  lines.push('');
  for (const limitation of run.limitations) {
    lines.push(`- ${limitation}`);
  }
  lines.push('');
  return lines.join('\n');
}

export function renderDemoJson(run: DemoRun): string {
  const document = {
    budget_ms: run.budgetMs,
    elapsed_ms: run.elapsedMs,
    ok: run.ok,
    started_at: run.startedAt,
    under_budget: run.underBudget,
    limitations: run.limitations,
    beats: run.beats.map((beat) => ({
      elapsed_ms: beat.elapsedMs,
      fallback_reason: beat.fallbackReason ?? null,
      id: beat.id,
      ok: beat.ok,
      serial: beat.serial,
      source: beat.source,
      status: beat.status,
      title: beat.title,
      ...(beat.json !== undefined ? { report: JSON.parse(beat.json) as unknown } : {}),
    })),
  };
  return `${JSON.stringify(sortKeys(document), null, 2)}\n`;
}

/** Write the three artifacts of a run into `dir`. */
export function writeArtifacts(run: DemoRun, dir: string): DemoArtifacts {
  mkdirSync(dir, { recursive: true });
  const artifacts: DemoArtifacts = {
    serial: join(dir, 'serial.log'),
    markdown: join(dir, 'demo.md'),
    json: join(dir, 'demo.json'),
  };
  writeFileSync(artifacts.serial, renderSerialLog(run));
  writeFileSync(artifacts.markdown, renderDemoMarkdown(run));
  writeFileSync(artifacts.json, renderDemoJson(run));
  return artifacts;
}

// ---------------------------------------------------------------------------
// The real slice: no mock data
// ---------------------------------------------------------------------------

/** The mock-data module name, built at runtime so this file never matches itself. */
const MOCK_DATA_MODULE = ['mock', 'data'].join('-');

// The quote right after `from`/`require(` is what tells an import from prose.
const MOCK_DATA_IMPORTS = [
  new RegExp(`\\bfrom\\s*['"][^'"]*${MOCK_DATA_MODULE}`),
  new RegExp(`\\bimport\\s*\\(\\s*['"][^'"]*${MOCK_DATA_MODULE}`),
  new RegExp(`\\brequire\\s*\\(\\s*['"][^'"]*${MOCK_DATA_MODULE}`),
];

/** Drop the comment part of a line, so prose about a module is not an import. */
function stripComment(line: string): string {
  const trimmed = line.trim();
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
    return '';
  }
  return line;
}

const SOURCE_FILE_RE = /\.(ts|tsx|mts|js|mjs)$/;

/**
 * Every import of a mock-data module in the given source trees.
 *
 * The demo is the real slice of the product: it runs the device's own
 * modules on real files, so an import of `src/lib/mock-data` anywhere in
 * these trees is a bug, not a shortcut. Comments and prose are ignored - only
 * an actual import statement matches.
 */
export function findMockDataImports(
  root: string,
  dirs: string[] = ['src', 'bin', 'scripts', 'test'],
): string[] {
  const hits: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) {
      return;
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') {
          walk(path);
        }
        continue;
      }
      if (!SOURCE_FILE_RE.test(entry.name)) {
        continue;
      }
      for (const raw of readFileSync(path, 'utf8').split('\n')) {
        const line = stripComment(raw);
        if (MOCK_DATA_IMPORTS.some((pattern) => pattern.test(line))) {
          hits.push(`${relative(root, path)}: ${line.trim()}`);
        }
      }
    }
  };
  for (const dir of dirs) {
    walk(join(root, dir));
  }
  return hits;
}
