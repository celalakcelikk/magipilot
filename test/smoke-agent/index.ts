// P7a/P8 (docs/plans/phase-4-tools.md AC9, AC10): runs inside VS Code, launched by
// scripts/smoke-agent.mjs, with magipilot.chat.toolCalling on. Measures Copilot Chat's agent-mode
// request with the echo model (no CLI call), then lets Claude (CLI), once, and Codex (CLI), four
// times, read a file through Copilot's own tool in agent mode (phase-6-codex-tools.md G3), then
// starts inline chat with each. With MAGIPILOT_SMOKE_AGENT_ECHO_ONLY=1 (--echo-only,
// docs/plans/phase-5c-windows-tools.md §4.4) it stops after the readiness step: no CLI call.
//
// With --profile-dir (5c round 6, A18, WIN5C-009) every request leaves out the tools that read
// earlier runs, Copilot's memory tools and its session store (MAGIPILOT_SMOKE_AGENT_TOOLS_EXCLUDE),
// and after the readiness step a gate (MAGIPILOT_SMOKE_AGENT_TOOL_GATE) stops the run before any
// CLI call when the readiness request offered one or another set than the folder's first launch,
// or when the auto-approval or session store settings are not in effect. The provider also refuses
// every CLI request offered one (MAGIPILOT_TEST_FORBID_TOOLS); the test stops at the first
// refusal. Inline chat is not run (MAGIPILOT_SMOKE_AGENT_NO_INLINE): `inlineChat.start` takes no
// tool exclusions in VS Code 1.146.0 (its run options are the selection, range, message, autoSend,
// position, attachments, modelSelector, resolveOnResponse and attachDiagnostics only).
//
// Z19 (Copilot's terminal confirmation) cannot be observed from here: none was found in VS Code
// 1.146.0. The API has no event or getter for a pending tool confirmation; the workbench's
// `chatHasToolConfirmation` context key has no reader (no command returns a context key's value:
// `getContextKeyInfo` lists names and descriptions only); no line is logged for it at the default
// level; and telemetry is off. What makes it certain instead: the auto-approval settings
// written at every start (scripts/lib/smokeProfile.mjs APPROVAL_SETTINGS), their values in effect,
// read below and gated before any CLI call, and the owner, who clicks the confirmation in Z19.
import { readFileSync, writeFileSync } from 'node:fs';
import * as vscode from 'vscode';
import {
  APPROVAL_SETTINGS,
  SESSION_STORE_SETTINGS,
  approvalSettingsProblem,
  probeToolNames,
  sessionStoreSettingProblem,
  toolGateProblem,
} from '../../scripts/lib/smokeProfile.mjs';
import type { TestApi } from '../../src/extension';
import type { ChatRecord } from '../../src/features/chat/provider';

const CLAUDE = 'claude-cli.haiku';
const CODEX = 'codex-cli.gpt-6-luna';
const ECHO_TOOLS = 'magipilot-echo-tools';
const READY_TIMEOUT_MS = 15 * 60_000;
const AGENT_TIMEOUT_MS = 6 * 60_000;
const CODEX_RUNS = 4;
/** `--large-instructions` of scripts/smoke-agent.mjs: the Claude steps are left out. */
const CODEX_ONLY = process.env.MAGIPILOT_SMOKE_AGENT_CODEX_ONLY === '1';
/** `--echo-only` of scripts/smoke-agent.mjs: the readiness step alone. */
const ECHO_ONLY = process.env.MAGIPILOT_SMOKE_AGENT_ECHO_ONLY === '1';
/** `--profile-dir` of scripts/smoke-agent.mjs: no inline chat (WIN5C-009). */
const NO_INLINE = process.env.MAGIPILOT_SMOKE_AGENT_NO_INLINE === '1';
const QUERY =
  'Use your file-reading tool to read src/math.ts in this workspace. Then reply in one sentence that names the function the file exports and ends with ORCHID-42.';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** A JSON value from the environment; undefined when the variable is absent. */
function jsonEnv<T>(name: string): T | undefined {
  const value = process.env[name];
  return value ? (JSON.parse(value) as T) : undefined;
}

/** --profile-dir: the tool ids each request leaves out (Copilot's memory tools). */
const TOOLS_EXCLUDE = jsonEnv<string[]>('MAGIPILOT_SMOKE_AGENT_TOOLS_EXCLUDE');
/** --profile-dir: the gate after the readiness step (scripts/lib/smokeProfile.mjs toolGateProblem). */
const TOOL_GATE = jsonEnv<{ expect?: string[]; forbid: string[] }>(
  'MAGIPILOT_SMOKE_AGENT_TOOL_GATE',
);

/** One vendor per CLI (docs/plans/phase-4-context.md G1). */
function vendorOf(modelId: string): string {
  return modelId.startsWith('codex-cli.') ? 'magipilot-codex' : 'magipilot';
}

async function ask(query: string, modelId: string): Promise<void> {
  // `toolsExclude` sets this chat's tools as session state only: nothing reaches the profile.
  await vscode.commands.executeCommand('workbench.action.chat.open', {
    query,
    mode: 'agent',
    modelSelector: { vendor: vendorOf(modelId), id: modelId },
    ...(TOOLS_EXCLUDE ? { toolsExclude: TOOLS_EXCLUDE } : {}),
  });
}

async function tryCommand(command: string, ...args: unknown[]): Promise<void> {
  try {
    await vscode.commands.executeCommand(command, ...args);
  } catch {
    // Not every command exists in every VS Code build; the records decide.
  }
}

const meta = (r: ChatRecord): Record<string, unknown> => ({
  modelId: r.modelId,
  messages: r.messages,
  promptChars: r.promptChars,
  tools: r.tools,
  toolCalls: r.toolCalls,
  toolMode: r.toolMode,
  calledTools: r.calledTools,
  inputTokens: r.inputTokens,
  cachedTokens: r.cachedTokens,
  firstCallInputTokens: r.firstCallInputTokens,
  firstCallCachedTokens: r.firstCallCachedTokens,
  outputChars: r.outputChars,
  ms: r.ms,
  outcome: r.outcome,
  markers: r.markers,
});

export async function run(): Promise<void> {
  const resultsPath = env('MAGIPILOT_SMOKE_AGENT_RESULTS');
  const maxCalls = Number(env('MAGIPILOT_SMOKE_AGENT_MAX_CALLS'));
  const results: Record<string, unknown> = {};
  const api = await vscode.extensions
    .getExtension<TestApi | undefined>('celalakcelikk.magipilot')
    ?.activate();
  if (!api) throw new Error('test API missing (MAGIPILOT_TEST=1 not set?)');
  // WIN5C-009: CLI requests the provider refused for a forbidden offered tool, at every save.
  const refusals = (): number => api.chatForbiddenToolRefusals();
  const save = (): void => {
    results.forbiddenToolRefusals = refusals();
    writeFileSync(resultsPath, `${JSON.stringify(results, null, 2)}\n`);
  };
  const records = (): readonly ChatRecord[] => api.chatRecords();
  // Started calls, not finished records: the provider refuses a call beyond the budget before it
  // starts (MAGIPILOT_TEST_MAX_CLI_CALLS, inspection P4T-I003); the test stops asking then.
  const cliCalls = (): number => api.chatCliCallsStarted();
  const drain = async (): Promise<void> => {
    const until = Date.now() + 60_000;
    let idleSince = Date.now();
    while (Date.now() < until && Date.now() - idleSince < 3000) {
      if (api.chatInFlight() > 0) idleSince = Date.now();
      await sleep(200);
    }
  };

  // 0. Both CLI models are offered.
  const modelsUntil = Date.now() + 30_000;
  let ids: string[] = [];
  while (Date.now() < modelsUntil) {
    ids = [
      ...(await vscode.lm.selectChatModels({ vendor: 'magipilot' })),
      ...(await vscode.lm.selectChatModels({ vendor: 'magipilot-codex' })),
    ].map((m) => m.id);
    if (ids.includes(CLAUDE) && ids.includes(CODEX) && ids.includes(ECHO_TOOLS)) break;
    await sleep(500);
  }
  results.models = ids;
  // The auto-approval settings in effect (A18 guarantee 7; a policy or a workspace value wins).
  const config = vscode.workspace.getConfiguration();
  results.approvals = Object.fromEntries(
    Object.keys(APPROVAL_SETTINGS).map((key) => [key, config.get(key) ?? null]),
  );
  // The session store's setting in effect (WIN5C-009).
  results.sessionStore = Object.fromEntries(
    Object.keys(SESSION_STORE_SETTINGS).map((key) => [key, config.get(key) ?? null]),
  );
  save();

  // 1. Readiness and the agent-mode request size (T10a), with the echo model: no CLI call.
  await vscode.commands.executeCommand('workbench.action.chat.open');
  const readyStart = Date.now();
  let attempts = 0;
  let measured: unknown;
  while (measured === undefined && Date.now() - readyStart < READY_TIMEOUT_MS) {
    attempts++;
    const seen = api.echoRequestSizes().length;
    await ask('Reply with just: ready', ECHO_TOOLS);
    const until = Date.now() + 20_000;
    while (Date.now() < until) {
      const size = api
        .echoRequestSizes()
        .slice(seen)
        .find((s) => s.tools > 0);
      if (size) {
        measured = size;
        break;
      }
      await sleep(250);
    }
  }
  results.readyAttempts = attempts;
  results.readyAfterMs = measured ? Date.now() - readyStart : null;
  results.echo = measured;
  if (ECHO_ONLY) results.cliCalls = cliCalls();
  if (measured && TOOL_GATE) {
    // The probe log holds only the readiness requests here (the echo model writes it).
    const offered = probeToolNames(readFileSync(env('MAGIPILOT_PROBE_LOG'), 'utf8')).toolNames;
    results.toolGate =
      approvalSettingsProblem(results.approvals as Record<string, unknown>) ??
      sessionStoreSettingProblem(results.sessionStore as Record<string, unknown>) ??
      toolGateProblem(TOOL_GATE, offered) ??
      null;
  }
  save();
  if (!measured || ECHO_ONLY || typeof results.toolGate === 'string') return;
  await drain();

  // 2. Agent mode: Copilot runs its read tool; the model answers. Each run is a fresh chat.
  const agentRun = async (model: string): Promise<Record<string, unknown>> => {
    await vscode.commands.executeCommand('workbench.action.chat.newChat');
    await sleep(1000);
    const from = records().length;
    const startedAt = Date.now();
    await ask(QUERY, model);
    let final: ChatRecord | undefined;
    let stopped: string | undefined;
    while (!final && !stopped) {
      const mine = records()
        .slice(from)
        .filter((r) => r.modelId === model);
      final = mine.find((r) => r.outcome !== 'complete' || r.toolCalls === 0);
      if (final) break;
      if (cliCalls() >= maxCalls) stopped = 'call ceiling';
      else if (refusals() > 0) stopped = 'a forbidden tool was offered';
      else if (Date.now() - startedAt > AGENT_TIMEOUT_MS) stopped = 'timeout';
      else await sleep(500);
    }
    if (stopped) await vscode.commands.executeCommand('workbench.action.chat.cancel');
    await drain();
    const mine = records()
      .slice(from)
      .filter((r) => r.modelId === model);
    return {
      requests: mine.map(meta),
      toolCallRequests: mine.filter((r) => r.toolCalls > 0).length,
      final: final && meta(final),
      stopped,
      ms: Date.now() - startedAt,
    };
  };
  const agent: Record<string, unknown> = {};
  results.agent = agent;
  /** Why no further CLI request is made, or undefined. */
  const halt = (): string | undefined =>
    refusals() > 0
      ? 'a forbidden tool was offered'
      : cliCalls() >= maxCalls
        ? 'call budget spent'
        : undefined;
  if (!CODEX_ONLY) {
    const why = halt();
    agent.claude = why ? { skipped: why } : await agentRun(CLAUDE);
    save();
  }
  const codexRuns: Record<string, unknown>[] = [];
  agent.codex = codexRuns;
  for (let run = 0; run < CODEX_RUNS; run++) {
    const why = halt();
    codexRuns.push(why ? { skipped: why } : await agentRun(CODEX));
    save();
  }

  // 3. Inline chat: the request reaches the provider with its edit tool, and the model answers
  // with a call. Applying the edit is Copilot's; the session is discarded.
  const inlineChat = async (model: string): Promise<Record<string, unknown>> => {
    const [file] = await vscode.workspace.findFiles('src/math.ts');
    const editor = await vscode.window.showTextDocument(file!);
    editor.selection = new vscode.Selection(0, 0, 2, 1);
    const from = records().length;
    // inlineChat.start resolves only when the session ends: not awaited.
    void vscode.commands.executeCommand('inlineChat.start', {
      message: 'Rename the function add to sum.',
      autoSend: true,
      modelSelector: { vendor: vendorOf(model), id: model },
    });
    const until = Date.now() + 180_000;
    let first: ChatRecord | undefined;
    while (!first && Date.now() < until) {
      first = records()
        .slice(from)
        .find((r) => r.modelId === model);
      if (!first) await sleep(500);
    }
    await tryCommand('inlineChat.discard');
    await tryCommand('inlineChat.close');
    await drain();
    await tryCommand('workbench.action.files.revert');
    return first ? meta(first) : { reached: false };
  };
  if (!NO_INLINE) {
    if (!CODEX_ONLY && !halt()) results.inlineChat = await inlineChat(CLAUDE);
    save();
    if (!halt()) results.inlineChatCodex = await inlineChat(CODEX);
  }
  results.cliCalls = cliCalls();
  save();
}
