/**
 * ham - the supervisor that watches relayd's heartbeat and rolls the device
 * back when it stops.
 *
 * This is HAM's job on a QNX target: HAM supervises *processes*, not boot
 * images. It never selects the boot slot. When relayd is unhealthy it runs
 * `relay rollback`, which clears the candidate slot's ok flag in slot.cfg;
 * the boot path (U-Boot / stage1) is what then boots the other slot.
 *
 * The heartbeat is 1 s, and a miss is one full period with no beat. Exactly
 * HEARTBEAT_MISS_LIMIT misses in a row - no more, no fewer - trigger the
 * rollback `--reason=health_timeout`. A beat at any point before the last
 * miss resets the count: a slow but alive relayd is not rolled back.
 *
 * Time is injected (`now`), so the tests drive the whole watchdog with a fake
 * clock instead of sleeping, and the timer is optional: without it the
 * supervisor is driven by `tick()` alone.
 */
/** Heartbeat period relayd promises, in ms. */
export const HEARTBEAT_PERIOD_MS = 1_000;

/** Consecutive misses that make HAM roll back. */
export const HEARTBEAT_MISS_LIMIT = 3;

export interface HamOptions {
  /** Clock, default Date.now. Tests pass a fake one. */
  now?: () => number;
  /** Runs `relay rollback --reason=<reason>`; the supervisor never writes the slot itself. */
  rollback: (reason: string) => void;
  /** Reason passed to relay rollback on a health timeout. */
  reason?: string;
  /** Log sink, default console.log lines prefixed `ham:`. */
  log?: (line: string) => void;
}

export interface HamStatus {
  /** Consecutive misses so far (0 after a beat). */
  misses: number;
  /** True once HAM ran the rollback. */
  rolledBack: boolean;
  /** The reason HAM rolled back with. */
  reason?: string;
  /** Timestamp of the last beat, in clock ms. */
  lastBeat?: number;
}

export class HamSupervisor {
  readonly periodMs = HEARTBEAT_PERIOD_MS;
  readonly missLimit = HEARTBEAT_MISS_LIMIT;
  private readonly now: () => number;
  private readonly rollback: (reason: string) => void;
  private readonly reason: string;
  private readonly log: (line: string) => void;
  private lastBeat: number | undefined;
  private misses = 0;
  private rolledBack = false;
  private rollbackReason: string | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: HamOptions) {
    this.now = options.now ?? Date.now;
    this.rollback = options.rollback;
    this.reason = options.reason ?? 'health_timeout';
    this.log = options.log ?? ((line) => console.log(line));
  }

  get status(): HamStatus {
    return {
      misses: this.misses,
      rolledBack: this.rolledBack,
      ...(this.rollbackReason !== undefined ? { reason: this.rollbackReason } : {}),
      ...(this.lastBeat !== undefined ? { lastBeat: this.lastBeat } : {}),
    };
  }

  /** relayd is alive: record the beat and clear the miss count. */
  beat(): void {
    if (this.rolledBack) {
      return;
    }
    this.lastBeat = this.now();
    if (this.misses > 0) {
      this.log(`ham: heartbeat after ${this.misses} miss(es), resetting the watchdog`);
    }
    this.misses = 0;
  }

  /**
   * Advance the watchdog to time `t`: every full heartbeat period without a
   * beat since the last one is a miss. At exactly the limit HAM rolls back.
   */
  tick(t: number = this.now()): HamStatus {
    if (this.rolledBack) {
      return this.status;
    }
    if (this.lastBeat === undefined) {
      // The watchdog starts when the supervisor does: relayd has one period
      // to send its first beat.
      this.lastBeat = t;
      return this.status;
    }
    // A miss is a full heartbeat period with no beat, so the count is the
    // number of whole periods since the last one. A beat arriving inside the
    // period (even at the very end) resets it - jitter is not a miss.
    const elapsed = t - this.lastBeat;
    const missed = Math.max(0, Math.floor(elapsed / this.periodMs));
    if (missed > this.misses) {
      this.misses = missed;
      this.log(`ham: missed heartbeat ${this.misses}/${this.missLimit}`);
    }
    if (this.misses >= this.missLimit) {
      this.trigger(this.reason);
    }
    return this.status;
  }

  /**
   * HAM runs `relay rollback --reason=<reason>` exactly once per supervisor.
   * The rollback itself is the CLI's job; HAM only decides that it is due.
   */
  trigger(reason: string = this.reason): void {
    if (this.rolledBack) {
      return;
    }
    this.rolledBack = true;
    this.rollbackReason = reason;
    this.log(`ham: ${this.misses} missed heartbeats, running relay rollback --reason=${reason}`);
    this.rollback(reason);
    this.stop();
  }

  /** Start the real 1 s timer (the demo / a device). Tests use tick() instead. */
  start(): void {
    if (this.timer !== undefined || this.rolledBack) {
      return;
    }
    this.lastBeat = this.now();
    this.timer = setInterval(() => this.tick(), this.periodMs);
    // Never keep the host process alive just for the watchdog.
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}

/** Build a supervisor on the default clock. */
export function createHam(options: HamOptions): HamSupervisor {
  return new HamSupervisor(options);
}
