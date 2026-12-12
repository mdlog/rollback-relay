/**
 * attestation - the fleet attestation report behind `relay attest --fleet`.
 *
 * One AttestationRecord per device is a JSON file in the fleet directory
 * (attestations/<device_id>.json, ARCHITECTURE.md 4.3). A record says what the
 * device booted and what the update path did to it:
 *
 *   device_id           the device the record belongs to
 *   active_slot         slot the device booted from           (A | B)
 *   candidate_slot      slot the last update targeted         (A | B | none)
 *   manifest_hash       image_hash of the manifest involved   (sha256:<64 hex>)
 *   signature_status    PASS | FAIL | NONE | PENDING
 *   boot_count          boots of the active slot since the last ack
 *   last_rollback       RollbackEvent or null
 *   update_state        ready | rejected | incomplete_write | ... | none
 *   source              live | replay - replay records are saved captures
 *
 * The report never trusts a record blindly: a record is PASS only when its
 * signature verified, its update finished `ready` and the device is not
 * running the unproven candidate. Anything else is FAIL with the reason
 * spelled out, so a replayed bad-signature or incomplete-write capture reads
 * as the failure it was. Replay records are always labeled `source: replay`
 * in both outputs - the report must not pass a saved capture off as a live
 * device.
 *
 * Two renderings of the same records: Markdown (default, for the console and
 * the Devpost page) and JSON (`--json`, for a fleet tool).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RollbackEvent } from './slotstate';

export const SIGNATURE_STATUSES = ['PASS', 'FAIL', 'NONE', 'PENDING'] as const;
export type SignatureStatus = (typeof SIGNATURE_STATUSES)[number];

export const RECORD_SOURCES = ['live', 'replay'] as const;
export type RecordSource = (typeof RECORD_SOURCES)[number];

export const VERDICTS = ['PASS', 'FAIL'] as const;
export type Verdict = (typeof VERDICTS)[number];

export type Slot = 'A' | 'B';
export type CandidateSlot = Slot | 'none';

export interface Summary {
  total: number;
  pass: number;
  fail: number;
  live: number;
  replay: number;
}

export interface AttestationRecord {
  device_id: string;
  active_slot: Slot;
  candidate_slot: CandidateSlot;
  manifest_hash: string;
  signature_status: SignatureStatus;
  boot_count: number;
  last_rollback: RollbackEvent | null;
  update_state: string;
  /**
   * The slot the device just gave up on, when the last rollback moved the
   * device off it. Optional: without it a record only says the device is not
   * *running* the candidate, not that the candidate was abandoned.
   */
  rolled_back_from?: Slot;
  source: RecordSource;
}

/** A record plus the verdict derived from it and the reasons behind it. */
export interface EvaluatedRecord extends AttestationRecord {
  verdict: Verdict;
  /** Why the record is FAIL (empty for PASS). */
  reasons: string[];
}

export interface AttestationReport {
  /** The fleet directory the records were read from (as given). */
  fleetDir?: string;
  /** Records, sorted by device id so two runs of the same fleet are identical. */
  records: EvaluatedRecord[];
  /** Rollback events from the log and from the records, oldest first. */
  rollbackLog: RollbackEvent[];
  summary: Summary;
  verdict: Verdict;
  /** 0 all PASS, 1 any FAIL - the CLI exit code. */
  exitCode: number;
  /** Problems reading the fleet directory or individual records. */
  warnings: string[];
}

const SLOTS = new Set(['A', 'B']);
const HASH_PREFIX = 'sha256:';
const HASH_HEX_LENGTH = 64;
const HEX_DIGITS = '0123456789abcdef';

function isHash(value: string): boolean {
  if (!value.startsWith(HASH_PREFIX)) {
    return false;
  }
  const hex = value.slice(HASH_PREFIX.length);
  if (hex.length !== HASH_HEX_LENGTH) {
    return false;
  }
  for (const char of hex) {
    if (!HEX_DIGITS.includes(char)) {
      return false;
    }
  }
  return true;
}

function parseRollback(value: unknown, where: string): RollbackEvent | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${where}: last_rollback must be an object or null`);
  }
  const v = value as Record<string, unknown>;
  const from = v.from_slot;
  const to = v.to_slot;
  if (typeof from !== 'string' || !SLOTS.has(from) || typeof to !== 'string' || !SLOTS.has(to)) {
    throw new Error(`${where}: last_rollback needs from_slot/to_slot A or B`);
  }
  if (typeof v.reason !== 'string' || v.reason === '') {
    throw new Error(`${where}: last_rollback.reason is missing`);
  }
  const count = Number(v.boot_count_at_failure ?? 0);
  if (!Number.isInteger(count) || count < 0) {
    throw new Error(`${where}: last_rollback.boot_count_at_failure is not a count`);
  }
  return {
    from_slot: from as Slot,
    to_slot: to as Slot,
    reason: v.reason,
    boot_count_at_failure: count,
    timestamp: typeof v.timestamp === 'string' ? v.timestamp : '',
  };
}

/**
 * Parse one record. Unknown fields are ignored (a record may carry device
 * detail the report does not print); a missing or mistyped required field is
 * an error, because guessing would make the report lie.
 */
export function parseAttestationRecord(text: string, where = '<record>'): AttestationRecord {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new Error(`${where}: not JSON (${(err as Error).message})`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${where}: record must be a JSON object`);
  }
  const v = value as Record<string, unknown>;

  const deviceId = v.device_id;
  if (typeof deviceId !== 'string' || deviceId.trim() === '') {
    throw new Error(`${where}: device_id must be a non-empty string`);
  }
  const active = v.active_slot;
  if (typeof active !== 'string' || !SLOTS.has(active)) {
    throw new Error(`${where}: active_slot must be A or B`);
  }
  const candidate = v.candidate_slot ?? 'none';
  if (typeof candidate !== 'string' || (!SLOTS.has(candidate) && candidate !== 'none')) {
    throw new Error(`${where}: candidate_slot must be A, B or none`);
  }
  const hash = v.manifest_hash;
  if (typeof hash !== 'string' || !isHash(hash)) {
    throw new Error(`${where}: manifest_hash must be sha256:<64 lowercase hex>`);
  }
  const signature = v.signature_status;
  if (
    typeof signature !== 'string' ||
    !(SIGNATURE_STATUSES as readonly string[]).includes(signature)
  ) {
    throw new Error(`${where}: signature_status must be one of ${SIGNATURE_STATUSES.join(', ')}`);
  }
  const boots = Number(v.boot_count ?? 0);
  if (!Number.isInteger(boots) || boots < 0) {
    throw new Error(`${where}: boot_count must be a non-negative integer`);
  }
  const source = v.source;
  if (typeof source !== 'string' || !(RECORD_SOURCES as readonly string[]).includes(source)) {
    throw new Error(`${where}: source must be live or replay`);
  }
  const rolledBackFrom = v.rolled_back_from;
  if (rolledBackFrom !== undefined && (typeof rolledBackFrom !== 'string' || !SLOTS.has(rolledBackFrom))) {
    throw new Error(`${where}: rolled_back_from must be A or B`);
  }
  return {
    device_id: deviceId,
    active_slot: active as Slot,
    candidate_slot: candidate as CandidateSlot,
    manifest_hash: hash,
    signature_status: signature as SignatureStatus,
    boot_count: boots,
    last_rollback: parseRollback(v.last_rollback, where),
    update_state:
      typeof v.update_state === 'string' && v.update_state !== '' ? v.update_state : 'none',
    ...(rolledBackFrom !== undefined ? { rolled_back_from: rolledBackFrom as Slot } : {}),
    source: source as RecordSource,
  };
}

/**
 * The verdict of one record. PASS means: the manifest signature verified, the
 * update that produced this state finished `ready`, and the device is not
 * running the slot that has not been proven. A record is never PASS just
 * because it parsed.
 */
export function evaluateRecord(record: AttestationRecord): EvaluatedRecord {
  const reasons: string[] = [];
  if (record.signature_status !== 'PASS') {
    reasons.push(
      record.signature_status === 'FAIL'
        ? 'attestation mismatch: manifest signature rejected'
        : `signature_status ${record.signature_status}: manifest not verified`,
    );
  }
  if (record.update_state !== 'ready') {
    reasons.push(
      record.update_state === 'incomplete_write'
        ? 'incomplete_write: slot write did not finish and verify'
        : `update_state ${record.update_state}: update did not complete`,
    );
  }
  if (record.candidate_slot !== 'none' && record.candidate_slot === record.active_slot) {
    reasons.push(`active_slot ${record.active_slot} is the unproven candidate`);
  }
  return { ...record, verdict: reasons.length === 0 ? 'PASS' : 'FAIL', reasons };
}

/** Every `*.json` file in the fleet directory, as records. */
export function loadAttestationRecords(dir: string): {
  records: AttestationRecord[];
  warnings: string[];
} {
  const records: AttestationRecord[] = [];
  const warnings: string[] = [];
  if (!existsSync(dir)) {
    warnings.push(`no attestation records found in ${dir}`);
    return { records, warnings };
  }
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort();
  if (files.length === 0) {
    warnings.push(`no attestation records found in ${dir}`);
    return { records, warnings };
  }
  for (const name of files) {
    const path = join(dir, name);
    try {
      records.push(parseAttestationRecord(readFileSync(path, 'utf8'), name));
    } catch (err) {
      warnings.push((err as Error).message);
    }
  }
  return { records, warnings };
}

function rollbackEventsFromRecords(records: AttestationRecord[]): RollbackEvent[] {
  return records
    .map((record) => record.last_rollback)
    .filter((event): event is RollbackEvent => event !== null);
}

/** Build the report from already-parsed records plus log events. */
export function buildReport(
  records: AttestationRecord[],
  rollbackLog: RollbackEvent[] = [],
  warnings: string[] = [],
  fleetDir?: string,
): AttestationReport {
  const evaluated = records
    .map(evaluateRecord)
    .sort((a, b) => a.device_id.localeCompare(b.device_id));
  const pass = evaluated.filter((r) => r.verdict === 'PASS').length;
  const fail = evaluated.length - pass;
  // With no records there is nothing attested: that is a failure, not a pass.
  const verdict: Verdict = fail === 0 && evaluated.length > 0 ? 'PASS' : 'FAIL';
  return {
    ...(fleetDir !== undefined ? { fleetDir } : {}),
    records: evaluated,
    rollbackLog: [...rollbackLog, ...rollbackEventsFromRecords(evaluated)],
    summary: {
      total: evaluated.length,
      pass,
      fail,
      live: evaluated.filter((r) => r.source === 'live').length,
      replay: evaluated.filter((r) => r.source === 'replay').length,
    },
    verdict,
    exitCode: verdict === 'PASS' ? 0 : 1,
    warnings,
  };
}

/** Load a fleet directory and build its report. */
export function attestFleet(dir: string, rollbackLog: RollbackEvent[] = []): AttestationReport {
  const { records, warnings } = loadAttestationRecords(dir);
  return buildReport(records, rollbackLog, warnings, dir);
}

/** Short manifest column: the first 12 hex digits after `sha256:`. */
export function shortHash(hash: string): string {
  const hex = hash.startsWith(HASH_PREFIX) ? hash.slice(HASH_PREFIX.length) : hash;
  return hex.slice(0, 12);
}

function rollbackCell(event: RollbackEvent | null): string {
  return event === null ? 'none' : `${event.from_slot}->${event.to_slot} (${event.reason})`;
}

export function renderMarkdown(report: AttestationReport): string {
  const { summary } = report;
  const lines: string[] = [];
  lines.push('# Rollback Relay attestation');
  lines.push('');
  lines.push('---');
  lines.push('');
  // The command echo names the directory the report was really built from.
  lines.push(`$ relay attest --fleet ${report.fleetDir ?? './attestations'}`);
  lines.push(
    `${summary.total} records: ${summary.pass} PASS, ${summary.fail} FAIL -> exit ${report.exitCode}`,
  );
  lines.push(`(${summary.live} live, ${summary.replay} replay)`);
  lines.push('');
  lines.push(
    '| device | active | candidate | manifest | sig | boots | last rollback | source | verdict |',
  );
  lines.push('|---|---|---|---|---|---|---|---|---|');
  for (const record of report.records) {
    lines.push(
      `| ${record.device_id} | ${record.active_slot} | ${record.candidate_slot} | ${shortHash(record.manifest_hash)} | ${record.signature_status} | ${record.boot_count} | ${rollbackCell(record.last_rollback)} | ${record.source} | ${record.verdict} |`,
    );
  }
  lines.push('');
  lines.push(`=== ${report.verdict} ===`);
  for (const record of report.records) {
    if (record.verdict === 'FAIL') {
      lines.push(`- ${record.device_id} FAIL: ${record.reasons.join('; ')}`);
    }
  }
  lines.push('');
  lines.push('## Rollback log');
  lines.push('');
  if (report.rollbackLog.length === 0) {
    lines.push('no rollback events');
  } else {
    lines.push('| from -> to | reason | boots at failure | timestamp |');
    lines.push('|---|---|---|---|');
    for (const event of report.rollbackLog) {
      lines.push(
        `| ${event.from_slot} -> ${event.to_slot} | ${event.reason} | ${event.boot_count_at_failure} | ${event.timestamp} |`,
      );
    }
  }
  if (summary.replay > 0) {
    lines.push('');
    lines.push(
      `${summary.replay} of ${summary.total} records are replays of saved captures, labeled source: replay; only ${summary.live} live.`,
    );
  }
  for (const warning of report.warnings) {
    lines.push('');
    lines.push(`warning: ${warning}`);
  }
  return lines.join('\n') + '\n';
}

/**
 * JSON report: pretty-printed, 2-space indent, keys sorted at every level so
 * a diff between two runs only shows changed values.
 */
export function renderJson(report: AttestationReport): string {
  const document = {
    exit_code: report.exitCode,
    records: report.records.map((record) => ({
      active_slot: record.active_slot,
      boot_count: record.boot_count,
      candidate_slot: record.candidate_slot,
      device_id: record.device_id,
      last_rollback: record.last_rollback,
      manifest_hash: record.manifest_hash,
      reasons: record.reasons,
      rolled_back_from: record.rolled_back_from ?? null,
      signature_status: record.signature_status,
      source: record.source,
      update_state: record.update_state,
      verdict: record.verdict,
    })),
    rollback_log: report.rollbackLog,
    summary: report.summary,
    verdict: report.verdict,
    warnings: report.warnings,
  };
  return JSON.stringify(sortKeys(document), null, 2) + '\n';
}

/** Recursively sort object keys (arrays keep their order). */
export function sortKeys<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => sortKeys(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out as T;
  }
  return value;
}
