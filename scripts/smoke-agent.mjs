// npm run smoke:agent (P8, docs/plans/phase-4-tools.md AC9a, AC10; phase-6-codex-tools.md G3): REAL
// Claude CLI (haiku) and Codex CLI (gpt-6-luna) in Copilot Chat's agent mode and inline chat, with
// magipilot.chat.toolCalling on, in VS Code stable with an isolated profile. Copilot Chat runs its
// own read tool on a synthetic workspace. First it measures the agent-mode request size with the
// test-only echo model (no CLI call). Claude runs once and Codex four times; Codex passes with 3 of
// 4. Its inline chat is reported and does not gate. At most 16 CLI calls (the test cancels beyond
// them). Runs test/smoke-agent/index.ts; results in .bench/smoke-agent.json.
//
// --large-instructions: Codex only, with a synthetic AGENTS.md in the workspace, so that the prompt
// has the size at which Codex called no tool in Faz 4 (about 208 000 characters). A clean profile's
// prompt is about 72 000. A run counts only at that size. At most 9 CLI calls. Results in
// .bench/smoke-agent-large.json.
//
// It runs on Windows too (docs/plans/phase-5c-windows-tools.md §4.4): the leftover count goes
// through procs.mjs with the same patterns (pgrep -f on POSIX as before, Win32_Process on Windows).
//
// On win32 the patterns are case-insensitive and fit the CLI's .exe path (5c round 6, A17; see
// lib/agentRuns.mjs), and from the results file's readiness entry until VS Code closes the smoke
// samples the CLI processes every 5 s: a CLI that the run called but no sample matched is a FAIL.
// Only counts are logged, never a command line.
//
// --leak-control: starts no VS Code and spends no quota. It plants processes whose command lines
// the leftover check must match, runs the leftover check of a full run, and must find them. POSIX:
// one `node` process with `codex exec --json` in its arguments. win32: copies of the fake CLI's
// executable named claude.exe and codex.exe in a folder whose path holds a space, in the fake's
// sleeper mode, started with the real argv and the runner's spawn options (lib/leakPlants.mjs);
// both pids must be found, then both are stopped and their folder removed. Fixed lines; exit 1:
// the check found the planted pid(s) (the expected result); 2: it missed one; 3: a planted process
// could not be stopped, or its folder or the temporary root could not be removed; 4: the check
// threw. win32 only, `--plant-rows <file>`: also writes the planted processes' Win32_Process rows
// (pid, exe and command, the temporary root as `<tmp>`) for the recorded unit pin.
//
// --echo-only: the zero-quota readiness gate alone. The echo model must answer in agent mode; the
// tool names Copilot offered it (the probe log) go to .bench/smoke-agent-echo.json. No CLI call:
// the test stops after the gate and the provider's call budget is 0. Exit 0 on an answer, 1 with
// "Copilot Chat never answered in agent mode" otherwise.
//
// --profile-dir <dir> (5c round 6, A18; the owner's choice of 2026-11-18): the VS Code user-data
// folder for step 0b, Z18 and Z19 on the test VM, so that the owner signs GitHub in once. Refused
// unless it is an absolute drive path outside the repository, the clone and the temporary root, and
// with --leak-control or --large-instructions. Ownership (WIN5C-010, lib/smokeProfile.mjs
// prepareProfileFolder), decided before anything is written there: the folder must not lie in or
// hold a normal VS Code data location (%APPDATA%\Code*, %USERPROFILE%\.vscode*, the test build's
// folder, a smoke's temporary root), and no folder on its path may be a link. Only an --echo-only
// launch may create it, as a new folder, and it writes an owner nonce into
// magipilot-smoke-owner/owner.json there; every later launch needs the recorded first launch of
// that folder and the same nonce in the marker. A refusal writes nothing. Then User/settings.json
// is written at every start; the smoke never reads, lists, copies or deletes anything else in it.
// The extensions folder, the workspace, the results and the probe log stay fresh in the temporary
// root, and VS Code's logs go there too (--logsPath). Guarantee 8: the first launch, when it
// passes, records its tool names, the folder's path, that it created it and the owner nonce in
// .bench/smoke-agent-echo-profile-first.json; every later launch in that folder, --echo-only or
// full, must offer the same set, and a record of another folder never counts. Tools that read
// earlier runs (WIN5C-009; lib/smokeProfile.mjs PROFILE_EXCLUDED_TOOL_IDS: Copilot's memory tools
// and its session store): the session store's setting is written false at every start, every
// --profile-dir request excludes them, and the provider refuses every CLI request offered one by
// name before the CLI is asked (MAGIPILOT_TEST_FORBID_TOOLS). Inside VS Code, after the readiness
// request and before any CLI call, a gate stops the run when one is offered, the set differs, or
// the auto-approval or session store settings are not in effect; the script then fails the run on
// the same checks, on a refused CLI request, and when a request called one. Inline chat is not run
// with --profile-dir: inlineChat.start takes no tool exclusions in VS Code 1.146.0. No name on the
// path may be one that Win32 reads differently from Node (lib/smokeProfile.mjs win32NameProblem: a
// name ending in a dot or a space, a colon after the drive, a device name such as NUL or COM1), so
// the folder Node checks is the folder VS Code and `rd` open. The folder is removed by hand after
// Z19, unread, with `rd /s /q "<path>"` on the exact path that was checked, as the run prints it.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { clearTimeout } from 'node:timers';
import { dirname, join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadAndUnzipVSCode, runTests } from '@vscode/test-electron';
import {
  agentCliPids,
  agentCliPidsIn,
  agentCliRequestPidsAsync,
  agentProblem,
  cacheProblem,
  calledToolsIn,
  cliCalledIn,
  cliSamplingProblems,
  leftoverProblem,
} from './lib/agentRuns.mjs';
import { fakeCliCommand } from './lib/fakeCli.mjs';
import {
  PLANT_FOLDER,
  loadCliArgs,
  plantArgv,
  plantSpawnOptions,
  sanitizePlantRows,
} from './lib/leakPlants.mjs';
import { alive, killTree, snapshot } from './lib/procs.mjs';
import {
  PROFILE_EXCLUDED_TOOL_IDS,
  PROFILE_FORBIDDEN_TOOL_NAMES,
  approvalSettingsProblem,
  prepareProfileFolder,
  priorRunToolProblem,
  probeToolNames,
  profileBaseline,
  profileBaselineProblem,
  profileDirProblem,
  sessionStoreSettingProblem,
  smokeSettings,
} from './lib/smokeProfile.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = mkdtempSync(join(tmpdir(), 'magipilot-smoke-agent-'));
const workspace = join(tempRoot, 'workspace');
const resultsPath = join(tempRoot, 'results.json');
const probeLogPath = join(tempRoot, 'probe.jsonl');
const logsDir = join(tempRoot, 'logs');
const large = process.argv.includes('--large-instructions');
const leakControl = process.argv.includes('--leak-control');
const echoOnly = process.argv.includes('--echo-only');

/** The value of `--name value` or `--name=value`; undefined when the flag is absent. */
function flagValue(name) {
  const at = process.argv.indexOf(name);
  if (at !== -1) return process.argv[at + 1] ?? '';
  return process.argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
}

const profileDirArg = flagValue('--profile-dir');
const plantRowsArg = flagValue('--plant-rows');
/** --profile-dir, checked in profileRefusal() before anything else runs. */
const profileDir = profileDirArg === undefined ? undefined : win32.resolve(profileDirArg);
const userDataDir = profileDir ?? join(tempRoot, 'user-data');
/**
 * Guarantee 8 of A18: the --echo-only launch that created the profile folder, with its path and
 * tool names (lib/smokeProfile.mjs profileBaseline). In the repository's .bench, never in the
 * profile folder.
 */
const profileFirstTools = join(root, '.bench', 'smoke-agent-echo-profile-first.json');
/** Set by main() from prepareProfileFolder: true when this run created the --profile-dir folder. */
let profileFresh = false;
/** The owner nonce of the --profile-dir folder (its marker and the first launch's record). */
let profileOwner;
const benchResults = join(
  root,
  '.bench',
  echoOnly ? 'smoke-agent-echo.json' : large ? 'smoke-agent-large.json' : 'smoke-agent.json',
);
const MAX_CALLS = echoOnly ? 0 : large ? 9 : 16;
const CODEX_NEEDED = 3;
const LARGE_INSTRUCTIONS_CHARS = 135_000;
const LARGE_PROMPT_CHARS = 190_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The tool names of the echo model's agent-mode requests, in the order first offered. */
function echoToolNames() {
  if (!existsSync(probeLogPath)) return { requests: 0, toolNames: [] };
  return probeToolNames(readFileSync(probeLogPath, 'utf8'));
}

/** The record of the first, fresh --profile-dir launch, or undefined (it is in .bench). */
function readProfileFirstTools() {
  try {
    return JSON.parse(readFileSync(profileFirstTools, 'utf8'));
  } catch {
    return undefined;
  }
}

function git(...args) {
  execFileSync(
    'git',
    ['-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.invalid', ...args],
    { cwd: workspace, stdio: 'ignore' },
  );
}

/** About `chars` characters of plain, varied project rules (nothing from the host). */
function syntheticInstructions(chars) {
  const lines = ['# Project rules', ''];
  let size = 0;
  for (let rule = 1; size < chars; rule++) {
    const line = `- Rule ${rule}: when a change touches module m${rule % 97}, keep its public names, add a test next to it, and describe the change in notes/${rule % 13}.md.`;
    lines.push(line);
    size += line.length + 1;
  }
  return `${lines.join('\n')}\n`;
}

function prepare() {
  mkdirSync(join(workspace, 'src'), { recursive: true });
  if (large) {
    writeFileSync(join(workspace, 'AGENTS.md'), syntheticInstructions(LARGE_INSTRUCTIONS_CHARS));
  }
  writeFileSync(
    join(workspace, 'src', 'math.ts'),
    'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
  );
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'chore: initial');
  // With --profile-dir, prepareProfileFolder has written the settings (after its checks).
  if (profileDir !== undefined) return;
  mkdirSync(join(userDataDir, 'User'), { recursive: true });
  writeFileSync(
    join(userDataDir, 'User', 'settings.json'),
    `${JSON.stringify(smokeSettings({ large }), null, 2)}\n`,
  );
}

/**
 * WIN5C-010: the --profile-dir folder's location, links and ownership, checked before anything is
 * written there; then its marker (first launch) and User/settings.json. Undefined when it may be
 * used, else why not (and nothing was written).
 */
function setUpProfileFolder(record) {
  const homes = {
    appData: process.env.APPDATA,
    userProfile: process.env.USERPROFILE,
    home: homedir(),
    tmp: tmpdir(),
    testBuild: [join(root, '.vscode-test')],
  };
  const folder = prepareProfileFolder({
    dir: profileDir,
    echoOnly,
    record,
    settingsText: `${JSON.stringify(smokeSettings({ large }), null, 2)}\n`,
    homes,
    fs: { lstatSync, realpathSync: realpathSync.native, mkdirSync, writeFileSync, readFileSync },
    path: win32,
    newOwner: randomUUID,
  });
  if ('problem' in folder) return folder.problem;
  profileFresh = folder.fresh;
  profileOwner = folder.owner;
  return undefined;
}

/** Why --profile-dir cannot be used here, or undefined (also when it is absent). */
function profileRefusal() {
  if (profileDirArg === undefined) return undefined;
  if (leakControl || large) return 'it serves the full run and --echo-only only (the owner rows)';
  let real;
  try {
    real = realpathSync.native(root);
  } catch {
    real = root;
  }
  return profileDirProblem(profileDirArg, { repo: [root, real], tempRoot });
}

/**
 * Z18's sampling (win32 only): from the results file's readiness entry until stop(), the CLI
 * processes every 5 s, counted per CLI when a pid is not one of `before`. Counts only.
 * @param {{ claude: number[], codex: number[] }} before
 */
function startCliSampling(before) {
  const tally = { samples: 0, errors: 0, claude: 0, codex: 0 };
  if (process.platform !== 'win32') return { tally, active: false, stop: async () => {} };
  let stopped = false;
  let timer;
  let wake;
  const nap = (ms) =>
    new Promise((done) => {
      wake = done;
      timer = setTimeout(done, ms);
    });
  const ready = () => {
    try {
      return Object.hasOwn(JSON.parse(readFileSync(resultsPath, 'utf8')), 'readyAfterMs');
    } catch {
      return false;
    }
  };
  const loop = (async () => {
    while (!stopped && !ready()) await nap(1000);
    while (!stopped) {
      const startedAt = Date.now();
      try {
        // Model requests only (A17's sampler): a probe of the model list never counts.
        const now = await agentCliRequestPidsAsync();
        tally.samples++;
        for (const cli of /** @type {const} */ (['claude', 'codex'])) {
          if (now[cli].some((pid) => !before[cli].includes(pid))) tally[cli]++;
        }
      } catch {
        tally.errors++;
      }
      if (!stopped) await nap(Math.max(0, 5000 - (Date.now() - startedAt)));
    }
  })();
  return {
    tally,
    active: true,
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      wake?.();
      await loop;
    },
  };
}

/** --leak-control (see the header). */
async function runLeakControl() {
  const before = agentCliPids();
  const planted = spawn(
    process.execPath,
    ['-e', 'setTimeout(() => {}, 600000)', 'codex', 'exec', '--json'],
    { detached: true, stdio: 'ignore', windowsHide: true },
  );
  planted.unref();
  const pid = planted.pid;
  if (pid === undefined) throw new Error('the planted process did not start');
  let found;
  let problem;
  try {
    // The same wait and check as a full run after VS Code has closed.
    await sleep(2000);
    problem = leftoverProblem(before, agentCliPids());
    found = problem?.pids.includes(pid) ?? false;
  } finally {
    try {
      if (process.platform === 'win32') killTree(pid);
      else process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  const until = Date.now() + 5000;
  while (alive(pid) && Date.now() < until) await sleep(100);
  if (alive(pid)) {
    console.log(`smoke:agent leak-control: the planted process ${pid} could not be stopped`);
    return 3;
  }
  if (problem) console.log(`FAIL ${problem.message}`);
  console.log(
    found
      ? `smoke:agent leak-control: the leftover check found the planted process ${pid}`
      : `smoke:agent leak-control: the leftover check missed the planted process ${pid}`,
  );
  return found ? 1 : 2;
}

/** A hard link of the fake's executable (77 MB), or a copy on another volume (smoke-processes.mjs). */
function linkOrCopy(source, target) {
  try {
    linkSync(source, target);
  } catch {
    copyFileSync(source, target);
  }
}

/** --leak-control on win32 (see the header; docs/plans/phase-5c-windows-tools.md §4.4, A17). */
async function runLeakControlWin32() {
  const fake = fakeCliCommand(root, 'win32');
  if (!existsSync(fake)) {
    throw new Error('the fake CLI executable is missing (run node esbuild.mjs --tests first)');
  }
  const dir = join(tempRoot, PLANT_FOLDER);
  const argv = plantArgv(await loadCliArgs(root), dir);
  const roots = [tempRoot];
  try {
    roots.push(realpathSync.native(tempRoot));
  } catch {
    /* the root as made */
  }
  const before = agentCliPids();
  mkdirSync(dir);
  /** @type {Record<'claude' | 'codex', number | undefined>} */
  const pids = { claude: undefined, codex: undefined };
  const children = [];
  let rows;
  let problem;
  let failure;
  try {
    for (const cli of /** @type {const} */ (['claude', 'codex'])) {
      const exe = join(dir, `${cli}.exe`);
      linkOrCopy(fake, exe);
      const child = spawn(exe, argv[cli], plantSpawnOptions(dir));
      child.on('error', () => {});
      children.push(child);
      if (child.pid === undefined) throw new Error(`the planted ${cli}.exe did not start`);
      pids[cli] = child.pid;
    }
    // The same wait and check as a full run after VS Code has closed, on one snapshot.
    await sleep(2000);
    rows = snapshot();
    problem = leftoverProblem(before, agentCliPidsIn(rows));
  } catch (err) {
    failure = err;
  }
  // Stop both plants, confirm both are gone, then remove their folder and confirm that too.
  const planted = Object.values(pids).filter((pid) => pid !== undefined);
  for (const pid of planted) {
    try {
      killTree(pid);
    } catch {
      /* checked below */
    }
  }
  for (const child of children) {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
  const until = Date.now() + 5000;
  while (planted.some(alive) && Date.now() < until) await sleep(100);
  const living = planted.filter(alive);
  if (living.length > 0) {
    console.log(
      `smoke:agent leak-control: the planted process ${living.join(', ')} could not be stopped`,
    );
    return 3;
  }
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch {
    /* checked below */
  }
  if (existsSync(dir)) {
    console.log("smoke:agent leak-control: the planted processes' folder could not be removed");
    return 3;
  }
  if (failure) throw failure;
  const named = `claude ${pids.claude}, codex ${pids.codex}`;
  const found = planted.length === 2 && planted.every((pid) => problem?.pids.includes(pid));
  if (problem) console.log(`FAIL ${problem.message}`);
  console.log(
    found
      ? `smoke:agent leak-control: the leftover check found both planted processes (${named})`
      : `smoke:agent leak-control: the leftover check missed a planted process (${named})`,
  );
  if (plantRowsArg !== undefined) {
    // The recorded pin's rows: only the two plants', sanitised; nothing is written on a doubt.
    const clean = sanitizePlantRows(rows, planted, roots);
    writeFileSync(resolve(plantRowsArg), `${JSON.stringify({ rows: clean }, null, 2)}\n`);
    console.log(`smoke:agent leak-control: wrote ${clean.length} planted rows`);
  }
  return found ? 1 : 2;
}

async function main() {
  rmSync(benchResults, { force: true });
  const refusal = profileRefusal();
  if (refusal) {
    console.log(`smoke:agent: --profile-dir refused: ${refusal}`);
    rmSync(tempRoot, { recursive: true, force: true });
    process.exitCode = 1;
    return;
  }
  // WIN5C-010 and guarantee 8: the folder is used only when this --echo-only launch creates it new,
  // or when the recorded first launch of this folder owns it (a full run needs that too); all is
  // checked before anything is written there, and a refusal writes nothing.
  const firstLaunch = profileDir !== undefined ? readProfileFirstTools() : undefined;
  if (profileDir !== undefined) {
    const folderProblem = setUpProfileFolder(firstLaunch);
    if (folderProblem) {
      console.log(
        `smoke:agent: --profile-dir refused: ${folderProblem}; nothing was written in the folder`,
      );
      if (!echoOnly) console.log('run the two --echo-only launches of the premise first');
      rmSync(tempRoot, { recursive: true, force: true });
      process.exitCode = 1;
      return;
    }
    // A new folder: an earlier record (of this path or another) no longer counts.
    if (profileFresh) rmSync(profileFirstTools, { force: true });
  }
  prepare();
  /** The tool names a reused folder must offer (its first launch), or undefined. */
  const expectTools = profileDir !== undefined && !profileFresh ? firstLaunch.toolNames : undefined;
  const before = agentCliPids();
  const vscodeExecutablePath = await downloadAndUnzipVSCode({
    version: 'stable',
    cachePath: join(root, '.vscode-test'),
  });
  let runError;
  const sampling = startCliSampling(before);
  try {
    await runTests({
      vscodeExecutablePath,
      extensionDevelopmentPath: root,
      extensionTestsPath: join(root, 'out', 'test', 'smoke-agent', 'index.js'),
      launchArgs: [
        workspace,
        `--user-data-dir=${userDataDir}`,
        `--extensions-dir=${join(tempRoot, 'extensions')}`,
        '--disable-workspace-trust',
        '--skip-welcome',
        '--skip-release-notes',
        // --profile-dir: this run's logs only, in the temporary root (A18, guarantee 4).
        ...(profileDir !== undefined ? [`--logsPath=${logsDir}`] : []),
      ],
      extensionTestsEnv: {
        MAGIPILOT_TEST: '1',
        MAGIPILOT_CHAT_MARKERS: 'ORCHID-42,add',
        MAGIPILOT_SMOKE_AGENT_RESULTS: resultsPath,
        MAGIPILOT_SMOKE_AGENT_MAX_CALLS: String(MAX_CALLS),
        MAGIPILOT_SMOKE_AGENT_CODEX_ONLY: large ? '1' : '0',
        MAGIPILOT_SMOKE_AGENT_ECHO_ONLY: echoOnly ? '1' : '0',
        // The provider refuses a CLI call beyond this before it starts (inspection P4T-I003).
        MAGIPILOT_TEST_MAX_CLI_CALLS: String(MAX_CALLS),
        // --echo-only and --profile-dir: the echo model's metadata-only records, for the tool names.
        ...(echoOnly || profileDir !== undefined ? { MAGIPILOT_PROBE_LOG: probeLogPath } : {}),
        // --profile-dir: every request without the tools that read earlier runs, the gate in VS
        // Code before any CLI call, the provider's refusal of every CLI request offered one, and no
        // inline chat (A18, WIN5C-009; lib/smokeProfile.mjs PROFILE_EXCLUDED_TOOL_IDS).
        ...(profileDir !== undefined
          ? {
              MAGIPILOT_SMOKE_AGENT_TOOLS_EXCLUDE: JSON.stringify(PROFILE_EXCLUDED_TOOL_IDS),
              MAGIPILOT_SMOKE_AGENT_TOOL_GATE: JSON.stringify({
                forbid: PROFILE_FORBIDDEN_TOOL_NAMES,
                ...(expectTools ? { expect: expectTools } : {}),
              }),
              MAGIPILOT_TEST_FORBID_TOOLS: JSON.stringify(PROFILE_FORBIDDEN_TOOL_NAMES),
              MAGIPILOT_SMOKE_AGENT_NO_INLINE: '1',
            }
          : {}),
      },
    });
  } catch (err) {
    runError = err;
  }
  await sampling.stop();
  await sleep(2000);
  let after;
  let afterError;
  try {
    after = agentCliPids();
  } catch (err) {
    afterError = err instanceof Error ? err.message : String(err);
  }
  const inside = existsSync(resultsPath)
    ? JSON.parse(readFileSync(resultsPath, 'utf8'))
    : undefined;
  const echoTools = echoOnly || profileDir !== undefined ? echoToolNames() : undefined;
  const summary = {
    before,
    after,
    inside,
    ...(echoTools ? { echoTools } : {}),
    ...(sampling.active ? { cliSampling: sampling.tally } : {}),
    ...(profileDir !== undefined ? { profileDir: { fresh: profileFresh } } : {}),
    runError: runError ? String(runError) : undefined,
  };
  mkdirSync(dirname(benchResults), { recursive: true });
  writeFileSync(benchResults, `${JSON.stringify(summary, null, 2)}\n`);
  // VS Code's own logs (Copilot Chat included) for diagnosis; the workspace content is synthetic.
  // With --profile-dir they are in the temporary root (--logsPath), never read from the folder.
  const benchLogs = join(root, '.bench', 'smoke-agent-logs');
  rmSync(benchLogs, { recursive: true, force: true });
  const runLogs = profileDir !== undefined ? logsDir : join(userDataDir, 'logs');
  if (existsSync(runLogs)) {
    cpSync(runLogs, benchLogs, { recursive: true });
  }
  // Retries: on Windows a closing VS Code can hold a file of the profile for a moment.
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  console.log(JSON.stringify(summary, null, 2));

  const failures = [];
  const leftover = after ? leftoverProblem(before, after) : undefined;
  if (afterError) failures.push(`the leftover check did not run (${afterError})`);
  if (leftover) failures.push(leftover.message);
  if (!inside) failures.push('no results from VS Code');
  if (inside && inside.readyAfterMs === null) {
    // Nothing else ran: see the memory note on Copilot Chat's start-up in the test profile.
    failures.push('Copilot Chat never answered in agent mode (no request reached the echo model)');
  }
  if (inside && !(inside.echo?.tools > 0)) failures.push('no agent-mode request size measured');
  if (sampling.active) {
    const { samples, errors, claude, codex } = sampling.tally;
    console.log(
      `cli sampling: ${samples} samples (${errors} failed); claude matched in ${claude}, codex in ${codex}`,
    );
  }
  if (profileDir !== undefined) {
    console.log(
      `profile folder: ${profileFresh ? 'created by this run' : 'reused'}; it stays for the owner rows and is removed by hand after Z19, unread, on the exact path that was checked: rd /s /q "${profileDir}"`,
    );
    // A18: the gate inside VS Code (it stopped the run before any CLI call), then the same checks
    // on what the run recorded. Z19 cannot observe Copilot's terminal confirmation itself; the
    // auto-approval settings in effect are what makes it certain (test/smoke-agent/index.ts).
    if (typeof inside?.toolGate === 'string') {
      failures.push(`stopped before any CLI call: ${inside.toolGate}`);
    }
    const approvals = approvalSettingsProblem(inside?.approvals);
    if (approvals) failures.push(approvals);
    const sessionStore = sessionStoreSettingProblem(inside?.sessionStore);
    if (sessionStore) failures.push(sessionStore);
    // WIN5C-009: the provider refused a CLI request that was offered such a tool (before the CLI).
    if (inside?.forbiddenToolRefusals !== 0) {
      failures.push(
        `the provider refused ${inside?.forbiddenToolRefusals ?? 'an unknown number of'} CLI request(s) offered a tool that reads earlier runs, or did not report`,
      );
    }
    const priorRun = priorRunToolProblem({
      offered: echoTools.toolNames,
      called: calledToolsIn(inside),
    });
    if (priorRun) failures.push(priorRun);
    if (!profileFresh) {
      // Guarantee 8: the tool picker's state lives in the profile; only this folder's first launch.
      const toolsProblem = profileBaselineProblem(firstLaunch, profileDir, echoTools.toolNames);
      if (toolsProblem) failures.push(toolsProblem);
    }
  }
  if (echoOnly) {
    console.log(`echo model tool names: ${echoTools.toolNames.join(', ') || 'none'}`);
    if (typeof inside?.cliCalls === 'number' && inside.cliCalls !== 0) {
      failures.push('a CLI call was started');
    }
    if (runError) failures.push(`VS Code test runner: ${runError}`);
    if (profileDir !== undefined && profileFresh) {
      if (failures.length === 0 && echoTools.toolNames.length > 0) {
        writeFileSync(
          profileFirstTools,
          `${JSON.stringify(profileBaseline(profileDir, profileOwner, echoTools.toolNames), null, 2)}\n`,
        );
        console.log('the tool names of this first, fresh launch are recorded for the next ones');
      } else {
        rmSync(profileFirstTools, { force: true });
        console.log(
          'this first launch did not pass: remove the profile folder (rd /s /q) before the next first launch',
        );
      }
    }
    for (const failure of failures) console.log(`FAIL ${failure}`);
    console.log(
      failures.length === 0 ? 'smoke:agent echo-only PASS' : 'smoke:agent echo-only FAIL',
    );
    if (failures.length > 0) process.exitCode = 1;
    return;
  }
  if (sampling.active) failures.push(...cliSamplingProblems(sampling.tally, cliCalledIn(inside)));
  if (!large) {
    const claudeProblem = agentProblem(inside?.agent?.claude);
    if (claudeProblem) failures.push(`claude: ${claudeProblem}`);
    // Copilot's real text stays the same between steps (phase-6-step-cost.md G2).
    const reuse = cacheProblem(inside?.agent?.claude);
    if (reuse) failures.push(`claude: ${reuse}`);
  }
  const codexRuns = inside?.agent?.codex ?? [];
  const minPromptChars = large ? LARGE_PROMPT_CHARS : 0;
  const codexProblems = codexRuns.map((run) => agentProblem(run, minPromptChars));
  const codexPassed = codexProblems.filter((problem) => problem === undefined).length;
  console.log(`codex agent runs passed: ${codexPassed} of ${codexRuns.length}`);
  for (const [run, problem] of codexProblems.entries()) {
    if (problem) console.log(`codex run ${run + 1}: ${problem}`);
  }
  if (codexPassed < CODEX_NEEDED) {
    failures.push(`codex: ${codexPassed} agent runs passed, ${CODEX_NEEDED} needed`);
  }
  if (large) {
    console.log(`codex prompt characters: ${codexRuns[0]?.requests?.[0]?.promptChars ?? 0}`);
  } else if (profileDir !== undefined) {
    // WIN5C-009: inlineChat.start takes no tool exclusions (VS Code 1.146.0), so it is not run.
    console.log('inline chat: not run with --profile-dir (no tool exclusions for inline chat)');
    if (inside?.inlineChat !== undefined || inside?.inlineChatCodex !== undefined) {
      failures.push('inline chat ran in a --profile-dir run');
    }
  } else {
    const inline = inside?.inlineChat;
    if (!(inline?.tools >= 1)) failures.push('inline chat did not reach the provider with a tool');
    if (!(inline?.toolCalls >= 1)) failures.push('inline chat: the model made no tool call');
  }
  // Reported only (phase-6-codex-tools.md D6).
  const inlineCodex = inside?.inlineChatCodex;
  console.log(
    `codex inline chat: tools ${inlineCodex?.tools ?? 'n/a'}, tool calls ${inlineCodex?.toolCalls ?? 'n/a'}, outcome ${inlineCodex?.outcome ?? 'n/a'}`,
  );
  if (typeof inside?.cliCalls === 'number' && inside.cliCalls > MAX_CALLS) {
    failures.push(`more than ${MAX_CALLS} CLI calls`);
  }
  if (runError) failures.push(`VS Code test runner: ${runError}`);
  for (const failure of failures) console.log(`FAIL ${failure}`);
  console.log(failures.length === 0 ? 'smoke:agent PASS' : 'smoke:agent FAIL');
  if (failures.length > 0) process.exitCode = 1;
}

if (leakControl) {
  // A crash must not exit 1, the code of the expected result: it exits 4 (3 for the cleanup).
  try {
    if (profileDirArg !== undefined) {
      throw new Error(`--profile-dir refused: ${profileRefusal()}`);
    }
    if (plantRowsArg !== undefined && process.platform !== 'win32') {
      throw new Error('--plant-rows is for win32 only');
    }
    process.exitCode = await (process.platform === 'win32'
      ? runLeakControlWin32()
      : runLeakControl());
  } catch (err) {
    console.log(
      `smoke:agent leak-control: the check did not run (${err instanceof Error ? err.message : String(err)})`,
    );
    process.exitCode = 4;
  } finally {
    try {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch (err) {
      console.log(
        `smoke:agent leak-control: the temporary root could not be removed (${err instanceof Error ? err.message : String(err)})`,
      );
      process.exitCode = 3;
    }
  }
} else {
  await main();
}
