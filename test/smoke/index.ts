// P10 (docs/plans/phase-1.md): runs inside VS Code, launched by scripts/smoke-processes.mjs.
// Uses the real backend registry with `magipilot.claude.path` pointing at the fake CLI: a few
// completions (warm pool of 2), then one request left in flight when VS Code closes. The real
// modes point the CLI paths at wrappers around the real CLIs (docs/plans/phase-5-linux.md D7).
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import * as vscode from 'vscode';
import type { TestApi } from '../../src/extension';
import { liveLeaders, requestStillRunning } from '../../scripts/lib/leftovers.mjs';
import {
  alive as pidAlive,
  commandOf,
  killTree,
  markedIn,
  matching,
  snapshot,
  type ProcRow,
} from '../../scripts/lib/procs.mjs';

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** Processes whose command line carries the run's marker (scripts/lib/procs.mjs, I5). */
function alive(marker: string): number[] {
  return matching(marker);
}

function logEntries(path: string): Record<string, unknown>[] {
  try {
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Blocks the thread for `ms`, as a synchronous process snapshot does (no event is delivered). */
function blockFor(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * --finite=during (step 8, A23-SHUTDOWN-OBSERVATION-1): ends the fake's finite request during the
 * final shutdown observation. Writes the release file, then blocks until the request's pid has
 * exited (at most 5 s); no exit event reaches the extension host meanwhile. True once it is gone.
 */
function endDuringObservation(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  writeFileSync(env('FAKE_CLI_RELEASE_FILE'), '');
  const until = Date.now() + 5000;
  while (pidAlive(pid) && Date.now() < until) blockFor(20);
  return !pidAlive(pid);
}

/**
 * --d4a (docs/plans/phase-5-windows.md D4a, step 7b): the run's tree kills take the synchronous
 * path. Called before the step's own work, right after activation.
 */
function applyD4a(api: TestApi): void {
  if (process.env.MAGIPILOT_SMOKE_D4A === '1') api.forceSyncTreeKill();
}

/** D4a's witness for the results file: the host's libuv version and the registry's tree kills. */
function treeKillState(api: TestApi): {
  uv: string;
  treeKills: ReturnType<TestApi['treeKills']>;
} {
  return { uv: process.versions.uv, treeKills: api.treeKills() };
}

/** Polls `check` every 100 ms for up to `ms`; true as soon as it holds. */
async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await sleep(100);
  }
  return check();
}

function watchdogState(api: TestApi): {
  watchdogPid: number | undefined;
  watchdogAlive: boolean;
  watchdogCommand: string;
} {
  // The watchdog runs as Electron-as-node (`<execPath> -e …`, ELECTRON_RUN_AS_NODE=1).
  const watchdogPid = api.watchdogPid();
  if (watchdogPid === undefined) return { watchdogPid, watchdogAlive: false, watchdogCommand: '' };
  try {
    process.kill(watchdogPid, 0);
  } catch {
    return { watchdogPid, watchdogAlive: false, watchdogCommand: '' };
  }
  return {
    watchdogPid,
    watchdogAlive: true,
    watchdogCommand: commandOf(watchdogPid).slice(0, 120),
  };
}

/**
 * phase-5-linux D3: one chat request each to a Claude and a Codex model through vscode.lm, with
 * the models discovery finds. The results hold ids, lengths and whether the token came back,
 * never the answer text.
 */
async function runLm(api: TestApi): Promise<void> {
  const resultsPath = env('MAGIPILOT_SMOKE_RESULTS');
  const token = `MPSMOKE${randomBytes(4).toString('hex').toUpperCase()}`;
  const wantClaude = process.env.MAGIPILOT_SMOKE_LM_CLAUDE || 'haiku';
  const wantCodex = process.env.MAGIPILOT_SMOKE_LM_CODEX || '';
  const pick = (
    models: vscode.LanguageModelChat[],
    want: string,
  ): vscode.LanguageModelChat | undefined =>
    want ? models.find((model) => model.id.endsWith(`.${want}`)) : models[0];

  let claudeModels: vscode.LanguageModelChat[] = [];
  let codexModels: vscode.LanguageModelChat[] = [];
  // Discovery fills the lists in the background (no model call); wait for both.
  const until = Date.now() + 90_000;
  // Only the CLI models: in test mode the 'magipilot' vendor also lists echo models (LINUX-I001).
  const cliModels = async (vendor: string, prefix: string) =>
    (await vscode.lm.selectChatModels({ vendor })).filter((model) => model.id.startsWith(prefix));
  while (Date.now() < until) {
    claudeModels = await cliModels('magipilot', 'claude-cli.');
    codexModels = await cliModels('magipilot-codex', 'codex-cli.');
    if (
      claudeModels.length >= 3 &&
      pick(claudeModels, wantClaude) &&
      pick(codexModels, wantCodex)
    ) {
      break;
    }
    await sleep(500);
  }

  const ask = async (model: vscode.LanguageModelChat | undefined) => {
    if (!model) return undefined;
    const started = Date.now();
    const source = new vscode.CancellationTokenSource();
    const timer = setTimeout(() => source.cancel(), 180_000);
    let text = '';
    let error: string | undefined;
    try {
      const response = await model.sendRequest(
        [vscode.LanguageModelChatMessage.User(`Reply with exactly ${token} and nothing else.`)],
        {},
        source.token,
      );
      for await (const part of response.text) text += part;
    } catch (err) {
      // Magipilot's request errors are fixed texts per kind; they never echo the prompt.
      error = err instanceof Error ? err.message.slice(0, 200) : 'error';
    } finally {
      clearTimeout(timer);
    }
    return {
      id: model.id,
      ms: Date.now() - started,
      chars: text.length,
      tokenFound: text.includes(token),
      error,
    };
  };

  const claude = await ask(pick(claudeModels, wantClaude));
  const codex = await ask(pick(codexModels, wantCodex));
  writeFileSync(
    resultsPath,
    `${JSON.stringify(
      {
        claudeModels: claudeModels.length,
        codexModels: codexModels.length,
        modelIds: [...claudeModels, ...codexModels].map((model) => model.id),
        claude,
        codex,
        ...watchdogState(api),
        warningCount: api.warningCount(),
        ...treeKillState(api),
        // Last, so every group and leader started so far is listed (D7, phase-5-windows I6).
        startedGroups: api.startedGroups(),
        startedLeaders: api.startedLeaders(),
      },
      null,
      2,
    )}\n`,
  );
  // Returning ends the run; VS Code closes while discovery's window probes may still be running.
}

/** C-AC4: default settings against the real Ollama — one completion, nothing for .env. */
async function runOllama(api: TestApi, folder: vscode.WorkspaceFolder): Promise<void> {
  const resultsPath = env('MAGIPILOT_SMOKE_RESULTS');
  const invoke = async (path: string, position: vscode.Position): Promise<string[]> => {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder.uri, path));
    const editor = await vscode.window.showTextDocument(document, { preview: false });
    const items = await api.provider.provideInlineCompletionItems(
      editor.document,
      position,
      { triggerKind: vscode.InlineCompletionTriggerKind.Invoke, selectedCompletionInfo: undefined },
      new vscode.CancellationTokenSource().token,
    );
    return items.map((item) =>
      typeof item.insertText === 'string' ? item.insertText : item.insertText.value,
    );
  };
  const completion = (await invoke('src/a.ts', new vscode.Position(3, 9)))[0] ?? '';
  const ollamaRequests = (): number => api.metrics.snapshot().ollama?.requests ?? 0;
  const afterA = ollamaRequests();
  const envItems = (await invoke('.env', new vscode.Position(0, 0))).length;
  // --no-cli (docs/plans/phase-5-windows.md T14, A26): ask for the chat models as VS Code does at
  // start-up, so the CLI probes of the default settings (discovery on) run before the results are
  // written; with a CLI reachable they would start it. Only when this host's PATH is the no-CLI
  // PATH the script set, so no real CLI can start; never in plain --ollama (the user's PATH).
  const noCli = process.env.MAGIPILOT_SMOKE_NO_CLI === '1';
  const noCliPath = noCli && process.env.PATH === process.env.MAGIPILOT_SMOKE_NO_CLI_PATH;
  // The CLI models only: test mode also lists the echo models (D11).
  const chatModels = noCliPath
    ? (await api.chatModelInfo()).filter((model) => /^(claude|codex)-cli\./.test(model.id)).length
    : undefined;
  writeFileSync(
    resultsPath,
    `${JSON.stringify(
      {
        completion,
        ollamaRequests: afterA,
        ollamaRequestsAfterEnv: ollamaRequests(),
        envItems,
        // --no-cli (docs/plans/phase-5-windows.md T14): what a machine with no CLI shows.
        ...(noCli ? { noCliPath } : {}),
        chatModels,
        warningCount: api.warningCount(),
        ...treeKillState(api),
        startedGroups: api.startedGroups(),
        startedLeaders: api.startedLeaders(),
      },
      null,
      2,
    )}\n`,
  );
  if (ollamaRequests() !== afterA) throw new Error('.env caused an Ollama request');
}

export async function run(): Promise<void> {
  if (process.env.MAGIPILOT_SMOKE_OLLAMA === '1') {
    const extension = vscode.extensions.getExtension<TestApi | undefined>(
      'celalakcelikk.magipilot',
    );
    const api = await extension?.activate();
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!api || !folder) throw new Error('test API or workspace missing');
    applyD4a(api);
    await runOllama(api, folder);
    return;
  }
  if (process.env.MAGIPILOT_SMOKE_LM === '1') {
    const extension = vscode.extensions.getExtension<TestApi | undefined>(
      'celalakcelikk.magipilot',
    );
    const api = await extension?.activate();
    if (!api) throw new Error('test API missing (MAGIPILOT_TEST=1 not set?)');
    applyD4a(api);
    await runLm(api);
    return;
  }
  const marker = env('MAGIPILOT_SMOKE_MARKER');
  const modeFile = env('FAKE_CLI_MODE_FILE');
  const fakeLog = env('FAKE_CLI_LOG');
  const resultsPath = env('MAGIPILOT_SMOKE_RESULTS');

  const extension = vscode.extensions.getExtension<TestApi | undefined>('celalakcelikk.magipilot');
  const api = await extension?.activate();
  if (!api) throw new Error('test API missing (MAGIPILOT_TEST=1 not set?)');
  applyD4a(api);
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) throw new Error('no workspace folder');
  const document = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(folder.uri, 'src', 'a.ts'),
  );
  const editor = await vscode.window.showTextDocument(document, { preview: false });

  const provide = (
    position: vscode.Position,
    token: vscode.CancellationToken = new vscode.CancellationTokenSource().token,
  ): Thenable<vscode.InlineCompletionItem[]> =>
    api.provider.provideInlineCompletionItems(
      editor.document,
      position,
      {
        triggerKind: vscode.InlineCompletionTriggerKind.Invoke,
        selectedCompletionInfo: undefined,
      },
      token,
    );
  /** The fake's log lines of requests that hang (FAKE_CLI_MODE_FILE "hang"). */
  const hungCount = (): number => logEntries(fakeLog).filter((entry) => entry.hung === true).length;

  // Step 8 (the A23 harness fix): on win32 the --real modes and --unmarked start CLIs that carry no
  // marker (I6), so the live ones are the recorded leaders still running (scripts/lib/leftovers.mjs
  // liveLeaders: no exit recorded, a row with the pid and a start inside the window). The script
  // decides (smokeOwnership); everywhere else the marker look stays as it was.
  const byLeader = process.env.MAGIPILOT_SMOKE_OWNERSHIP === 'leader';
  // The rows of the last snapshot liveLeadersMatching took (step 8 round 2: the marker look at
  // shutdown reuses those of the snapshot that identified the Codex request).
  let lastRows: ProcRow[] | undefined;
  /** win32 by leader: the live recorded leaders whose command line matches; their rows only. */
  const liveLeadersMatching = (pattern: RegExp): number[] => {
    const open = api.startedLeaders().filter((leader) => leader.exitedAt === undefined);
    // No snapshot (about 2 s on the test VM) while no leader is open.
    if (open.length === 0) return [];
    lastRows = snapshot();
    return liveLeaders(lastRows, open, (command) => pattern.test(command));
  };
  // A warm spare is the inline request's command (a system prompt); a model probe has none.
  const SPARE_COMMAND = /--system-prompt/;
  const EXEC_COMMAND = / exec( |$)/;

  // Different positions so the cache never answers.
  const completions: string[] = [];
  for (const position of [
    new vscode.Position(3, 9),
    new vscode.Position(4, 1),
    new vscode.Position(0, 0),
  ]) {
    const items = await provide(position);
    const insert = items[0]?.insertText;
    completions.push(typeof insert === 'string' ? insert : (insert?.value ?? ''));
  }
  // VS Code's own path: Alt+\ → editor.action.inlineSuggest.trigger → provider.
  editor.selection = new vscode.Selection(2, 0, 2, 0);
  await vscode.commands.executeCommand('magipilot.triggerInline');
  await sleep(1500);
  const aliveAfterCompletions = byLeader ? liveLeadersMatching(SPARE_COMMAND) : alive(marker);
  // By leader: what the marker look sees at the same point (nothing on win32; the A23 failure).
  const markerAliveAfterCompletions = byLeader ? alive(marker).length : undefined;
  const watchdog = watchdogState(api);

  // Codex starts a cold process per request (phase-5-linux D8). Let the earlier requests end
  // first, so the process seen below belongs to the final request (inspection LINUX-I005).
  const realCodex = process.env.MAGIPILOT_SMOKE_REAL_CODEX === '1';
  // --unmarked --codex (win32, step 8): the fake as the inline Codex CLI, watched as the real one.
  const codexInline = realCodex || process.env.MAGIPILOT_SMOKE_FAKE_CODEX === '1';
  const codexExecs = (): number[] =>
    byLeader
      ? liveLeadersMatching(EXEC_COMMAND)
      : alive(marker).filter((pid) => / exec( |$)/.test(commandOf(pid)));
  const earlierRequestsEnded = codexInline
    ? await waitFor(() => codexExecs().length === 0, 60_000)
    : undefined;
  const execsBefore = new Set(codexInline ? codexExecs() : []);

  // --d4a (D4a, A22): one inline request cancelled while it runs, so the run has a D4 kill on the
  // synchronous path (the smoke's other kills are deactivate's, D6, which is not counted). The fake
  // CLI only: the --real modes never get it.
  let cancelledRequestKills: number | undefined;
  if (
    process.env.MAGIPILOT_SMOKE_D4A === '1' &&
    !realCodex &&
    process.env.MAGIPILOT_SMOKE_REAL !== '1'
  ) {
    writeFileSync(modeFile, 'hang');
    const before = hungCount();
    const source = new vscode.CancellationTokenSource();
    const cancelled = Promise.resolve(provide(new vscode.Position(2, 6), source.token)).catch(
      () => [],
    );
    await waitFor(() => hungCount() > before, 5000);
    source.cancel();
    await cancelled;
    await waitFor(() => api.treeKills().sync >= 1, 5000);
    cancelledRequestKills = api.treeKills().sync;
    writeFileSync(modeFile, 'ok');
  }

  // A request still running at shutdown: spares switch to "hang" and get a message. --finite: the
  // fake's finite request instead, which ends by itself once released (step 8).
  const finite = process.env.MAGIPILOT_SMOKE_FINITE;
  writeFileSync(modeFile, finite ? 'finite' : 'hang');
  const hungBeforeShutdown = hungCount();
  void provide(new vscode.Position(1, 0));
  let shutdownRequestSeen: boolean | undefined;
  let shutdownPid: number | undefined;
  // By leader (step 8 round 2): the request's identity, the leader the snapshot matched by pid and
  // start time (taken in the same synchronous turn, so no exit can have been delivered between),
  // and that snapshot's rows.
  let shutdownRequest: { pid: number; lo: number } | undefined;
  let identifiedRows: ProcRow[] | undefined;
  if (codexInline) {
    shutdownRequestSeen = await waitFor(() => {
      shutdownPid = codexExecs().find((pid) => !execsBefore.has(pid));
      if (shutdownPid !== undefined && byLeader) {
        const leader = api
          .startedLeaders()
          .find((entry) => entry.pid === shutdownPid && entry.exitedAt === undefined);
        shutdownRequest = leader && { pid: leader.pid, lo: leader.lo };
        identifiedRows = lastRows;
      }
      return shutdownPid !== undefined;
    }, 10_000);
  } else if (process.env.MAGIPILOT_SMOKE_REAL === '1') {
    await sleep(300); // a real request is now running; close VS Code while it does
  } else {
    const until = Date.now() + 5000;
    while (hungCount() <= hungBeforeShutdown && Date.now() < until) {
      await sleep(50);
    }
  }
  const crash = process.env.MAGIPILOT_SMOKE_CRASH === '1';
  // --crash-no-watchdog and --leak-control --by-leader (phase-5-windows I6, step 7): the watchdog
  // is stopped and no CLI starts after it, so only a working leftover check can see what the crash
  // or the exited leaders leave behind.
  const watchdogStopped = process.env.MAGIPILOT_SMOKE_STOP_WATCHDOG === '1';
  if (watchdogStopped && watchdog.watchdogPid !== undefined) {
    const pid = watchdog.watchdogPid;
    if (process.platform === 'win32') killTree(pid);
    else process.kill(pid, 'SIGKILL');
    await waitFor(() => commandOf(pid) === '', 5000);
  }
  // Step 8 round 2 (Codex A23-SHUTDOWN-OBSERVATION-1): every slow part first. A process snapshot
  // blocks the extension host (no exit event is delivered while it runs), so none may come between
  // the request's final look and the end of the step. By leader the marker look at shutdown reuses
  // the rows of the snapshot that identified the Codex request: no snapshot after it at all.
  const hungRequest = hungCount() > hungBeforeShutdown;
  const aliveAtShutdown = identifiedRows ? markedIn(identifiedRows, marker) : alive(marker);
  // --finite=during: the request ends during the final observation, after the slow parts and
  // before the look, which must then see it ended (the preserved failure).
  const finiteEndedDuringObservation =
    finite === 'during' ? endDuringObservation(shutdownPid) : undefined;
  const metrics = api.metrics.snapshot();
  // One turn of the event loop, so an exit during the slow parts reaches the registry (exitedAt).
  await new Promise<void>((resolve) => setImmediate(resolve));
  // The final look (A23-SHUTDOWN-OBSERVATION-1): synchronous and fast, right before the results
  // are written and the step returns. By leader: the identified leader has no exit recorded and
  // its pid still runs (kill 0). The marker path (POSIX) keeps its look at the pid.
  const shutdownRequestAliveAtEnd = (
    byLeader
      ? requestStillRunning(api.startedLeaders(), shutdownRequest, pidAlive)
      : shutdownPid !== undefined && commandOf(shutdownPid) !== ''
  )
    ? true
    : undefined;
  const shutdownRequestCheckedAt = codexInline ? Date.now() : undefined;
  const results = {
    crash,
    extensionHostPid: process.pid,
    ...watchdog,
    completions,
    ownership: byLeader ? 'leader' : 'marker',
    aliveAfterCompletions,
    markerAliveAfterCompletions,
    hungRequest,
    earlierRequestsEnded,
    shutdownRequestSeen,
    shutdownRequestPid: shutdownPid,
    // The final request is still running as the run ends (LINUX-I005); by leader, still the
    // identified recorded leader (its pid with its own start time), looked at last.
    shutdownRequestAliveAtEnd,
    shutdownRequestCheckedAt,
    aliveAtShutdown,
    finite,
    finiteEndedDuringObservation,
    metrics,
    warningCount: api.warningCount(),
    watchdogStopped,
    cancelledRequestKills,
    ...treeKillState(api),
    // Last, so every group and leader started so far is listed (phase-5-linux D7, I6).
    startedGroups: api.startedGroups(),
    startedLeaders: api.startedLeaders(),
  };
  writeFileSync(resultsPath, `${JSON.stringify(results, null, 2)}\n`);
  // Crash variant: the extension host dies without deactivate(); only the watchdog can clean up.
  if (crash) process.kill(process.pid, 'SIGKILL');
  // Otherwise returning ends the test run; VS Code then closes with the request still in flight.
}
