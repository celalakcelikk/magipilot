// L2, D4 to D7 (docs/plans/phase-5-windows.md §5.4, T6): the pure parts of the Windows process
// tree, on every OS: the helper paths, the taskkill arguments and its per-pid verdict, the exact
// snapshot argv, the parser, the start-time walk and its copy in the watchdog, and the snapshot
// queue with its back-off.
import * as childProcess from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASYNC_TREE_KILL_FROM_UV,
  descendantsOf,
  killAsync,
  killTreesSync,
  parseSnapshot,
  SNAPSHOT_ARGS,
  SNAPSHOT_ENCODED,
  SNAPSHOT_SCRIPT,
  snapshotEnv,
  SnapshotQueue,
  START_SLACK_MS,
  SYNC_TREE_KILL_FROM_UV,
  EXIT_SKEW_MS,
  systemExe,
  taskkillArgs,
  terminatedPids,
  treeKillMode,
  WATCHDOG_EXIT_MS,
  WIN_TIMINGS,
  WIN_WALK_SOURCE,
  type LeaderWindow,
  type SnapshotRow,
  type TreeWalk,
} from '../../src/core/process/winTree';
import { WATCHDOG_SOURCE, WATCHDOG_WIN32_SOURCE } from '../../src/core/process/watchdog';

// T12: the fake-taskkill cases below start real processes, so every case gets 10 s (E-l).
vi.setConfig({ testTimeout: 10_000 });

// `spawnSync` and `execFile` are passthrough spies: every case gets the real ones unless it hands
// in a result of its own (the timeout seam below, rule E-l), and a real-process case can read the
// raw result a timed-out call gave.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync), execFile: vi.fn(actual.execFile) };
});
const spawnSyncSpy = vi.mocked(childProcess.spawnSync);
const execFileSpy = vi.mocked(childProcess.execFile);

describe('winTree: the helpers live below a drive-letter SystemRoot', () => {
  it('gives the absolute paths of taskkill and Windows PowerShell', () => {
    for (const root of ['C:\\Windows', 'C:\\Windows\\', 'd:\\WinNT']) {
      const base = root.replace(/\\+$/, '');
      expect(systemExe('taskkill.exe', { SystemRoot: root })).toBe(
        `${base}\\System32\\taskkill.exe`,
      );
      expect(systemExe('powershell.exe', { SystemRoot: root })).toBe(
        `${base}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
      );
    }
    expect(systemExe('taskkill.exe', { SYSTEMROOT: 'C:\\Windows' })).toBe(
      'C:\\Windows\\System32\\taskkill.exe',
    );
  });

  it('counts the helpers as unavailable for any other SystemRoot', () => {
    for (const root of [
      '',
      'Windows',
      '\\\\srv\\Windows',
      '//srv/Windows',
      'C:Windows',
      '/c/Windows',
      'C:/Windows',
    ]) {
      expect(systemExe('taskkill.exe', { SystemRoot: root }), root).toBeUndefined();
      expect(systemExe('powershell.exe', { SystemRoot: root }), root).toBeUndefined();
    }
    expect(systemExe('taskkill.exe', {})).toBeUndefined();
  });
});

describe('winTree: taskkill arguments and its verdict per pid (D4, D6)', () => {
  it('one /PID per pid, /T for a tree kill, always /F', () => {
    expect(taskkillArgs([12, 34], true)).toEqual(['/PID', '12', '/PID', '34', '/T', '/F']);
    expect(taskkillArgs([12], false)).toEqual(['/PID', '12', '/F']);
  });

  it('refuses anything that is not a pid', () => {
    for (const bad of [[], [0], [-1], [1.5], [Number.NaN], [2 ** 53]]) {
      expect(() => taskkillArgs(bad, true), JSON.stringify(bad)).toThrow();
    }
  });

  it("reads only each pid's own SUCCESS line (M2's output)", () => {
    const stdout = [
      'SUCCESS: The process with PID 2001 (child process of PID 2000) has been terminated.',
      'SUCCESS: The process with PID 2000 (child process of PID 77) has been terminated.',
      'SUCCESS: The process with PID 3000 has been terminated.',
    ].join('\r\n');
    expect([...terminatedPids(stdout)].sort()).toEqual([2000, 2001, 3000]);
    // The parent named in a line is not terminated by that line.
    expect(terminatedPids(stdout).has(77)).toBe(false);
  });

  it('proves nothing from an error, an empty, a garbled or a translated output (left open: locale)', () => {
    for (const stdout of [
      '',
      'ERROR: The process "2000" not found.',
      'SUCCESS: The process with PID  (child process of PID 77) has been terminated.',
      'Erfolgreich: Der Prozess mit PID 2000 wurde beendet.',
      'RÉUSSITE : le processus avec PID 2000 a été arrêté.',
      'x SUCCESS: The process with PID 2000 has been terminated.',
    ]) {
      expect(terminatedPids(stdout).size, stdout).toBe(0);
    }
  });
});

describe('winTree: the step 0 constants (D4 to D7, L2)', () => {
  it('are the values fixed from the step 0 measurements', () => {
    expect(WIN_TIMINGS).toEqual({
      asyncKillMs: 1500,
      syncKillMs: 1000,
      closeWaitMs: 1000,
      snapshotMs: 10_000,
      backoffMs: 60_000,
    });
    expect(START_SLACK_MS).toBe(250);
    expect(EXIT_SKEW_MS).toBe(50);
    expect(WATCHDOG_EXIT_MS).toBe(15_000);
  });
});

// D6: a call that did not run to completion proves nothing, even when it printed a SUCCESS line
// before it was cut off. The fake taskkill is a shebang script, so these cases are POSIX only; the
// win32 runs use the real helper.
//
// WIN-TIMING-PREMISES-1 (rule E-l): the helper's start is a premise, kept apart from the timeout
// report and the kill bound. The bound's timer starts at the spawn, inside `spawnSync` and
// `execFile`, so a slow start counts against it. On the Mac the first exec of a freshly written
// script waits for the system's check of the new file: about 200 ms measured, while a second exec
// of the same file took about 15 ms. During the red full-suite run at 050fcd7 the system log shows
// syspolicyd making a network request and then evaluating nothing for about 1.8 s (inferred: the
// check waited on the network). So:
// - each real-process case runs its helper once, untimed, before the timed call (readiness);
// - the report and the bound are asserted first and do not depend on the start; the premise (the
//   SUCCESS line went out before the cut) is its own assertion, after them;
// - the slow-start cases cut a helper before its line, so the premise is false by construction;
// - the seam cases (the next describe, every OS) hand in the result of a cut call with the
//   SUCCESS line already read, with no process at all.
/** The bound the timeout cases pass (a test value; the production bounds are `WIN_TIMINGS`). */
const BOUND_MS = 2000;
const SUCCESS_4242 =
  'SUCCESS: The process with PID 4242 (child process of PID 1) has been terminated.\n';

describe.skipIf(process.platform === 'win32')('winTree: a taskkill call that times out', () => {
  /** The helper's own end: a call that returns before it was cut by its bound. */
  const HANG_MS = 6000;
  /** Timer granularity: a cut call returns at its bound, never noticeably before it. */
  const SLACK_MS = 50;
  let actual: typeof import('node:child_process');
  beforeAll(async () => {
    actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  });
  beforeEach(() => {
    spawnSyncSpy.mockClear();
    execFileSpy.mockClear();
  });

  /**
   * A taskkill that prints the SUCCESS line for 4242 at once (or `startDelayMs` after its start),
   * then writes a marker file (so the test knows the line went out before the bound) and hangs past
   * the bound. Run with the argument `probe`, it exits at once (the readiness run).
   */
  function slowTaskkill(startDelayMs = 0): { path: string; dir: string; printed: string } {
    const dir = mkdtempSync(join(tmpdir(), 'magipilot-tk-'));
    const path = join(dir, 'taskkill');
    const printed = join(dir, 'printed');
    const body = `fs.writeSync(1, 'SUCCESS: The process with PID 4242 (child process of PID 1) has been terminated.\\n');\nfs.writeFileSync(${JSON.stringify(printed)}, String(process.pid));\n`;
    writeFileSync(
      path,
      `#!/usr/bin/env node\nif (process.argv[2] === 'probe') process.exit(0);\nconst fs = require('fs');\n${startDelayMs === 0 ? body : `setTimeout(() => {\n${body}}, ${startDelayMs});\n`}setTimeout(() => {}, ${HANG_MS});\n`,
    );
    chmodSync(path, 0o755);
    return { path, dir, printed };
  }

  /**
   * Readiness (rule E-l): runs the helper once in its probe mode, untimed, and waits for its end,
   * so the timed call starts an executable that has already been checked and run.
   */
  function ready(path: string): void {
    const run = actual.spawnSync(path, ['probe'], { stdio: 'ignore', timeout: 30_000 });
    expect(run.error, 'readiness: the helper runs').toBeUndefined();
    expect(run.status, 'readiness: the helper runs').toBe(0);
  }

  it('the sync kill reports nothing terminated after its bound', () => {
    const { path, dir, printed } = slowTaskkill();
    try {
      ready(path);
      const at = Date.now();
      const report = killTreesSync([4242], path, BOUND_MS);
      const took = Date.now() - at;
      // The report and the bound, whatever the start: nothing proven, cut at the bound.
      expect(report.ran).toBe(false);
      expect([...report.terminated]).toEqual([]);
      expect(took, 'cut at the bound').toBeGreaterThanOrEqual(BOUND_MS - SLACK_MS);
      expect(took, "returned before the helper's own end").toBeLessThan(HANG_MS);
      const raw = spawnSyncSpy.mock.results.at(-1)?.value as childProcess.SpawnSyncReturns<string>;
      expect(raw.error).toMatchObject({ code: 'ETIMEDOUT' });
      // The premise, apart: the SUCCESS line went out, and was read, before the cut.
      expect(existsSync(printed), 'premise: the helper printed before the bound').toBe(true);
      expect(raw.stdout, 'premise: the cut call read the line').toContain('PID 4242');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the async kill reports nothing terminated after its bound', async () => {
    const { path, dir, printed } = slowTaskkill();
    try {
      ready(path);
      let raw: { error: unknown; stdout: unknown } | undefined;
      execFileSpy.mockImplementationOnce(((
        file: string,
        args: readonly string[],
        options: childProcess.ExecFileOptions,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) =>
        actual.execFile(file, args, { ...options, encoding: 'utf8' }, (error, stdout, stderr) => {
          raw = { error, stdout };
          callback(error, stdout, stderr);
        })) as unknown as typeof childProcess.execFile);
      const at = Date.now();
      const report = await killAsync([4242], true, path, BOUND_MS);
      const took = Date.now() - at;
      expect(report.ran).toBe(false);
      expect([...report.terminated]).toEqual([]);
      expect(took, 'cut at the bound').toBeGreaterThanOrEqual(BOUND_MS - SLACK_MS);
      expect(took, "returned before the helper's own end").toBeLessThan(HANG_MS);
      expect(raw?.error).toMatchObject({ killed: true, code: null, signal: 'SIGTERM' });
      expect(existsSync(printed), 'premise: the helper printed before the bound').toBe(true);
      expect(raw?.stdout, 'premise: the cut call read the line').toContain('PID 4242');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The red cases of e0df1de: a helper whose SUCCESS line comes 4000 ms after its start, past the
  // 2000 ms bound. The report and the bound hold as above; the premise is false by construction.
  it('a slow start: the sync kill reports nothing terminated after its bound', () => {
    const { path, dir, printed } = slowTaskkill(2 * BOUND_MS);
    try {
      ready(path);
      const at = Date.now();
      const report = killTreesSync([4242], path, BOUND_MS);
      const took = Date.now() - at;
      expect(report.ran).toBe(false);
      expect([...report.terminated]).toEqual([]);
      expect(took, 'cut at the bound').toBeGreaterThanOrEqual(BOUND_MS - SLACK_MS);
      expect(took, "returned before the helper's own end").toBeLessThan(HANG_MS);
      expect(existsSync(printed), 'cut before its line').toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a slow start: the async kill reports nothing terminated after its bound', async () => {
    const { path, dir, printed } = slowTaskkill(2 * BOUND_MS);
    try {
      ready(path);
      const at = Date.now();
      const report = await killAsync([4242], true, path, BOUND_MS);
      const took = Date.now() - at;
      expect(report.ran).toBe(false);
      expect([...report.terminated]).toEqual([]);
      expect(took, 'cut at the bound').toBeGreaterThanOrEqual(BOUND_MS - SLACK_MS);
      expect(took, "returned before the helper's own end").toBeLessThan(HANG_MS);
      expect(existsSync(printed), 'cut before its line').toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an aborted async kill stops the helper at once and reports nothing terminated (L3; step 5 verifier finding 1)', async () => {
    const { path, dir, printed } = slowTaskkill();
    try {
      const controller = new AbortController();
      const pending = killAsync([4242], true, path, 5000, controller.signal);
      for (const end = Date.now() + 5000; !existsSync(printed) && Date.now() < end;) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(existsSync(printed)).toBe(true);
      const helper = Number(readFileSync(printed, 'utf8'));
      const abortedAt = Date.now();
      controller.abort();
      const report = await pending;
      // Stopped by the abort, not cut at the 5000 ms bound, and its SUCCESS line counts for nothing.
      expect(Date.now() - abortedAt).toBeLessThan(1000);
      expect(report.ran).toBe(false);
      expect([...report.terminated]).toEqual([]);
      let gone = false;
      for (const end = Date.now() + 2000; !gone && Date.now() < end;) {
        try {
          process.kill(helper, 0);
          await new Promise((resolve) => setTimeout(resolve, 20));
        } catch {
          gone = true;
        }
      }
      expect(gone, `helper ${helper}`).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a call that ran to its end, exit code 128 included, is read by its SUCCESS lines', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magipilot-tk-'));
    const path = join(dir, 'taskkill');
    writeFileSync(
      path,
      "#!/usr/bin/env node\nprocess.stdout.write('SUCCESS: The process with PID 4242 (child process of PID 1) has been terminated.\\n');\nprocess.exit(128);\n",
    );
    chmodSync(path, 0o755);
    try {
      expect(killTreesSync([4242], path, 3000)).toEqual({ ran: true, terminated: new Set([4242]) });
      expect(await killAsync([4242], true, path, 3000)).toEqual({
        ran: true,
        terminated: new Set([4242]),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// WIN-TIMING-PREMISES-1 (rule E-l): the timeout report and the bound passed through, with no
// process (a result handed in through the child_process spies), so they run on every OS.
describe('winTree: a taskkill call cut at its bound, through the seam (every OS)', () => {
  beforeEach(() => {
    spawnSyncSpy.mockClear();
    execFileSpy.mockClear();
  });

  it('seam: a sync call cut at its bound proves nothing, though it read a SUCCESS line', () => {
    const run = (error?: Error): childProcess.SpawnSyncReturns<string> => ({
      pid: 4243,
      output: [null, SUCCESS_4242, ''],
      stdout: SUCCESS_4242,
      stderr: '',
      status: error ? null : 0,
      signal: error ? 'SIGTERM' : null,
      ...(error ? { error } : {}),
    });
    const cut = Object.assign(new Error('spawnSync taskkill ETIMEDOUT'), {
      code: 'ETIMEDOUT',
      errno: -60,
      syscall: 'spawnSync taskkill',
    });
    spawnSyncSpy.mockImplementationOnce(() => run(cut));
    expect(killTreesSync([4242], 'taskkill-seam', BOUND_MS)).toEqual({
      ran: false,
      terminated: new Set(),
    });
    expect(spawnSyncSpy.mock.calls[0]?.[2]).toMatchObject({ timeout: BOUND_MS });
    // Control: the same output from a call that ran to its end is read.
    spawnSyncSpy.mockImplementationOnce(() => run());
    expect(killTreesSync([4242], 'taskkill-seam', BOUND_MS)).toEqual({
      ran: true,
      terminated: new Set([4242]),
    });
    // With no bound named, the call gets the production bound.
    spawnSyncSpy.mockImplementationOnce(() => run());
    killTreesSync([4242], 'taskkill-seam');
    expect(spawnSyncSpy.mock.calls[2]?.[2]).toMatchObject({ timeout: WIN_TIMINGS.syncKillMs });
    expect(spawnSyncSpy).toHaveBeenCalledTimes(3);
  });

  it('seam: an async call cut at its bound proves nothing, though it read a SUCCESS line', async () => {
    const answer = (error: Error | null) =>
      ((
        _file: string,
        _args: readonly string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        callback(error, SUCCESS_4242, '');
        return {} as childProcess.ChildProcess;
      }) as unknown as typeof childProcess.execFile;
    const cut = Object.assign(new Error('Command failed: taskkill-seam'), {
      killed: true,
      code: null,
      signal: 'SIGTERM',
    });
    execFileSpy.mockImplementationOnce(answer(cut));
    expect(await killAsync([4242], true, 'taskkill-seam', BOUND_MS)).toEqual({
      ran: false,
      terminated: new Set(),
    });
    expect(execFileSpy.mock.calls[0]?.[2]).toMatchObject({ timeout: BOUND_MS });
    // Control: the same output from a call that ran to its end is read.
    execFileSpy.mockImplementationOnce(answer(null));
    expect(await killAsync([4242], true, 'taskkill-seam', BOUND_MS)).toEqual({
      ran: true,
      terminated: new Set([4242]),
    });
    expect(execFileSpy).toHaveBeenCalledTimes(2);
  });
});

describe('winTree: the snapshot is one constant command (D1, D5, A10)', () => {
  it('the argv is exactly the encoded constant script', () => {
    expect(SNAPSHOT_ARGS).toEqual([
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      SNAPSHOT_ENCODED,
    ]);
    expect(Buffer.from(SNAPSHOT_ENCODED, 'base64').toString('utf16le')).toBe(SNAPSHOT_SCRIPT);
  });

  it('reads three fields and never the command line or the executable path', () => {
    for (const field of ['ProcessId', 'ParentProcessId', 'CreationDate']) {
      expect(SNAPSHOT_SCRIPT).toContain(`$_.${field}`);
    }
    expect(SNAPSHOT_SCRIPT).not.toMatch(/CommandLine|ExecutablePath|\$env:|\$args/i);
  });

  it("drops PSModulePath in any letter case from the helper's environment, and nothing else (M7)", () => {
    const env = { PSModulePath: 'x', psmodulepath: 'y', Path: 'C:\\x', SystemRoot: 'C:\\Windows' };
    expect(snapshotEnv(env)).toEqual({ Path: 'C:\\x', SystemRoot: 'C:\\Windows' });
    expect(env.PSModulePath).toBe('x');
  });
});

describe('winTree: the snapshot parser', () => {
  it('reads an array, a single row, a byte-order mark and a missing start', () => {
    expect(
      parseSnapshot('\uFEFF[{"pid":4,"ppid":0,"start":10},{"pid":8,"ppid":4,"start":null}]'),
    ).toEqual([
      { pid: 4, ppid: 0, start: 10 },
      { pid: 8, ppid: 4, start: null },
    ]);
    expect(parseSnapshot('{"pid":4,"ppid":0,"start":10}')).toEqual([
      { pid: 4, ppid: 0, start: 10 },
    ]);
  });

  it('throws on an empty, a malformed or a pid-less answer', () => {
    for (const text of [
      '',
      '  ',
      'not json',
      '[1]',
      '[{"pid":"4","ppid":0}]',
      '[{"pid":4.5,"ppid":0}]',
      '[null]',
    ]) {
      expect(() => parseSnapshot(text), text).toThrow();
    }
  });
});

// The walk table: each case names the rule that makes it come out so.
const LO = 1_000_000;
const HI = LO + 5;
const L = 500;
interface WalkCase {
  name: string;
  leader: LeaderWindow;
  rows: SnapshotRow[];
  expected: TreeWalk;
}
const WALK_CASES: WalkCase[] = [
  {
    name: 'a live leader: its tree, nearest first',
    leader: { pid: L, lo: LO, hi: HI },
    rows: [
      { pid: L, ppid: 1, start: LO + 3 },
      { pid: 601, ppid: L, start: LO + 50 },
      { pid: 602, ppid: L, start: LO + 60 },
      { pid: 701, ppid: 601, start: LO + 70 },
    ],
    expected: { alive: true, found: [601, 602, 701] },
  },
  {
    name: 'a child that started before its live parent belongs to an older holder of the pid',
    leader: { pid: L, lo: LO, hi: HI },
    rows: [
      { pid: L, ppid: 1, start: LO + 3 },
      { pid: 601, ppid: L, start: LO - 10 },
      { pid: 602, ppid: L, start: LO + 60 },
      { pid: 701, ppid: 602, start: LO + 55 },
    ],
    expected: { alive: true, found: [602] },
  },
  {
    name: 'the window has 250 ms of slack on each side',
    leader: { pid: L, lo: LO, hi: HI },
    rows: [{ pid: L, ppid: 1, start: LO - START_SLACK_MS }],
    expected: { alive: true, found: [] },
  },
  {
    name: 'one ms past the slack is a stranger',
    leader: { pid: L, lo: LO, hi: HI },
    rows: [{ pid: L, ppid: 1, start: LO - START_SLACK_MS - 1 }],
    expected: { alive: false, found: [] },
  },
  {
    name: 'the upper end of the window has the slack too',
    leader: { pid: L, lo: LO, hi: HI },
    rows: [
      { pid: L, ppid: 1, start: HI + START_SLACK_MS },
      { pid: 601, ppid: L, start: HI + 400 },
    ],
    expected: { alive: true, found: [601] },
  },
  {
    name: "a stranger holds the dead leader's pid: never a target, nor are its children",
    leader: { pid: L, lo: LO, hi: HI, exitedAt: LO + 1000 },
    rows: [
      { pid: L, ppid: 1, start: LO + 5000 },
      { pid: 601, ppid: L, start: LO + 100 },
      { pid: 602, ppid: L, start: LO + 6000 },
      { pid: 701, ppid: 601, start: LO + 200 },
    ],
    expected: { alive: false, found: [601, 701] },
  },
  {
    name: 'a dead leader: a child must start inside its life (exit plus the slack)',
    leader: { pid: L, lo: LO, hi: HI, exitedAt: LO + 1000 },
    rows: [
      { pid: 601, ppid: L, start: LO + 1000 + START_SLACK_MS },
      { pid: 602, ppid: L, start: LO + 1000 + START_SLACK_MS + 1 },
      { pid: 603, ppid: L, start: LO - START_SLACK_MS - 1 },
      { pid: 604, ppid: L, start: LO - START_SLACK_MS },
    ],
    expected: { alive: false, found: [601, 604] },
  },
  {
    name: 'a dead leader with no exit time and no stranger: no upper bound',
    leader: { pid: L, lo: LO, hi: HI },
    rows: [{ pid: 601, ppid: L, start: LO + 3_600_000 }],
    expected: { alive: false, found: [601] },
  },
  {
    name: 'a dead leader with no exit time: the stranger bounds the children',
    leader: { pid: L, lo: LO, hi: HI },
    rows: [
      { pid: L, ppid: 1, start: LO + 9000 },
      { pid: 601, ppid: L, start: LO + 8999 },
      { pid: 602, ppid: L, start: LO + 9000 },
    ],
    expected: { alive: false, found: [601] },
  },
  {
    name: 'a row with no start time is never a target, nor is anything below it',
    leader: { pid: L, lo: LO, hi: HI },
    rows: [
      { pid: L, ppid: 1, start: LO + 3 },
      { pid: 601, ppid: L, start: null },
      { pid: 701, ppid: 601, start: LO + 90 },
    ],
    expected: { alive: true, found: [] },
  },
  {
    name: 'a leader row with no start time is not the leader',
    leader: { pid: L, lo: LO, hi: HI, exitedAt: LO + 100 },
    rows: [
      { pid: L, ppid: 1, start: null },
      { pid: 601, ppid: L, start: LO + 50 },
    ],
    expected: { alive: false, found: [601] },
  },
  {
    name: 'a cycle stops the walk',
    leader: { pid: L, lo: LO, hi: HI },
    rows: [
      { pid: L, ppid: 702, start: LO + 3 },
      { pid: 601, ppid: L, start: LO + 50 },
      { pid: 702, ppid: 601, start: LO + 60 },
      { pid: 601, ppid: 702, start: LO + 70 },
    ],
    expected: { alive: true, found: [601, 702] },
  },
  // Step 5, round 4 finding 1: once the leader has exited, the slack after `hi` no longer holds
  // (the pid is free). The live window ends at min(hi + slack, exitedAt + EXIT_SKEW_MS).
  {
    name: 'a stranger that got the pid after a short leader exited is not the leader; the real orphan is found',
    leader: { pid: L, lo: LO, hi: HI, exitedAt: LO + 100 },
    rows: [
      { pid: L, ppid: 9, start: LO + 200 },
      { pid: 601, ppid: L, start: LO + 9000 },
      { pid: 602, ppid: L, start: LO + 50 },
    ],
    expected: { alive: false, found: [602] },
  },
  {
    name: 'a leader killed just after its start whose creation time reads after the exit line is still alive',
    leader: { pid: L, lo: LO, hi: HI, exitedAt: HI },
    rows: [
      { pid: L, ppid: 1, start: LO + 20 },
      { pid: 601, ppid: L, start: LO + 30 },
    ],
    expected: { alive: true, found: [601] },
  },
  {
    name: 'the live window of an exited leader ends at its exit plus the skew (inside)',
    leader: { pid: L, lo: LO, hi: HI, exitedAt: LO + 100 },
    rows: [
      { pid: L, ppid: 1, start: LO + 100 + EXIT_SKEW_MS },
      { pid: 601, ppid: L, start: LO + 160 },
    ],
    expected: { alive: true, found: [601] },
  },
  {
    name: 'the live window of an exited leader ends at its exit plus the skew (one past)',
    leader: { pid: L, lo: LO, hi: HI, exitedAt: LO + 100 },
    rows: [
      { pid: L, ppid: 1, start: LO + 100 + EXIT_SKEW_MS + 1 },
      { pid: 601, ppid: L, start: LO + 160 },
    ],
    expected: { alive: false, found: [] },
  },
  {
    name: 'an orphan whose parent is gone has no row that links it (WIN-003)',
    leader: { pid: L, lo: LO, hi: HI, exitedAt: LO + 1000 },
    rows: [{ pid: 801, ppid: 650, start: LO + 300 }],
    expected: { alive: false, found: [] },
  },
];

type Walk = (leader: LeaderWindow, rows: SnapshotRow[], slack: number, skew: number) => TreeWalk;
const watchdogWalk = runInNewContext(`${WIN_WALK_SOURCE}; walk`) as Walk;

/** A seeded tree of rows around one leader, with strangers, null starts and reused pids. */
function randomCase(seed: number): { leader: LeaderWindow; rows: SnapshotRow[] } {
  let state = seed;
  const next = (n: number): number => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return state % n;
  };
  const leader: LeaderWindow = { pid: 10, lo: LO, hi: LO + next(10) };
  if (next(2) === 0) leader.exitedAt = LO + 200 + next(2000);
  const rows: SnapshotRow[] = [];
  const count = 3 + next(25);
  for (let i = 0; i < count; i++) {
    const pid = next(4) === 0 ? 10 : 11 + next(30);
    const ppid = next(5) === 0 ? 1 : 10 + next(31);
    const start = next(9) === 0 ? null : LO - 600 + next(4000);
    rows.push({ pid, ppid, start });
  }
  return { leader, rows };
}

describe("winTree: the start-time walk (L2) and the watchdog's copy", () => {
  for (const { name, leader, rows, expected } of WALK_CASES) {
    it(name, () => {
      expect(descendantsOf(leader, rows)).toEqual(expected);
      expect(watchdogWalk(leader, rows, START_SLACK_MS, EXIT_SKEW_MS)).toEqual(expected);
    });
  }

  it('the two copies agree on 2000 seeded random tables', () => {
    for (let seed = 1; seed <= 2000; seed++) {
      const { leader, rows } = randomCase(seed);
      expect(watchdogWalk(leader, rows, START_SLACK_MS, EXIT_SKEW_MS), `seed ${seed}`).toEqual(
        descendantsOf(leader, rows),
      );
    }
  });

  it('the win32 watchdog carries the walk and kills without /T and without process.kill (D7)', () => {
    expect(WATCHDOG_WIN32_SOURCE).toContain(WIN_WALK_SOURCE);
    expect(WATCHDOG_WIN32_SOURCE).toContain(`const SKEW = ${EXIT_SKEW_MS};`);
    expect(WATCHDOG_WIN32_SOURCE).toContain('walk(leader, rows, SLACK, SKEW)');
    expect(WATCHDOG_WIN32_SOURCE).not.toContain('process.kill');
    expect(WATCHDOG_WIN32_SOURCE).not.toContain("'/T'");
    expect(WATCHDOG_WIN32_SOURCE).toContain(`setTimeout(() => process.exit(0), 15000)`);
    expect(WATCHDOG_WIN32_SOURCE).toContain(`timeout: ${WIN_TIMINGS.snapshotMs}`);
    expect(WATCHDOG_WIN32_SOURCE).toContain(`timeout: ${WIN_TIMINGS.syncKillMs}`);
    expect(WATCHDOG_WIN32_SOURCE).toContain('windowsHide: true');
    // The POSIX source is a separate string and has none of this.
    expect(WATCHDOG_SOURCE).not.toContain('walk(');
  });
});

describe('winTree: the snapshot queue (D5)', () => {
  /** A take() whose snapshots the test ends by hand. */
  function manual() {
    const pending: {
      resolve: (rows: SnapshotRow[]) => void;
      reject: (e: Error) => void;
      signal: AbortSignal;
    }[] = [];
    const take = (signal: AbortSignal): Promise<SnapshotRow[]> =>
      new Promise((resolve, reject) => pending.push({ resolve, reject, signal }));
    return { pending, take };
  }
  const TIMING = { snapshotMs: 10_000, backoffMs: 60_000 };

  it('a leader whose exit came before the running snapshot started shares it', async () => {
    let now = 100;
    const { pending, take } = manual();
    const queue = new SnapshotQueue(take, TIMING, () => now);
    const first = queue.request(90);
    now = 150;
    const second = queue.request(100);
    expect(pending).toHaveLength(1);
    pending[0]!.resolve([{ pid: 1, ppid: 0, start: 1 }]);
    expect(await first).toEqual({ kind: 'rows', rows: [{ pid: 1, ppid: 0, start: 1 }] });
    expect(await second).toBe(await first);
  });

  it('a leader whose exit came later queues one more snapshot, shared by later askers', async () => {
    let now = 100;
    const { pending, take } = manual();
    const queue = new SnapshotQueue(take, TIMING, () => now);
    const first = queue.request(100);
    now = 120;
    const second = queue.request(110);
    const third = queue.request(115);
    expect(pending).toHaveLength(1);
    pending[0]!.resolve([]);
    await first;
    await new Promise((resolve) => setImmediate(resolve));
    expect(pending).toHaveLength(2);
    pending[1]!.resolve([{ pid: 2, ppid: 0, start: 2 }]);
    expect(await second).toEqual({ kind: 'rows', rows: [{ pid: 2, ppid: 0, start: 2 }] });
    expect(await third).toEqual(await second);
  });

  // Step 5, round 4 finding 2: a request queued behind a snapshot that then fails is skipped too.
  it('a request queued behind a snapshot that fails is skipped, and no second snapshot starts', async () => {
    let now = 100;
    const { pending, take } = manual();
    const calls = vi.fn(take);
    const queue = new SnapshotQueue(calls, TIMING, () => now);
    const first = queue.request(100);
    now = 120;
    const queued = queue.request(110);
    expect(pending).toHaveLength(1);
    pending[0]!.reject(new Error('blocked'));
    expect(await first).toEqual({ kind: 'failed' });
    expect(await queued).toEqual({ kind: 'skipped' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toHaveBeenCalledTimes(1);
    expect(pending).toHaveLength(1);
  });

  it('after a failed snapshot nothing runs for the back-off; then it runs again', async () => {
    let now = 0;
    const { pending, take } = manual();
    const queue = new SnapshotQueue(take, TIMING, () => now);
    const first = queue.request(0);
    pending[0]!.reject(new Error('blocked'));
    expect(await first).toEqual({ kind: 'failed' });
    now = 59_999;
    expect(await queue.request(now)).toEqual({ kind: 'skipped' });
    expect(pending).toHaveLength(1);
    now = 60_000;
    const later = queue.request(now);
    expect(pending).toHaveLength(2);
    pending[1]!.resolve([]);
    expect(await later).toEqual({ kind: 'rows', rows: [] });
  });

  it('a snapshot that hangs fails at its timeout, and its helper is stopped', async () => {
    const { pending, take } = manual();
    const queue = new SnapshotQueue(take, { snapshotMs: 50, backoffMs: 60_000 });
    expect(await queue.request(0)).toEqual({ kind: 'failed' });
    expect(pending[0]!.signal.aborted).toBe(true);
  });

  it('stop() stops a running helper; later requests are skipped', async () => {
    const { pending, take } = manual();
    const queue = new SnapshotQueue(take, TIMING);
    void queue.request(0);
    queue.stop();
    expect(pending[0]!.signal.aborted).toBe(true);
    expect(await queue.request(0)).toEqual({ kind: 'skipped' });
  });
});

// D4a (docs/plans/phase-5-windows.md, step 7b, A39): the gate on the libuv version fails closed.
// Only a string of three plain ASCII numbers, compared as numbers, from 1.51.0 up to but not
// including 1.53.0 takes the async path; every other value takes the synchronous one.
const D4A_GATE_ROWS: [string, unknown, 'sync' | 'async'][] = [
  ['1.52.99', '1.52.99', 'async'],
  ['1.52.1', '1.52.1', 'async'],
  ['1.51.0', '1.51.0', 'async'],
  ['1.51.7', '1.51.7', 'async'],
  ['1.50.9', '1.50.9', 'sync'],
  ['1.9.0', '1.9.0', 'sync'],
  ['1.0.0', '1.0.0', 'sync'],
  ['0.99.0', '0.99.0', 'sync'],
  ['undefined', undefined, 'sync'],
  ['null', null, 'sync'],
  ['the number 1.52', 1.52, 'sync'],
  ['the empty string', '', 'sync'],
  ['1.52', '1.52', 'sync'],
  ['1.52.1.0', '1.52.1.0', 'sync'],
  ['1.52.1-dev', '1.52.1-dev', 'sync'],
  ['v1.52.1', 'v1.52.1', 'sync'],
  ['a leading space', ' 1.52.1', 'sync'],
  ['a trailing space', '1.52.1 ', 'sync'],
  ['a trailing newline', '1.52.1\n', 'sync'],
  ['01.52.1', '01.52.1', 'sync'],
  ['1.052.1', '1.052.1', 'sync'],
  ['1.52.01', '1.52.01', 'sync'],
  ['a full-width digit', '１.52.1', 'sync'],
  ['1.53.0', '1.53.0', 'sync'],
  ['1.53.1', '1.53.1', 'sync'],
  ['1.100.0', '1.100.0', 'sync'],
  // Round 8 (A39): a text compare puts 1.511.0 between "1.51.0" and "1.53.0".
  ['1.511.0', '1.511.0', 'sync'],
  ['2.0.0', '2.0.0', 'sync'],
  ['a 10-digit patch', '1.52.1234567890', 'sync'],
  ['1.52.', '1.52.', 'sync'],
  ['.52.1', '.52.1', 'sync'],
  ['1..1', '1..1', 'sync'],
  ['+1.52.1', '+1.52.1', 'sync'],
  ['0x1.52.1', '0x1.52.1', 'sync'],
  ['1e0.52.1', '1e0.52.1', 'sync'],
  ['a trailing tab', '1.52.1\t', 'sync'],
  ['1_0.52.1', '1_0.52.1', 'sync'],
  ['1.53.0-dev', '1.53.0-dev', 'sync'],
  ['1.52.1-node.0', '1.52.1-node.0', 'sync'],
];

describe('winTree: the D4a gate (A39)', () => {
  for (const [name, value, mode] of D4A_GATE_ROWS) {
    it(`${name} gives ${mode}`, () => {
      expect(treeKillMode(value)).toBe(mode);
    });
  }
});

describe('winTree: the D4a bounds (A39)', () => {
  it('async from libuv 1.51.0, sync from 1.53.0', () => {
    // A39: 39 rows, one per value of the row (round 8: 38 before 1.511.0).
    expect(D4A_GATE_ROWS).toHaveLength(39);
    expect(ASYNC_TREE_KILL_FROM_UV).toEqual([1, 51, 0]);
    expect(SYNC_TREE_KILL_FROM_UV).toEqual([1, 53, 0]);
  });

  // With the 1.51.0 lower bound, no row of the table tells a text compare from a numeric one
  // (1.100.0 and 1.9.0 are below 1.51.0 either way), so these values pin the numeric compare:
  // as text, 1.511.0 and 1.520.0 lie between "1.51.0" and "1.53.0" (mutant G1).
  it('compares the parts as numbers, not as text', () => {
    expect(treeKillMode('1.511.0')).toBe('sync');
    expect(treeKillMode('1.520.0')).toBe('sync');
    expect(treeKillMode('1.52.10')).toBe('async');
  });
});
