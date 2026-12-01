// P7 (docs/plans/phase-6-model-card.md): runs inside VS Code, launched by
// scripts/smoke-agent-session.mjs, with the fake CLI as `claude`. The profile holds the chat
// panel's choice of the 128K Context Size for Haiku. Control: an Ask request from the chat panel
// carries it. Test: does a request from an agent session (`agent-host-copilotcli`) carry it too?
// An agent-session request is told apart by its initiator: VS Code 1.144's agent-host model bridge
// sends tools with no extension behind it (`requestInitiator: "core"`), while Copilot Chat's own
// agent mode sends them as `github.copilot-chat` (plan review P6-I002).
// No real CLI call. Only meta is recorded: ids, counts, the tier; never a prompt or an answer.
import { writeFileSync } from 'node:fs';
import * as vscode from 'vscode';
import type { TestApi } from '../../src/extension';
import type { ChatRecord } from '../../src/features/chat/provider';

const HAIKU = 'claude-cli.haiku';
const READY_TIMEOUT_MS = 15 * 60_000;
const AGENT_TIMEOUT_MS = 8 * 60_000;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const message = (err: unknown): string =>
  err instanceof Error ? err.message.slice(0, 200) : 'error';

export async function run(): Promise<void> {
  const resultsPath = env('MAGIPILOT_SMOKE_AGENT_SESSION_RESULTS');
  const tier = Number(env('MAGIPILOT_SMOKE_TIER'));
  const results: Record<string, unknown> = { tier };
  const save = (): void => writeFileSync(resultsPath, `${JSON.stringify(results, null, 2)}\n`);
  const verdict = (text: string): void => {
    results.verdict = text;
    save();
  };
  // Any failure still ends with a verdict: inconclusive, with the reason.
  try {
    await probe(tier, results, save, verdict);
  } catch (err) {
    verdict(`inconclusive: ${message(err)}`);
  }
}

async function probe(
  tier: number,
  results: Record<string, unknown>,
  save: () => void,
  verdict: (text: string) => void,
): Promise<void> {
  const api = await vscode.extensions
    .getExtension<TestApi | undefined>('celalakcelikk.magipilot')
    ?.activate();
  if (!api) throw new Error('test API missing (MAGIPILOT_TEST=1 not set?)');
  const records = (): readonly ChatRecord[] => api.chatRecords();
  const meta = (record: ChatRecord) => ({
    modelId: record.modelId,
    tools: record.tools,
    contextTier: record.contextTier ?? null,
    initiator: record.initiator ?? null,
    outcome: record.outcome,
  });
  const drain = async (): Promise<void> => {
    const until = Date.now() + 60_000;
    let idleSince = Date.now();
    while (Date.now() < until && Date.now() - idleSince < 3000) {
      if (api.chatInFlight() > 0) idleSince = Date.now();
      await sleep(200);
    }
  };

  // 0. Haiku is offered with the 128K tier.
  const until = Date.now() + 120_000;
  let offered = false;
  while (!offered && Date.now() < until) {
    const info = (await api.chatModelInfo()) as (vscode.LanguageModelChatInformation & {
      configurationSchema?: { properties: { contextTier?: { enum?: unknown[] } } };
    })[];
    offered =
      info
        .find((m) => m.id === HAIKU)
        ?.configurationSchema?.properties.contextTier?.enum?.includes(tier) === true;
    if (!offered) await sleep(500);
  }
  results.offered = offered;
  save();
  if (!offered) return verdict('inconclusive: Haiku not offered with the tier');

  // 1. Control: Ask requests from the chat panel until one completes (a fresh profile drops some
  //    for a while). It must carry the stored choice.
  await vscode.commands.executeCommand('workbench.action.chat.open');
  const readyStart = Date.now();
  let control: ChatRecord | undefined;
  while (!control && Date.now() - readyStart < READY_TIMEOUT_MS) {
    const from = records().length;
    try {
      await vscode.commands.executeCommand('workbench.action.chat.open', {
        query: 'Reply with just: ready',
        mode: 'ask',
        modelSelector: { vendor: 'magipilot', id: HAIKU },
      });
    } catch (err) {
      results.controlError = message(err);
      save();
    }
    const wait = Date.now() + 20_000;
    while (!control && Date.now() < wait) {
      control = records()
        .slice(from)
        .find((r) => r.modelId === HAIKU && r.outcome === 'complete');
      if (!control) await sleep(250);
    }
  }
  results.control = control ? meta(control) : null;
  results.controlAfterMs = control ? Date.now() - readyStart : null;
  save();
  if (!control) return verdict('inconclusive: no Ask request completed (Copilot Chat not ready)');
  if (control.contextTier !== tier) {
    return verdict('inconclusive: the control did not carry the stored choice');
  }
  await drain();

  // 2. What this VS Code offers for agent sessions (meta only, for diagnosis).
  const commands = (await vscode.commands.getCommands(true)).filter((id) =>
    /agent-host-copilotcli|openAgentHostChat|openNewChatSessionInPlace|openNewSessionEditor/.test(
      id,
    ),
  );
  results.sessionCommands = commands;
  const models = await vscode.lm.selectChatModels();
  results.languageModels = models
    .filter((m) => m.id.includes(HAIKU) || m.vendor.includes('agent-host'))
    .map((m) => ({ vendor: m.vendor, id: m.id }));
  save();

  // 3. A new agent session, then one question to Haiku in it. A command that returns is no proof
  //    that the session opened, nor that the question went there: only a request with tools from
  //    the initiator `core` counts.
  const openers: [string, unknown[]][] = [
    ['workbench.action.chat.openNewChatSessionInPlace.agent-host-copilotcli', ['sidebar']],
    ['workbench.action.chat.openNewSessionSidebar.agent-host-copilotcli', []],
    ['workbench.action.chat.openAgentHostChat', []],
  ];
  const opened: Record<string, string> = {};
  let sessionOpen = false;
  for (const [id, args] of openers) {
    if (!commands.includes(id)) {
      opened[id] = 'missing';
      continue;
    }
    try {
      await vscode.commands.executeCommand(id, ...args);
      opened[id] = 'ok';
      sessionOpen = true;
      break;
    } catch (err) {
      opened[id] = `failed: ${message(err)}`;
    }
  }
  results.opened = opened;
  save();
  if (!sessionOpen) return verdict('inconclusive: no agent session could be opened');
  await sleep(3000);

  const selectors: unknown[] = [{ vendor: 'magipilot', id: HAIKU }, { id: `magipilot/${HAIKU}` }];
  const agentStart = Date.now();
  const sent: unknown[] = [];
  let agent: ChatRecord | undefined;
  let attempt = 0;
  while (!agent && Date.now() - agentStart < AGENT_TIMEOUT_MS) {
    const selector = selectors[attempt % selectors.length];
    attempt++;
    const from = records().length;
    try {
      await vscode.commands.executeCommand('workbench.action.chat.open', {
        query: 'Reply with just: ok',
        modelSelector: selector,
      });
      sent.push({ selector, ok: true });
    } catch (err) {
      sent.push({ selector, ok: false, error: message(err) });
    }
    results.sent = sent;
    save();
    const wait = Date.now() + 90_000;
    while (!agent && Date.now() < wait) {
      const fresh = records().slice(from);
      results.seen = fresh.map(meta);
      agent = fresh.find((r) => r.modelId === HAIKU && r.tools > 0 && r.initiator === 'core');
      if (!agent) await sleep(500);
    }
  }
  results.agent = agent ? meta(agent) : null;
  results.agentAfterMs = agent ? Date.now() - agentStart : null;
  save();
  if (!agent) return verdict('inconclusive: no agent-session request reached Magipilot');
  verdict(agent.contextTier === tier ? 'applies' : 'full size');
  await drain();
}
