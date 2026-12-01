// Child-process management for the CLI backends, the bench and cli-verify.
// Every child is remembered so the caller can prove that nothing leaked, and a watchdog cleans up
// if the host dies without doing so. On POSIX every child is started in its own process group so
// the whole tree can be killed (docs/plans/phase-1.md D12, D13).
// Windows (docs/plans/phase-5-windows.md): `start` resolves the command first (R1 to R3, no shell),
// and a spawn error becomes a never-started handle whose text is fixed (R4, E-b). The `win32`
// refusal and its test-only `windows` option were removed in the opening commit (G1).
// On win32 (§5.4, L1 to L7) a child is not detached and is started hidden, so the kernel kills it
// with its host (D3); a kill is a tree kill with taskkill.exe (D4); a `close` that lags behind
// `exit` starts one process snapshot that finds the dead leader's descendants by start time and
// kills them (D5); `dispose()` makes one synchronous tree kill for every live leader (D6); a
// leader leaves the watchdog's list only when its tree is shown clean (L5), and each leader is its
// pid plus its start-time window, so a later leader that gets the same pid is a second entry
// everywhere (the watchdog's lines, the leak record). Which path runs is decided by
// `process.platform`.
// D4a (step 7b): the tree kill of D4 is gated on the libuv version, read once per registry. From
// 1.51.0 up to but not including 1.53.0 (today's runtimes) it is D4's async `taskkill /T` started
// on the next tick; for any other version, one that does not parse included, it is one synchronous
// `taskkill /T /F` per tick that names only leaders whose handle is held in that turn
// (`flushTreeKills`).
// Test-only constructor options (E-c): `snapshot` (the process snapshot of L4,
// so a test can block it or make it hang), `killTreesSync` (the kill of `dispose()`, L5, and of
// D4a's flush, so a test can make it fail), `windowsTimings` (the bounds of E-l) and
// `libuvVersion` (D4a's gate, in place of the host's own version). No production caller passes
// them. One public method is a seam too: `forceSyncTreeKill()`, one-way to the synchronous path,
// called only by the extension's test API (E-c, D4a); `treeKills()` is its read-only witness.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliResolver, type CliRefusal, type CliResolution } from './cliResolve';
import { testRequestEnv } from './testRequest';
import { Watchdog } from './watchdog';
import {
  descendantsOf,
  killAsync,
  killTreesSync,
  SnapshotQueue,
  systemExe,
  takeSnapshot,
  treeKillMode,
  WIN_TIMINGS,
  type KillReport,
  type SnapshotRow,
} from './winTree';

export interface ProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  /** Last ~8 KB of stderr, for error classification only. */
  stderrTail: string;
  /** stdout passed `maxStdoutChars`: the process was killed and the rest was not read. */
  stdoutOverflow?: boolean;
  /** We asked to kill the process (timeout, abort, overflow, `kill()`, `killAll()`), any platform (L3). */
  killed?: true;
}

export interface StartOptions {
  cwd: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** Called for every complete stdout line with the time it was read (ms since epoch). */
  onLine?: (line: string, at: number) => void;
  /**
   * Kills the process once stdout passes this many characters, newline or not, and keeps none of
   * it (a line cap alone cannot see output without newlines).
   */
  maxStdoutChars?: number;
}

export interface ProcessHandle {
  readonly pid: number | undefined;
  readonly startedAt: number;
  write(data: string): void;
  end(data?: string): void;
  kill(): void;
  readonly done: Promise<ProcessResult>;
}

const STDERR_TAIL = 8192;
const KILL_GRACE_MS = 1500;

export function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Group already gone; fall back to the single pid.
    try {
      process.kill(pid, signal);
    } catch {
      /* already exited */
    }
  }
}

/**
 * POSIX: whether a member of process group `pid` is alive. win32 has no process groups (L6): it
 * probes the single pid (EPERM: it exists), so a Windows caller learns about the leader only.
 */
export function isGroupAlive(pid: number): boolean {
  if (process.platform === 'win32') return pidAlive(pid);
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** What `start` asks before it spawns (R2's CliResolver in production). */
export interface CommandResolver {
  resolve(configured: string): CliResolution;
  /** Drops what is kept for this value: a start of it failed. */
  forget(configured: string): void;
}

/** The CLI a refused value belongs to: only a bare default name names one (R3). */
export type CliStartName = 'claude' | 'codex' | 'other';

export interface RegistryOptions {
  /** Guard children with a watchdog process (default true). */
  watchdog?: boolean;
  /** Binary used to run the watchdog (default process.execPath). */
  watchdogExecPath?: string;
  /** How `start` finds the command (default: a CliResolver on the host's own environment). */
  resolver?: CommandResolver;
  /** Called once per configured value and reason when `start` refuses a value (fixed words). */
  onNotStarted?: (reason: CliRefusal, name: CliStartName) => void;
  /** win32: called once per leader whose tree could not be shown clean (fixed words, L4, L9). */
  onLeak?: (leak: LeakReport) => void;
  /**
   * Called once by `dispose()`, after the watchdog's EOF, when its folder sweep left folders on disk
   * (numbers only, rule 7; L7 round 22).
   */
  onFoldersLeft?: (left: FoldersLeftReport) => void;
  /** Test seam (E-c): the process snapshot of D5 (win32). */
  snapshot?: (signal: AbortSignal) => Promise<SnapshotRow[]>;
  /** Test seam (E-c): the one synchronous tree kill of `dispose()` and `killAll()` (win32, L5). */
  killTreesSync?: (pids: readonly number[]) => KillReport;
  /** Test seam (E-l): the win32 bounds, so no test waits for a production worst case. */
  windowsTimings?: Partial<WindowsTimings>;
  /**
   * Test seam (E-c, D4a): the libuv version the tree-kill gate reads instead of the host's. Given
   * at all (undefined included), it is the value the gate reads.
   */
  libuvVersion?: string;
}

/** D4a's path witness (`treeKills()`): the gate in force and the tree kills started on each path. */
export interface TreeKillCounts {
  mode: 'sync' | 'async';
  /** D4a flush calls that named at least one leader. */
  sync: number;
  /** D4 `taskkill /T` calls started on the async path. */
  async: number;
}

/** Why a leader's tree could not be shown clean (fixed words, rule 7). */
export type LeakReason = 'snapshot-failed' | 'snapshot-skipped' | 'pipe-held' | 'survivor';

export interface LeakReport {
  pid: number;
  reason: LeakReason;
}

/**
 * What `dispose()`'s folder sweep could not remove (L7 round 22): how many folders are left, and
 * whether the bound cut the sweep before every folder had its delayed retry. Numbers only (rule 7).
 * On win32 the folders stay on `removeDir`'s retry list (`leftoverDirs()`).
 */
export interface FoldersLeftReport {
  count: number;
  cut: boolean;
}

/** The win32 bounds (docs/plans/phase-5-windows-review.md, step 0 constants). */
export interface WindowsTimings {
  asyncKillMs: number;
  syncKillMs: number;
  closeWaitMs: number;
  snapshotMs: number;
  backoffMs: number;
}

/**
 * A leader the registry started on win32: its pid, start-time window and, once it exited, the exit
 * time, which bounds a dead leader's children (smoke ownership, L6, I6).
 */
export interface StartedLeader {
  pid: number;
  lo: number;
  hi: number;
  exitedAt?: number;
}

/** What the registry knows about one win32 leader. */
interface WinLeader {
  readonly pid: number;
  readonly lo: number;
  readonly hi: number;
  readonly child: ChildProcessWithoutNullStreams;
  exitedAt?: number;
  closed: boolean;
  /** A kill was asked for (async or sync). */
  killRequested: boolean;
  /**
   * A taskkill `/T` call that ran to its end reported the leader terminated while it was alive
   * (its own SUCCESS line, D6).
   */
  treeKilled: boolean;
  /** The async tree kill is still running. */
  killPending: boolean;
  /** Stops the running async tree kill at `exit` (L3); its report then proves nothing. */
  killStop?: AbortController;
  /** Marks the call's result as killed (L3). */
  markKilled: () => void;
}

const SPAWN_CODE = /^[A-Z0-9_]+$/;

/**
 * The fixed `stderrTail` of a spawn that failed before the child ran: `spawn <CODE>`, or nothing
 * when there is no code word. The error's own text can quote a path or an argument and is never
 * used, on any platform (rule 7, R4).
 */
function spawnFailureTail(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && SPAWN_CODE.test(code) ? `spawn ${code}` : '';
}

/** A synchronous throw of `spawn` that means "not started" (E-b); anything else is rethrown. */
function isSpawnFailure(err: unknown): boolean {
  const { syscall, code } = (err ?? {}) as { syscall?: unknown; code?: unknown };
  return typeof syscall === 'string' && syscall.startsWith('spawn') && typeof code === 'string';
}

/** The handle of a process that never ran (E-a): no pid, and null/null at once. */
function neverStarted(stderrTail: string): ProcessHandle {
  return {
    pid: undefined,
    startedAt: Date.now(),
    write: () => undefined,
    end: () => undefined,
    kill: () => undefined,
    done: Promise.resolve({
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: false,
      stderrTail,
    }),
  };
}

export class ProcessRegistry {
  private disposed = false;
  private readonly live = new Set<ProcessHandle>();
  private readonly started: number[] = [];
  private readonly watchdog?: Watchdog;
  private readonly resolver: CommandResolver;
  private readonly onNotStarted?: RegistryOptions['onNotStarted'];
  /** `value + NUL + reason` pairs already reported to onNotStarted. */
  private readonly notStartedSeen = new Set<string>();
  /** POSIX: marks a live handle's result as killed (L3), for `killAll()`. */
  private readonly posixKillMarks = new Map<ProcessHandle, () => void>();
  private readonly onLeak?: RegistryOptions['onLeak'];
  private readonly onFoldersLeft?: RegistryOptions['onFoldersLeft'];
  private readonly timings: WindowsTimings;
  private readonly killSync: (pids: readonly number[]) => KillReport;
  private readonly snapshots: SnapshotQueue;
  private readonly takeSnapshot: (signal: AbortSignal) => Promise<SnapshotRow[]>;
  /** win32: every leader started, in order (L6). */
  private readonly winLeaders: WinLeader[] = [];
  /** win32: leaders with no `exit` yet. */
  private readonly winLive = new Set<WinLeader>();
  /** win32: leaders whose tree could not be shown clean; sticky, one entry per leader (L6). */
  private readonly unverified = new Set<WinLeader>();
  /** win32: close-wait timers, cleared by `dispose()`. */
  private readonly winTimers = new Set<NodeJS.Timeout>();
  /** win32: how to end each leader's call at once (dispose during a close wait). */
  private readonly winEnds = new Map<WinLeader, () => void>();
  /** D4a: the tree-kill path, from the gate read once in the constructor (or forced to sync). */
  private killMode: 'sync' | 'async';
  /** D4a: leaders queued for the next synchronous flush. */
  private readonly winKillQueue = new Set<WinLeader>();
  /** D4a: the one pending flush of this registry. */
  private winKillTick?: NodeJS.Immediate;
  /** D4a's witness: flush calls that named a leader, and async `/T` calls started. */
  private syncTreeKills = 0;
  private asyncTreeKills = 0;
  /** Private folders made by `makeDir` and not removed yet (WIN-NORMAL-CLEANUP-1). */
  private readonly dirs = new Set<string>();

  constructor(options: RegistryOptions = {}) {
    if (options.watchdog ?? true) {
      this.watchdog = new Watchdog(options.watchdogExecPath);
    }
    this.resolver = options.resolver ?? new CliResolver();
    this.onNotStarted = options.onNotStarted;
    this.onLeak = options.onLeak;
    this.onFoldersLeft = options.onFoldersLeft;
    this.timings = { ...WIN_TIMINGS, ...options.windowsTimings };
    this.killSync =
      options.killTreesSync ??
      ((pids) => killTreesSync(pids, systemExe('taskkill.exe'), this.timings.syncKillMs));
    this.takeSnapshot = options.snapshot ?? ((signal) => takeSnapshot(signal));
    this.snapshots = new SnapshotQueue(this.takeSnapshot, this.timings);
    // D4a: the gate is read here, once; a kill never reads it again. POSIX computes it and never
    // uses it.
    this.killMode = treeKillMode(
      Object.hasOwn(options, 'libuvVersion') ? options.libuvVersion : process.versions.uv,
    );
  }

  /**
   * D4a (test seam, E-c): every kill requested after this call takes the synchronous path. One-way:
   * nothing sets the async path back, and a second call changes nothing. Called only by the
   * extension's test API.
   */
  forceSyncTreeKill(): void {
    this.killMode = 'sync';
  }

  /**
   * D4a's read-only path witness: the gate in force, the flush calls that named at least one
   * leader, and the D4 `/T` calls started. D6, the D5 sweep and the watchdog are not counted; on
   * POSIX both counts stay 0.
   */
  treeKills(): TreeKillCounts {
    return { mode: this.killMode, sync: this.syncTreeKills, async: this.asyncTreeKills };
  }

  /**
   * Makes a CLI call's private folder and records it, so that `dispose()` removes it even when the
   * call's own `finally` would run only after the killed child's exit, which a host that exits when
   * deactivate returns never sees (WIN-NORMAL-CLEANUP-1). Refused on a disposed registry, before
   * anything is made.
   */
  makeDir(prefix?: string): string {
    if (this.disposed) throw new Error('process registry disposed');
    const dir = makeEmptyDir(prefix);
    this.dirs.add(dir);
    return dir;
  }

  /**
   * Removes a folder `makeDir` made, once: a folder `dispose()` already removed is left alone, so a
   * path that someone made again meanwhile is never touched.
   */
  releaseDir(dir: string): void {
    if (this.dirs.delete(dir)) removeDir(dir);
  }

  /** The watchdog's pid once it has been started (tests). */
  get watchdogPid(): number | undefined {
    return this.watchdog?.pid;
  }

  start(command: string, args: readonly string[], options: StartOptions): ProcessHandle {
    // Disposal is final: a call that resumes after deactivate starts nothing (P4M-RI002).
    if (this.disposed) throw new Error('process registry disposed');
    // The configured string stays what backends, discovery and the stores see; only the spawn
    // gets the resolved command (R3). On POSIX it is the configured string itself.
    const resolved = this.resolver.resolve(command);
    if (!resolved.ok) {
      this.reportNotStarted(command, resolved.reason);
      return neverStarted('');
    }
    const win = process.platform === 'win32';
    // Test mode only: the chat request's id for the fake CLI (COMPAT-F2); unchanged otherwise.
    const env = testRequestEnv(options.env) ?? process.env;
    const lo = Date.now();
    let child: ChildProcessWithoutNullStreams;
    try {
      child = win
        ? // L1: not detached (the kernel kills it with its host, D3) and hidden; no shell key.
          spawn(resolved.command, [...args], {
            cwd: options.cwd,
            env,
            detached: false,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          })
        : spawn(resolved.command, [...args], {
            cwd: options.cwd,
            env,
            detached: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
    } catch (err) {
      // Node throws some spawn errors at once (a `.cmd` gives EINVAL, a non-PE `.exe` UNKNOWN).
      if (!isSpawnFailure(err)) throw err;
      this.resolver.forget(command);
      return neverStarted(spawnFailureTail(err));
    }
    const startedAt = Date.now();
    if (win) return this.startWindows(child, command, options, lo, startedAt);
    if (child.pid !== undefined) {
      this.started.push(child.pid);
      this.watchdog?.track(child.pid);
    }

    let stderrTail = '';
    let stdoutBuffer = '';
    let timedOut = false;
    let aborted = false;
    let stdoutChars = 0;
    let stdoutOverflow = false;
    let killed = false;
    let killTimer: NodeJS.Timeout | undefined;

    // Termination is decided by the process group, not the leader: a CLI may exit while a
    // descendant still holds stdout/stderr open, and 'close' only fires once those pipes close.
    const killTree = (): void => {
      if (child.pid === undefined || !isGroupAlive(child.pid)) {
        return;
      }
      killGroup(child.pid, 'SIGTERM');
      killTimer ??= setTimeout(() => {
        if (child.pid !== undefined && isGroupAlive(child.pid)) {
          killGroup(child.pid, 'SIGKILL');
        }
      }, KILL_GRACE_MS);
    };
    // When the leader exits, anything it left in its group is reaped so the pipes close.
    child.on('exit', () => killTree());

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdoutOverflow) return;
      stdoutChars += chunk.length;
      if (options.maxStdoutChars !== undefined && stdoutChars > options.maxStdoutChars) {
        stdoutOverflow = true;
        stdoutBuffer = '';
        killed = true;
        killTree();
        return;
      }
      const at = Date.now();
      stdoutBuffer += chunk;
      let newline = stdoutBuffer.indexOf('\n');
      while (newline >= 0) {
        const line = stdoutBuffer.slice(0, newline);
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (line.trim() !== '') {
          options.onLine?.(line, at);
        }
        newline = stdoutBuffer.indexOf('\n');
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL);
    });
    // Writing to a child that already exited raises EPIPE; the exit result reports the failure.
    child.stdin.on('error', () => undefined);

    const timeout =
      options.timeoutMs !== undefined
        ? setTimeout(() => {
            timedOut = true;
            killed = true;
            killTree();
          }, options.timeoutMs)
        : undefined;

    const onAbort = (): void => {
      aborted = true;
      killed = true;
      killTree();
    };
    if (options.signal?.aborted) {
      onAbort();
    } else {
      options.signal?.addEventListener('abort', onAbort, { once: true });
    }

    const handle: ProcessHandle = {
      pid: child.pid,
      startedAt,
      write: (data) => {
        child.stdin.write(data);
      },
      end: (data) => {
        child.stdin.end(data);
      },
      kill: () => {
        killed = true;
        killTree();
      },
      done: new Promise<ProcessResult>((resolve) => {
        let finished = false;
        const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
          if (finished) return;
          finished = true;
          if (timeout) clearTimeout(timeout);
          if (killTimer) clearTimeout(killTimer);
          options.signal?.removeEventListener('abort', onAbort);
          if (stdoutBuffer.trim() !== '') {
            options.onLine?.(stdoutBuffer, Date.now());
            stdoutBuffer = '';
          }
          // Reap anything the CLI left behind in its process group.
          if (child.pid !== undefined && isGroupAlive(child.pid)) {
            killGroup(child.pid, 'SIGKILL');
          }
          if (child.pid !== undefined) this.watchdog?.untrack(child.pid);
          this.live.delete(handle);
          this.posixKillMarks.delete(handle);
          resolve({
            exitCode,
            signal,
            timedOut,
            aborted,
            stderrTail,
            ...(stdoutOverflow ? { stdoutOverflow } : {}),
            ...(killed ? { killed: true as const } : {}),
          });
        };
        // The error text is never used (R4). Before the start: exactly `spawn <CODE>`. After
        // it: nothing is written; POSIX ends the call as before, `win32` waits for 'close'.
        child.on('error', (err) => {
          if (child.pid === undefined) {
            stderrTail = spawnFailureTail(err);
            this.resolver.forget(command);
            finish(null, null);
          } else if (process.platform !== 'win32') {
            finish(null, null);
          }
        });
        child.on('close', finish);
      }),
    };
    this.live.add(handle);
    this.posixKillMarks.set(handle, () => {
      killed = true;
    });
    return handle;
  }

  /** The win32 life of one leader (L1, L3 to L5): tree kill, close wait, sweep, verdict. */
  private startWindows(
    child: ChildProcessWithoutNullStreams,
    command: string,
    options: StartOptions,
    lo: number,
    startedAt: number,
  ): ProcessHandle {
    let stderrTail = '';
    let stdoutBuffer = '';
    let timedOut = false;
    let aborted = false;
    let stdoutChars = 0;
    let stdoutOverflow = false;
    let killed = false;
    let exited = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let closeTimer: NodeJS.Timeout | undefined;
    /** Verified descendants the sweep found (undefined: no sweep ran). */
    let sweepFound: number | undefined;
    let settled = false;
    const closeWaiters: (() => void)[] = [];
    let finish: (code: number | null, signal: NodeJS.Signals | null) => void = () => undefined;

    const pid = child.pid;
    const leader: WinLeader | undefined =
      pid === undefined
        ? undefined
        : {
            pid,
            lo,
            hi: startedAt,
            child,
            closed: false,
            killRequested: false,
            treeKilled: false,
            killPending: false,
            markKilled: () => {
              killed = true;
            },
          };
    if (leader) {
      this.started.push(leader.pid);
      this.winLeaders.push(leader);
      this.winLive.add(leader);
      this.watchdog?.track(leader.pid, { lo, hi: startedAt });
    }
    const record = (reason: LeakReason): void => {
      if (leader) this.recordLeak(leader, reason);
    };

    /** Ends the call with the code saved at `exit`; the streams are destroyed (D5). */
    const end = (): void => {
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy();
      finish(exitCode, exitSignal);
    };

    /**
     * L5: a leader leaves the watchdog's list only when its tree is shown clean: `close` has
     * fired, nothing was recorded as a leak, and either a `/T` call that ran killed the leader
     * while it was alive (its own SUCCESS line) or a sweep found no verified descendant. A leader
     * that simply exited, with `close` on time, has neither proof and stays tracked as `exit`.
     */
    const settle = (): void => {
      if (!leader || settled || !leader.closed || leader.killPending) return;
      if (this.unverified.has(leader)) return;
      if (sweepFound !== undefined && sweepFound > 0) return;
      if (!leader.treeKilled && sweepFound !== 0) return;
      settled = true;
      this.watchdog?.untrack(leader.pid, leader.lo);
    };

    // D4: a tree kill while the leader's handle is held; `child.kill()` through our own handle if
    // it fails. D4a decides how: on the sync path the leader is queued for the next flush (one
    // synchronous call per tick); on the async path an async `/T` starts on the next tick, skipped
    // once `exit` fired or the registry is disposed.
    const killTree = (): void => {
      // After `exit` nothing is killed, so the result does not say killed (L3).
      if (!leader || exited) return;
      killed = true;
      if (leader.killRequested) return;
      leader.killRequested = true;
      if (this.killMode === 'sync') return this.queueTreeKill(leader);
      setImmediate(() => {
        if (exited || this.disposed) return;
        // The field guard (D4a, both paths): a leader that Node already marked as exited is never
        // named by pid. For a negative exit code Node emits `error`, not `exit`.
        if (child.exitCode !== null || child.signalCode !== null) return killOwnHandle(child);
        this.asyncTreeKills += 1;
        leader.killPending = true;
        const stop = new AbortController();
        leader.killStop = stop;
        void killAsync(
          [leader.pid],
          true,
          systemExe('taskkill.exe'),
          this.timings.asyncKillMs,
          stop.signal,
        ).then((report) => {
          leader.killPending = false;
          leader.killStop = undefined;
          // A call stopped at `exit` proves nothing, whatever it printed: once the leader's handle
          // is closed its pid may name a stranger (D4, L3).
          const proof = report.ran && !stop.signal.aborted && report.terminated.has(leader.pid);
          if (proof) leader.treeKilled = true;
          else if (!exited && !this.disposed) killOwnHandle(child);
          settle();
        });
      });
    };

    const waitForClose = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        if (leader?.closed) return resolve();
        const timer = setTimeout(resolve, ms);
        timer.unref();
        closeWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });

    // D5: `close` lags behind `exit`: one snapshot, the dead leader's verified descendants are
    // killed (no /T), then the call ends with the code saved at `exit`.
    const sweep = async (): Promise<void> => {
      if (!leader) return;
      if (this.disposed) return end();
      const outcome = await this.snapshots.request(leader.exitedAt ?? Date.now());
      if (outcome.kind !== 'rows') {
        if (!leader.closed && !this.disposed) {
          record(outcome.kind === 'failed' ? 'snapshot-failed' : 'snapshot-skipped');
        }
        end();
        return;
      }
      const { found } = descendantsOf(leader, outcome.rows);
      sweepFound = found.length;
      if (found.length > 0) {
        const report = await killAsync(
          found,
          false,
          systemExe('taskkill.exe'),
          this.timings.syncKillMs,
        );
        if (found.some((victim) => !report.terminated.has(victim) && pidAlive(victim))) {
          record('survivor');
        }
        await waitForClose(this.timings.closeWaitMs);
      }
      // A pipe still held: a holder no snapshot row links to the leader (WIN-003), or a survivor.
      if (!leader.closed && !this.disposed) record('pipe-held');
      end();
      settle();
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdoutOverflow) return;
      stdoutChars += chunk.length;
      if (options.maxStdoutChars !== undefined && stdoutChars > options.maxStdoutChars) {
        stdoutOverflow = true;
        stdoutBuffer = '';
        killTree();
        return;
      }
      const at = Date.now();
      stdoutBuffer += chunk;
      let newline = stdoutBuffer.indexOf('\n');
      while (newline >= 0) {
        const line = stdoutBuffer.slice(0, newline);
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (line.trim() !== '') {
          options.onLine?.(line, at);
        }
        newline = stdoutBuffer.indexOf('\n');
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL);
    });
    child.stdin.on('error', () => undefined);
    // A stream destroyed by `end()` may report its own error; the result is already decided.
    child.stdout.on('error', () => undefined);
    child.stderr.on('error', () => undefined);

    // After `exit` a timeout changes nothing (L3): the timer is cleared there.
    const timeout =
      options.timeoutMs !== undefined
        ? setTimeout(() => {
            timedOut = true;
            killTree();
          }, options.timeoutMs)
        : undefined;

    const onAbort = (): void => {
      // An abort during the close wait ends the call at once; the sweep goes on and records (L4).
      if (exited) return finish(exitCode, exitSignal);
      aborted = true;
      killTree();
    };
    if (options.signal?.aborted) {
      onAbort();
    } else {
      options.signal?.addEventListener('abort', onAbort, { once: true });
    }

    child.on('exit', (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      if (timeout) clearTimeout(timeout);
      if (!leader) return;
      // L3, async path: the helper is stopped here, synchronously. libuv up to 1.52 (Node 22.23:
      // 1.51.0; the extension host of VS Code 1.146: 1.52.1) closes the leader's process handle
      // only after this listener returns, so the pid cannot have been handed on before the stop.
      // libuv 1.53 closes it just before the exit callback (review log, Step 5, round 2), which is
      // why D4a's gate sends 1.53.0 and later to the sync path. There, I-D4a: libuv closes the
      // handle only on the loop thread, and Node emits `exit` in that same native call, while
      // `spawnSync` runs its own loop; so for taskkill's whole life the handle, and the pid, stay
      // held, and nothing needs stopping here (`killStop` is unset).
      leader.killStop?.abort();
      leader.exitedAt = Date.now();
      this.winLive.delete(leader);
      this.watchdog?.exit(leader.pid, leader.lo, leader.exitedAt);
      if (leader.closed) return;
      closeTimer = setTimeout(() => {
        if (closeTimer) this.winTimers.delete(closeTimer);
        if (!leader.closed) void sweep();
      }, this.timings.closeWaitMs);
      closeTimer.unref();
      this.winTimers.add(closeTimer);
    });

    const handle: ProcessHandle = {
      pid,
      startedAt,
      write: (data) => {
        child.stdin.write(data);
      },
      end: (data) => {
        child.stdin.end(data);
      },
      kill: killTree,
      done: new Promise<ProcessResult>((resolve) => {
        let finished = false;
        finish = (code, signal) => {
          if (finished) return;
          finished = true;
          if (timeout) clearTimeout(timeout);
          options.signal?.removeEventListener('abort', onAbort);
          if (stdoutBuffer.trim() !== '') {
            options.onLine?.(stdoutBuffer, Date.now());
            stdoutBuffer = '';
          }
          this.live.delete(handle);
          resolve({
            exitCode: code,
            signal,
            timedOut,
            aborted,
            stderrTail,
            ...(stdoutOverflow ? { stdoutOverflow } : {}),
            ...(killed ? { killed: true as const } : {}),
          });
        };
        child.on('error', (err) => {
          // R4: the text is never used. Before the start: exactly `spawn <CODE>`. A started child's
          // error does not end the call on win32: 'close' does.
          if (child.pid === undefined) {
            stderrTail = spawnFailureTail(err);
            this.resolver.forget(command);
            finish(null, null);
          } else {
            // D4a's error stop: for a negative exit code Node closes the handle and emits `error`
            // instead of `exit`, so an async `/T` in flight is stopped here and proves nothing.
            leader?.killStop?.abort();
          }
        });
        child.on('close', (code, signal) => {
          if (leader) {
            leader.closed = true;
            this.winLive.delete(leader);
            if (closeTimer) {
              clearTimeout(closeTimer);
              this.winTimers.delete(closeTimer);
            }
            for (const wake of closeWaiters.splice(0)) wake();
          }
          finish(exited ? exitCode : code, exited ? exitSignal : signal);
          settle();
        });
      }),
    };
    if (leader) this.winEnds.set(leader, end);
    this.live.add(handle);
    return handle;
  }

  /**
   * Records a leader whose tree could not be shown clean; `onLeak` fires once per leader, so a
   * later leader with a reused pid is recorded again.
   */
  private recordLeak(leader: WinLeader, reason: LeakReason): void {
    if (this.unverified.has(leader)) return;
    this.unverified.add(leader);
    this.onLeak?.({ pid: leader.pid, reason });
  }

  /** D4a: queues a leader for the next synchronous flush; one pending flush per registry. */
  private queueTreeKill(leader: WinLeader): void {
    this.winKillQueue.add(leader);
    this.winKillTick ??= setImmediate(() => this.flushTreeKills());
  }

  /**
   * D4a's flush, in one synchronous turn with no await. It names only leaders whose handle is held
   * in this turn (no `exit` yet, no `close`, no proven tree, no exit field set, and `kill(0)`
   * true through our own handle) in one `taskkill /T /F` call; each named leader whose own SUCCESS
   * line came from a call that ran has its tree proven, every other named leader, and every queued
   * leader that was not named and has no `exit` yet, gets `child.kill()` in the same turn. It never
   * kills by pid otherwise, and it does not settle: only `close` can untrack a leader (L5).
   */
  private flushTreeKills(): void {
    this.winKillTick = undefined;
    const queued = [...this.winKillQueue];
    this.winKillQueue.clear();
    // D6 already named every live leader.
    if (this.disposed) return;
    const named = queued.filter(
      (leader) =>
        leader.exitedAt === undefined &&
        !leader.closed &&
        !leader.treeKilled &&
        leader.child.exitCode === null &&
        leader.child.signalCode === null &&
        aliveByHandle(leader.child),
    );
    let report: KillReport = { ran: false, terminated: new Set() };
    if (named.length > 0) {
      this.syncTreeKills += 1;
      try {
        report = this.killSync(named.map((leader) => leader.pid));
      } catch {
        report = { ran: false, terminated: new Set() };
      }
    }
    for (const leader of named) {
      if (report.ran && report.terminated.has(leader.pid)) leader.treeKilled = true;
      else killOwnHandle(leader.child);
    }
    for (const leader of queued) {
      if (!named.includes(leader) && leader.exitedAt === undefined) killOwnHandle(leader.child);
    }
  }

  private reportNotStarted(command: string, reason: CliRefusal): void {
    const key = `${command}\u0000${reason}`;
    if (this.notStartedSeen.has(key)) return;
    this.notStartedSeen.add(key);
    const name: CliStartName = command === 'claude' || command === 'codex' ? command : 'other';
    this.onNotStarted?.(reason, name);
  }

  /** Kills every process tree that is still running. Safe to call from an exit handler. */
  killAll(): void {
    if (process.platform === 'win32') return this.killAllWindows();
    for (const handle of this.live) {
      if (handle.pid !== undefined) {
        this.posixKillMarks.get(handle)?.();
        killGroup(handle.pid, 'SIGKILL');
      }
    }
  }

  /**
   * D6: one synchronous, bounded `taskkill /T /F` that names every live leader, those with a kill
   * already asked for included (an async helper dies with the host). A leader's tree counts as
   * killed only by its own SUCCESS line from a call that ran to its end; otherwise `child.kill()`
   * ends the leader and its tree stays unproven. Every leader is reported to the watchdog as
   * `exit`, never `untrack`: no `close` has fired yet, so no tree is shown clean here (L5).
   */
  private killAllWindows(): void {
    // The field guard (D4a): a leader that Node already marked as exited is never named by pid.
    const live = [...this.winLive].filter(
      (leader) =>
        leader.exitedAt === undefined &&
        leader.child.exitCode === null &&
        leader.child.signalCode === null,
    );
    if (live.length === 0) return;
    for (const leader of live) {
      leader.killRequested = true;
      leader.markKilled();
      // D4a: this call names it, so the next flush does not.
      this.winKillQueue.delete(leader);
    }
    let report: KillReport;
    try {
      report = this.killSync(live.map((leader) => leader.pid));
    } catch {
      report = { ran: false, terminated: new Set() };
    }
    const now = Date.now();
    for (const leader of live) {
      if (report.ran && report.terminated.has(leader.pid)) leader.treeKilled = true;
      else killOwnHandle(leader.child);
      this.watchdog?.exit(leader.pid, leader.lo, now);
    }
  }

  /**
   * Kills every running process tree and stops the watchdog. Every owner calls this when it is
   * done (extension deactivate, script `finally`, test teardown).
   */
  dispose(): void {
    this.disposed = true;
    // D4a: the queued synchronous kills are cleared; D6's one call below names their leaders.
    if (this.winKillTick) clearImmediate(this.winKillTick);
    this.winKillTick = undefined;
    this.winKillQueue.clear();
    let left: FoldersLeftReport | undefined;
    try {
      this.killAll();
      if (process.platform === 'win32') {
        // L4: the close-wait timers and the snapshot helper stop; a call still waiting ends now.
        for (const timer of this.winTimers) clearTimeout(timer);
        this.winTimers.clear();
        this.snapshots.stop();
        for (const [leader, end] of this.winEnds) {
          if (leader.exitedAt !== undefined && !leader.closed) end();
        }
      }
      // WIN-NORMAL-CLEANUP-1: the folders of calls still running go now, after the kill, with
      // win32's retry list (L7), in one bounded sweep (round 22, WIN-DISPOSE-BUDGET-1). rmSync does
      // not follow a link inside them. A folder that cannot be removed in time stays (win32: on the
      // retry list) and never stops the rest or escapes this.
      const dirs = [...this.dirs];
      this.dirs.clear();
      left = sweepDirs(dirs, SHUTDOWN_DIRS_MS);
    } finally {
      // The watchdog's EOF is never held back by the sweep beyond its bound, nor skipped.
      this.watchdog?.close();
    }
    if (left !== undefined && left.count > 0) {
      try {
        this.onFoldersLeft?.(left);
      } catch {
        /* the report never stops deactivate */
      }
    }
  }

  /**
   * POSIX: process groups started by this registry that still have a live member. win32 (L6):
   * bookkeeping with no process call: leaders with no `exit` yet and the leaders whose tree could
   * not be shown clean (sticky).
   */
  leakedPids(): number[] {
    if (process.platform === 'win32') {
      return [
        ...new Set([
          ...[...this.winLive].filter((leader) => !leader.closed).map((leader) => leader.pid),
          ...[...this.unverified].map((leader) => leader.pid),
        ]),
      ];
    }
    return this.started.filter(isGroupAlive);
  }

  /**
   * L6: `leakedPids()` plus, on win32, one process snapshot: every started leader still alive and
   * every verified descendant of one. Works on a disposed registry. Throws when the snapshot fails.
   */
  async auditLeaks(): Promise<number[]> {
    if (process.platform !== 'win32') return this.leakedPids();
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const rows = await Promise.race([
      this.takeSnapshot(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('snapshot timed out'));
        }, this.timings.snapshotMs);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    const leaks = new Set(this.leakedPids());
    for (const leader of this.winLeaders) {
      const tree = descendantsOf(leader, rows);
      if (tree.alive) leaks.add(leader.pid);
      for (const found of tree.found) leaks.add(found);
    }
    return [...leaks];
  }

  /** win32: every leader started, live or not, with its start-time window and exit time (L6, I6). */
  startedLeaders(): StartedLeader[] {
    return this.winLeaders.map(({ pid, lo, hi, exitedAt }) =>
      exitedAt === undefined ? { pid, lo, hi } : { pid, lo, hi, exitedAt },
    );
  }

  get startedCount(): number {
    return this.started.length;
  }

  /** Every process group this registry has started, live or not (smoke ownership, phase-5-linux D7). */
  startedGroups(): number[] {
    return [...this.started];
  }

  /** Installs exit/signal handlers that kill all children. Returns an uninstall function. */
  installExitHandlers(): () => void {
    const onExit = (): void => this.killAll();
    const onSignal = (signal: NodeJS.Signals): void => {
      this.killAll();
      process.exit(signal === 'SIGINT' ? 130 : 143);
    };
    process.on('exit', onExit);
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    return () => {
      process.off('exit', onExit);
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    };
  }
}

/**
 * Why a finished process counts as failed, or undefined when it exited 0 on its own. A result
 * event followed by a timeout, abort, kill or non-zero exit is still a failure (Faz 0 P0-R2-001).
 * The text is fixed — never the CLI's stderr, which may echo the prompt (AGENTS rule 7,
 * docs/plans/phase-1-local.md C6); the bench adds stderr for its own diagnostics.
 */
export function processFailure(result: ProcessResult): string | undefined {
  if (result.timedOut) return 'timeout';
  if (result.aborted) return 'aborted';
  if (result.exitCode !== 0) return `exit ${result.exitCode ?? result.signal ?? 'unknown'}`;
  return undefined;
}

/**
 * Waits up to `graceMs` for a process to finish on its own, then kills its process group.
 * Never waits unboundedly for a CLI that hangs during shutdown.
 */
export async function stopWithin(handle: ProcessHandle, graceMs: number): Promise<ProcessResult> {
  let timer: NodeJS.Timeout | undefined;
  const exitedInTime = await Promise.race([
    handle.done.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), graceMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (!exitedInTime) handle.kill();
  return handle.done;
}

/**
 * True when `<command> --version` exits 0 within `timeoutMs`. Runs like every CLI call: tracked
 * by the registry (and its watchdog), in an empty temp directory (inspection P1-I004).
 */
export async function probeExecutable(
  registry: ProcessRegistry,
  command: string,
  signal?: AbortSignal,
  timeoutMs = 5000,
): Promise<boolean> {
  let cwd: string | undefined;
  try {
    cwd = registry.makeDir('magipilot-probe-');
    const handle = registry.start(command, ['--version'], { cwd, timeoutMs, signal });
    handle.end();
    const result = await handle.done;
    return result.exitCode === 0 && !result.timedOut && !result.aborted;
  } catch {
    return false;
  } finally {
    if (cwd !== undefined) registry.releaseDir(cwd);
  }
}

/** Creates an empty private working directory for one CLI call (never the user's workspace). */
export function makeEmptyDir(prefix = 'magipilot-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** win32: folders that could not be removed yet (a second leak signal, L7). */
const pendingDirs = new Set<string>();

/**
 * The bound of `dispose()`'s folder sweep, in ms (L7 round 22, WIN-DISPOSE-BUDGET-1). The sweep
 * checks it before each attempt, so it ends at most one attempt past it: a delayed attempt on a
 * busy folder, which the VM measured at about 330 ms (three tries of about 60 ms and rmSync's
 * 50 + 100 ms of backoff). VS Code gives deactivate 5000 ms in all: D6's kill calls take under
 * 2500 ms (A41), this sweep about 1330 ms, and the warm releases of `ClaudeCliBackend.dispose()` no
 * disk I/O on win32 (round 22, EFF-1: they go on the retry list with `leaveDirToSweep`, whatever
 * the pool size). The total is a model; the VM measurement of deactivate is still owed.
 */
export const SHUTDOWN_DIRS_MS = 1000;

/**
 * One removal. `delayed`: with rmSync's own retries (2, 50 ms linear backoff: up to 150 ms of
 * sleep), for a folder whose process may be letting go of it; otherwise one try with no sleep.
 */
function tryRemove(dir: string, delayed: boolean): boolean {
  try {
    rmSync(
      dir,
      delayed
        ? { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }
        : { recursive: true, force: true },
    );
    return true;
  } catch {
    return false;
  }
}

/** One try with no sleep for each folder on the retry list (L7), so a later call costs no delay. */
function retryLeftoverDirs(): void {
  for (const dir of [...pendingDirs]) if (tryRemove(dir, false)) pendingDirs.delete(dir);
}

/**
 * Removes a call's private folder. win32 (L7): a folder that is a live process's cwd or holds an
 * open file cannot be removed yet, so it is retried, never throws (the call sits in `finally`
 * blocks), and is kept in a list that later calls and `dispose()` retry. A later call retries the
 * list with one try per folder and no sleep (round 22, WIN-DISPOSE-BUDGET-1): only `dir` itself
 * gets rmSync's delayed retries.
 */
export function removeDir(dir: string): void {
  if (process.platform !== 'win32') {
    rmSync(dir, { recursive: true, force: true });
    return;
  }
  retryLeftoverDirs();
  if (!tryRemove(dir, true)) pendingDirs.add(dir);
}

/**
 * Leaves the folder of a process that is being killed to `dispose()`'s bounded sweep (round 22,
 * EFF-1 of WIN-DISPOSE-BUDGET-1). win32: the folder goes on the retry list (L7) with no removal
 * attempt and no walk of the list, so the caller (`ClaudeCliBackend.dispose()` at deactivate, where
 * the folder is still a live leader's cwd because the kill is only queued) spends no time on disk;
 * the sweep after D6's kill removes it within its bound, or a later `removeDir` does. POSIX: removed
 * at once (a removal there never waits on a process). Throws only where `rmSync` does on POSIX.
 */
export function leaveDirToSweep(dir: string): void {
  if (process.platform !== 'win32') {
    rmSync(dir, { recursive: true, force: true });
    return;
  }
  pendingDirs.add(dir);
}

/**
 * `dispose()`'s folder sweep (L7 round 22, WIN-DISPOSE-BUDGET-1): the registry's own folders and,
 * on win32, the retry list, each once, within `budgetMs`. First every folder gets one try with no
 * sleep, so busy folders never starve removable ones; then, on win32, each folder left gets one
 * delayed attempt while time remains. The clock is read before each attempt, never after the
 * bound: what is not removed by then stays on the retry list (win32) or on disk (POSIX, where a
 * removal never retries) and is counted. The retry list is walked once here, never per folder.
 */
function sweepDirs(dirs: readonly string[], budgetMs: number): FoldersLeftReport {
  const win = process.platform === 'win32';
  const deadline = performance.now() + budgetMs;
  const queue = [...new Set(win ? [...dirs, ...pendingDirs] : dirs)];
  let cut = false;
  const failed: string[] = [];
  for (const dir of queue) {
    if (cut || performance.now() >= deadline) {
      cut = true;
      failed.push(dir);
    } else if (!tryRemove(dir, false)) {
      failed.push(dir);
    }
  }
  const left: string[] = [];
  for (const dir of failed) {
    if (!win) left.push(dir);
    else if (cut || performance.now() >= deadline) {
      cut = true;
      left.push(dir);
    } else if (!tryRemove(dir, true)) {
      left.push(dir);
    }
  }
  if (win) {
    for (const dir of queue) pendingDirs.delete(dir);
    for (const dir of left) pendingDirs.add(dir);
  }
  return { count: left.length, cut };
}

/** win32: folders `removeDir` could not remove yet (L7); empty when nothing is left. */
export function leftoverDirs(): string[] {
  return [...pendingDirs];
}

/** Ends a leader through our own handle (D4's fallback); a fake child without `kill` is ignored. */
function killOwnHandle(child: ChildProcessWithoutNullStreams): void {
  try {
    child.kill();
  } catch {
    /* already gone */
  }
}

/**
 * D4a: whether our own handle still holds a live process (`kill(0)`; false once the process has
 * ended, even before Node delivers `exit`, or when the handle is closed).
 */
function aliveByHandle(child: ChildProcessWithoutNullStreams): boolean {
  try {
    return child.kill(0) === true;
  } catch {
    return false;
  }
}

/** True while `pid` exists (locale-free liveness check; EPERM: it exists). */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
