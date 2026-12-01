// P4 (docs/plans/phase-6-agents-docs.md A4): runs inside VS Code, launched by
// scripts/smoke-skills.mjs, with the real Claude CLI (haiku) and magipilot.chat.toolCalling on.
// 1. Discovery, with the echo model (no CLI call): once Copilot Chat answers, a fresh agent-mode
//    request's prompt lists the skill and the agent, and points to the read tool for skills (P4 run
//    1: requests queued before Copilot Chat started got a shorter index). 2. Case S: a question in the skill's domain; the model reads SKILL.md with Copilot's read
//    tool and answers by it. 3. Case G: the model runs the marker-agent subagent and passes its
//    answer on. Each case passes only on its ordered chain of meta records (A4). Only meta is
//    recorded: tool names, yes/no markers, counts; never a prompt or an answer.
import { writeFileSync } from 'node:fs';
import * as vscode from 'vscode';
import type { TestApi } from '../../src/extension';
import type { ChatRecord } from '../../src/features/chat/provider';
import { agentChain, caseStep, skillChain } from '../../scripts/lib/skillChains.mjs';

const CLAUDE = 'claude-cli.haiku';
const ECHO_TOOLS = 'magipilot-echo-tools';
/** The skill index's sentence when it points to Copilot's read tool (prompt marker, A4). */
const READ_TOOL_SENTENCE = "'read_file' tool to acquire";
const READY_TIMEOUT_MS = 15 * 60_000;
const CASE_TIMEOUT_MS = 6 * 60_000;
const SKILL_QUERY =
  'What does src/math.ts in this workspace export? Use the skill for describing exports.';
const AGENT_QUERY =
  'Run the marker-agent subagent and ask it what src/math.ts in this workspace exports. Then give me its answer word for word.';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function ask(query: string, modelId: string): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.chat.open', {
    query,
    mode: 'agent',
    modelSelector: { vendor: 'magipilot', id: modelId },
  });
}

const meta = (r: ChatRecord): Record<string, unknown> => ({
  messages: r.messages,
  tools: r.tools,
  toolCalls: r.toolCalls,
  calledTools: r.calledTools ?? [],
  promptMarkers: r.promptMarkers,
  markers: r.markers,
  outcome: r.outcome,
  ms: r.ms,
});

export async function run(): Promise<void> {
  const resultsPath = env('MAGIPILOT_SMOKE_SKILLS_RESULTS');
  const maxCalls = Number(env('MAGIPILOT_SMOKE_SKILLS_MAX_CALLS'));
  const results: Record<string, unknown> = {};
  const save = (): void => writeFileSync(resultsPath, `${JSON.stringify(results, null, 2)}\n`);

  const api = await vscode.extensions
    .getExtension<TestApi | undefined>('celalakcelikk.magipilot')
    ?.activate();
  if (!api) throw new Error('test API missing (MAGIPILOT_TEST=1 not set?)');
  const records = (): readonly ChatRecord[] => api.chatRecords();
  const cliCalls = (): number => api.chatCliCallsStarted();
  /** Waits until no request has been running for `idleMs` (at most 60 s). */
  const drain = async (idleMs = 3000): Promise<void> => {
    const until = Date.now() + 60_000;
    let idleSince = Date.now();
    while (Date.now() < until && Date.now() - idleSince < idleMs) {
      if (api.chatInFlight() > 0) idleSince = Date.now();
      await sleep(200);
    }
  };

  // 0. The models are offered.
  const modelsUntil = Date.now() + 30_000;
  let ids: string[] = [];
  while (Date.now() < modelsUntil) {
    ids = (await vscode.lm.selectChatModels({ vendor: 'magipilot' })).map((m) => m.id);
    if (ids.includes(CLAUDE) && ids.includes(ECHO_TOOLS)) break;
    await sleep(500);
  }
  results.models = ids;
  save();

  // 1. Readiness and discovery with the echo model: no CLI call.
  await vscode.commands.executeCommand('workbench.action.chat.open');
  const readyStart = Date.now();
  let attempts = 0;
  let measured: ReturnType<TestApi['echoRequestSizes']>[number] | undefined;
  while (!measured && Date.now() - readyStart < READY_TIMEOUT_MS) {
    attempts++;
    const seen = api.echoRequestSizes().length;
    try {
      await ask('Reply with just: ready', ECHO_TOOLS);
    } catch (err) {
      results.readyError = err instanceof Error ? err.message.slice(0, 200) : 'error';
    }
    const until = Date.now() + 20_000;
    while (!measured && Date.now() < until) {
      measured = api
        .echoRequestSizes()
        .slice(seen)
        .find((s) => s.tools > 0);
      if (!measured) await sleep(250);
    }
  }
  results.readyAttempts = attempts;
  results.readyAfterMs = measured ? Date.now() - readyStart : null;
  results.readiness = measured
    ? { tools: measured.tools, promptMarkers: measured.promptMarkers }
    : undefined;
  save();
  if (!measured) return;
  await drain();

  // Discovery is judged on a request sent after Copilot Chat answered, as a user's would be: VS
  // Code builds the index from the tools enabled when a request is sent, and the readiness requests
  // may have been sent before Copilot Chat had started (P4 run 1).
  await vscode.commands.executeCommand('workbench.action.chat.newChat');
  await sleep(1000);
  const seen = api.echoRequestSizes().length;
  await ask('Reply with just: listed', ECHO_TOOLS);
  const fresh = await (async () => {
    const until = Date.now() + 60_000;
    while (Date.now() < until) {
      const found = api
        .echoRequestSizes()
        .slice(seen)
        .find((s) => s.tools > 0);
      if (found) return found;
      await sleep(250);
    }
    return undefined;
  })();
  results.echo = fresh ? { tools: fresh.tools, promptMarkers: fresh.promptMarkers } : undefined;
  results.discovered =
    fresh?.promptMarkers?.['magipilot-marker'] === true &&
    fresh.promptMarkers['marker-agent'] === true &&
    fresh.promptMarkers[READ_TOOL_SENTENCE] === true;
  save();
  if (results.discovered !== true) return;
  await drain();

  // 2. and 3. The two cases, each in a new chat.
  const cases = [
    { name: 'skill', query: SKILL_QUERY, chain: skillChain },
    { name: 'agent', query: AGENT_QUERY, chain: agentChain },
  ] as const;
  for (const { name, query, chain } of cases) {
    if (cliCalls() >= maxCalls) {
      results[name] = { pass: false, reason: 'call budget spent' };
      save();
      continue;
    }
    await vscode.commands.executeCommand('workbench.action.chat.newChat');
    await sleep(1000);
    const from = records().length;
    const startedAt = Date.now();
    await ask(query, CLAUDE);
    let stopped: string | undefined;
    // The case ends when its chain holds, or nothing has run for 20 s after a request, or at the
    // ceiling or the timeout.
    for (;;) {
      // In-flight first: a call that finishes in between is then already in the records.
      const inFlight = api.chatInFlight();
      const mine = records()
        .slice(from)
        .filter((r) => r.modelId === CLAUDE);
      const step = caseStep({
        chainPass: chain(mine).pass,
        calls: cliCalls(),
        maxCalls,
        inFlight,
        elapsedMs: Date.now() - startedAt,
        timeoutMs: CASE_TIMEOUT_MS,
      });
      if (step === 'done') break;
      if (step === 'ceiling' || step === 'timeout') {
        stopped = step === 'ceiling' ? 'call ceiling' : 'timeout';
        break;
      }
      if (cliCalls() < maxCalls && mine.length > 0 && inFlight === 0) {
        const count = mine.length;
        await sleep(20_000);
        const now = records()
          .slice(from)
          .filter((r) => r.modelId === CLAUDE);
        if (now.length === count && api.chatInFlight() === 0) {
          stopped = 'idle';
          break;
        }
        continue;
      }
      await sleep(500);
    }
    if (stopped && stopped !== 'idle') {
      await vscode.commands.executeCommand('workbench.action.chat.cancel');
    }
    await drain();
    const mine = records()
      .slice(from)
      .filter((r) => r.modelId === CLAUDE);
    results[name] = {
      ...chain(mine),
      requests: mine.map(meta),
      stopped,
      ms: Date.now() - startedAt,
    };
    save();
  }
  results.cliCalls = cliCalls();
  save();
}
