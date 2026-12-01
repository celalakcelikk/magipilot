// The cache behind the chat content net's index (docs/plans/phase-2-hardening.md §3).

/** A file change during a build starts a new one, at most this many times per `get()`. */
export const MAX_REBUILDS_AFTER_CHANGE = 3;

/**
 * The latest result of an expensive build, kept for `ttlMs`. Concurrent callers share a build.
 * - `invalidate()` (settings or workspace folders changed): every caller, also one already
 *   waiting, gets a build that started after it; an older build is never returned (inspection
 *   HARD-I004), and neither is its failure (HARD-I008).
 * - `drop()` (a matching file changed): the same, so a line saved during a build is indexed
 *   before a waiting request is sent (HARD-I011). A file that keeps changing could restart the
 *   build forever, so after MAX_REBUILDS_AFTER_CHANGE new builds a caller takes the last result:
 *   built with the current settings, but possibly without the latest change (`getDated()` then
 *   reports it as `stale`, docs/plans/phase-5-windows.md P16).
 * - (P16, round 15, LINKOUT-3) A build is dated when it starts: `now()` is read once before
 *   `build` is called, and a cached build is reused only while `age >= 0 && age < ttlMs`, so it
 *   expires earlier by its build time, never later, and a clock that steps back does not extend
 *   it. The default clock is monotonic (`performance.now()`), on every platform.
 */
export class IndexCache<T> {
  /** Bumped by invalidate(): builds of an older generation are never returned. */
  private generation = 0;
  /** Bumped by invalidate() and drop(): a build of an older epoch may miss a change. */
  private epoch = 0;
  private cached?: { at: number; epoch: number; value: T };
  private building?: { generation: number; epoch: number; promise: Promise<T>; at: number };

  constructor(
    /** Builds the value; `startedAt` is the cache clock's reading that dates this build. */
    private readonly build: (startedAt: number) => Promise<T>,
    private readonly ttlMs: number,
    private readonly now: () => number = () => performance.now(),
  ) {}

  async get(): Promise<T> {
    return (await this.getDated()).value;
  }

  /** The cache's own clock: the dispatch-time age check reads it (P16, round 15). */
  clock(): number {
    return this.now();
  }

  /**
   * `get()` with its build's start on the cache's clock, on each of its three return paths: the
   * cached value, the awaited build of the current epoch, and the last build after
   * `MAX_REBUILDS_AFTER_CHANGE` (`stale`).
   */
  async getDated(): Promise<{ value: T; startedAt: number; stale: boolean }> {
    let rebuilds = 0;
    for (;;) {
      const cached = this.cached;
      const age = cached ? this.now() - cached.at : Number.NaN;
      if (cached?.epoch === this.epoch && age >= 0 && age < this.ttlMs) {
        return { value: cached.value, startedAt: cached.at, stale: false };
      }
      if (this.building?.epoch !== this.epoch) this.start();
      const building = this.building!;
      let result: { ok: true; value: T } | { ok: false; error: unknown };
      try {
        result = { ok: true, value: await building.promise };
      } catch (error) {
        result = { ok: false, error };
      }
      if (building.epoch === this.epoch) {
        if (result.ok) return { value: result.value, startedAt: building.at, stale: false };
        throw result.error;
      }
      // Settings or folders changed while it ran: never its result, nor its failure.
      if (building.generation !== this.generation) continue;
      // A file changed while it ran: build again, a bounded number of times.
      if (++rebuilds <= MAX_REBUILDS_AFTER_CHANGE) continue;
      if (result.ok) return { value: result.value, startedAt: building.at, stale: true };
      throw result.error;
    }
  }

  invalidate(): void {
    this.generation++;
    this.epoch++;
    this.cached = undefined;
  }

  drop(): void {
    this.epoch++;
    this.cached = undefined;
  }

  private start(): void {
    // Dated before the build runs: a link made after its scan passed a folder stays unseen at most
    // until this reading is ttlMs old.
    const at = this.now();
    const entry = { generation: this.generation, epoch: this.epoch, promise: this.build(at), at };
    this.building = entry;
    const done = (): void => {
      // A newer build may have replaced this one; never clear its reference.
      if (this.building === entry) this.building = undefined;
    };
    entry.promise.then((value) => {
      done();
      if (entry.epoch === this.epoch) this.cached = { at: entry.at, epoch: entry.epoch, value };
    }, done);
  }
}

/**
 * Runs `read` until `generation()` (bumped when the exclusion settings or the workspace folders
 * change) is the same before and after it, at most `attempts` times. A request reads the index
 * and then resolves names asynchronously, and both must belong to the same settings
 * (FOLLOWUP-I003). `stable` is false when the settings kept changing.
 */
export async function readStable<T>(
  generation: () => number,
  read: () => Promise<T>,
  attempts = 3,
): Promise<{ value: T; stable: boolean }> {
  for (let n = 1; ; n++) {
    const before = generation();
    const value = await read();
    if (generation() === before) return { value, stable: true };
    if (n >= attempts) return { value, stable: false };
  }
}
