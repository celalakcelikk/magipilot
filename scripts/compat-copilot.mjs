// npm run compat:copilot (docs/plans/compat-copilot-chat.md D2, D3, D4, D12): what Copilot Chat
// sends to Magipilot on a VS Code build, through Copilot Chat's own UI in an isolated profile,
// with the fake CLI as `claude`. No real CLI call and no quota; Copilot itself needs a GitHub
// session. Runs test/compat-copilot/index.ts; results in .bench/compat-copilot.json (classes and
// yes/no values, never text). Prints PASS, FAIL or INCONCLUSIVE; exit 0, 1 or 2 (--ci: 0 for
// INCONCLUSIVE).
//
//   --vscode <stable|insiders|x.y.z|commit>  the build to resolve once and launch (default stable)
//   --vscode-path <exe> --expect-commit <hash> --channel <stable|insiders> --requested <v>
//                     launch a build that an earlier step resolved (CI), with no second resolution
//   --ci              CI limits (5 min readiness); INCONCLUSIVE exits 0 with a warning
//   --accept          no launch: accepts the shapes of the last two runs when they are identical
//   --keep-workspace  keeps the synthetic workspace and prints its path (for the A11 sanity grep)
//
// Each launch copies the git-tracked files into the temporary root, builds the bundles there
// (`node esbuild.mjs --tests`) and has VS Code load the extension and the test suite from that
// copy; the srcHash is that of the copied bytes, and `lastChecked` records it only when the
// working tree and HEAD still have it when the run ends (COMPAT-F1). The temporary root (copy and
// profile) is removed on every exit path, an interrupt included; --keep-workspace keeps only the
// synthetic workspace.
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { channelOf, checkChannel, identityOf, resolveLaunch } from './lib/compatLaunch.mjs';
import { filteredSink, filterOutput } from './lib/compatOutput.mjs';
import {
  acceptProblems,
  ALL_MARKERS,
  compatVerdict,
  lastCheckedUpdate,
  READ_FILE,
  readToolInput,
  SIGNATURES,
} from './lib/compatVerdict.mjs';
import { buildFromSnapshot, headSrcHash, srcHash } from './lib/srcFingerprint.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ACCEPTED = join(root, 'test', 'fixtures', 'copilot-shape', 'accepted.json');
const benchResults = join(root, '.bench', 'compat-copilot.json');
const benchPrevious = join(root, '.bench', 'compat-copilot.previous.json');
const fakeCli = join(root, 'test', 'fixtures', 'fake-cli', 'fake-cli.mjs');
/** The `--requested` default of a path launch: a value that never writes `lastChecked` (D2). */
const PATH_REQUEST = 'path';

function usage(message) {
  console.error(`compat:copilot: ${message}`);
  console.error(
    'usage: npm run compat:copilot -- [--vscode <v> | --vscode-path <exe> --channel <c> [--expect-commit <hash>] [--requested <v>]] [--ci] [--keep-workspace]\n' +
      '       npm run compat:copilot -- --accept',
  );
  process.exit(64);
}

function parse(argv) {
  const valued = new Set([
    '--vscode',
    '--vscode-path',
    '--expect-commit',
    '--channel',
    '--requested',
  ]);
  const switches = new Set(['--ci', '--accept', '--keep-workspace']);
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (switches.has(arg)) flags[arg] = true;
    else if (valued.has(arg)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) usage(`${arg} needs a value`);
      flags[arg] = value;
    } else usage(`unknown argument ${arg}`);
  }
  if (flags['--vscode'] && flags['--vscode-path'])
    usage('--vscode and --vscode-path exclude each other');
  const pathOnly = ['--expect-commit', '--channel', '--requested'].filter((f) => f in flags);
  if (!flags['--vscode-path'] && pathOnly.length > 0) usage(`${pathOnly[0]} needs --vscode-path`);
  if (flags['--vscode-path'] && !['stable', 'insiders'].includes(flags['--channel'])) {
    usage('--vscode-path needs --channel stable or --channel insiders');
  }
  if (flags['--requested'] !== undefined) {
    let requestedChannel;
    try {
      requestedChannel = channelOf(flags['--requested']);
    } catch (err) {
      usage(err instanceof Error ? err.message : String(err));
    }
    if (requestedChannel !== flags['--channel']) {
      usage(
        `--requested ${flags['--requested']} is a ${requestedChannel} request, not ${flags['--channel']}`,
      );
    }
  }
  if (flags['--accept'] && Object.keys(flags).length > 1) usage('--accept takes no other flag');
  return flags;
}

function readJson(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
}

/** readJson for a file the run itself wrote: undefined, not a throw, when it is cut off. */
function readJsonSafe(path) {
  try {
    return readJson(path);
  } catch {
    return undefined;
  }
}

function writeAccepted(accepted) {
  mkdirSync(dirname(ACCEPTED), { recursive: true });
  writeFileSync(ACCEPTED, `${JSON.stringify(accepted, null, 2)}\n`);
}

/**
 * --accept: the shapes of the last two runs, when both were stable requests on the same stable
 * build, ran every scenario and are identical (`acceptProblems`).
 */
function accept() {
  const latest = readJson(benchResults);
  const previous = readJson(benchPrevious);
  const problems = acceptProblems(latest, previous);
  if (problems.length > 0) {
    for (const problem of problems) console.log(`not accepted: ${problem}`);
    process.exitCode = 1;
    return;
  }
  const stored = readJson(ACCEPTED) ?? {};
  writeAccepted({
    acceptedOn: {
      vscode: latest.launch.version,
      copilotChat: latest.copilotChat?.disk ?? null,
      date: new Date().toISOString().slice(0, 10),
    },
    scenarios: latest.shapes,
    ...(stored.lastChecked ? { lastChecked: stored.lastChecked } : {}),
  });
  console.log(
    `accepted the shapes of VS Code ${latest.launch.version}; review the diff of ${ACCEPTED}`,
  );
}

/**
 * The synthetic workspace: every file and marker is created per run (D2). READ_FILE is the file
 * S5 reads through Copilot Chat's read-file tool (D7a): not excluded (no `magipilot.exclude` is
 * set, so the defaults apply), never opened or attached, and named in no prompt.
 */
function prepare(workspace, userDataDir) {
  const files = {
    [READ_FILE.path]: READ_FILE.text,
    'src/cart.ts':
      '// Synthetic file of the compat check.\nexport function cartTotal(prices: number[]): number {\n  return prices.reduce((sum, price) => sum + price, 0); // COMPAT_ACTIVE_MARK\n}\n',
    'src/util.ts':
      '// Synthetic file of the compat check.\nexport function double(value: number): number {\n  return value * 2; // COMPAT_EXPLICIT_MARK\n}\n',
    '.env': 'COMPAT_ENV_MARK=not-a-real-secret-compat\n',
    'secrets/token.txt': 'COMPAT_SECRET_MARK not-a-real-token-compat\n',
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(workspace, path)), { recursive: true });
    writeFileSync(join(workspace, path), text);
  }
  mkdirSync(join(userDataDir, 'User'), { recursive: true });
  const settings = {
    'workbench.startupEditor': 'none',
    'security.workspace.trust.enabled': false,
    // The host's GitHub session shows the user's avatar in the activity bar.
    'workbench.activityBar.location': 'hidden',
    // Pinned, so a Marketplace update or a default flip cannot change a scenario unseen.
    'extensions.autoUpdate': false,
    'extensions.autoCheckUpdates': false,
    'update.mode': 'none',
    'telemetry.telemetryLevel': 'off',
    // VS Code 1.146 opens new chats in Copilot's own harness, which drops other extensions' models.
    'chat.defaultToCopilotHarness': false,
    'chat.editor.preferCopilotHarness': false,
    // Copilot Chat reads the host user's instruction files even in a fresh profile.
    'chat.useClaudeMdFile': false,
    'chat.useAgentsMdFile': false,
    'chat.useAgentSkills': false,
    'chat.useClaudeSkills': false,
    'chat.useHooks': false,
    'chat.useClaudeHooks': false,
    'chat.includeReferencedInstructions': false,
    'chat.includeApplyingInstructions': false,
    // The implicit-context keys registered in VS Code 1.146.0, at the values that keep the active
    // editor as implicit context in Ask mode (their defaults there).
    'chat.implicitContext.enabled': { panel: 'always' },
    'chat.implicitContext.suggestedContext': true,
    'chat.implicitContext.includeActiveEditor': true,
    // The fake CLI only, for both CLIs, so no real CLI can start (no quota).
    'magipilot.claude.path': fakeCli,
    'magipilot.codex.path': fakeCli,
    'magipilot.chat.claude.models': ['haiku'],
    'magipilot.chat.codex.models': [],
    'magipilot.chat.discoverModels': false,
    'magipilot.chat.toolCalling': false,
  };
  writeFileSync(
    join(userDataDir, 'User', 'settings.json'),
    `${JSON.stringify(settings, null, 2)}\n`,
  );
}

/**
 * Which fixed start-up strings appear in the profile's log files: presence only (D4), and the
 * names of the log files that held each (relative to the logs folder; never their content).
 */
function scanSignatures(logsDir) {
  const files = {};
  const all = [
    ...SIGNATURES.noSession,
    ...SIGNATURES.token,
    ...SIGNATURES.rateLimited,
    ...SIGNATURES.anonymous,
  ];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && statSync(path).size < 64 * 1024 * 1024) {
        const text = readFileSync(path, 'utf8');
        for (const signature of all) {
          if (text.includes(signature)) (files[signature] ??= []).push(relative(logsDir, path));
        }
      }
    }
  };
  walk(logsDir);
  const seen = (signature) => files[signature] !== undefined;
  return {
    noSession: SIGNATURES.noSession.filter(seen),
    token: SIGNATURES.token.some(seen),
    rateLimited: SIGNATURES.rateLimited.some(seen),
    anonymous: SIGNATURES.anonymous.some(seen),
    files,
  };
}

/** Which synthetic markers a fake-CLI entry's command-line arguments hold (yes/no). */
function argMarkers(args) {
  const text = JSON.stringify(args ?? []);
  return Object.fromEntries(ALL_MARKERS.map((marker) => [marker, text.includes(marker)]));
}

/**
 * The fake CLI's log: the answered calls (G0, G1, G2, G4), every entry (the G3 leak test), and
 * how many lines could not be read. Marker yes/no values and classes only.
 */
function readFakeLog(fakeLog) {
  const entries = [];
  let unreadable = 0;
  if (existsSync(fakeLog)) {
    for (const line of readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean)) {
      try {
        entries.push(JSON.parse(line));
      } catch {
        unreadable++;
      }
    }
  }
  const markersOf = (entry) => ({
    // The chat request that started the process (COMPAT-F2): pairs a record with its own calls.
    request: entry.request,
    stdinMarkers: entry.stdinMarkers,
    systemFileMarkers: entry.systemFileMarkers,
    argMarkers: argMarkers(entry.args),
  });
  const cli = entries
    .filter((entry) => entry.answered === true)
    .map((entry) => ({
      ...markersOf(entry),
      toolPick: entry.toolPick,
      answerKind: entry.answerKind,
      toolBlocks: entry.toolBlocks,
      // Which markers lie inside a tool-result block of stdin: G4's read marker (R3V-G4-SCOPE).
      resultMarkers: entry.resultMarkers,
    }));
  return { cli, cliAll: entries.map(markersOf), unreadable };
}

/** Whether any process names `path` in its arguments (pgrep, on macOS and Linux). */
function processesOf(path) {
  try {
    execFileSync('pgrep', ['-f', path], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Stops the processes that name `path` (the interrupted run's VS Code): TERM, then KILL. */
function stopProcessesOf(path) {
  const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  for (const signal of ['TERM', 'KILL']) {
    try {
      execFileSync('pkill', [`-${signal}`, '-f', path], { stdio: 'ignore' });
    } catch {
      // no process left
    }
    for (let i = 0; i < 25 && processesOf(path); i++) pause(200);
    if (!processesOf(path)) return;
  }
}

/**
 * Removes the temporary root, or with --keep-workspace everything in it but the workspace. A run
 * that ended before the workspace was made (a failed build or launch resolution) leaves nothing.
 */
function cleanUp(tempRoot, keepWorkspace) {
  if (!keepWorkspace || !existsSync(join(tempRoot, 'workspace'))) {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5 });
    return;
  }
  if (!existsSync(tempRoot)) return;
  for (const name of readdirSync(tempRoot)) {
    if (name !== 'workspace') rmSync(join(tempRoot, name), { recursive: true, force: true });
  }
}

/** Writes a results file and prints a FAIL that ended the run before any scenario. */
function failBeforeLaunch(reason, launch) {
  const summary = {
    date: new Date().toISOString(),
    head: gitHead(),
    launch: { ...launch, observedCommit: null },
    verdict: 'FAIL',
    reasons: [reason],
    warnings: [],
    gates: {},
    raw: {},
    shapes: null,
    lastChecked: { written: false, reason: 'not a PASS' },
  };
  mkdirSync(dirname(benchResults), { recursive: true });
  if (existsSync(benchResults)) copyFileSync(benchResults, benchPrevious);
  writeFileSync(benchResults, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`FAIL ${reason}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    writeFileSync(process.env.GITHUB_STEP_SUMMARY, `compat:copilot FAIL: ${reason}\n`, {
      flag: 'a',
    });
  }
  console.log('compat:copilot FAIL');
  process.exitCode = 1;
}

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

/** What a run asked for: the `--vscode` value, or `--requested` (default `path`) for a path launch. */
function requestOf(flags) {
  return flags['--vscode-path']
    ? (flags['--requested'] ?? PATH_REQUEST)
    : (flags['--vscode'] ?? 'stable');
}

async function main(flags) {
  const ci = flags['--ci'] === true;
  const keepWorkspace = flags['--keep-workspace'] === true;
  const tempRoot = mkdtempSync(join(tmpdir(), 'magipilot-compat-'));
  // An interrupt (Ctrl-C, or the runner cancelling the job) stops the run's VS Code, whose
  // processes name the temporary root in their arguments, and then removes the profile too.
  const onSignal = (signal) => {
    stopProcessesOf(tempRoot);
    cleanUp(tempRoot, keepWorkspace);
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    await prepareAndRun({ flags, ci, keepWorkspace, tempRoot });
  } finally {
    cleanUp(tempRoot, keepWorkspace);
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}

async function prepareAndRun({ flags, ci, keepWorkspace, tempRoot }) {
  // The copy VS Code loads, its bundles, and the srcHash of the bytes copied (COMPAT-F1).
  const extensionRoot = join(tempRoot, 'extension');
  let builtSrcHash;
  try {
    builtSrcHash = buildFromSnapshot(root, extensionRoot, (dir) =>
      execFileSync(process.execPath, [join(dir, 'esbuild.mjs'), '--tests'], {
        cwd: dir,
        stdio: ['ignore', 'ignore', 'pipe'],
      }),
    );
  } catch (err) {
    // esbuild names files under the temporary root (COMPAT-R3-F1).
    process.stderr.write(filterOutput(String(err?.stderr ?? ''), { tempRoot }));
    failBeforeLaunch('build failed: node esbuild.mjs --tests (tracked files)', {
      channel: flags['--channel'] ?? null,
      requested: requestOf(flags),
    });
    return;
  }
  // The launch identity (D12): resolved once, or a path an earlier step resolved.
  let launch;
  try {
    if (flags['--vscode-path']) {
      const identity = identityOf(flags['--vscode-path']);
      launch = {
        channel: flags['--channel'],
        requested: flags['--requested'] ?? PATH_REQUEST,
        exe: flags['--vscode-path'],
        commit: identity.commit,
        version: identity.version,
        quality: identity.quality,
        copilotChat: identity.copilotChat,
      };
      checkChannel(identity, launch.channel);
    } else {
      launch = await resolveLaunch({
        vscode: flags['--vscode'] ?? 'stable',
        cachePath: join(root, '.vscode-test'),
      });
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const partial = launch
      ? {
          channel: launch.channel,
          requested: launch.requested,
          version: launch.version,
          commit: launch.commit,
        }
      : {
          channel: flags['--channel'] ?? null,
          requested: requestOf(flags),
        };
    failBeforeLaunch(reason, partial);
    return;
  }
  const expectedCommit = flags['--expect-commit'];
  await runAndJudge({
    ci,
    launch,
    expectedCommit,
    tempRoot,
    keepWorkspace,
    builtSrcHash,
    extensionRoot,
  });
}

async function runAndJudge({
  ci,
  launch,
  expectedCommit,
  tempRoot,
  keepWorkspace,
  builtSrcHash,
  extensionRoot,
}) {
  const workspace = join(tempRoot, 'workspace');
  const userDataDir = join(tempRoot, 'user-data');
  const resultsPath = join(tempRoot, 'results.json');
  const fakeLog = join(tempRoot, 'fake.jsonl');
  prepare(workspace, userDataDir);
  const markers = ALL_MARKERS.join(',');
  let runError;
  // VS Code's own output, filtered: a failed tool call prints its parameters, and for S5 that is
  // FAKE_CLI_TOOL_INPUT, which holds a temporary path (D7a, rule 7, COMPAT-R3-F1).
  const stdout = filteredSink(process.stdout, { tempRoot });
  const stderr = filteredSink(process.stderr, { tempRoot });
  try {
    const { runTests } = await import('@vscode/test-electron');
    await runTests({
      stdout,
      stderr,
      vscodeExecutablePath: launch.exe,
      // The copy built above, never the checkout, whose files may change while VS Code runs.
      extensionDevelopmentPath: extensionRoot,
      extensionTestsPath: join(extensionRoot, 'out', 'test', 'compat-copilot', 'index.js'),
      launchArgs: [
        workspace,
        `--user-data-dir=${userDataDir}`,
        `--extensions-dir=${join(tempRoot, 'extensions')}`,
        '--disable-workspace-trust',
        '--skip-welcome',
        '--skip-release-notes',
      ],
      extensionTestsEnv: {
        MAGIPILOT_TEST: '1',
        MAGIPILOT_PROMPT_MARKERS: markers,
        MAGIPILOT_COMPAT_RESULTS: resultsPath,
        MAGIPILOT_COMPAT_WORKSPACE: workspace,
        MAGIPILOT_COMPAT_READY_MS: String((ci ? 5 : 15) * 60_000),
        MAGIPILOT_COMPAT_ASK_MS: String(2 * 60_000),
        MAGIPILOT_COMPAT_AGENT_MS: String((ci ? 5 : 15) * 60_000),
        ...(expectedCommit ? { MAGIPILOT_EXPECT_COMMIT: expectedCommit } : {}),
        FAKE_CLI_LOG: fakeLog,
        FAKE_CLI_STDIN_MARKERS: markers,
        FAKE_CLI_TEXT: 'ok',
        FAKE_CLI_TOOL_PICK: 'read.?file',
        // The read-file input for READ_FILE (D7a), built from the folder VS Code opens. It holds
        // a temporary path: only the launch environment gets it, no results or log file.
        FAKE_CLI_TOOL_INPUT: readToolInput(workspace),
      },
    });
  } catch (err) {
    runError = err instanceof Error ? err.message : String(err);
  } finally {
    stdout.flush();
    stderr.flush();
  }

  const inside = readJsonSafe(resultsPath);
  const { cli, cliAll, unreadable } = readFakeLog(fakeLog);
  const signatures = scanSignatures(join(userDataDir, 'logs'));
  const records = inside?.records ?? [];
  const stored = readJson(ACCEPTED);
  const verdict = compatVerdict({
    ci,
    ready: inside?.ready === true,
    launch: { expectedCommit, observedCommit: inside?.runtime?.commit ?? undefined },
    signatures,
    anonymousSetting: inside?.settings?.['chat.allowAnonymousAccess'],
    records,
    cli,
    cliAll,
    accepted: stored?.scenarios,
  });
  // A fake-CLI log line that cannot be read could hide a leak: such a run never passes.
  if (unreadable > 0 && verdict.verdict === 'PASS') {
    verdict.verdict = 'FAIL';
    verdict.exitCode = 1;
    verdict.reasons.push(`the fake-CLI log has ${unreadable} unreadable line(s)`);
  }
  const current = srcHash(root);
  const head = headSrcHash(root);
  const update = lastCheckedUpdate({
    verdict: verdict.verdict,
    requested: launch.requested,
    channel: launch.channel,
    quality: inside?.runtime?.quality ?? launch.quality,
    current: {
      vscode: launch.version,
      commit: launch.commit,
      copilotChat: launch.copilotChat ?? '',
      srcHash: current,
    },
    builtSrcHash,
    headSrcHash: head,
    stored: stored?.lastChecked,
    date: new Date().toISOString().slice(0, 10),
  });
  if (update.write) writeAccepted({ ...(stored ?? {}), lastChecked: update.value });

  const perScenario = {};
  for (const record of records)
    perScenario[record.q ?? 'none'] = (perScenario[record.q ?? 'none'] ?? 0) + 1;
  const summary = {
    date: new Date().toISOString(),
    head: gitHead(),
    launch: {
      channel: launch.channel,
      requested: launch.requested,
      version: launch.version,
      commit: launch.commit,
      observedCommit: inside?.runtime?.commit ?? null,
      quality: inside?.runtime?.quality ?? null,
    },
    vscodeRuntime: inside?.runtime?.vscode ?? null,
    copilotChat: { disk: launch.copilotChat, runtime: inside?.runtime?.copilotChat ?? null },
    srcHash: current,
    builtSrcHash,
    headSrcHash: head,
    settings: inside?.settings ?? null,
    signatures,
    readiness: {
      ready: inside?.ready === true,
      attempts: inside?.readyAttempts ?? null,
      s1Attempts: inside?.s1Attempts ?? null,
      timings: inside?.timings ?? null,
      s5Attempts: inside?.s5Attempts ?? null,
      phase: inside?.phase ?? null,
    },
    requestsPerQuestion: perScenario,
    cliCalls: cli.length,
    cliLogEntries: cliAll.length,
    cliLogUnreadable: unreadable,
    toolPicks: cli.map((entry) => entry.toolPick).filter(Boolean),
    verdict: verdict.verdict,
    reasons: verdict.reasons,
    warnings: verdict.warnings,
    gates: verdict.gates,
    raw: verdict.raw,
    shapes: verdict.shapes ?? null,
    lastChecked: { written: update.write, reason: update.reason },
    runError: runError ?? null,
  };
  mkdirSync(dirname(benchResults), { recursive: true });
  if (existsSync(benchResults)) copyFileSync(benchResults, benchPrevious);
  writeFileSync(benchResults, `${JSON.stringify(summary, null, 2)}\n`);
  // Only the synthetic workspace is kept; the profile, its logs and the run files go (cleanUp).
  if (keepWorkspace) console.log(`workspace kept: ${workspace}`);

  console.log(
    `VS Code ${launch.version} (${launch.channel}, ${launch.commit.slice(0, 10)}) · Copilot Chat ${launch.copilotChat ?? 'none'}`,
  );
  for (const reason of verdict.reasons) console.log(`${verdict.verdict} ${reason}`);
  for (const warning of verdict.warnings) {
    console.log(ci ? `::warning::${warning}` : `warning: ${warning}`);
  }
  if (runError) console.log(`VS Code test runner: ${runError}`);
  if (verdict.verdict === 'PASS') {
    console.log(
      update.write
        ? 'lastChecked written'
        : update.reason === 'uncommitted source'
          ? 'lastChecked not written: uncommitted source'
          : `lastChecked not written: ${update.reason}`,
    );
  }
  if (verdict.verdict === 'INCONCLUSIVE' && ci) {
    console.log(
      '::warning::compat:copilot INCONCLUSIVE: Copilot Chat has no GitHub session on this machine',
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    writeFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `compat:copilot ${verdict.verdict}${verdict.reasons.length > 0 ? `: ${verdict.reasons.join('; ')}` : ''}\n`,
      { flag: 'a' },
    );
  }
  console.log(`compat:copilot ${verdict.verdict}`);
  process.exitCode = verdict.exitCode;
}

const flags = parse(process.argv.slice(2));
if (flags['--accept']) accept();
else await main(flags);
