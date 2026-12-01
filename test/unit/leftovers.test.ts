// A12 (docs/plans/phase-5-linux.md D7): the smoke runs report and kill only processes they own.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// WIN-CRASH-CLEANUP-1 (Codex round 21): the final stop, looked up by name so the cases fail on a
// value where it does not exist (the red ref).
import * as leftoversLib from '../../scripts/lib/leftovers.mjs';
import {
  classifyLeftovers,
  isClean,
  killOwned,
  leaderOwned,
  loggedGrandchildren,
  ownSleepers,
} from '../../scripts/lib/leftovers.mjs';
import { alive as pidAlive, killTree, matching } from '../../scripts/lib/procs.mjs';
// Step 8 round 2: markedIn, looked up by name (the red ref).
import * as procs from '../../scripts/lib/procs.mjs';

describe('smoke leftovers (phase-5-linux D7)', () => {
  it('counts a live recorded group whose members carry no marker', () => {
    // A real CLI under a wrapper that was already killed: no marker left, but its group lives.
    const leftovers = classifyLeftovers({
      markerPids: [],
      recordedGroups: [400, 500],
      groupAlive: (pgid) => pgid === 500,
    });
    expect(leftovers).toEqual({ pids: [], groups: [500] });
    expect(isClean(leftovers)).toBe(false);
  });

  it('counts a marker process even when its group was never recorded', () => {
    // Started after the in-VS Code step wrote its results.
    const leftovers = classifyLeftovers({
      markerPids: [610, 610],
      recordedGroups: [],
      groupAlive: () => false,
    });
    expect(leftovers).toEqual({ pids: [610], groups: [] });
  });

  it('kills the group of an unrecorded marked wrapper, reaching its unmarked child (LINUX-I006)', () => {
    // A wrapper (pid 700, leader of group 700) started after the results were written; its real
    // CLI child carries no marker but lives in group 700.
    const leftovers = classifyLeftovers({
      markerPids: [700],
      recordedGroups: [],
      groupAlive: (pgid) => pgid === 700,
      pgidOf: (pid) => (pid === 700 ? 700 : undefined),
    });
    expect(leftovers).toEqual({ pids: [700], groups: [700] });
    const killed: number[] = [];
    killOwned(leftovers, (pid) => killed.push(pid));
    expect(killed).toEqual([700, -700]);
  });

  it('does not take over the group of a marked process that does not lead it', () => {
    const leftovers = classifyLeftovers({
      markerPids: [711],
      recordedGroups: [],
      groupAlive: () => true,
      pgidOf: () => 500,
    });
    expect(leftovers).toEqual({ pids: [711], groups: [] });
  });

  it('ignores and never kills a stranger: no marker and no recorded group', () => {
    const stranger = 999;
    const leftovers = classifyLeftovers({
      markerPids: [610],
      recordedGroups: [500],
      groupAlive: (pgid) => pgid === 500 || pgid === stranger,
    });
    const killed: number[] = [];
    killOwned(leftovers, (pid) => killed.push(pid));
    expect(killed).toEqual([610, -500]);
    expect(killed).not.toContain(stranger);
    expect(killed).not.toContain(-stranger);
  });

  it('is clean when nothing owned is left', () => {
    const leftovers = classifyLeftovers({
      markerPids: [],
      recordedGroups: [400, 500],
      groupAlive: () => false,
    });
    expect(isClean(leftovers)).toBe(true);
    const killed: number[] = [];
    killOwned(leftovers, (pid) => killed.push(pid));
    expect(killed).toEqual([]);
  });

  it('keeps going when a kill fails (the process is already gone)', () => {
    const killed: number[] = [];
    killOwned({ pids: [1, 2], groups: [3] }, (pid) => {
      killed.push(pid);
      if (pid === 1) throw new Error('ESRCH');
    });
    expect(killed).toEqual([1, 2, -3]);
  });

  it('with a tree kill (Windows, I6) kills each marker pid with its tree, and a failure does not stop it', () => {
    const signals: number[] = [];
    const trees: number[] = [];
    killOwned(
      { pids: [1, 2], groups: [] },
      (pid) => signals.push(pid),
      (pid) => {
        trees.push(pid);
        if (pid === 1) throw new Error('taskkill failed');
      },
    );
    expect(trees).toEqual([1, 2]);
    expect(signals).toEqual([]);
  });
});

describe('smoke leftovers on Windows: ownership by recorded leader (phase-5-windows I6)', () => {
  const LO = 1_000_000;
  const leader = { pid: 500, lo: LO, hi: LO + 5 };

  it('owns a live leader whose start lies in its window, and its verified descendants', () => {
    const rows = [
      { pid: 500, ppid: 4, start: LO + 3 },
      { pid: 601, ppid: 500, start: LO + 50 },
      { pid: 701, ppid: 601, start: LO + 70 },
      { pid: 999, ppid: 4, start: LO + 80 },
    ];
    expect(leaderOwned(rows, [leader])).toEqual({ owned: [500, 601, 701], unbounded: [] });
  });

  it('owns the detached grandchild of a dead leader, but never a stranger that reused its pid', () => {
    const rows = [
      { pid: 500, ppid: 4, start: LO + 5000 },
      { pid: 601, ppid: 500, start: LO + 100 },
      { pid: 602, ppid: 500, start: LO + 6000 },
    ];
    expect(leaderOwned(rows, [leader])).toEqual({ owned: [601], unbounded: [] });
  });

  it('a child that started before the window, or with no start time, is not owned', () => {
    const rows = [
      { pid: 601, ppid: 500, start: LO - 251 },
      { pid: 602, ppid: 500, start: null },
      { pid: 603, ppid: 500, start: LO - 250 },
    ];
    expect(leaderOwned(rows, [{ ...leader, exitedAt: LO + 1000 }])).toEqual({
      owned: [603],
      unbounded: [],
    });
  });

  it("a dead leader's children are bounded by its exit time plus the slack", () => {
    const rows = [
      { pid: 601, ppid: 500, start: LO + 1250 },
      { pid: 602, ppid: 500, start: LO + 1251 },
      { pid: 701, ppid: 601, start: LO + 9000 },
    ];
    expect(leaderOwned(rows, [{ ...leader, exitedAt: LO + 1000 }])).toEqual({
      owned: [601, 701],
      unbounded: [],
    });
  });

  // Finding 2 of the step 5 verifiers: the leader exited, a foreign process later got its pid,
  // started children and exited too. Its children must never be killed as ours.
  it("a reused pid whose holder has exited: the holder's children are not owned", () => {
    const T0 = LO;
    const rows = [
      { pid: 5000, ppid: 4321, start: T0 + 30_000 },
      { pid: 6000, ppid: 5000, start: T0 + 31_000 },
    ];
    const dead = { pid: 4321, lo: T0, hi: T0 + 5 };
    expect(leaderOwned(rows, [{ ...dead, exitedAt: T0 + 2000 }])).toEqual({
      owned: [],
      unbounded: [],
    });
    // With no exit time there is no upper bound: the walk reports them, and nothing kills them.
    expect(leaderOwned(rows, [dead])).toEqual({ owned: [], unbounded: [5000, 6000] });
  });

  // Step 5, round 4 finding 1, the mirror of the winTree walk cases: after a short leader exited,
  // a stranger that got its pid inside hi + slack is not the leader.
  it('a stranger that got the pid after a short leader exited is not owned; the real orphan is', () => {
    const exited = { ...leader, exitedAt: LO + 100 };
    const rows = [
      { pid: 500, ppid: 9, start: LO + 200 },
      { pid: 4100, ppid: 500, start: LO + 9000 },
      { pid: 4200, ppid: 500, start: LO + 50 },
    ];
    expect(leaderOwned(rows, [exited])).toEqual({ owned: [4200], unbounded: [] });
    const inside = [
      { pid: 500, ppid: 9, start: LO + 150 },
      { pid: 4100, ppid: 500, start: LO + 160 },
    ];
    expect(leaderOwned(inside, [exited])).toEqual({ owned: [500, 4100], unbounded: [] });
    const past = [
      { pid: 500, ppid: 9, start: LO + 151 },
      { pid: 4100, ppid: 500, start: LO + 160 },
    ];
    expect(leaderOwned(past, [exited])).toEqual({ owned: [], unbounded: [] });
  });

  it('report-only pids keep the check red and are never killed', () => {
    const leftovers = { pids: [], groups: [], unbounded: [5000] };
    expect(isClean(leftovers)).toBe(false);
    const killed: number[] = [];
    const trees: number[] = [];
    killOwned(
      leftovers,
      (pid) => killed.push(pid),
      (pid) => trees.push(pid),
    );
    expect(killed).toEqual([]);
    expect(trees).toEqual([]);
  });

  it('the leader-owned pids join the marked ones', () => {
    expect(
      classifyLeftovers({
        markerPids: [610],
        leaderPids: [610, 620],
        recordedGroups: [],
        groupAlive: () => false,
      }),
    ).toEqual({ pids: [610, 620], groups: [] });
  });

  // --leak-control --by-leader (win32, verifier findings at fe0b440): after the verdict every
  // unmarked grandchild still running is killed, found or missed, but only a row that still runs
  // this run's own sleeper: a logged pid that another program got later is never named.
  it("the by-leader sleepers to kill: the logged pids that still run this run's sleeper", () => {
    const exe = 'C:\\Users\\USER\\AppData\\Local\\Temp\\magipilot-smoke-AbC123\\sleeper.exe';
    const rows = [
      { pid: 10, exe },
      { pid: 11, exe: exe.toUpperCase() },
      { pid: 12, exe: 'C:\\Windows\\System32\\notepad.exe' },
      { pid: 13, exe: 'C:\\Temp\\magipilot-smoke-Other1\\sleeper.exe' },
      { pid: 14, exe: null },
      {
        pid: 15,
        exe: 'C:\\Users\\USER\\APPDAT~1\\Local\\Temp\\magipilot-smoke-AbC123\\sleeper.exe',
      },
      { pid: 16, exe },
    ];
    expect(ownSleepers(rows, [10, 11, 12, 13, 14, 15, 99], exe)).toEqual([10, 11, 15]);
    expect(ownSleepers(rows, [], exe)).toEqual([]);
  });
});

describe('loggedGrandchildren (step 7, rule 8)', () => {
  it('reads every grandchild pid and skips a line that is not JSON', () => {
    const log =
      '{"pid":1,"grandchild":10}\n' +
      '{"pid":2}\n' +
      '{"pid":3,"grandchild":"11"}\n' +
      'null\n' +
      '{"pid":4,"grandchild":12}\n' +
      '{"pid":5,"grandch';
    expect(loggedGrandchildren(log)).toEqual([10, 12]);
    expect(loggedGrandchildren('')).toEqual([]);
    expect(loggedGrandchildren('{"pid":6,"grandchild":13}\n\n')).toEqual([13]);
    // A bad line in the middle is skipped, not the end of the read (review of 69e5fb1): a fake
    // killed mid-line leaves no newline, so the next fake's entry is glued onto it and is lost.
    expect(loggedGrandchildren('{"pid":5,"grandch\n{"pid":6,"grandchild":14}\n')).toEqual([14]);
    expect(
      loggedGrandchildren('{"pid":5,"grandch{"pid":6,"grandchild":15}\n{"pid":7,"grandchild":16}'),
    ).toEqual([16]);
  });
});

// WIN-A21-ATTRIBUTION-1 (Codex round 22; docs/plans/phase-5-windows.md A21): --by-leader's
// attribution, meta only: each leader's call, folder and grandchild, and each left folder's leader.
describe('byLeaderAttribution (WIN-A21-ATTRIBUTION-1, meta only)', () => {
  const warm = ['-p', '--input-format', 'stream-json'];
  const at = (n: string) => `C:\\Users\\USER\\AppData\\Local\\Temp\\magipilot-smoke-temp-x\\${n}`;
  const logged = [
    // The probe: --version, its own folder, a grandchild (detached-quiet: every process has one).
    { pid: 11, args: ['--version'], cwd: at('magipilot-probe-p1'), grandchild: 111 },
    // An answered request.
    { pid: 12, args: warm, cwd: at('magipilot-claude-a1'), grandchild: 112 },
    { pid: 12, args: warm, cwd: at('magipilot-claude-a1'), answered: true },
    // The request left for shutdown: hung, no exit time when the results were written.
    { pid: 13, args: warm, cwd: at('magipilot-claude-h1'), grandchild: 113 },
    { pid: 13, args: warm, cwd: at('magipilot-claude-h1'), answered: false, hung: true },
    // --d4a's cancelled request: hung, and exited before the results.
    { pid: 14, args: warm, cwd: at('magipilot-claude-c1'), grandchild: 114 },
    { pid: 14, args: warm, cwd: at('magipilot-claude-c1'), answered: false, hung: true },
    // A spare that never got a request; POSIX separators are read the same.
    {
      pid: 15,
      args: warm,
      cwd: '/tmp/magipilot-smoke-temp-y/magipilot-claude-s1',
      grandchild: 115,
    },
  ];
  const leaders = [
    { pid: 15, lo: 50, hi: 51 },
    { pid: 11, lo: 10, hi: 11, exitedAt: 12 },
    { pid: 12, lo: 20, hi: 21, exitedAt: 30 },
    { pid: 13, lo: 40, hi: 41 },
    { pid: 14, lo: 45, hi: 46, exitedAt: 47 },
    // A leader the fake never logged.
    { pid: 16, lo: 60, hi: 61 },
  ];

  it('maps each leader to its call, folder and grandchild, and each left folder to its leader', () => {
    const result = leftoversLib.byLeaderAttribution({
      logged,
      leaders,
      leftovers: { pids: [111, 112], unbounded: [113, 115] },
      folders: [
        'magipilot-probe-p1',
        'magipilot-claude-a1',
        'magipilot-claude-h1',
        'magipilot-claude-zz',
      ],
      alive: (pid) => pid !== 114,
    });
    expect(result.leaders).toEqual([
      {
        n: 1,
        pid: 11,
        call: 'probe',
        exitedBeforeResults: true,
        folder: 'magipilot-probe-p1',
        folderLeft: true,
        grandchild: 111,
        grandchildReported: 'pids',
        grandchildAlive: true,
      },
      {
        n: 2,
        pid: 12,
        call: 'request answered',
        exitedBeforeResults: true,
        folder: 'magipilot-claude-a1',
        folderLeft: true,
        grandchild: 112,
        grandchildReported: 'pids',
        grandchildAlive: true,
      },
      {
        n: 3,
        pid: 13,
        call: 'request hung',
        exitedBeforeResults: false,
        folder: 'magipilot-claude-h1',
        folderLeft: true,
        grandchild: 113,
        grandchildReported: 'unbounded',
        grandchildAlive: true,
      },
      {
        n: 4,
        pid: 14,
        call: 'request hung, exited before the results',
        exitedBeforeResults: true,
        folder: 'magipilot-claude-c1',
        folderLeft: false,
        grandchild: 114,
        grandchildReported: 'no',
        grandchildAlive: false,
      },
      {
        n: 5,
        pid: 15,
        call: 'spare',
        exitedBeforeResults: false,
        folder: 'magipilot-claude-s1',
        folderLeft: false,
        grandchild: 115,
        grandchildReported: 'unbounded',
        grandchildAlive: true,
      },
      {
        n: 6,
        pid: 16,
        call: 'other',
        exitedBeforeResults: false,
        folder: null,
        folderLeft: false,
        grandchild: null,
        grandchildReported: null,
        grandchildAlive: null,
      },
    ]);
    expect(result.folders).toEqual([
      { name: 'magipilot-claude-a1', leader: 12, call: 'request answered' },
      { name: 'magipilot-claude-h1', leader: 13, call: 'request hung' },
      { name: 'magipilot-claude-zz', leader: null, call: null },
      { name: 'magipilot-probe-p1', leader: 11, call: 'probe' },
    ]);
    expect(result.counts).toEqual({
      leaders: 6,
      leadersByCall: {
        probe: 1,
        'request answered': 1,
        'request hung': 1,
        'request hung, exited before the results': 1,
        spare: 1,
        other: 1,
      },
      foldersLeft: 4,
      foldersLeftByCall: { 'request answered': 1, 'request hung': 1, unattributed: 1, probe: 1 },
      grandchildrenReported: { pids: 2, unbounded: 2, no: 1 },
    });
  });

  it('carries folder names only, never a path, and reads no leftovers as none reported', () => {
    const result = leftoversLib.byLeaderAttribution({
      logged,
      leaders: leaders.slice(0, 2),
      leftovers: { pids: [] },
      folders: [],
      alive: () => true,
    });
    expect(JSON.stringify(result)).not.toMatch(/[\\/]/);
    expect(result.leaders.map((row) => row.grandchildReported)).toEqual(['no', 'no']);
    expect(result.counts.foldersLeft).toBe(0);
  });

  // Round 22 verifier finding V22-5: a raw CLI argument of the fake's log reached the file.
  it('names an unknown call "other" only: no argument text of the log reaches the file (V22-5)', () => {
    const result = leftoversLib.byLeaderAttribution({
      logged: [{ pid: 21, args: ['C:\\Users\\USER\\notes secret-prompt-text', '-x'] }],
      leaders: [{ pid: 21, lo: 1, hi: 2 }],
      leftovers: { pids: [] },
      folders: [],
      alive: () => true,
    });
    expect(result.leaders[0]!.call).toBe('other');
    expect(JSON.stringify(result)).not.toMatch(/secret-prompt-text|notes|-x|[\\/]/);
  });

  // Round 22 verifier findings V22-5 and EFF-3 (A10): the file's body, built so that it never
  // throws and a failure carries its name or code only, never its message (which can hold a path).
  it('attributionRecord never throws and a failure carries only its code or name (V22-5, EFF-3 A10)', () => {
    const record = leftoversLib.attributionRecord;
    const head = { marker: 'm1', gate: 'default' };
    const pathError = Object.assign(new Error('EACCES: C:\\Users\\USER\\secret-path\\x.json'), {
      code: 'EACCES',
    });
    expect(record(head, () => ({ leaders: [] }))).toEqual({ ...head, leaders: [] });
    expect(
      record(head, () => {
        throw pathError;
      }),
    ).toEqual({ ...head, error: 'EACCES' });
    expect(
      record(head, () => {
        throw new TypeError('cannot read C:\\Users\\USER\\secret-path');
      }),
    ).toEqual({ ...head, error: 'TypeError' });
    expect(
      record(head, () => {
        // A thrown value that is not an Error (a string holding a path).
        const raw: unknown = 'C:\\Users\\USER\\secret-path';
        throw raw;
      }),
    ).toEqual({ ...head, error: 'unknown' });
    // A throwing liveness check inside byLeaderAttribution: still a record, never a throw.
    const thrown = () =>
      record(head, () =>
        leftoversLib.byLeaderAttribution({
          logged: [{ pid: 31, args: ['--version'], grandchild: 32 }],
          leaders: [{ pid: 31, lo: 1, hi: 2 }],
          leftovers: { pids: [] },
          folders: [],
          alive: () => {
            throw new RangeError('C:\\Users\\USER\\secret-path');
          },
        }),
      );
    expect(thrown).not.toThrow();
    expect(thrown()).toEqual({ ...head, error: 'RangeError' });
    expect(JSON.stringify(thrown())).not.toMatch(/secret-path/);
  });

  it('smoke-processes.mjs builds the file with attributionRecord, so its verdict and exit code never depend on it (EFF-3 A10)', () => {
    const smoke = readFileSync(
      fileURLToPath(new URL('../../scripts/smoke-processes.mjs', import.meta.url)),
      'utf8',
    );
    const body = smoke.slice(
      smoke.indexOf('function writeAttribution('),
      smoke.indexOf('/** The VS Code runs:'),
    );
    expect(body).toContain('attributionRecord(');
    expect(body).not.toMatch(/\.message/);
  });

  it('smoke-processes.mjs writes it in --by-leader only, to a file before the kill, and prints nothing of it', () => {
    const smoke = readFileSync(
      fileURLToPath(new URL('../../scripts/smoke-processes.mjs', import.meta.url)),
      'utf8',
    );
    const write = smoke.indexOf(
      'if (byLeader) writeAttribution(logged, recordedLeaders, leftovers, residue.left);',
    );
    expect(write).toBeGreaterThan(0);
    expect(write).toBeLessThan(
      smoke.indexOf('killLeftovers(leftovers); // never leave the machine dirty'),
    );
    const body = smoke.slice(
      smoke.indexOf('function writeAttribution('),
      smoke.indexOf('/** The VS Code runs:'),
    );
    expect(body).toContain('writeFileSync(attributionResults');
    expect(body).not.toMatch(/console\.|process\.exitCode/);
  });
});

// WIN-CRASH-CLEANUP-1 (Codex round 21, D40; docs/plans/phase-5-windows.md A21): in
// --crash-no-watchdog the watchdog is stopped and the planted processes survive the killed host.
// When check() throws after the crash and before killLeftovers (the results file, the fake's log,
// a snapshot), runVsCode's finally must still stop them, by a fresh ownership-verified look (the
// marker, the recorded groups and leaders with their start-time windows, never a logged pid
// alone), wait until they are gone, and only then remove their folders; a process it cannot stop
// keeps the folders and is reported on its own line. stopPlanted is that stop. Red at the head:
// it does not exist, and the finally stops logged grandchildren in --by-leader only.
describe('WIN-CRASH-CLEANUP-1: the final stop of the planted processes (Codex round 21, D40)', () => {
  type Owned = { pids: number[]; groups: number[] };
  type Stop = (io: {
    owned: () => Owned;
    kill: (leftovers: Owned) => void;
    alive?: (pid: number) => boolean;
    sleep?: (ms: number) => Promise<void>;
    limitMs?: number;
    pollMs?: number;
  }) => Promise<{ stopped: boolean; found: Owned; left: Owned; error?: string }>;
  const lib = leftoversLib as unknown as Record<string, unknown>;
  const stop = (): Stop => {
    expect(typeof lib.stopPlanted, 'leftovers exports stopPlanted').toBe('function');
    return lib.stopPlanted as Stop;
  };
  const win = process.platform === 'win32';
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const killReal = (leftovers: Owned) =>
    killOwned(leftovers, (pid, signal) => process.kill(pid, signal), win ? killTree : undefined);

  /**
   * A detached sleeper whose parent has already exited, as the dead host's planted processes
   * are, with `marker` on its command line and `cwd` as its folder. Returns its pid.
   */
  function plantOrphan(marker: string, cwd: string): number {
    const code =
      "const c = require('node:child_process').spawn(process.execPath, " +
      `['-e', 'setTimeout(() => {}, 120000)', '--', ${JSON.stringify(marker)}], ` +
      `{ detached: true, stdio: 'ignore', cwd: ${JSON.stringify(cwd)}, windowsHide: true }); ` +
      'c.unref(); process.stdout.write(String(c.pid));';
    return Number(execFileSync(process.execPath, ['-e', code], { encoding: 'utf8' }));
  }

  async function waitFor(condition: () => boolean, ms = 10_000): Promise<void> {
    const until = Date.now() + ms;
    while (!condition() && Date.now() < until) await sleep(100);
  }

  function stopAll(pids: number[], dir: string): void {
    for (const pid of pids) {
      try {
        if (win) killTree(pid);
        else process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  it('after a check that threw before its kill: what the ownership look finds is stopped and gone when stop returns; a process outside the look is never killed', async () => {
    const marker = `mpd40${randomBytes(5).toString('hex')}`;
    const dir = mkdtempSync(join(tmpdir(), 'mp-d40-'));
    const planted = plantOrphan(marker, dir);
    // Another run's process (another marker), and so outside this run's look.
    const stranger = plantOrphan(`mpd40x${randomBytes(5).toString('hex')}`, dir);
    try {
      await waitFor(() => matching(marker).includes(planted));
      expect(matching(marker), 'premise: the planted process is found by its marker').toEqual([
        planted,
      ]);
      // The check threw after the host crash and before killLeftovers: nothing was killed yet.
      const check = (): Promise<void> => Promise.reject(new Error('fault injection: before-kill'));
      await expect(check()).rejects.toThrow('fault injection: before-kill');
      expect(pidAlive(planted), 'premise: the planted process runs after the thrown check').toBe(
        true,
      );
      const killed: number[] = [];
      const result = await stop()({
        owned: () => ({ pids: matching(marker), groups: [] }),
        kill: (leftovers) => {
          killed.push(...leftovers.pids);
          killReal(leftovers);
        },
      });
      expect(result.error).toBeUndefined();
      expect(result.stopped).toBe(true);
      expect(result.found).toEqual({ pids: [planted], groups: [] });
      expect(result.left).toEqual({ pids: [], groups: [] });
      expect([...new Set(killed)]).toEqual([planted]);
      expect(pidAlive(planted), 'the planted process still runs when stop returns').toBe(false);
      expect(pidAlive(stranger), 'a process outside the look was killed').toBe(true);
    } finally {
      stopAll([planted, stranger], dir);
    }
  }, 60_000);

  it('a planted process that cannot be stopped: stop ends at its limit with stopped false and names it, and never throws', async () => {
    const marker = `mpd40${randomBytes(5).toString('hex')}`;
    const dir = mkdtempSync(join(tmpdir(), 'mp-d40-'));
    const planted = plantOrphan(marker, dir);
    try {
      await waitFor(() => matching(marker).includes(planted));
      const started = Date.now();
      const result = await stop()({
        owned: () => ({ pids: matching(marker), groups: [] }),
        kill: () => undefined,
        limitMs: 600,
      });
      expect(result.stopped).toBe(false);
      expect(result.left.pids).toEqual([planted]);
      expect(result.error).toBeUndefined();
      // The bound is the limit plus one look (a win32 snapshot takes about 2 s).
      expect(Date.now() - started).toBeLessThan(win ? 15_000 : 5_000);
      expect(pidAlive(planted)).toBe(true);
    } finally {
      stopAll([planted], dir);
    }
  }, 60_000);

  it('a look that throws: stopped false with the error, nothing killed, nothing escapes', async () => {
    const kills: Owned[] = [];
    const result = await stop()({
      owned: () => {
        throw new Error('snapshot failed');
      },
      kill: (leftovers) => void kills.push(leftovers),
    });
    expect(result).toMatchObject({ stopped: false, error: 'snapshot failed' });
    expect(kills).toEqual([]);
  });

  it('each look is fresh: what appears after the first kill is killed too, and the stop waits until the found pids are gone', async () => {
    const looks: Owned[] = [
      { pids: [101], groups: [101] },
      { pids: [102], groups: [] },
      { pids: [], groups: [] },
      { pids: [], groups: [] },
    ];
    const kills: Owned[] = [];
    let aliveChecks = 0;
    const result = await stop()({
      owned: () => looks.shift() ?? { pids: [], groups: [] },
      kill: (leftovers) => void kills.push(leftovers),
      // 101 is reported gone by the look before it is gone (a zombie): one more poll.
      alive: (pid) => pid === 101 && aliveChecks++ < 1,
      sleep: () => Promise.resolve(),
      pollMs: 1,
    });
    expect(kills).toEqual([
      { pids: [101], groups: [101] },
      { pids: [102], groups: [] },
    ]);
    expect(result).toEqual({
      stopped: true,
      found: { pids: [101], groups: [101] },
      left: { pids: [], groups: [] },
    });
    expect(aliveChecks).toBeGreaterThanOrEqual(2);
    // Nothing found: nothing killed.
    const none: Owned[] = [];
    expect(
      await stop()({ owned: () => ({ pids: [], groups: [] }), kill: (l) => void none.push(l) }),
    ).toEqual({ stopped: true, found: { pids: [], groups: [] }, left: { pids: [], groups: [] } });
    expect(none).toEqual([]);
  });

  // The wiring in scripts/smoke-processes.mjs, read from its source (the win32 runs stay the VM's).
  it('smoke-processes.mjs --crash-no-watchdog: the final stop runs in the finally before any folder goes, the folders stay when it fails, and a thrown check exits 4', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../scripts/smoke-processes.mjs', import.meta.url)),
      'utf8',
    );
    const finallyAt = source.indexOf('  } finally {\n    await stub?.close();');
    const stopAt = source.indexOf('await stopPlantedProcesses(', finallyAt);
    const freeAt = source.indexOf('    if (foldersFree) {', finallyAt);
    const elseAt = source.indexOf('    } else {', freeAt);
    expect(finallyAt).toBeGreaterThan(0);
    expect(stopAt).toBeGreaterThan(finallyAt);
    expect(source.slice(finallyAt, stopAt)).toContain('    if (crashNoWatchdog) {');
    expect(freeAt).toBeGreaterThan(stopAt);
    expect(elseAt).toBeGreaterThan(freeAt);
    for (const call of [
      'removeResidue(hostTemp, negativeResidue.names)',
      'removeHostTemp(hostTemp)',
      'removeRunRoot();',
    ]) {
      const at = source.indexOf(call, freeAt);
      expect(at, call).toBeGreaterThan(freeAt);
      expect(at, call).toBeLessThan(elseAt);
    }
    // The stop uses the ownership look of the verdict (ownedNow) and the kill of check().
    expect(source).toMatch(/owned: \(\) => \{\n\s*const now = ownedNow\(recorded\);/);
    expect(source).toContain('kill: killLeftovers,');
    // A thrown check exits 4, never 1 (the code of the expected result).
    expect(source).toContain(
      '  if (byLeader || crashNoWatchdog) {\n    // A crash must not exit 1, the code of the expected result: it exits 4.\n    try {\n      await runVsCode();',
    );
    // The fault seam: right after the host's crash (runTests returned), before the results are
    // read; and right before killLeftovers.
    const crashAt = source.indexOf('    runError = err;\n  }\n');
    const afterCrashAt = source.indexOf("  if (fault === 'after-crash')");
    const readAt = source.indexOf('  const inside = existsSync(resultsPath)');
    expect(crashAt).toBeGreaterThan(0);
    expect(afterCrashAt).toBeGreaterThan(crashAt);
    expect(readAt).toBeGreaterThan(afterCrashAt);
    expect(source).toContain(
      "  if (fault === 'before-kill') throw new Error('fault injection: before-kill');\n  killLeftovers(leftovers);",
    );
  });
});

// Step 8 (A23 harness fix, 2026-11-17): on win32 the real CLIs carry no marker (I6), so the smoke
// step's live checks (the warm spares, Codex's exec processes) must come from the recorded leaders.
// Looked up by name, so the cases fail where the helpers do not exist (the red ref).
describe('smoke live CLIs on win32 by recorded leader (A23, step 8)', () => {
  type Row = { pid: number; ppid: number; start: number | null; command?: string | null };
  type Leader = { pid: number; lo: number; hi: number; exitedAt?: number };
  type Live = (rows: Row[], leaders: Leader[], match?: (command: string) => boolean) => number[];
  type Ownership = (run: {
    platform: NodeJS.Platform;
    realCli: boolean;
    unmarked: boolean;
  }) => 'leader' | 'marker';
  const lib = leftoversLib as unknown as Record<string, unknown>;
  const live = (): Live => {
    expect(typeof lib.liveLeaders, 'leftovers exports liveLeaders').toBe('function');
    return lib.liveLeaders as Live;
  };
  const ownership = (): Ownership => {
    expect(typeof lib.smokeOwnership, 'leftovers exports smokeOwnership').toBe('function');
    return lib.smokeOwnership as Ownership;
  };
  const SPARE = (command: string): boolean => /--system-prompt/.test(command);
  const EXEC = (command: string): boolean => / exec( |$)/.test(command);
  const claude = 'C:\\Users\\USER\\.local\\bin\\claude.exe';
  const spare = `"${claude}" -p --tools "" --model haiku --system-prompt "x" --output-format stream-json`;
  // The recorded leaders of A23's one --real run (s8-a23-real-1), as they stood while leader 3528
  // ran: the later exits were not known yet, and no row carries the run's marker.
  const T = 1794881340000;
  const A23 = [
    { pid: 9488, lo: 1794881335644, hi: 1794881335664, exitedAt: 1794881338533 },
    { pid: 2192, lo: 1794881335687, hi: 1794881335694, exitedAt: 1794881336347 },
    { pid: 8540, lo: 1794881336374, hi: 1794881336380 },
    { pid: 3528, lo: 1794881338542, hi: 1794881338547 },
  ];

  it("finds A23's live spares, which carry no marker, and only the leaders' own rows", () => {
    const rows: Row[] = [
      { pid: 8540, ppid: 7972, start: 1794881336378, command: spare },
      { pid: 4624, ppid: 8540, start: 1794881336395, command: 'conhost.exe 0x4' },
      { pid: 3528, ppid: 7972, start: 1794881338545, command: spare },
      { pid: 5464, ppid: 3528, start: 1794881338551, command: `${spare} exec ` },
      { pid: 7972, ppid: 1, start: T - 60_000, command: 'Code.exe --type=extensionHost' },
    ];
    expect(rows.some((row) => (row.command ?? '').includes('mpsmoke'))).toBe(false);
    expect(live()(rows, A23, SPARE)).toEqual([8540, 3528]);
    expect(live()(rows, A23)).toEqual([8540, 3528]);
  });

  it('is empty when no recorded leader runs: the warm spare check then fails', () => {
    expect(live()([{ pid: 7972, ppid: 1, start: T, command: 'Code.exe' }], A23, SPARE)).toEqual([]);
    expect(live()([], [], SPARE)).toEqual([]);
  });

  it('a leader with an exit time, a reused pid, or a row with no start time is not live', () => {
    const leaders = [
      { pid: 10, lo: T, hi: T + 5, exitedAt: T + 900 },
      { pid: 11, lo: T, hi: T + 5 },
      { pid: 12, lo: T, hi: T + 5 },
      { pid: 13, lo: T, hi: T + 5 },
    ];
    const rows: Row[] = [
      { pid: 10, ppid: 1, start: T + 2, command: spare },
      { pid: 11, ppid: 1, start: T + 5000, command: spare },
      { pid: 12, ppid: 1, start: null, command: spare },
      { pid: 13, ppid: 1, start: T - 251, command: spare },
    ];
    expect(live()(rows, leaders, SPARE)).toEqual([]);
    // Inside the slack of 250 ms on each side of the window it is live.
    const edge: Row[] = [{ pid: 13, ppid: 1, start: T - 250, command: spare }];
    expect(live()(edge, leaders, SPARE)).toEqual([13]);
  });

  it("matches the command line: a probe is no spare, and only Codex's exec counts", () => {
    const leaders = [
      { pid: 20, lo: T, hi: T + 5 },
      { pid: 21, lo: T, hi: T + 5 },
      { pid: 22, lo: T, hi: T + 5 },
      { pid: 23, lo: T, hi: T + 5 },
    ];
    const codex = 'C:\\npm\\codex.exe';
    const rows: Row[] = [
      {
        pid: 20,
        ppid: 1,
        start: T,
        command: `"${claude}" -p --tools "" --output-format stream-json`,
      },
      { pid: 21, ppid: 1, start: T, command: `"${codex}" exec --json --ephemeral -o out.txt -` },
      { pid: 22, ppid: 1, start: T, command: `"${codex}" debug models` },
      { pid: 23, ppid: 1, start: T, command: null },
    ];
    expect(live()(rows, leaders, SPARE)).toEqual([]);
    expect(live()(rows, leaders, EXEC)).toEqual([21]);
  });

  it('counts by leader on win32 in the --real modes and --unmarked, by marker everywhere else', () => {
    const own = ownership();
    expect(own({ platform: 'win32', realCli: true, unmarked: false })).toBe('leader');
    expect(own({ platform: 'win32', realCli: false, unmarked: true })).toBe('leader');
    expect(own({ platform: 'win32', realCli: false, unmarked: false })).toBe('marker');
    expect(own({ platform: 'darwin', realCli: true, unmarked: false })).toBe('marker');
    expect(own({ platform: 'linux', realCli: true, unmarked: false })).toBe('marker');
  });

  it('the smoke step counts by leader only when the script says so; the marker path stays', () => {
    const step = readFileSync(fileURLToPath(new URL('../smoke/index.ts', import.meta.url)), 'utf8');
    const script = readFileSync(
      fileURLToPath(new URL('../../scripts/smoke-processes.mjs', import.meta.url)),
      'utf8',
    );
    expect(step).toContain("process.env.MAGIPILOT_SMOKE_OWNERSHIP === 'leader'");
    // POSIX and the plain fake runs: the marker look, unchanged.
    expect(step).toContain(': alive(marker);');
    expect(step).toContain(': alive(marker).filter((pid) => / exec( |$)/.test(commandOf(pid)));');
    // Step 8 round 2: the snapshot's rows are kept (lastRows) for the marker look at shutdown.
    expect(step).toContain('lastRows = snapshot();');
    expect(step).toMatch(/liveLeaders\(lastRows, open, /);
    // The script's one decision (smokeOwnership), passed to the step and used by its verdict.
    expect(script).toContain(
      'const ownership = smokeOwnership({ platform: process.platform, realCli, unmarked });',
    );
    expect(script).toContain('MAGIPILOT_SMOKE_OWNERSHIP: ownership,');
  });
});

// Step 8, round 2 (Codex A23-SHUTDOWN-OBSERVATION-1, 2026-11-17): the final look at the Codex request
// left for shutdown. A process snapshot blocks the extension host (no exit event is delivered while
// it runs), so the look comes after every slow diagnostic and is itself fast: the leader the
// snapshot identified (pid and window start) has no exit recorded and its pid still runs. Looked up
// by name, so the cases fail where the helpers do not exist (the red ref).
describe('the final shutdown look (A23-SHUTDOWN-OBSERVATION-1, step 8 round 2)', () => {
  type Leader = { pid: number; lo: number; hi: number; exitedAt?: number };
  type StillRunning = (
    leaders: Leader[],
    request: { pid: number; lo: number } | undefined,
    isAlive: (pid: number) => boolean,
  ) => boolean;
  type Row = {
    pid: number;
    ppid: number;
    start: number | null;
    command?: string | null;
    exe?: string | null;
  };
  type MarkedIn = (rows: Row[], pattern: string, self?: number) => number[];
  const lib = leftoversLib as unknown as Record<string, unknown>;
  const procsLib = procs as unknown as Record<string, unknown>;
  const stillRunning = (): StillRunning => {
    expect(typeof lib.requestStillRunning, 'leftovers exports requestStillRunning').toBe(
      'function',
    );
    return lib.requestStillRunning as StillRunning;
  };
  const markedIn = (): MarkedIn => {
    expect(typeof procsLib.markedIn, 'procs exports markedIn').toBe('function');
    return procsLib.markedIn as MarkedIn;
  };
  const T = 1794890000000;
  const request = { pid: 9596, lo: T };

  it('is running while its leader has no exit recorded and its pid still runs', () => {
    const leaders = [{ pid: 9596, lo: T, hi: T + 7 }];
    expect(stillRunning()(leaders, request, () => true)).toBe(true);
  });

  it('is not running once its exit is recorded, even if the pid answers (handed on)', () => {
    const leaders = [{ pid: 9596, lo: T, hi: T + 7, exitedAt: T + 4000 }];
    expect(stillRunning()(leaders, request, () => true)).toBe(false);
  });

  it('is not running when the pid has exited but the exit event has not been delivered yet', () => {
    // The snapshot's blocking case: kill(pid, 0) already fails, exitedAt is still unset.
    const leaders = [{ pid: 9596, lo: T, hi: T + 7 }];
    expect(stillRunning()(leaders, request, () => false)).toBe(false);
  });

  it('a later leader with the same pid (another window) is not the request', () => {
    const leaders = [
      { pid: 9596, lo: T, hi: T + 7, exitedAt: T + 900 },
      { pid: 9596, lo: T + 5000, hi: T + 5007 },
    ];
    expect(stillRunning()(leaders, request, () => true)).toBe(false);
    expect(stillRunning()(leaders, { pid: 9596, lo: T + 5000 }, () => true)).toBe(true);
  });

  it('no request identified: not running, and the pid is never asked about', () => {
    let asked = false;
    const isAlive = (): boolean => {
      asked = true;
      return true;
    };
    expect(stillRunning()([{ pid: 9596, lo: T, hi: T + 7 }], undefined, isAlive)).toBe(false);
    expect(asked).toBe(false);
  });

  it("markedIn: matching's win32 rule on rows already taken (command or exe; not this process)", () => {
    const rows: Row[] = [
      { pid: 1, ppid: 0, start: T, command: 'node C:\\t\\mpsmoke12ab\\claude.exe -p' },
      { pid: 2, ppid: 0, start: T, command: null, exe: 'C:\\t\\mpsmoke12ab\\claude.exe' },
      { pid: 3, ppid: 0, start: T, command: 'C:\\t\\unmarked\\codex.exe exec --json' },
      { pid: 4, ppid: 0, start: T, command: 'Code.exe --marker mpsmoke12ab' },
    ];
    expect(markedIn()(rows, 'mpsmoke12ab', 4)).toEqual([1, 2]);
    expect(markedIn()(rows, 'mpsmoke12ab', 99)).toEqual([1, 2, 4]);
  });

  it('the smoke step looks last, fast and without a snapshot, right before it writes the results', () => {
    const step = readFileSync(fileURLToPath(new URL('../smoke/index.ts', import.meta.url)), 'utf8');
    const start = step.indexOf('// The final look (A23-SHUTDOWN-OBSERVATION-1)');
    expect(start, 'the step marks its final look').toBeGreaterThan(-1);
    const end = step.indexOf('writeFileSync(resultsPath', start);
    expect(end).toBeGreaterThan(start);
    const look = step.slice(start, end);
    expect(look).toContain('requestStillRunning(api.startedLeaders(), shutdownRequest, pidAlive)');
    for (const slow of [
      'snapshot(',
      'alive(marker)',
      'liveLeadersMatching(',
      'matching(',
      'await ',
    ]) {
      expect(look, `no ${slow} in the final look`).not.toContain(slow);
    }
    // Every slow diagnostic comes before it; the fixture's release too.
    const before = step.slice(0, start);
    expect(before).toContain('const aliveAtShutdown =');
    expect(before).toContain('endDuringObservation(shutdownPid)');
  });
});
