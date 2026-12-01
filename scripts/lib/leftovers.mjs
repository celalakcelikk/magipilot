// Process ownership for the smoke runs (docs/plans/phase-5-linux.md D7). After VS Code has closed,
// a leftover is either a process whose command line carries the run's unique marker (the wrapper
// or fake CLI folder), or a live member of a process group the extension's registry started. A
// marked process that leads its own group (every registry spawn does) owns that group too, so its
// unmarked children are found even when the group was never recorded (inspection LINUX-I006). A
// process that is none of these belongs to someone else: it is never reported, and never killed.
// Windows has no process groups (docs/plans/phase-5-windows.md I6): there a leftover is a process
// whose command line or executable path carries the marker, or a leader the extension recorded
// (pid plus start-time window) that is still alive, or a verified descendant of one. A dead
// leader's children are bounded by its exit time; a dead leader recorded with no exit time has no
// upper bound, so its descendants are reported (the check fails) but never killed: one of them may
// belong to a process that got the leader's pid later.

/** Slack on each side of a leader's start-time window (L2, M4). */
const START_SLACK_MS = 250;
/** After a leader's exit its live window ends at exitedAt plus this margin (L2, step 5 round 4). */
const EXIT_SKEW_MS = 50;

/**
 * win32: the pids a recorded leader owns in a process snapshot: the leader itself when a row holds
 * its pid with a start inside its window (which, once the exit time is known, ends at the exit plus
 * EXIT_SKEW_MS), and every verified descendant. A row that holds a dead
 * leader's pid with another start is a stranger; a child of a dead leader must have started at or
 * after `lo - slack`, at or before its exit plus the slack, and before such a stranger; a child of
 * a live process at or after it; a row with no start time is never owned. The same rules as
 * src/core/process/winTree.ts (its walk is not shared with the scripts). A dead leader with no exit
 * time and no stranger has no upper bound: its descendants go to `unbounded`, never to `owned`.
 * @param {{ pid: number, ppid: number, start: number | null }[]} rows
 * @param {{ pid: number, lo: number, hi: number, exitedAt?: number }[]} leaders
 * @returns {{ owned: number[], unbounded: number[] }}
 */
export function leaderOwned(rows, leaders) {
  const owned = new Set();
  const unbounded = new Set();
  for (const leader of leaders) {
    const ownStart = rows.find((row) => row.pid === leader.pid)?.start ?? null;
    const liveEnd =
      leader.exitedAt === undefined
        ? leader.hi + START_SLACK_MS
        : Math.min(leader.hi + START_SLACK_MS, leader.exitedAt + EXIT_SKEW_MS);
    const alive =
      ownStart !== null && ownStart >= leader.lo - START_SLACK_MS && ownStart <= liveEnd;
    if (alive) owned.add(leader.pid);
    let to = Infinity;
    if (!alive) {
      if (leader.exitedAt !== undefined) to = leader.exitedAt + START_SLACK_MS;
      if (ownStart !== null) to = Math.min(to, ownStart - 1);
    }
    const into = !alive && to === Infinity ? unbounded : owned;
    const seen = new Set([leader.pid]);
    let parents = [
      {
        pid: leader.pid,
        from: alive ? ownStart : leader.lo - START_SLACK_MS,
        to,
      },
    ];
    while (parents.length > 0) {
      const next = [];
      for (const parent of parents) {
        for (const row of rows) {
          if (row.ppid !== parent.pid || seen.has(row.pid) || row.start === null) continue;
          if (row.start < parent.from || row.start > parent.to) continue;
          seen.add(row.pid);
          into.add(row.pid);
          next.push({ pid: row.pid, from: row.start, to: Infinity });
        }
      }
      parents = next;
    }
  }
  return { owned: [...owned], unbounded: [...unbounded].filter((pid) => !owned.has(pid)) };
}

/**
 * win32 (step 8, the A23 harness fix): the recorded leaders that still run, for the smoke step's
 * live checks while VS Code runs (the warm spares, Codex's exec processes), since the real CLIs
 * carry no marker there (I6). A leader is live when no exit is recorded and a row holds its pid
 * with a start inside its window plus the slack (leaderOwned's rule). Only the leaders' own rows
 * count, never a descendant; `match` tests the row's command line (or its executable path).
 * @param {{ pid: number, start: number | null, command?: string | null, exe?: string | null }[]} rows
 * @param {{ pid: number, lo: number, hi: number, exitedAt?: number }[]} leaders
 * @param {(command: string) => boolean} [match]
 * @returns {number[]}
 */
export function liveLeaders(rows, leaders, match = () => true) {
  const live = [];
  for (const leader of leaders) {
    if (leader.exitedAt !== undefined) continue;
    const row = rows.find((entry) => entry.pid === leader.pid);
    if (!row || row.start === null) continue;
    if (row.start < leader.lo - START_SLACK_MS || row.start > leader.hi + START_SLACK_MS) continue;
    if (match(row.command ?? row.exe ?? '')) live.push(leader.pid);
  }
  return live;
}

/**
 * win32 (step 8 round 2, Codex A23-SHUTDOWN-OBSERVATION-1): the smoke step's final look at the Codex
 * request left for shutdown, fast and with no process snapshot (a snapshot blocks the extension
 * host, so an exit during it is not delivered and the look would be stale). `request` is the leader
 * a snapshot identified earlier (its pid and window start `lo`); it still runs while the registry
 * has no exit recorded for that leader and `isAlive(pid)` holds. While no exit is recorded the
 * leader's process handle stays open (src/core/process/runner.ts, the exit listener), so the pid
 * cannot have been handed on and `isAlive` (kill 0, which on Windows fails once the process has
 * exited even while a handle holds it) asks about that very process.
 * @param {{ pid: number, lo: number, hi: number, exitedAt?: number }[]} leaders
 * @param {{ pid: number, lo: number } | undefined} request
 * @param {(pid: number) => boolean} isAlive
 * @returns {boolean}
 */
export function requestStillRunning(leaders, request, isAlive) {
  if (request === undefined) return false;
  const leader = leaders.find((entry) => entry.pid === request.pid && entry.lo === request.lo);
  return leader !== undefined && leader.exitedAt === undefined && isAlive(request.pid);
}

/**
 * How the smoke step finds this run's live CLIs (step 8): by recorded leader on win32 in the
 * --real modes and --unmarked, where nothing carries the marker (I6); by marker everywhere else,
 * as before.
 * @param {{ platform: NodeJS.Platform, realCli: boolean, unmarked: boolean }} run
 * @returns {'leader' | 'marker'}
 */
export function smokeOwnership({ platform, realCli, unmarked }) {
  return platform === 'win32' && (realCli || unmarked) ? 'leader' : 'marker';
}

/**
 * @param {{
 *   markerPids: number[],
 *   leaderPids?: number[],
 *   recordedGroups: number[],
 *   groupAlive: (pgid: number) => boolean,
 *   pgidOf?: (pid: number) => number | undefined,
 * }} input
 * @returns {{ pids: number[], groups: number[] }}
 */
export function classifyLeftovers({
  markerPids,
  leaderPids = [],
  recordedGroups,
  groupAlive,
  pgidOf,
}) {
  const pids = [...new Set([...markerPids, ...leaderPids])];
  const leaders = pgidOf ? pids.filter((pid) => pgidOf(pid) === pid) : [];
  return {
    pids,
    groups: [...new Set([...recordedGroups, ...leaders])].filter((pgid) => groupAlive(pgid)),
  };
}

/** True when the leftovers name no process, no group and no report-only pid. */
export function isClean(leftovers) {
  return (
    leftovers.pids.length === 0 &&
    leftovers.groups.length === 0 &&
    (leftovers.unbounded ?? []).length === 0
  );
}

/**
 * Sends SIGKILL to the owned leftovers only: each marker pid, and each owned group as a whole.
 * With `killTree` (Windows, which has no process groups: scripts/lib/procs.mjs) each marker pid
 * is killed with its tree instead. Report-only pids (`unbounded`) are never killed.
 * @param {{ pids: number[], groups: number[], unbounded?: number[] }} leftovers
 * @param {(pid: number, signal: string) => void} kill `process.kill`, or a recorder in tests
 * @param {(pid: number) => void} [killTree]
 */
export function killOwned(leftovers, kill, killTree) {
  for (const pid of leftovers.pids) {
    try {
      if (killTree) killTree(pid);
      else kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  for (const pgid of leftovers.groups) {
    try {
      kill(-pgid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/**
 * win32, --leak-control --by-leader: the pids to kill once the verdict is printed: the grandchildren
 * this run's fake logged that still run this run's own unmarked sleeper, found or missed by the
 * check (rule 8; verifier findings at fe0b440). A logged pid that another program got later is
 * never named. Executables compare by their last two components (the run's unique temp folder and
 * the file name), case-insensitively, so an 8.3 form of the folders above does not matter.
 * @param {{ pid: number, exe?: string | null }[]} rows
 * @param {number[]} logged
 * @param {string} exe the run's sleeper executable
 * @returns {number[]}
 */
export function ownSleepers(rows, logged, exe) {
  const tail = (path) =>
    path
      .toLowerCase()
      .split(/[\\/]+/)
      .slice(-2)
      .join('\\');
  const want = tail(exe);
  return rows
    .filter((row) => logged.includes(row.pid) && row.exe && tail(row.exe) === want)
    .map((row) => row.pid);
}

/**
 * --leak-control --by-leader: the grandchild pids in the fake's log, read tolerantly. A line that
 * is not JSON (a fake killed while writing it) is skipped, so the sleepers it does name are still
 * stopped when the check itself failed (rule 8; step 7 verifier findings at bb056af).
 * @param {string} text the fake's log, one JSON object per line
 * @returns {number[]}
 */
export function loggedGrandchildren(text) {
  const pids = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry && typeof entry.grandchild === 'number') pids.push(entry.grandchild);
  }
  return pids;
}

/**
 * WIN-A21-ATTRIBUTION-1 (Codex round 22, docs/plans/phase-5-windows.md A21): --leak-control
 * --by-leader's attribution, meta only (it decides nothing). Each recorded leader with the call
 * that started it, read from the fake's log: `probe` (`--version`), `request answered`, `request
 * hung` (still running when the results were written: the request left for shutdown), `request
 * hung, exited before the results` (the cancelled request of --d4a), `spare` (a warm process that
 * got no request) or `other`; its folder (the basename of the cwd it logged) and whether that
 * folder is left; its grandchild and where the leftover check reported it (`pids`, `unbounded`
 * or `no`) and whether it was alive when this ran. Then each left folder with the leader whose cwd
 * it was (null when none logged it), and the counts. Folder names only, never a path.
 * @param {{
 *   logged: Record<string, unknown>[],
 *   leaders: { pid: number, lo: number, hi: number, exitedAt?: number }[],
 *   leftovers: { pids: number[], unbounded?: number[] },
 *   folders: readonly string[],
 *   alive: (pid: number) => boolean,
 * }} run
 */
export function byLeaderAttribution({ logged, leaders, leftovers, folders, alive }) {
  const base = (path) =>
    typeof path === 'string'
      ? path
          .split(/[\\/]+/)
          .filter(Boolean)
          .pop()
      : undefined;
  const entriesOf = (pid) => logged.filter((entry) => entry && entry.pid === pid);
  const unbounded = leftovers.unbounded ?? [];
  const callOf = (entries, exited) => {
    const args = entries.find((entry) => Array.isArray(entry.args))?.args ?? [];
    if (args[0] === '--version') return 'probe';
    // A fixed word: no argument text of the log reaches the file (round 22, V22-5).
    if (!args.includes('--input-format')) return 'other';
    if (entries.some((entry) => entry.hung === true)) {
      return exited ? 'request hung, exited before the results' : 'request hung';
    }
    if (entries.some((entry) => entry.answered === true)) return 'request answered';
    return 'spare';
  };
  const rows = [...leaders]
    .sort((a, b) => a.lo - b.lo)
    .map((leader, index) => {
      const entries = entriesOf(leader.pid);
      const folder = entries.map((entry) => base(entry.cwd)).find(Boolean) ?? null;
      const grandchild =
        entries.map((entry) => entry.grandchild).find((pid) => typeof pid === 'number') ?? null;
      const reported =
        grandchild === null
          ? null
          : leftovers.pids.includes(grandchild)
            ? 'pids'
            : unbounded.includes(grandchild)
              ? 'unbounded'
              : 'no';
      return {
        n: index + 1,
        pid: leader.pid,
        call: callOf(entries, leader.exitedAt !== undefined),
        exitedBeforeResults: leader.exitedAt !== undefined,
        folder,
        folderLeft: folder !== null && folders.includes(folder),
        grandchild,
        grandchildReported: reported,
        grandchildAlive: grandchild === null ? null : alive(grandchild),
      };
    });
  const folderRows = [...folders].sort().map((name) => {
    const owner = rows.find((row) => row.folder === name);
    return { name, leader: owner?.pid ?? null, call: owner?.call ?? null };
  });
  const tally = (values) => {
    const counts = {};
    for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
    return counts;
  };
  return {
    leaders: rows,
    folders: folderRows,
    counts: {
      leaders: rows.length,
      leadersByCall: tally(rows.map((row) => row.call)),
      foldersLeft: folderRows.length,
      foldersLeftByCall: tally(folderRows.map((row) => row.call ?? 'unattributed')),
      grandchildrenReported: tally(
        rows.filter((row) => row.grandchild !== null).map((row) => row.grandchildReported),
      ),
    },
  };
}

/**
 * The attribution file's body (round 22, V22-5 and EFF-3's A10): `head` and what `build` returns.
 * Never throws: a failure of `build` gives `head` with `error` set to the error's code, else its
 * name, else `unknown`; never its message, which can hold a path. So the run's verdict and exit
 * code never depend on the attribution.
 * @param {Record<string, unknown>} head
 * @param {() => object} build
 * @returns {Record<string, unknown>}
 */
export function attributionRecord(head, build) {
  try {
    return { ...head, ...build() };
  } catch (err) {
    const code = err && typeof err === 'object' ? err.code : undefined;
    const name = err instanceof Error ? err.name : undefined;
    return {
      ...head,
      error:
        typeof code === 'string' && code
          ? code
          : typeof name === 'string' && name
            ? name
            : 'unknown',
    };
  }
}

/**
 * WIN-CRASH-CLEANUP-1 (Codex round 21, D40; docs/plans/phase-5-windows.md A21): the final stop of
 * a negative-control run's planted processes, in runVsCode's finally, also when check() threw
 * before its own kill. `owned` is a fresh, ownership-verified look each time (the run's marker,
 * the recorded groups and leaders with their start-time windows: never a logged pid alone, so a
 * pid that another program got later is never named); what it finds is killed, looked at again
 * and killed again until the look is empty and none of the first look's pids exists any more, or
 * until `limitMs`. Only then may the run's folders go (a killed process can still hold its cwd
 * for a moment). Report-only pids (`unbounded`) are not the look's. Never throws: a look or a kill
 * that throws ends the stop with `error`, and the caller keeps the folders.
 * @param {{
 *   owned: () => { pids: number[], groups: number[] },
 *   kill: (leftovers: { pids: number[], groups: number[] }) => void,
 *   alive?: (pid: number) => boolean,
 *   sleep?: (ms: number) => Promise<void>,
 *   limitMs?: number,
 *   pollMs?: number,
 *   now?: () => number,
 * }} io
 * @returns {Promise<{ stopped: boolean, found: { pids: number[], groups: number[] },
 *   left: { pids: number[], groups: number[] }, error?: string }>}
 */
export async function stopPlanted({
  owned,
  kill,
  alive = pidExists,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  limitMs = 5000,
  pollMs = 100,
  now = Date.now,
}) {
  const look = () => {
    const { pids = [], groups = [] } = owned() ?? {};
    return { pids: [...pids], groups: [...groups] };
  };
  const empty = (leftovers) => leftovers.pids.length === 0 && leftovers.groups.length === 0;
  let found = { pids: [], groups: [] };
  let current = found;
  try {
    found = look();
    if (empty(found)) return { stopped: true, found, left: { pids: [], groups: [] } };
    kill(found);
    const until = now() + limitMs;
    current = look();
    const running = () => !empty(current) || found.pids.some((pid) => alive(pid));
    while (running() && now() < until) {
      if (!empty(current)) kill(current);
      await sleep(pollMs);
      current = look();
    }
    if (!running()) return { stopped: true, found, left: { pids: [], groups: [] } };
    return {
      stopped: false,
      found,
      left: {
        pids: [...new Set([...current.pids, ...found.pids.filter((pid) => alive(pid))])],
        groups: current.groups,
      },
    };
  } catch (err) {
    return {
      stopped: false,
      found,
      left: current,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** True while `pid` exists (EPERM: it exists and belongs to someone else). */
function pidExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM';
  }
}
