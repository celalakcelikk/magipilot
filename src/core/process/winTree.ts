// Windows process trees for the runner and the watchdog (docs/plans/phase-5-windows.md L2, D4 to
// D7). Windows has no process groups and no POSIX signals, so a CLI's tree is killed with
// taskkill.exe and found again, after its leader exited, through one process snapshot. The
// snapshot and the kill are helpers started by absolute path below %SystemRoot%, hidden, bounded
// and with no interpolated value; the snapshot reads three fields (pid, parent pid, creation time).
// The pid-reuse rules are the safety core and are pure functions here, tested on every OS
// (test/unit/winTree.test.ts). The watchdog cannot import this module (it runs as `-e` source), so
// it carries its own copy of the walk, WIN_WALK_SOURCE; a test keeps the two copies equal.
// vscode-free.
import { execFile, spawnSync, type ChildProcess } from 'node:child_process';
import { Buffer } from 'node:buffer';

/** Constants fixed from the step 0 measurements (docs/plans/phase-5-windows-review.md, Step 0). */
export const WIN_TIMINGS = {
  /** D4: the async tree kill, then `child.kill()` through our own handle. */
  asyncKillMs: 1500,
  /** D6: the one synchronous tree kill of `dispose()`; also D5's sweep kill and D7's kill. */
  syncKillMs: 1000,
  /** D5: how long `close` may lag behind `exit` before the sweep. */
  closeWaitMs: 1000,
  /** D5: one process snapshot. */
  snapshotMs: 10_000,
  /** D5: no snapshot for this long after a failed one. */
  backoffMs: 60_000,
} as const;

/** L2 (step 0, M4): slack on each side of a leader's start-time window. */
export const START_SLACK_MS = 250;

/**
 * L2 (step 5, round 4): once a leader has exited its pid is free, so the slack after `hi` no
 * longer holds. Its live window then ends at `min(hi + START_SLACK_MS, exitedAt + EXIT_SKEW_MS)`.
 * The margin is above M4's largest creation-time skew (17.3 ms): `killAllWindows` sends
 * `exit <pid> <lo> now` for a leader that may still be alive, whose creation time can read a few
 * ms after `now`.
 */
export const EXIT_SKEW_MS = 50;

/** D7: the watchdog's hard exit timer from EOF (snapshot 10 s + kill 1 s + 4 s margin). */
export const WATCHDOG_EXIT_MS = 15_000;

/**
 * D4a (step 7b): the lowest libuv version whose handle-close order was read for the async tree
 * kill (Node 22.23 carries 1.51.0). Below it nobody read the order, so the gate fails closed.
 */
export const ASYNC_TREE_KILL_FROM_UV: readonly [number, number, number] = [1, 51, 0];

/**
 * D4a: from libuv 1.53.0 the process handle is closed just before the exit callback, so an async
 * `taskkill /T` still running at `exit` could open a freed pid. From here on the tree kill is the
 * synchronous batch.
 */
export const SYNC_TREE_KILL_FROM_UV: readonly [number, number, number] = [1, 53, 0];

/** Three plain ASCII numbers with no leading zero, each at most 9 digits; nothing else. */
const UV_VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

/** -1, 0 or 1 as `a` is below, equal to or above `b`, part by part, as numbers. */
function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < 3; i += 1) {
    const diff = a[i]! - b[i]!;
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * D4a's gate, pure and on every OS: the tree-kill path for a libuv version string. 'async' only
 * for a string of exactly three plain numbers, compared as numbers, at least
 * ASYNC_TREE_KILL_FROM_UV and below SYNC_TREE_KILL_FROM_UV; every other value, a value that does
 * not parse included, gives 'sync' (it fails closed).
 */
export function treeKillMode(uv: unknown): 'sync' | 'async' {
  if (typeof uv !== 'string') return 'sync';
  const match = UV_VERSION.exec(uv);
  if (match === null) return 'sync';
  const version = [Number(match[1]), Number(match[2]), Number(match[3])];
  return compareVersions(version, ASYNC_TREE_KILL_FROM_UV) >= 0 &&
    compareVersions(version, SYNC_TREE_KILL_FROM_UV) < 0
    ? 'async'
    : 'sync';
}

export type WindowsHelper = 'taskkill.exe' | 'powershell.exe';

/**
 * `%SystemRoot%\System32\<helper>`, or undefined when SystemRoot is not a drive path: then the
 * helpers count as unavailable (no snapshot; a kill is `child.kill()` only).
 */
export function systemExe(
  helper: WindowsHelper,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? '';
  if (!/^[A-Za-z]:\\/.test(root)) return undefined;
  const base = `${root.replace(/\\+$/, '')}\\System32`;
  return helper === 'taskkill.exe'
    ? `${base}\\taskkill.exe`
    : `${base}\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

/** `taskkill` arguments: one `/PID` per pid, `/T` for a tree kill, always `/F`. */
export function taskkillArgs(pids: readonly number[], tree: boolean): string[] {
  if (pids.length === 0) throw new Error('taskkill: no pid');
  const args: string[] = [];
  for (const pid of pids) {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('taskkill: not a pid');
    args.push('/PID', String(pid));
  }
  if (tree) args.push('/T');
  args.push('/F');
  return args;
}

/**
 * The pids that a taskkill output reports as terminated, from its `SUCCESS` lines. The exit code
 * says nothing about one pid (a call that names a dead pid exits 128 and still kills every live
 * tree, M2), and a dead leader says nothing about its tree (WIN-006): only a pid's own line counts.
 * The text is English on the test VM; any other output proves nothing (the safe direction).
 */
export function terminatedPids(stdout: string): Set<number> {
  const pids = new Set<number>();
  for (const match of stdout.matchAll(/^SUCCESS: The process with PID (\d+)\b/gm)) {
    pids.add(Number(match[1]));
  }
  return pids;
}

/**
 * What one taskkill call showed: the pids it reports as terminated. A call that did not run to its
 * end (it timed out, or failed to start) proves nothing, so its `terminated` is empty even when it
 * printed a SUCCESS line before it was cut off (D6).
 */
export interface KillReport {
  /** The call ran and returned in time (any exit code). */
  ran: boolean;
  terminated: Set<number>;
}

const NO_KILL: KillReport = { ran: false, terminated: new Set() };

/**
 * D6: one synchronous, bounded tree kill that names every pid (`/T /F`). Safe in an exit handler
 * (M3). The report is per pid, from the `SUCCESS` lines.
 */
export function killTreesSync(
  pids: readonly number[],
  taskkill: string | undefined,
  timeoutMs: number = WIN_TIMINGS.syncKillMs,
): KillReport {
  if (taskkill === undefined || pids.length === 0) return NO_KILL;
  const run = spawnSync(taskkill, taskkillArgs(pids, true), {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (run.error) return { ran: false, terminated: new Set() };
  return { ran: true, terminated: terminatedPids(run.stdout ?? '') };
}

/**
 * An async taskkill call (D4 with `tree`, D5's sweep without), bounded; never rejects. `signal`
 * stops the helper (L3: the runner stops D4's call at the leader's `exit`); a stopped call did not
 * run to its end, so it proves nothing.
 */
export function killAsync(
  pids: readonly number[],
  tree: boolean,
  taskkill: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<KillReport> {
  if (taskkill === undefined || pids.length === 0 || signal?.aborted) {
    return Promise.resolve(NO_KILL);
  }
  return new Promise((resolve) => {
    execFile(
      taskkill,
      taskkillArgs(pids, tree),
      { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, ...(signal ? { signal } : {}) },
      (error, stdout) => {
        // Exit 128 (a named pid already gone) still ran; a timeout, an abort (`ABORT_ERR`) or a
        // failed start did not, and then nothing it printed counts (D6).
        const ran =
          (!error || typeof (error as { code?: unknown }).code === 'number') && !signal?.aborted;
        resolve({
          ran,
          terminated: ran ? terminatedPids(typeof stdout === 'string' ? stdout : '') : new Set(),
        });
      },
    );
  });
}

/**
 * The snapshot: one constant script, no interpolated value; pid, parent pid, creation time.
 *
 * (after step 7, M7) It runs under Constrained Language Mode: no `New-Object`, no
 * `[pscustomobject]`, no static member, only core type literals (all seen failing or working in
 * that mode on the VM; `powershellClm.test.ts`). Each row is computed in `ForEach-Object`, where
 * `Stop` ends the script on any error, and `Select-Object` only reads the variables, to fix the key
 * order: an error inside a calculated property becomes a null value with exit 0 (seen on the VM).
 * The start time is what `[DateTimeOffset]`'s `ToUnixTimeMilliseconds()` gave: .NET's
 * `UtcTicks / 10000 - 62135596800000` with integer division. PowerShell's `/` gives a Double for
 * an inexact quotient (ticks are above 2^53), so the remainder is taken off first and the whole
 * sum stays Int64. The output is numbers and `null` only, ASCII in any console code page, so no
 * output encoding is set.
 */
export const SNAPSHOT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$rows = @(Get-CimInstance -ClassName Win32_Process | ForEach-Object { ' +
    '$p = [int64]$_.ProcessId; ' +
    '$pp = [int64]$_.ParentProcessId; ' +
    '$st = $null; ' +
    'if ($_.CreationDate) { $u = [int64]$_.CreationDate.ToUniversalTime().Ticks; $st = ($u - $u % 10000) / 10000 - 62135596800000 }; ' +
    "'' | Select-Object @{ Name = 'pid'; Expression = { $p } }, @{ Name = 'ppid'; Expression = { $pp } }, @{ Name = 'start'; Expression = { $st } } })",
  'ConvertTo-Json -InputObject $rows -Compress -Depth 2',
].join('; ');

/** The script as Windows PowerShell's `-EncodedCommand` value (UTF-16LE, base64). */
export const SNAPSHOT_ENCODED = Buffer.from(SNAPSHOT_SCRIPT, 'utf16le').toString('base64');

/** Windows PowerShell's arguments for the snapshot (the executable comes from `systemExe`). */
export const SNAPSHOT_ARGS: readonly string[] = [
  '-NoLogo',
  '-NoProfile',
  '-NonInteractive',
  '-EncodedCommand',
  SNAPSHOT_ENCODED,
];

/**
 * The helper's environment: the host's, without `PSModulePath` in any letter case. A PowerShell 7
 * module path breaks Windows PowerShell's `Get-CimInstance`; without the variable it rebuilds its
 * own default (M7).
 */
export function snapshotEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const key of Object.keys(copy)) if (key.toUpperCase() === 'PSMODULEPATH') delete copy[key];
  return copy;
}

export interface SnapshotRow {
  pid: number;
  ppid: number;
  /** Creation time, ms since the epoch; null when Windows gives none. */
  start: number | null;
}

/** Parses the snapshot's JSON strictly: an empty or malformed answer throws. */
export function parseSnapshot(text: string): SnapshotRow[] {
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (trimmed === '') throw new Error('snapshot: empty');
  const parsed: unknown = JSON.parse(trimmed);
  const list: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  return list.map((row) => {
    if (typeof row !== 'object' || row === null) throw new Error('snapshot: bad row');
    const { pid, ppid, start } = row as Record<string, unknown>;
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid)) {
      throw new Error('snapshot: bad pid');
    }
    return {
      pid: pid as number,
      ppid: ppid as number,
      start: typeof start === 'number' && Number.isFinite(start) ? start : null,
    };
  });
}

/** Runs one snapshot; `signal` stops the helper (timeout, dispose). Rejects on any failure. */
export function takeSnapshot(
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SnapshotRow[]> {
  const powershell = systemExe('powershell.exe', env);
  if (powershell === undefined) return Promise.reject(new Error('snapshot: no helper'));
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('snapshot: stopped'));
    const child: ChildProcess = execFile(
      powershell,
      [...SNAPSHOT_ARGS],
      {
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        env: snapshotEnv(env),
      },
      (error, stdout) => {
        signal.removeEventListener('abort', onAbort);
        if (error) return reject(new Error('snapshot: failed'));
        try {
          resolve(parseSnapshot(stdout));
        } catch {
          reject(new Error('snapshot: unreadable'));
        }
      },
    );
    function onAbort(): void {
      child.kill();
      reject(new Error('snapshot: stopped'));
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** A leader as the runner and the watchdog know it: its pid and the window its start lies in. */
export interface LeaderWindow {
  pid: number;
  /** `Date.now()` before `spawn`. */
  lo: number;
  /** `Date.now()` after `spawn` returned. */
  hi: number;
  /** `Date.now()` at the leader's `exit`, when known. */
  exitedAt?: number;
}

export interface TreeWalk {
  /** A row holds the leader's pid with a start inside its window: the leader itself is alive. */
  alive: boolean;
  /** The verified descendants, nearest first. */
  found: number[];
}

/**
 * The verified descendants of a leader (L2). The start-time rules:
 * - the leader is the row with its pid whose start lies in `[lo - slack, hi + slack]`, and, when
 *   the leader's exit time is known, at or before `exitedAt + skew`; a row that holds the pid with
 *   another start is a stranger (pid reuse), never a target;
 * - a child of the live leader, or of a live descendant, started at or after its parent;
 * - a child of a dead leader started inside the leader's life: at or after `lo - slack`, and at
 *   or before its exit plus the slack, and before a stranger that now holds the pid started;
 * - a row with no start time is never a target; cycles stop the walk.
 * Keep in step with WIN_WALK_SOURCE (the watchdog's copy).
 */
export function descendantsOf(
  leader: LeaderWindow,
  rows: readonly SnapshotRow[],
  slack: number = START_SLACK_MS,
  skew: number = EXIT_SKEW_MS,
): TreeWalk {
  const ownStart = rows.find((row) => row.pid === leader.pid)?.start ?? null;
  const liveEnd =
    leader.exitedAt === undefined
      ? leader.hi + slack
      : Math.min(leader.hi + slack, leader.exitedAt + skew);
  const alive = ownStart !== null && ownStart >= leader.lo - slack && ownStart <= liveEnd;
  let end = Infinity;
  if (!alive) {
    if (leader.exitedAt !== undefined) end = leader.exitedAt + slack;
    if (ownStart !== null) end = Math.min(end, ownStart - 1);
  }
  const seen = new Set<number>([leader.pid]);
  const found: number[] = [];
  let parents: { pid: number; from: number; to: number }[] = [
    { pid: leader.pid, from: alive ? ownStart : leader.lo - slack, to: end },
  ];
  while (parents.length > 0) {
    const next: { pid: number; from: number; to: number }[] = [];
    for (const parent of parents) {
      for (const row of rows) {
        if (row.ppid !== parent.pid || seen.has(row.pid) || row.start === null) continue;
        if (row.start < parent.from || row.start > parent.to) continue;
        seen.add(row.pid);
        found.push(row.pid);
        next.push({ pid: row.pid, from: row.start, to: Infinity });
      }
    }
    parents = next;
  }
  return { alive, found };
}

/**
 * The watchdog's copy of `descendantsOf`, as plain JavaScript source that defines
 * `walk(leader, rows, slack, skew)` with the same result. It runs inside the watchdog (`-e` source).
 */
export const WIN_WALK_SOURCE = `
function walk(leader, rows, slack, skew) {
  const own = rows.find((row) => row.pid === leader.pid);
  const liveEnd = leader.exitedAt === undefined
    ? leader.hi + slack
    : Math.min(leader.hi + slack, leader.exitedAt + skew);
  const alive = own !== undefined && own.start !== null &&
    own.start >= leader.lo - slack && own.start <= liveEnd;
  let end = Infinity;
  if (!alive) {
    if (leader.exitedAt !== undefined) end = leader.exitedAt + slack;
    if (own !== undefined && own.start !== null) end = Math.min(end, own.start - 1);
  }
  const seen = new Set([leader.pid]);
  const found = [];
  let parents = [{ pid: leader.pid, from: alive ? own.start : leader.lo - slack, to: end }];
  while (parents.length > 0) {
    const next = [];
    for (const parent of parents) {
      for (const row of rows) {
        if (row.ppid !== parent.pid || seen.has(row.pid) || row.start === null) continue;
        if (row.start < parent.from || row.start > parent.to) continue;
        seen.add(row.pid);
        found.push(row.pid);
        next.push({ pid: row.pid, from: row.start, to: Infinity });
      }
    }
    parents = next;
  }
  return { alive, found };
}
`;

/** The result of asking for a snapshot through the queue. */
export type SnapshotResult =
  { kind: 'rows'; rows: SnapshotRow[] } | { kind: 'failed' } | { kind: 'skipped' };

/**
 * D5: one snapshot at a time. A leader that asks while one runs uses that one if it started at or
 * after the leader's exit; otherwise one more snapshot is queued after it (and shared by every
 * later asker). After a failed snapshot nothing runs for `backoffMs`: an asker gets `skipped`.
 */
export class SnapshotQueue {
  private running?: { startedAt: number; result: Promise<SnapshotResult> };
  private queued?: Promise<SnapshotResult>;
  private failedAt?: number;
  private readonly controllers = new Set<AbortController>();
  private stopped = false;

  constructor(
    private readonly take: (signal: AbortSignal) => Promise<SnapshotRow[]>,
    private readonly timing: { snapshotMs: number; backoffMs: number },
    private readonly now: () => number = Date.now,
  ) {}

  /** A snapshot that started at or after `since` (a leader's exit time). */
  request(since: number): Promise<SnapshotResult> {
    if (this.stopped) return Promise.resolve({ kind: 'skipped' });
    if (this.failedAt !== undefined && this.now() < this.failedAt + this.timing.backoffMs) {
      return Promise.resolve({ kind: 'skipped' });
    }
    if (this.running === undefined) return this.start().result;
    if (this.running.startedAt >= since) return this.running.result;
    if (this.queued === undefined) {
      const after = this.running.result;
      this.queued = after.then(() => {
        this.queued = undefined;
        if (this.stopped) return { kind: 'skipped' } as const;
        if (this.failedAt !== undefined && this.now() < this.failedAt + this.timing.backoffMs) {
          return { kind: 'skipped' } as const;
        }
        return (this.running ?? this.start()).result;
      });
    }
    return this.queued;
  }

  /** Stops a running helper; later requests are skipped (dispose). */
  stop(): void {
    this.stopped = true;
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }

  private start(): { startedAt: number; result: Promise<SnapshotResult> } {
    const controller = new AbortController();
    this.controllers.add(controller);
    const startedAt = this.now();
    let timer: NodeJS.Timeout | undefined;
    const result = new Promise<SnapshotResult>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ kind: 'failed' });
      }, this.timing.snapshotMs);
      this.take(controller.signal).then(
        (rows) => resolve({ kind: 'rows', rows }),
        () => resolve({ kind: 'failed' }),
      );
    }).then((outcome) => {
      if (timer) clearTimeout(timer);
      this.controllers.delete(controller);
      if (outcome.kind === 'failed') this.failedAt = this.now();
      if (this.running?.result === result) this.running = undefined;
      return outcome;
    });
    const entry = { startedAt, result };
    this.running = entry;
    return entry;
  }
}
