// IndexCache: the content index is never served from a build that started before an
// invalidation (inspection HARD-I004, HARD-I008) or, within a bound, before a file change
// (HARD-I011).
import { describe, expect, it, vi } from 'vitest';
import {
  IndexCache,
  MAX_REBUILDS_AFTER_CHANGE,
  readStable,
} from '../../src/features/chat/indexCache';

/** A build function whose calls resolve only when the test says so. */
function manualBuilds() {
  const pending: { resolve: (value: string) => void; reject: (error: Error) => void }[] = [];
  let count = 0;
  const build = (): Promise<string> =>
    new Promise((resolve, reject) => {
      count += 1;
      pending.push({ resolve, reject });
    });
  return { build, pending, calls: () => count };
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('IndexCache', () => {
  it('builds once for concurrent callers and caches the result', async () => {
    const builds = manualBuilds();
    const cache = new IndexCache(builds.build, 60_000);
    const a = cache.get();
    const b = cache.get();
    await flush();
    expect(builds.calls()).toBe(1);
    builds.pending[0]!.resolve('v1');
    expect(await a).toBe('v1');
    expect(await b).toBe('v1');
    expect(await cache.get()).toBe('v1');
    expect(builds.calls()).toBe(1);
  });

  it('never returns a build that started before invalidate(), to waiting or later callers', async () => {
    const builds = manualBuilds();
    const cache = new IndexCache(builds.build, 60_000);
    const waiting = cache.get();
    await flush();
    cache.invalidate(); // e.g. magipilot.exclude changed while the first build ran
    const later = cache.get();
    await flush();
    expect(builds.calls()).toBe(2);
    builds.pending[0]!.resolve('old patterns');
    await flush();
    builds.pending[1]!.resolve('new patterns');
    expect(await waiting).toBe('new patterns');
    expect(await later).toBe('new patterns');
    expect(await cache.get()).toBe('new patterns');
  });

  it('an older build finishing late does not clear or replace a newer one', async () => {
    const builds = manualBuilds();
    const cache = new IndexCache(builds.build, 60_000);
    void cache.get();
    await flush();
    cache.invalidate();
    const current = cache.get();
    await flush();
    builds.pending[1]!.resolve('new');
    expect(await current).toBe('new');
    builds.pending[0]!.resolve('old');
    await flush();
    expect(await cache.get()).toBe('new');
    expect(builds.calls()).toBe(2);
  });

  it('an older build that fails after invalidate() does not fail its waiting caller (HARD-I008)', async () => {
    for (const order of ['old fails first', 'new succeeds first'] as const) {
      const builds = manualBuilds();
      const cache = new IndexCache(builds.build, 60_000);
      const waiting = cache.get();
      const alsoWaiting = cache.get();
      await flush();
      cache.invalidate();
      const later = cache.get();
      await flush();
      expect(builds.calls()).toBe(2);
      if (order === 'old fails first') {
        builds.pending[0]!.reject(new Error('old build failed'));
        await flush();
        builds.pending[1]!.resolve('new');
      } else {
        builds.pending[1]!.resolve('new');
        await flush();
        builds.pending[0]!.reject(new Error('old build failed'));
      }
      expect(await waiting).toBe('new');
      expect(await alsoWaiting).toBe('new');
      expect(await later).toBe('new');
      expect(builds.calls()).toBe(2);
    }
  });

  it('a failure of the current build still reaches its callers', async () => {
    const builds = manualBuilds();
    const cache = new IndexCache(builds.build, 60_000);
    const waiting = cache.get();
    await flush();
    builds.pending[0]!.reject(new Error('current build failed'));
    await expect(waiting).rejects.toThrow('current build failed');
  });

  it('a file change during a build gives waiting and later callers a new build (HARD-I011)', async () => {
    const builds = manualBuilds();
    const cache = new IndexCache(builds.build, 60_000);
    const a = cache.get();
    await flush();
    cache.drop(); // a matching file was saved after the build read it
    const b = cache.get();
    await flush();
    expect(builds.calls()).toBe(2);
    builds.pending[0]!.resolve('before the change');
    await flush();
    builds.pending[1]!.resolve('after the change');
    expect(await a).toBe('after the change');
    expect(await b).toBe('after the change');
    expect(await cache.get()).toBe('after the change');
    expect(builds.calls()).toBe(2);
  });

  it('a file that keeps changing cannot stall a caller: it takes the result after the last rebuild', async () => {
    const builds = manualBuilds();
    const cache = new IndexCache(builds.build, 60_000);
    const waiting = cache.get();
    for (let n = 0; n <= MAX_REBUILDS_AFTER_CHANGE; n++) {
      await flush();
      cache.drop();
      builds.pending[n]!.resolve(`build ${n}`);
    }
    expect(await waiting).toBe(`build ${MAX_REBUILDS_AFTER_CHANGE}`);
    expect(builds.calls()).toBe(MAX_REBUILDS_AFTER_CHANGE + 1);
  });

  it('rebuilds after the TTL and after a failed build', async () => {
    let now = 0;
    const builds = manualBuilds();
    const cache = new IndexCache(builds.build, 1_000, () => now);
    const first = cache.get();
    await flush();
    builds.pending[0]!.reject(new Error('no disk'));
    await expect(first).rejects.toThrow('no disk');
    const second = cache.get();
    await flush();
    builds.pending[1]!.resolve('v2');
    expect(await second).toBe('v2');
    now = 1_000;
    const third = cache.get();
    await flush();
    expect(builds.calls()).toBe(3);
    builds.pending[2]!.resolve('v3');
    expect(await third).toBe('v3');
  });
});

describe('readStable (FOLLOWUP-I003)', () => {
  it('reads once when the settings do not change', async () => {
    let reads = 0;
    const result = await readStable(
      () => 7,
      () => Promise.resolve(++reads),
    );
    expect(result).toEqual({ value: 1, stable: true });
  });

  it('reads again when the settings changed during a read', async () => {
    let generation = 0;
    let reads = 0;
    const result = await readStable(
      () => generation,
      () => {
        reads += 1;
        if (reads === 1) generation += 1; // e.g. secrets/** added between two name searches
        return Promise.resolve(reads);
      },
    );
    expect(result).toEqual({ value: 2, stable: true });
  });

  it('reports settings that keep changing after the last attempt', async () => {
    let generation = 0;
    let reads = 0;
    const result = await readStable(
      () => generation,
      () => {
        reads += 1;
        generation += 1;
        return Promise.resolve(reads);
      },
      3,
    );
    expect(result).toEqual({ value: 3, stable: false });
  });
});

// Round 15 (owner delegation, 2026-11-15; LINKOUT-3): `IndexCache.start()` reads its clock once
// before it calls `build` and keeps that reading as the build's `startedAt`; a cached build is
// reused only while `age >= 0 && age < ttlMs`, with `age = now() - startedAt`. `getDated()`, beside
// `get()`, returns `{ value, startedAt, stale }` on all three of `get()`'s return paths (`stale` on
// the last build after MAX_REBUILDS_AFTER_CHANGE). The constructor's default clock is
// `performance.now()`. Cases (1), (4)'s cache half, (5), (6)'s cache half and (8) of A43; the others
// are in coverage.test.ts. Each is red at ce596f5 on a value ((5): `getDated` does not exist there).
describe('chat: index age at dispatch (round 15)', () => {
  const TTL = 60_000;

  // (stage 6 fixer) A build is dated at its start, by one clock reading that it is also given:
  // with a clock that moves on each reading, the build's startedAt and getDated()'s are the same.
  it('the build gets the startedAt that getDated() reports, with a clock that moves on each reading', async () => {
    let tick = 0;
    let seen = -1;
    const cache = new IndexCache(
      (startedAt: number) => {
        seen = startedAt;
        return Promise.resolve('v1');
      },
      TTL,
      () => ++tick,
    );
    const dated = await cache.getDated();
    expect(dated.value).toBe('v1');
    expect(dated.startedAt).toBe(seen);
  });

  it('(1) the clock advances by TTL - 1 while a build is unresolved: 1 ms after it is used, get() builds again', async () => {
    let now = 1_000;
    const builds = manualBuilds();
    const cache = new IndexCache(builds.build, TTL, () => now);
    const first = cache.get();
    await flush();
    now += TTL - 1;
    builds.pending[0]!.resolve('v1');
    // A request uses the build that has just resolved: its age counts from its start.
    expect(await first).toBe('v1');
    expect(builds.calls()).toBe(1);
    now += 1;
    const second = cache.get();
    await flush();
    // Red at ce596f5: the build was dated when it resolved, so it is reused for another TTL.
    expect(builds.calls()).toBe(2);
    builds.pending[1]!.resolve('v2');
    expect(await second).toBe('v2');
  });

  it("(4) the cache's boundary, counted from the build's start: an age of TTL - 1 reuses, exactly TTL builds again", async () => {
    let now = 0;
    const builds = manualBuilds();
    const cache = new IndexCache(builds.build, TTL, () => now);
    const first = cache.get();
    await flush();
    // The build takes 10 ms: dated by its end, its age would be 10 ms less.
    now = 10;
    builds.pending[0]!.resolve('v1');
    expect(await first).toBe('v1');
    now = TTL - 1;
    expect(await cache.get()).toBe('v1');
    expect(builds.calls()).toBe(1);
    now = TTL;
    const again = cache.get();
    await flush();
    expect(builds.calls()).toBe(2);
    builds.pending[1]!.resolve('v2');
    expect(await again).toBe('v2');
  });

  it("(5) getDated() reports startedAt on each of get()'s three return paths, and stale on the bounded-rebuild fallback", async () => {
    let now = 100;
    const builds = manualBuilds();
    const cache = new IndexCache(builds.build, TTL, () => now);
    // Red at ce596f5: the method does not exist (recorded as a missing method).
    expect(typeof cache.getDated).toBe('function');
    // The awaited build of the current epoch.
    const awaited = cache.getDated();
    await flush();
    now = 150;
    builds.pending[0]!.resolve('v1');
    expect(await awaited).toEqual({ value: 'v1', startedAt: 100, stale: false });
    // The cached value.
    now = 200;
    expect(await cache.getDated()).toEqual({ value: 'v1', startedAt: 100, stale: false });
    expect(builds.calls()).toBe(1);
    // The last build after MAX_REBUILDS_AFTER_CHANGE: a file that keeps changing.
    cache.invalidate();
    const fallback = cache.getDated();
    for (let n = 0; n <= MAX_REBUILDS_AFTER_CHANGE; n++) {
      await flush();
      now = 1_000 + n;
      cache.drop();
      builds.pending[1 + n]!.resolve(`build ${n}`);
    }
    const last = await fallback;
    expect(last.value).toBe(`build ${MAX_REBUILDS_AFTER_CHANGE}`);
    expect(last.stale).toBe(true);
    // Its start: the clock when that last build was started, before the last drop.
    expect(last.startedAt).toBe(1_000 + MAX_REBUILDS_AFTER_CHANGE - 1);
    expect(builds.calls()).toBe(MAX_REBUILDS_AFTER_CHANGE + 2);
  });

  it("(6) the clock steps back below a build's startedAt: the cache builds again instead of reusing it", async () => {
    let now = 1_000;
    const builds = manualBuilds();
    const cache = new IndexCache(builds.build, TTL, () => now);
    const first = cache.get();
    await flush();
    builds.pending[0]!.resolve('v1');
    expect(await first).toBe('v1');
    now = 999;
    const again = cache.get();
    await flush();
    // Red at ce596f5: a negative age is below the TTL, so the build was reused.
    expect(builds.calls()).toBe(2);
    builds.pending[1]!.resolve('v2');
    expect(await again).toBe('v2');
  });

  it('(8) a default-constructed IndexCache dates builds by performance.now(): Date.now stepping back does not extend reuse', async () => {
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(5_000_000);
    let monotonic = 1_000;
    const perfNow = vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
    try {
      const builds = manualBuilds();
      const cache = new IndexCache(builds.build, 1_000);
      const first = cache.get();
      await flush();
      builds.pending[0]!.resolve('v1');
      expect(await first).toBe('v1');
      // The wall clock steps back by an hour; the monotonic clock advances past ttlMs.
      dateNow.mockReturnValue(5_000_000 - 3_600_000);
      monotonic += 1_000;
      const again = cache.get();
      await flush();
      // Red at ce596f5: the default clock was Date.now, so the build was reused.
      expect(builds.calls()).toBe(2);
      builds.pending[1]!.resolve('v2');
      expect(await again).toBe('v2');
      // The wall clock stands still while the monotonic clock passes ttlMs again: a Date.now
      // default would see an age of 0 and reuse the build (a step back alone is caught by the
      // cache's `age >= 0` too, so this part pins the default clock itself).
      monotonic += 1_000;
      const third = cache.get();
      await flush();
      expect(builds.calls()).toBe(3);
      builds.pending[2]!.resolve('v3');
      expect(await third).toBe('v3');
    } finally {
      dateNow.mockRestore();
      perfNow.mockRestore();
    }
  });
});
