// npm run smoke:processes (P10, docs/plans/phase-1.md) — AGENTS rule 8: no CLI process may
// survive VS Code. Launches VS Code stable (isolated profile) with the CLI paths set to programs in
// a folder whose name is a unique marker (the fake CLI, or wrappers around the real CLIs), runs
// test/smoke/index.ts, lets VS Code close with a request in flight, then looks for any process this
// run owns (docs/plans/phase-5-linux.md D7): one whose command line carries the marker, or a live
// member of a process group the extension started. Nothing else is reported or killed.
// --leak-control (docs/plans/phase-5-windows.md I6) starts no VS Code: it plants one marked
// process itself and runs the same leftover check, which must report that pid and exit 1.
// Windows (I6, step 5): no process groups, so ownership is the marker in the executable path or
// command line, or descent from a leader the extension recorded (pid plus start-time window); the
// fake is claude.exe and owns a detached grandchild (T3) in every run; the leftover check polls
// every 500 ms for up to 20 s (the watchdog's 15 s timer, D7). --crash-no-watchdog (win32 proof of
// the crash run) stops the watchdog inside VS Code before the host dies: the run must FAIL naming
// the grandchild. --leak-control --by-leader (win32) runs VS Code with a grandchild that carries
// no marker and holds no pipe, and stops the watchdog first (else its sweep removes the exited
// leaders' grandchildren): only the leader walk can find them, and the check must exit 1. Whatever
// the verdict, it then kills every such grandchild still running (exit 3 if one cannot be stopped).
// (Round 19, A21) In --leak-control --by-leader and --crash-no-watchdog the one `smoke temp residue:`
// line has fixed counts (negativeControlResidue): a FAIL line and exit 5 otherwise. (Codex round
// 20, WIN-RESIDUE-1) There the extension host gets a temp folder of the run's own (TEMP and TMP, or
// TMPDIR; negativeControlTemp), so the counts are read from it and are the verdict only. After the
// planted processes stop, its folders are removed by literal path whatever the counts and it is
// listed to verify it (removeResidue), then it is removed (removeHostTemp), silently; a FAIL line
// and exit 5 when one is still there. A run-prefixed folder new in the shared TEMP is never
// removed: a FAIL line names it and the run exits 5.
// (Codex round 21, WIN-CRASH-CLEANUP-1) --crash-no-watchdog's runVsCode finally stops the planted
// processes again by a fresh ownership look (stopPlanted: the marker, the recorded groups and
// leaders), also when check() threw before its kill, and waits until they are gone; only then do
// the run's folders go. A planted process that cannot be stopped, or a look that throws, gives one
// fixed line, keeps every folder of the run and exits 3; a check that threw exits 4 (as
// --by-leader), and MAGIPILOT_SMOKE_FAULT (after-crash, before-kill) injects that throw. (Plan (f),
// round 21) Every folder the smoke removes (its own root, the host's temp folder, the residue) is
// handed over with the identity recorded when it was made and is removed only while its canonical
// path is that one (smokeVerdict.mjs folderGuard); a folder that is kept or still there gives a
// FAIL line, and the run exits 5.
// --no-cli (T14, A26): the --ollama run against a stub on 127.0.0.1:11434 inside this script, with
// Path (and on Windows the profile variables) pointing at folders with no CLI: default settings,
// no CLI may start (startedLeaders() and startedGroups() empty), at most 2 warnings, the stub's
// log holds the one generate call and no .env text (scripts/lib/noCli.mjs).
// --d4a (win32, docs/plans/phase-5-windows.md D4a, step 7b): the smoke step calls the test API's
// forceSyncTreeKill() first, so the run's tree kills take the synchronous path, and cancels one
// inline request so the run has one such kill. Every VS Code run prints the line
// `smoke tree kill: mode=<sync or async> uv=<value> sync=<n> async=<m>` from the results; on
// win32 a run that checks its verdict (not --by-leader) fails unless, with --d4a, the mode is sync,
// sync is at least 1 and async is 0, and, without it, the mode is async and sync is 0. Off win32
// --d4a exits 1 with one fixed line and starts nothing.
// (Codex round 22, WIN-A21-ATTRIBUTION-1) --leak-control --by-leader also writes, meta only, the
// file .bench/smoke-processes-by-leader[-d4a]-attribution.json: each recorded leader's call, folder
// and grandchild, and each left folder's leader (writeAttribution). It prints nothing. A call it
// cannot name is `other`, and a failure is written as its code or name only (round 22, V22-5).
// (Round 22, EFF-3) From that attribution, --by-leader's residue is `left=5 accepted=0`
// (4 `magipilot-claude-*`, 1 `magipilot-probe-*`): the folders of exited leaders whose planted
// grandchild still runs. It was 7 before.
// --unmarked (win32, step 8, the A23 harness fix): the fake CLI in a folder without the marker, so
// nothing the run starts carries it, as in the --real modes on win32 (I6): the in-VS Code checks
// and the leftover check must find the CLIs by recorded leader. --codex with it: the fake is the
// inline Codex CLI (a cold process per request, D8), watched as --real-codex is. Both start no
// real CLI (the CLI-free environment, as every fake run); refused off win32 and with any mode
// that is not a plain fake run.
// --finite=during|outlive (with --unmarked --codex only; step 8, A23-SHUTDOWN-OBSERVATION-1): the
// request left for shutdown is the fake's `finite` mode, a request that ends by itself when a
// release file appears (bounded at 60 s). during: the step releases it during its final shutdown
// observation and waits until it has exited, so a step that still reports it alive at the end
// passes falsely; the fake's log (`selfExit`) shows it. outlive: never released, so it must still
// run when VS Code closes and be stopped there, never end by itself.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadAndUnzipVSCode, runTests } from '@vscode/test-electron';
import { fakeCliCommand } from './lib/fakeCli.mjs';
import {
  attributionRecord,
  byLeaderAttribution,
  classifyLeftovers,
  isClean,
  killOwned,
  leaderOwned,
  loggedGrandchildren,
  ownSleepers,
  smokeOwnership,
  stopPlanted,
} from './lib/leftovers.mjs';
import {
  alive as pidAlive,
  groupAlive,
  groupOf,
  killTree,
  matching,
  snapshot,
} from './lib/procs.mjs';
import {
  cliFilesIn,
  noCliEnvironment,
  OLLAMA_STUB_PORT,
  prepareCliFreeEnvironment,
  prepareNoCliFolders,
  startOllamaStub,
  stubSummary,
} from './lib/noCli.mjs';
import {
  folderIdentity,
  inlineFailures,
  lmFailures,
  negativeControlFolders,
  negativeControlTemp,
  noCliFailures,
  removeHostTemp,
  removeOwnFolder,
  removeResidue,
  tempResidue,
  treeKillFailures,
} from './lib/smokeVerdict.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// --crash: the extension host SIGKILLs itself instead of shutting down (watchdog path, D13).
// --real (P11, real quota: ~5 Claude calls): the real `claude` through a wrapper in the marker
// folder; run manually after `node esbuild.mjs --tests`.
const real = process.argv.includes('--real');
// --real-codex (phase-5-linux D8, ~5 Codex calls): the same inline flow with the real Codex.
const realCodex = process.argv.includes('--real-codex');
// --lm (phase-5-linux D3, 2 model calls): one chat request each to a Claude and a Codex model
// through vscode.lm, with the models that discovery finds.
const lm = process.argv.includes('--lm');
// --ollama (Loop C, C-AC4): default settings (inline.backend = ollama) against the real local
// Ollama; checks one completion and that an excluded .env sends nothing. No CLI is involved.
// --no-cli (phase-5-windows T14): --ollama against this script's stub, on a machine state with no
// CLI on Path or in the profile folders; it implies --ollama.
const noCli = process.argv.includes('--no-cli');
const ollama = process.argv.includes('--ollama') || noCli;
// --leak-control (phase-5-windows I6): the negative control of the leftover check, no VS Code.
const leakControl = process.argv.includes('--leak-control');
// --by-leader (with --leak-control, win32): the grandchild carries no marker (I6).
const byLeader = process.argv.includes('--by-leader');
// --crash-no-watchdog (win32 proof): --crash with the watchdog stopped first; must FAIL (I6).
const crashNoWatchdog = process.argv.includes('--crash-no-watchdog');
const crash = process.argv.includes('--crash') || crashNoWatchdog;
// A21 (round 19): the residue of a negative-control run (--by-leader, --crash-no-watchdog), set by
// check() and removed by literal path in runVsCode's finally after the planted processes stop.
let negativeResidue;
// A21 (Codex round 20): the temp folder of a negative-control run's extension host, the run's
// own (negativeControlTemp), removed in runVsCode's finally.
let hostTemp;
// --d4a (win32, D4a): the synchronous tree kill, forced through the test API.
const d4a = process.argv.includes('--d4a');
// --unmarked and --codex (win32, step 8): the fake outside the marker folder; with --codex, as the
// inline Codex CLI.
const unmarked = process.argv.includes('--unmarked');
const codexFlag = process.argv.includes('--codex');
const fakeCodex = unmarked && codexFlag;
// --finite=during|outlive (step 8, A23-SHUTDOWN-OBSERVATION-1): the finite-lived shutdown request.
const finiteArg = process.argv.find((arg) => arg.startsWith('--finite'));
const finite = finiteArg?.slice('--finite='.length);
// WIN-CRASH-CLEANUP-1 (Codex round 21, D40): fault injection, with --crash-no-watchdog only.
// MAGIPILOT_SMOKE_FAULT=after-crash makes check() throw as soon as VS Code has exited (the host
// killed itself), before the results are read; before-kill, right before killLeftovers. Any other
// use is refused (main).
const FAULTS = ['after-crash', 'before-kill'];
const faultRequest = process.env.MAGIPILOT_SMOKE_FAULT;
const fault = crashNoWatchdog ? faultRequest : undefined;
const win = process.platform === 'win32';
const realCli = real || realCodex || lm;
// Step 8 (A23): how the in-VS Code step finds this run's live CLIs; `leader` on win32 in the
// --real modes and --unmarked, where nothing carries the marker (I6).
const ownership = smokeOwnership({ platform: process.platform, realCli, unmarked });
// Every mode that uses no real CLI starts VS Code with no CLI reachable (phase-5-windows step 7):
// Path without the folders that hold one and, on Windows, empty profile folders. --no-cli has its
// own, stricter environment; the --real modes keep the machine's.
const cliFree = !realCli && !noCli;
const marker = `mpsmoke${randomBytes(6).toString('hex')}`;
const tempRoot = mkdtempSync(join(tmpdir(), 'magipilot-smoke-'));
// Plan (f) (round 21): the root's identity, recorded now; removeRunRoot removes it only while its
// canonical path is this one.
const runRoot = folderIdentity(tempRoot, tmpdir());
// Set when the root could not be removed or was kept; main then exits 5.
let runRootKept = false;
const binDir = join(tempRoot, marker);
// On win32 the fake is the single executable of T2, named claude.exe (docs/plans/phase-5-windows.md).
const fakeClaude = join(binDir, win ? 'claude.exe' : 'claude');
// --by-leader: the grandchild's executable, a hard link of the fake outside the marker folder.
const unmarkedSleeper = join(tempRoot, 'sleeper.exe');
// --unmarked: the fake's folder and executable, outside the marker folder (no part of the path
// holds the marker).
const unmarkedDir = join(tempRoot, 'unmarked');
const unmarkedCli = join(unmarkedDir, fakeCodex ? 'codex.exe' : 'claude.exe');
const workspace = join(tempRoot, 'workspace');
const userDataDir = join(tempRoot, 'user-data');
const extensionsDir = join(tempRoot, 'extensions');
const fakeLog = join(tempRoot, 'fake-cli.jsonl');
const modeFile = join(tempRoot, 'fake-mode');
// --finite: the file whose existence ends the fake's finite request (FAKE_CLI_RELEASE_FILE).
const releaseFile = join(tempRoot, 'fake-release');
const resultsPath = join(tempRoot, 'smoke-results.json');
// --no-cli: the Path folder and the profile folder, both empty (T14).
const noCliBin = join(tempRoot, 'no-cli-bin');
const noCliHome = join(tempRoot, 'no-cli-home');
// The folders of the CLI-free environment (cliFree).
const cliFreeRoot = join(tempRoot, 'cli-free');
// The text of the workspace's .env (prepare()); the stub records whether a request body held it.
const ENV_TEXT = 'not-a-real-secret';
const suffix = [
  crashNoWatchdog ? 'crash-no-watchdog' : crash && 'crash',
  byLeader && 'by-leader',
  real && 'real',
  realCodex && 'real-codex',
  lm && 'lm',
  ollama && 'ollama',
  noCli && 'no-cli',
  d4a && 'd4a',
  unmarked && 'unmarked',
  fakeCodex && 'codex',
  finite && `finite-${finite}`,
].filter(Boolean);
const benchResults = join(
  root,
  '.bench',
  `smoke-processes${suffix.map((part) => `-${part}`).join('')}.json`,
);
// WIN-A21-ATTRIBUTION-1 (Codex round 22): --by-leader's attribution file (writeAttribution).
const attributionResults = benchResults.replace(/\.json$/, '-attribution.json');

/** Processes whose command line carries this run's marker (scripts/lib/procs.mjs, I5). */
const alive = () => matching(marker);

/**
 * One look at what this run owns. POSIX: marked processes, recorded groups and marked group
 * leaders. win32: one snapshot; marked processes (executable path or command line) and the pids
 * the recorded leaders own (leftovers.mjs); the descendants of a dead leader recorded with no exit
 * time are reported as `unbounded` and never killed.
 */
function ownedNow({ recordedGroups, recordedLeaders }) {
  if (!win) {
    return classifyLeftovers({ markerPids: alive(), recordedGroups, groupAlive, pgidOf: groupOf });
  }
  const rows = snapshot();
  const markerPids = rows
    .filter((row) => row.pid !== process.pid)
    .filter((row) => (row.command ?? '').includes(marker) || (row.exe ?? '').includes(marker))
    .map((row) => row.pid);
  const { owned, unbounded } = leaderOwned(rows, recordedLeaders);
  const leftovers = classifyLeftovers({
    markerPids,
    leaderPids: owned.filter((pid) => pid !== process.pid),
    recordedGroups: [],
    groupAlive: () => false,
  });
  return {
    ...leftovers,
    unbounded: unbounded.filter((pid) => pid !== process.pid && !leftovers.pids.includes(pid)),
  };
}

/** A hard link of `source`, or a copy when the temp folder is on another volume (I6). */
function linkOrCopy(source, target) {
  try {
    linkSync(source, target);
  } catch {
    copyFileSync(source, target);
  }
}

function which(name) {
  try {
    return execFileSync('which', [name], { encoding: 'utf8' }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * A `/bin/sh` wrapper in the marker folder that runs `target` as its child, without `exec`, so
 * every CLI process Magipilot starts has a marker-bearing parent in its group (D7).
 */
function writeWrapper(name, target) {
  const path = join(binDir, name);
  const quoted = `'${target.replaceAll("'", "'\\''")}'`;
  writeFileSync(
    path,
    `#!/bin/sh\n# Magipilot smoke wrapper (docs/plans/phase-5-linux.md D7).\n${quoted} "$@"\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Processes that look like the CLIs' own command lines but are not this run's (A7): the old
 * command-line snapshot would have killed such a process when it started during a run. They carry
 * no marker and are in no recorded group, so they must still be alive afterwards.
 */
function startDecoys() {
  return [
    ['claude', '-p', '--tools', ''],
    ['codex', 'exec', '--json', '-'],
  ].map((args) => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)', '--', ...args], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return child.pid;
  });
}

function cliSettings() {
  // --ollama keeps every magipilot setting at its default (inline.backend = ollama).
  if (ollama) return {};
  if (!realCli && unmarked) {
    // --unmarked (win32 only, run() refuses it elsewhere): the fake outside the marker folder.
    mkdirSync(unmarkedDir, { recursive: true });
    linkOrCopy(fakeCliCommand(root), unmarkedCli);
    return fakeCodex
      ? { 'magipilot.inline.backend': 'codex-cli', 'magipilot.codex.path': unmarkedCli }
      : {
          'magipilot.inline.backend': 'claude-cli',
          'magipilot.claude.path': unmarkedCli,
          'magipilot.claude.warmPoolSize': 2,
        };
  }
  if (!realCli) {
    if (win) {
      // A hard link of the built exe (77 MB); a copy when the temp folder is on another volume.
      linkOrCopy(fakeCliCommand(root), fakeClaude);
      if (byLeader) linkOrCopy(fakeCliCommand(root), unmarkedSleeper);
    } else {
      copyFileSync(fakeCliCommand(root), fakeClaude);
      chmodSync(fakeClaude, 0o755);
    }
    return {
      'magipilot.inline.backend': 'claude-cli',
      'magipilot.claude.path': fakeClaude,
      'magipilot.claude.warmPoolSize': 2,
    };
  }
  if (win) {
    // win32 (I6): the paths stay at their defaults (the resolver finds the CLIs, R1) and
    // ownership is by recorded leader, since no wrapper can carry the marker without a shell.
    return {
      ...(lm ? { 'magipilot.inline.enabled': false } : {}),
      'magipilot.inline.backend': realCodex ? 'codex-cli' : 'claude-cli',
      'magipilot.claude.warmPoolSize': 1,
    };
  }
  const claude = which('claude');
  const codex = which('codex');
  if ((real || lm) && !claude) throw new Error('`claude` is not on PATH');
  if ((realCodex || lm) && !codex) throw new Error('`codex` is not on PATH');
  return {
    // --lm sends chat requests only; inline completions stay off so nothing else is spent.
    ...(lm ? { 'magipilot.inline.enabled': false } : {}),
    'magipilot.inline.backend': realCodex ? 'codex-cli' : 'claude-cli',
    // Both CLIs go through wrappers whenever they are installed, so discovery and probes are
    // owned too.
    ...(claude
      ? {
          'magipilot.claude.path': writeWrapper('claude', claude),
          'magipilot.claude.warmPoolSize': 1,
        }
      : {}),
    ...(codex ? { 'magipilot.codex.path': writeWrapper('codex', codex) } : {}),
  };
}

function prepare() {
  mkdirSync(binDir, { recursive: true });
  writeFileSync(modeFile, 'ok');
  mkdirSync(join(workspace, 'src'), { recursive: true });
  writeFileSync(
    join(workspace, 'src', 'a.ts'),
    "import { mul } from './b';\n\nexport function add(a: number, b: number): number {\n  return \n}\n",
  );
  writeFileSync(join(workspace, '.env'), `API_KEY=${ENV_TEXT}\n`);
  mkdirSync(join(userDataDir, 'User'), { recursive: true });
  mkdirSync(extensionsDir, { recursive: true });
  writeFileSync(
    join(userDataDir, 'User', 'settings.json'),
    `${JSON.stringify(
      {
        'workbench.startupEditor': 'none',
        'security.workspace.trust.enabled': false,
        'telemetry.telemetryLevel': 'off',
        'update.mode': 'none',
        'extensions.autoUpdate': false,
        ...cliSettings(),
      },
      null,
      2,
    )}\n`,
  );
}

/**
 * Plan (f) (round 21): removes the smoke's own temp root through the canonical-path guard
 * (removeOwnFolder). A root that is kept or still there gives a FAIL line with its name (never a
 * path); main then exits 5. Nothing throws.
 */
function removeRunRoot() {
  const result = removeOwnFolder(runRoot, 'magipilot-smoke-');
  if (result.removed) return;
  console.log(
    result.kept === undefined
      ? `FAIL smoke run folder not removed: ${basename(tempRoot)}`
      : `FAIL smoke run folder kept: ${basename(tempRoot)} (${result.kept})`,
  );
  runRootKept = true;
}

/** Ends the decoys' groups (on Windows their trees); they are this script's own processes. */
function stopDecoys(decoys) {
  for (const pid of decoys) {
    try {
      if (process.platform === 'win32') killTree(pid);
      else process.kill(-pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/** Kills the owned leftovers: SIGKILL by pid and group on POSIX, a tree kill per pid on Windows. */
function killLeftovers(leftovers) {
  killOwned(
    leftovers,
    (pid, signal) => process.kill(pid, signal),
    process.platform === 'win32' ? killTree : undefined,
  );
}

/**
 * --leak-control --by-leader, in runVsCode's finally (after the verdict, or after a check that
 * threw): kills every grandchild this run's fake logged that still runs this run's unmarked
 * sleeper, found by the check or missed (the walk kills none of them, and the watchdog is
 * stopped), then waits until they are gone, so none outlives this script or holds the temp folder
 * that runVsCode removes next (rule 8; verifier findings at fe0b440 and bb056af). Exit 3 when one
 * cannot be stopped, as --leak-control does for its planted process; a check that threw still
 * exits 4 (main). Returns false when one may still run, and the run's folders are then kept
 * (WIN-CRASH-CLEANUP-1, round 21).
 * @param {number[]} logged
 * @returns {Promise<boolean>}
 */
async function stopOwnSleepers(logged) {
  try {
    const pids = ownSleepers(snapshot(), logged, unmarkedSleeper);
    for (const pid of pids) {
      try {
        killTree(pid);
      } catch {
        /* already gone */
      }
    }
    const until = Date.now() + 5000;
    while (pids.some((pid) => pidAlive(pid)) && Date.now() < until) await sleep(100);
    const left = pids.filter((pid) => pidAlive(pid));
    if (left.length > 0) {
      console.log(
        `smoke:processes leak-control --by-leader: the unmarked grandchild ${left.join(' ')} could not be stopped`,
      );
      process.exitCode = 3;
      return false;
    }
    return true;
  } catch (err) {
    console.log(
      `smoke:processes leak-control --by-leader: the unmarked grandchildren could not be stopped (${err instanceof Error ? err.message : String(err)})`,
    );
    process.exitCode = 3;
    return false;
  }
}

/**
 * WIN-CRASH-CLEANUP-1 (Codex round 21, D40): --crash-no-watchdog, in runVsCode's finally. The
 * watchdog is stopped, so the planted processes outlive the killed host; check() kills them, but
 * a check that threw before its kill (the results file, the fake's log, a snapshot) left them
 * running. They are looked for again by the verdict's own ownership rules (ownedNow: the marker,
 * the recorded groups and leaders with their start-time windows; the results file is read
 * tolerantly), killed (killLeftovers) and waited for (stopPlanted). Returns true when none runs any
 * more; otherwise one fixed line, exit 3, and false, so the run's folders are kept. When the check
 * threw, a line names what was stopped.
 * @param {boolean} checkCompleted whether check() ran to its end (its kill included)
 * @returns {Promise<boolean>}
 */
async function stopPlantedProcesses(checkCompleted) {
  const recorded = recordedOwnership();
  const result = await stopPlanted({
    owned: () => {
      const now = ownedNow(recorded);
      return { pids: now.pids, groups: now.groups };
    },
    kill: killLeftovers,
    limitMs: win ? 20_000 : 5000,
  });
  const name = 'smoke:processes --crash-no-watchdog';
  if (result.error !== undefined) {
    console.log(
      `${name}: the planted processes could not be looked for (${result.error}); the run's folders are kept`,
    );
    process.exitCode = 3;
    return false;
  }
  if (!result.stopped) {
    const left = [...result.left.pids, ...result.left.groups.map((pgid) => `group ${pgid}`)];
    console.log(
      `${name}: the planted process(es) ${left.join(' ')} could not be stopped; the run's folders are kept`,
    );
    process.exitCode = 3;
    return false;
  }
  if (!checkCompleted && result.found.pids.length + result.found.groups.length > 0) {
    console.log(
      `${name}: the check did not finish; the planted process(es) ${result.found.pids.join(' ')} were stopped before the run's folders went`,
    );
  }
  return true;
}

/**
 * The groups and leaders the in-VS Code step recorded, read tolerantly: a results file that is
 * missing or not JSON gives none, and ownership is then the marker alone (WIN-CRASH-CLEANUP-1).
 * @returns {{ recordedGroups: number[], recordedLeaders: any[] }}
 */
function recordedOwnership() {
  try {
    const inside = JSON.parse(readFileSync(resultsPath, 'utf8'));
    return {
      recordedGroups: Array.isArray(inside?.startedGroups) ? inside.startedGroups : [],
      recordedLeaders: Array.isArray(inside?.startedLeaders) ? inside.startedLeaders : [],
    };
  } catch {
    return { recordedGroups: [], recordedLeaders: [] };
  }
}

/**
 * The leftover check after VS Code has closed (and the only check --leak-control runs): polls
 * until no owned process is left and the watchdog is gone; every 100 ms for up to 5 s on POSIX,
 * every 500 ms for up to 20 s on win32 (I6: the watchdog's 15 s timer starts up to 0.1 s after
 * the host died, so 20 s leaves one poll and a margin).
 */
async function waitForLeftovers({ recordedGroups, recordedLeaders = [], watchdogPid }) {
  const [pollMs, limitMs] = win ? [500, 20_000] : [100, 5000];
  const owned = () => ownedNow({ recordedGroups, recordedLeaders });
  const closedAt = Date.now();
  let leftovers = owned();
  while (
    (!isClean(leftovers) || (watchdogPid !== undefined && pidAlive(watchdogPid))) &&
    Date.now() - closedAt < limitMs
  ) {
    await sleep(pollMs);
    leftovers = owned();
  }
  return { leftovers, cleanupMs: Date.now() - closedAt };
}

/**
 * --leak-control: a marked process that this script starts and leaves running must be reported
 * by the leftover check. Prints one fixed line. Exit 1: the check found the planted pid (the
 * expected result); exit 2: it missed it; exit 3: the planted process could not be stopped; exit
 * 4 (in main): the check threw.
 */
async function runLeakControl() {
  try {
    mkdirSync(binDir, { recursive: true });
    const script = join(binDir, 'leak-control.js');
    writeFileSync(script, 'setTimeout(() => {}, 600000);\n');
    const planted = spawn(process.execPath, [script], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    planted.unref();
    const pid = planted.pid;
    let found = false;
    try {
      const { leftovers } = await waitForLeftovers({ recordedGroups: [], watchdogPid: undefined });
      found = leftovers.pids.includes(pid);
      killLeftovers(leftovers);
    } finally {
      try {
        if (process.platform === 'win32') killTree(pid);
        else process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    const until = Date.now() + 2000;
    while (pidAlive(pid) && Date.now() < until) await sleep(100);
    if (pidAlive(pid)) {
      console.log(`smoke:processes leak-control: the planted process ${pid} could not be stopped`);
      return 3;
    }
    console.log(
      found
        ? `smoke:processes leak-control: the leftover check found the planted process ${pid}`
        : `smoke:processes leak-control: the leftover check missed the planted process ${pid}`,
    );
    return found ? 1 : 2;
  } finally {
    removeRunRoot();
  }
}

async function main() {
  await run();
  // Plan (f): a run root that was kept or could not be removed fails the run.
  if (runRootKept) process.exitCode = 5;
}

async function run() {
  if (faultRequest !== undefined && (!crashNoWatchdog || !FAULTS.includes(faultRequest))) {
    console.log(
      `smoke:processes MAGIPILOT_SMOKE_FAULT: ${FAULTS.join(' or ')}, with --crash-no-watchdog only`,
    );
    removeRunRoot();
    process.exitCode = 4;
    return;
  }
  if (d4a && !win) {
    console.log('smoke:processes --d4a: runs on Windows only');
    removeRunRoot();
    process.exitCode = 1;
    return;
  }
  if (finiteArg !== undefined && (!fakeCodex || !['during', 'outlive'].includes(finite ?? ''))) {
    console.log('smoke:processes --finite=during|outlive: with --unmarked --codex only');
    removeRunRoot();
    process.exitCode = 1;
    return;
  }
  if (codexFlag && !unmarked) {
    console.log('smoke:processes --codex: with --unmarked only');
    removeRunRoot();
    process.exitCode = 1;
    return;
  }
  if (unmarked && (!win || realCli || ollama || leakControl || byLeader || crash || d4a)) {
    console.log(
      'smoke:processes --unmarked: a plain fake run on Windows only (no --real, --real-codex, --lm, --ollama, --no-cli, --leak-control, --by-leader, --crash, --crash-no-watchdog or --d4a)',
    );
    removeRunRoot();
    process.exitCode = 1;
    return;
  }
  if (leakControl && byLeader && !win) {
    console.log('smoke:processes leak-control --by-leader: runs on Windows only');
    removeRunRoot();
    process.exitCode = 4;
    return;
  }
  if (leakControl && !byLeader) {
    // A crash must not exit 1, the code of the expected result: it exits 4.
    try {
      process.exitCode = await runLeakControl();
    } catch (err) {
      console.log(
        `smoke:processes leak-control: the check did not run (${err instanceof Error ? err.message : String(err)})`,
      );
      process.exitCode = 4;
    }
    return;
  }
  if (byLeader || crashNoWatchdog) {
    // A crash must not exit 1, the code of the expected result: it exits 4.
    try {
      await runVsCode();
    } catch (err) {
      console.log(
        `smoke:processes ${byLeader ? 'leak-control --by-leader' : '--crash-no-watchdog'}: the check did not run (${err instanceof Error ? err.message : String(err)})`,
      );
      process.exitCode = 4;
    }
    return;
  }
  await runVsCode();
}

/**
 * WIN-A21-ATTRIBUTION-1 (Codex round 22): --leak-control --by-leader's attribution
 * (leftovers.mjs byLeaderAttribution: each leader's call, folder and grandchild; each left folder's
 * leader) as JSON in `attributionResults`, with the gate. Meta only: it prints nothing, and a
 * failure is written into the file instead of thrown, so the verdict never depends on it.
 */
function writeAttribution(logged, recordedLeaders, leftovers, folders) {
  // The run's marker ties the file to its run (it is overwritten, never removed). attributionRecord
  // never throws, and a failure carries its code or name only (round 22, V22-5).
  const body = attributionRecord({ marker, gate: d4a ? 'd4a' : 'default' }, () =>
    byLeaderAttribution({
      logged,
      leaders: recordedLeaders,
      leftovers,
      folders,
      alive: pidAlive,
    }),
  );
  try {
    mkdirSync(dirname(attributionResults), { recursive: true });
    writeFileSync(attributionResults, `${JSON.stringify(body, null, 2)}\n`);
  } catch {
    /* meta only */
  }
}

/** The VS Code runs: prepare, run the in-VS Code step, then the leftover check. */
async function runVsCode() {
  rmSync(benchResults, { force: true });
  let decoys = [];
  let stub;
  let checkCompleted = false;
  try {
    if (noCli) {
      // The stub or nothing: a port already in use (a real Ollama) fails the run (T14).
      try {
        stub = await startOllamaStub({ model: defaultOllamaModel(), marker: ENV_TEXT });
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : 'error';
        console.log(
          `FAIL the Ollama stub could not listen on 127.0.0.1:${OLLAMA_STUB_PORT} (${code})`,
        );
        console.log('smoke:no-cli FAIL');
        process.exitCode = 1;
        return;
      }
    }
    const vscodeExecutablePath = await downloadAndUnzipVSCode({
      version: 'stable',
      cachePath: join(root, '.vscode-test'),
    });
    prepare();
    // Real claude/codex processes that are not ours (another window, this terminal's own session)
    // are only reported: they may end on their own. The decoys must survive (A7).
    const strangers = matching('(^|/)(claude|codex)( |$)');
    decoys = ollama ? [] : startDecoys();
    if (byLeader || crashNoWatchdog) {
      hostTemp = negativeControlTemp({
        platform: process.platform,
        env: process.env,
        temp: tmpdir(),
      });
    }
    await check(vscodeExecutablePath, strangers, decoys, stub);
    checkCompleted = true;
  } finally {
    await stub?.close();
    // Whatever failed above, nothing of this run stays behind (inspection LINUX-I002).
    stopDecoys(decoys);
    // Whether the run's folders may go: only once no planted process may still run in them.
    let foldersFree = true;
    // --by-leader: this run's unmarked sleepers are stopped whatever happened above, before the
    // folder that holds their executable is removed (rule 8; verifier findings at bb056af).
    if (byLeader) {
      foldersFree = await stopOwnSleepers(
        existsSync(fakeLog) ? loggedGrandchildren(readFileSync(fakeLog, 'utf8')) : [],
      );
    }
    // WIN-CRASH-CLEANUP-1 (round 21): the planted processes again, also after a check that threw
    // before its kill, and waited for.
    if (crashNoWatchdog) {
      foldersFree = (await stopPlantedProcesses(checkCompleted)) && foldersFree;
    }
    if (foldersFree) {
      // A21 (round 19): the negative-control runs' left folders, by literal path, now that the
      // planted processes have stopped; the folder is listed after. Plan (f): through the guard.
      if ((byLeader || crashNoWatchdog) && negativeResidue) {
        const failures = removeResidue(hostTemp, negativeResidue.names);
        for (const failure of failures) console.log(`FAIL ${failure}`);
        if (failures.length > 0) process.exitCode = 5;
      }
      // Round 20 (WIN-RESIDUE-1): then the host's own temp folder; nothing escapes it.
      if (hostTemp?.own) {
        const failures = removeHostTemp(hostTemp);
        for (const failure of failures) console.log(`FAIL ${failure}`);
        if (failures.length > 0) process.exitCode = 5;
      }
      removeRunRoot();
    } else {
      console.log(
        `smoke:processes: the run's folders are kept (${[tempRoot, hostTemp?.dir]
          .filter(Boolean)
          .map((dir) => basename(dir))
          .join(' ')})`,
      );
    }
  }
}

/** The default of `magipilot.ollama.model`, which the stub lists (T14). */
function defaultOllamaModel() {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  return pkg.contributes.configuration.properties['magipilot.ollama.model'].default;
}

/**
 * --no-cli: the environment overrides for VS Code (T14). Refuses to run when a CLI file is on the
 * new Path or anything is in the profile folders: the run would not test a machine with no CLI.
 * MAGIPILOT_SMOKE_NO_CLI_PATH is the Path value the extension host must see; the smoke step asks
 * for the chat models (which probes the CLIs) only when it does, so a Path that VS Code replaced
 * (macOS and Linux read the login shell's environment unless --force-disable-user-env is given)
 * can never start a real CLI.
 */
function noCliOverrides() {
  prepareNoCliFolders({ platform: process.platform, bin: noCliBin, home: noCliHome });
  const { env, folders } = noCliEnvironment({
    platform: process.platform,
    env: process.env,
    bin: noCliBin,
    home: noCliHome,
  });
  const found = cliFilesIn({ platform: process.platform, folders, home: noCliHome });
  if (found.length > 0) throw new Error(`--no-cli: a CLI is reachable (${found.join(', ')})`);
  const pathValue = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1];
  return { ...env, MAGIPILOT_SMOKE_NO_CLI: '1', MAGIPILOT_SMOKE_NO_CLI_PATH: pathValue ?? '' };
}

/**
 * The CLI-free environment of every mode that uses no real CLI (cliFree, step 7); throws when a
 * CLI would still be reachable, so VS Code is never started then.
 */
function cliFreeOverrides() {
  return prepareCliFreeEnvironment({
    platform: process.platform,
    env: process.env,
    root: cliFreeRoot,
    execPath: process.execPath,
  }).env;
}

async function check(vscodeExecutablePath, strangers, decoys, stub) {
  // Round 14 (D9, A22): the temp folder's names before VS Code starts, so that the folders this
  // run's CLI calls make can be told apart from any that were there before (no prefix sweep).
  const tempBefore = readdirSync(tmpdir());
  let runError;
  try {
    await runTests({
      vscodeExecutablePath,
      extensionDevelopmentPath: root,
      extensionTestsPath: join(root, 'out', 'test', 'smoke', 'index.js'),
      launchArgs: [
        workspace,
        `--user-data-dir=${userDataDir}`,
        `--extensions-dir=${extensionsDir}`,
        '--disable-workspace-trust',
        '--skip-welcome',
        '--skip-release-notes',
        // --no-cli: keep the Path given below (VS Code reads the login shell's on macOS and Linux).
        ...(noCli ? ['--force-disable-user-env'] : []),
        ...(cliFree ? ['--force-disable-user-env'] : []),
      ],
      extensionTestsEnv: {
        MAGIPILOT_TEST: '1',
        MAGIPILOT_SMOKE_MARKER: marker,
        MAGIPILOT_SMOKE_RESULTS: resultsPath,
        FAKE_CLI_LOG: fakeLog,
        FAKE_CLI_MODE_FILE: modeFile,
        ...(crash ? { MAGIPILOT_SMOKE_CRASH: '1' } : {}),
        ...(d4a ? { MAGIPILOT_SMOKE_D4A: '1' } : {}),
        // --by-leader too (step 7): with the watchdog alive, its sweep at EOF kills the exited
        // leaders' grandchildren before the leftover check looks, and nothing is left to find.
        ...(crashNoWatchdog || byLeader ? { MAGIPILOT_SMOKE_STOP_WATCHDOG: '1' } : {}),
        // win32 (I6, T3): every fake request process owns a detached grandchild that holds
        // stdout; --by-leader's grandchild carries no marker and holds no pipe.
        ...(win && !realCli && !ollama
          ? byLeader
            ? {
                FAKE_CLI_GRANDCHILD: 'detached-quiet',
                FAKE_CLI_GRANDCHILD_EXE: unmarkedSleeper,
              }
            : { FAKE_CLI_GRANDCHILD: 'detached' }
          : {}),
        ...(real ? { MAGIPILOT_SMOKE_REAL: '1' } : {}),
        ...(realCodex ? { MAGIPILOT_SMOKE_REAL_CODEX: '1' } : {}),
        ...(fakeCodex ? { MAGIPILOT_SMOKE_FAKE_CODEX: '1' } : {}),
        ...(finite ? { MAGIPILOT_SMOKE_FINITE: finite, FAKE_CLI_RELEASE_FILE: releaseFile } : {}),
        // Step 8 (A23): how the step finds the run's live CLIs (by marker, or by recorded leader).
        MAGIPILOT_SMOKE_OWNERSHIP: ownership,
        ...(lm ? { MAGIPILOT_SMOKE_LM: '1' } : {}),
        ...(ollama ? { MAGIPILOT_SMOKE_OLLAMA: '1' } : {}),
        // A21: the host's temp folder in the negative-control modes (negativeControlTemp); before
        // the CLI-free overrides, which come last and share no key with it.
        ...(hostTemp ? hostTemp.env : {}),
        ...(noCli ? noCliOverrides() : {}),
        ...(cliFree ? cliFreeOverrides() : {}),
        ...(process.env.MAGIPILOT_SMOKE_LM_CLAUDE
          ? { MAGIPILOT_SMOKE_LM_CLAUDE: process.env.MAGIPILOT_SMOKE_LM_CLAUDE }
          : {}),
        ...(process.env.MAGIPILOT_SMOKE_LM_CODEX
          ? { MAGIPILOT_SMOKE_LM_CODEX: process.env.MAGIPILOT_SMOKE_LM_CODEX }
          : {}),
      },
    });
  } catch (err) {
    runError = err;
  }
  if (fault === 'after-crash') throw new Error('fault injection: after-crash');

  // VS Code has exited. Allow the watchdog its SIGTERM → SIGKILL window (1.5 s), then look.
  const inside = existsSync(resultsPath)
    ? JSON.parse(readFileSync(resultsPath, 'utf8'))
    : undefined;
  const watchdogPid = inside?.watchdogPid ?? undefined;
  const recordedGroups = inside?.startedGroups ?? [];
  const recordedLeaders = inside?.startedLeaders ?? [];
  const { leftovers, cleanupMs } = await waitForLeftovers({
    recordedGroups,
    recordedLeaders,
    watchdogPid,
  });
  const logged = existsSync(fakeLog)
    ? readFileSync(fakeLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  const spawned = new Set(logged.map((entry) => entry.pid)).size;
  // --finite: the fake processes that ended by themselves (released, or at the cap), never by a kill.
  const selfExited = logged.filter((entry) => entry.selfExit === true).map((entry) => entry.pid);
  // T3's detached grandchildren, by the pid each fake logged.
  const grandchildren = logged
    .map((entry) => entry.grandchild)
    .filter((pid) => typeof pid === 'number');
  const watchdogAfterClose = watchdogPid !== undefined ? pidAlive(watchdogPid) : undefined;
  // A21 (round 19): a negative-control run allows its residue line with fixed counts only; what
  // may be removed in runVsCode's finally is decided here (negativeControlFolders).
  const negative =
    byLeader || crashNoWatchdog
      ? negativeControlFolders({
          mode: byLeader ? 'by-leader' : 'crash-no-watchdog',
          crashed: crash,
          temp: tmpdir(),
          tempBefore,
          hostTemp: hostTemp.dir,
        })
      : undefined;
  const residue = negative
    ? negative.residue
    : tempResidue(tempBefore, readdirSync(tmpdir()), crash);
  const residueFailures = negative ? negative.failures : [];
  if (negative) negativeResidue = negative.removal;
  const strangersGone = strangers.filter((pid) => !pidAlive(pid));
  const decoysGone = decoys.filter((pid) => !pidAlive(pid));
  const summary = {
    mode: [
      crash ? 'crash (extension host SIGKILL)' : 'normal shutdown',
      real && 'real Claude CLI',
      realCodex && 'real Codex CLI',
      unmarked &&
        (fakeCodex
          ? 'fake Codex CLI outside the marker folder'
          : 'fake CLI outside the marker folder'),
      lm && 'real chat requests through vscode.lm',
      ollama &&
        (noCli
          ? 'Ollama stub, no CLI on Path (on Windows also none in the profile folders), default settings'
          : 'real Ollama (default settings)'),
    ]
      .filter(Boolean)
      .join(', '),
    marker,
    fakeProcessesSeen: spawned,
    grandchildren,
    recordedGroups: recordedGroups.length,
    recordedLeaders: recordedLeaders.length,
    strangersBefore: strangers.length,
    strangersGone: strangersGone.length,
    decoys: decoys.length,
    decoysGone: decoysGone.length,
    inside,
    ...(stub ? { stub: stubSummary(stub.log) } : {}),
    leftoversAfterClose: leftovers,
    tempResidue: { left: residue.left.length, accepted: residue.accepted.length },
    watchdogAliveAfterClose: watchdogAfterClose,
    cleanupMsAfterClose: cleanupMs,
    runError: runError ? String(runError) : undefined,
  };
  // WIN-A21-ATTRIBUTION-1 (Codex round 22): --by-leader's attribution, meta only, before the kill
  // below (so each grandchild's state is the check's) and before the run root goes; a file next to
  // the bench results, never stdout (the row's output is fixed), and nothing it does is a verdict.
  if (byLeader) writeAttribution(logged, recordedLeaders, leftovers, residue.left);
  if (fault === 'before-kill') throw new Error('fault injection: before-kill');
  killLeftovers(leftovers); // never leave the machine dirty
  mkdirSync(dirname(benchResults), { recursive: true });
  writeFileSync(benchResults, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
  // D4a's witness (step 7b, A21, A22): the gate in force inside the extension host, and its counts.
  // The run-owned temp folders (round 14, D9): red after a normal close, accepted crash residue
  // after the killed host (§9), listed either way.
  console.log(
    `smoke temp residue: left=${residue.left.length} accepted=${residue.accepted.length}` +
      (residue.left.length > 0 ? ` (${residue.left.join(' ')})` : ''),
  );
  const treeKills = inside?.treeKills;
  if (treeKills) {
    console.log(
      `smoke tree kill: mode=${treeKills.mode} uv=${inside.uv} sync=${treeKills.sync} async=${treeKills.async}`,
    );
  }

  const failures = [];
  if (byLeader) {
    // --leak-control --by-leader: an unmarked grandchild must be found by the leader walk alone.
    // A grandchild reported below a leader with no exit time counts as found; it is not killed by
    // the walk, so it is killed here by the pid our own fake logged (it is ours twice over).
    const reported = [...leftovers.pids, ...(leftovers.unbounded ?? [])];
    const found = grandchildren.filter((pid) => reported.includes(pid));
    if (found.length > 0) {
      console.log(
        `smoke:processes leak-control --by-leader: the leftover check found the unmarked grandchild ${found.join(' ')}`,
      );
      process.exitCode = 1;
    } else {
      console.log(
        `smoke:processes leak-control --by-leader: the leftover check missed the unmarked grandchild ${grandchildren.join(' ') || '(none logged)'}`,
      );
      process.exitCode = 2;
    }
    for (const failure of residueFailures) console.log(`FAIL ${failure}`);
    if (residueFailures.length > 0) process.exitCode = 5;
    // The grandchildren are stopped in runVsCode's finally, also when this check throws.
    return;
  }
  if (!inside && !lm) failures.push('the in-VS Code smoke step produced no results');
  failures.push(...residue.failures);
  // D4a's path by gate (win32; A21, A22). The literal libuv version is read from the printed line.
  if (win && !ollama && treeKills) failures.push(...treeKillFailures(treeKills, d4a));
  // --ollama and --no-cli start no fake, so there is no grandchild to look for.
  if (win && !realCli && !lm && !ollama && grandchildren.length === 0) {
    failures.push("the fake's detached grandchild (T3) was never started");
  }
  if (win && (realCli || unmarked) && inside) {
    // --real modes (and --unmarked) on win32 own by recorded leader: every CLI call must have its
    // leader (I6).
    const calls = lm
      ? 2
      : (inside.metrics?.['claude-cli']?.requests ?? 0) +
        (inside.metrics?.['codex-cli']?.requests ?? 0);
    if (recordedLeaders.length < calls) {
      failures.push(`recorded leaders (${recordedLeaders.length}) fewer than CLI calls (${calls})`);
    }
  }
  if (ollama) {
    if (inside && !inside.completion) failures.push('no completion came back from Ollama');
    if (inside && inside.ollamaRequests !== 1) {
      failures.push(`expected exactly 1 Ollama request, saw ${inside.ollamaRequests}`);
    }
    if (inside && inside.envItems !== 0) failures.push('.env produced a suggestion');
    if (noCli) failures.push(...noCliFailures(inside, stub, leftovers));
    if (runError) failures.push(`VS Code test runner: ${runError}`);
    for (const failure of failures) console.log(`FAIL ${failure}`);
    const name = noCli ? 'smoke:no-cli' : 'smoke:ollama';
    console.log(failures.length === 0 ? `${name} PASS` : `${name} FAIL`);
    if (failures.length > 0) process.exitCode = 1;
    return;
  }
  if (lm) {
    failures.push(...lmFailures(inside, recordedGroups.length));
  } else if (inside) {
    // Step 8 (A23): on win32 the --real modes and --unmarked count by recorded leader (ownership);
    // --unmarked --codex is watched as --real-codex. The fake's own log of the requests that ended by
    // themselves cross-checks a shutdown request reported alive at the end (--finite).
    failures.push(
      ...inlineFailures(
        inside,
        { realCli, real, codex: realCodex || fakeCodex, ownership },
        selfExited,
      ),
    );
  }
  if (inside && !inside.watchdogAlive) failures.push('the watchdog was not running inside VS Code');
  if (watchdogAfterClose) failures.push('the watchdog survived VS Code');
  if (!isClean(leftovers)) {
    const unbounded = leftovers.unbounded ?? [];
    failures.push(
      `owned processes survived VS Code: ${leftovers.pids.length} marked or leader-owned (${leftovers.pids.join(' ')}), ${leftovers.groups.length} groups` +
        (unbounded.length > 0
          ? `, ${unbounded.length} below a leader with no exit time, not killed (${unbounded.join(' ')})`
          : ''),
    );
  }
  if (decoysGone.length > 0) {
    failures.push(`${decoysGone.length} decoy claude/codex process(es) did not survive the run`);
  }
  // In crash mode VS Code exits with the dead extension host's error; that is the expected path.
  if (runError && !crash) failures.push(`VS Code test runner: ${runError}`);
  if (crash && !runError)
    failures.push('crash mode: VS Code reported success, the host did not die');
  failures.push(...residueFailures);
  const name = lm ? 'smoke:lm' : 'smoke:processes';
  for (const failure of failures) console.log(`FAIL ${failure}`);
  console.log(failures.length === 0 ? `${name} PASS` : `${name} FAIL`);
  if (failures.length > 0) process.exitCode = 1;
  // A21: a wrong negative-control residue is told apart from the expected FAIL.
  if (residueFailures.length > 0) process.exitCode = 5;
}

await main();
