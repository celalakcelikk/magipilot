// The in-VS Code step of `npm run compat:copilot` (docs/plans/compat-copilot-chat.md D2), launched
// by scripts/compat-copilot.mjs with the fake CLI as `claude`. It drives Copilot Chat's own UI in
// five scenarios and writes what Magipilot's provider saw (request shapes: classes and marker
// yes/no values, no content) to a results file. No real CLI call.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { S1_RETRIES, s1Exercised } from '../../scripts/lib/compatVerdict.mjs';
import type { TestApi } from '../../src/extension';
import type { ShapeRecord } from '../../src/features/chat/requestShape';

const MODEL = 'claude-cli.haiku';
const VENDOR = 'magipilot';
/** Settings whose effective values go into the results (pinned by the launcher). */
const RECORDED_SETTINGS = [
  'chat.implicitContext.enabled',
  'chat.implicitContext.enableImplicitContext',
  'chat.implicitContext.includeActiveEditor',
  'chat.implicitContext.suggestedContext',
  'chat.defaultToCopilotHarness',
  'chat.editor.preferCopilotHarness',
  'extensions.autoUpdate',
  'extensions.autoCheckUpdates',
  'update.mode',
  'telemetry.telemetryLevel',
  // Recorded, not set (D10: no anonymous access in any profile); true fails the run.
  'chat.allowAnonymousAccess',
  'workbench.enableExperiments',
];
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export async function run(): Promise<void> {
  const resultsPath = env('MAGIPILOT_COMPAT_RESULTS');
  const workspace = env('MAGIPILOT_COMPAT_WORKSPACE');
  const readyMs = Number(env('MAGIPILOT_COMPAT_READY_MS'));
  const askMs = Number(env('MAGIPILOT_COMPAT_ASK_MS'));
  const agentMs = Number(env('MAGIPILOT_COMPAT_AGENT_MS'));
  const results: Record<string, unknown> = { phase: 'start' };
  const save = (): void => writeFileSync(resultsPath, `${JSON.stringify(results, null, 2)}\n`);
  save();

  const api = await vscode.extensions
    .getExtension<TestApi | undefined>('celalakcelikk.magipilot')
    ?.activate();
  if (!api) throw new Error('test API missing (MAGIPILOT_TEST=1 not set?)');
  const shapes = (): readonly ShapeRecord[] => api.requestShapes();
  const uri = (path: string): vscode.Uri => vscode.Uri.file(join(workspace, path));

  // The launch identity, read from inside the running VS Code (D12).
  const product = JSON.parse(readFileSync(join(vscode.env.appRoot, 'product.json'), 'utf8')) as {
    commit?: string;
    quality?: string;
  };
  const copilot = vscode.extensions.getExtension('GitHub.copilot-chat');
  results.runtime = {
    vscode: vscode.version,
    commit: product.commit ?? null,
    quality: product.quality ?? null,
    copilotChat: (copilot?.packageJSON as { version?: string } | undefined)?.version ?? null,
  };
  const config = vscode.workspace.getConfiguration();
  results.settings = Object.fromEntries(RECORDED_SETTINGS.map((key) => [key, config.get(key)]));
  save();
  const expected = process.env.MAGIPILOT_EXPECT_COMMIT;
  if (expected && product.commit !== expected) {
    results.phase = 'launch identity mismatch';
    save();
    return;
  }

  // The model is offered before any question is asked.
  const modelUntil = Date.now() + 60_000;
  while (Date.now() < modelUntil) {
    if ((await api.chatModelInfo()).some((m) => m.id === MODEL)) break;
    await sleep(500);
  }

  const ask = async (query: string, mode: 'ask' | 'agent', attachFiles?: vscode.Uri[]) => {
    await vscode.commands.executeCommand('workbench.action.chat.open', {
      query,
      mode,
      modelSelector: { vendor: VENDOR, id: MODEL },
      ...(attachFiles ? { attachFiles } : {}),
    });
  };
  /** A fresh chat with every editor closed, and `open` as the only editor when given. */
  const fresh = async (open?: string): Promise<void> => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    if (open) {
      const document = await vscode.workspace.openTextDocument(uri(open));
      await vscode.window.showTextDocument(document, { preview: false });
    }
    await vscode.commands.executeCommand('workbench.action.chat.newChat');
    await sleep(1000);
  };
  const waitFor = async (
    found: (record: ShapeRecord) => boolean,
    from: number,
    ms: number,
  ): Promise<ShapeRecord | undefined> => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const record = shapes().slice(from).find(found);
      if (record) return record;
      await sleep(250);
    }
    return undefined;
  };
  /** Waits until no request has been running for 3 s (at most 60 s). */
  const drain = async (): Promise<void> => {
    const until = Date.now() + 60_000;
    let idleSince = Date.now();
    while (Date.now() < until && Date.now() - idleSince < 3000) {
      if (api.chatInFlight() > 0) idleSince = Date.now();
      await sleep(200);
    }
  };
  const timings: Record<string, number | null> = {};
  results.timings = timings;

  // S1, which is also the readiness probe: a fresh profile drops Ask requests for a while, and
  // Copilot sends none without a GitHub session (D4).
  results.phase = 'S1';
  save();
  const readyStart = Date.now();
  let ready = false;
  let attempts = 0;
  while (!ready && Date.now() - readyStart < readyMs) {
    attempts++;
    await fresh('src/cart.ts');
    const from = shapes().length;
    await ask('COMPAT_Q1 What does the open file do? Answer in one line.', 'ask');
    ready = (await waitFor((r) => r.q === 'Q1', from, 20_000)) !== undefined;
  }
  results.ready = ready;
  results.readyAttempts = attempts;
  timings.S1 = ready ? Date.now() - readyStart : null;
  save();
  if (!ready) {
    results.records = shapes();
    results.phase = 'not ready';
    save();
    return;
  }
  await drain();
  // S1-RACE (D2a): a request answered on the first readiness attempt can lack the active file.
  // While the last S1 request lacks it in Copilot's raw request, S1 is asked again in a new chat,
  // at most S1_RETRIES more times. G1 is still judged on the last S1 request, paired with its own
  // CLI call by the test request id, so a retry cannot hide a Magipilot drop.
  let s1Attempts = 1;
  while (!s1Exercised(shapes()) && s1Attempts <= S1_RETRIES) {
    s1Attempts++;
    results.s1Attempts = s1Attempts;
    save();
    await fresh('src/cart.ts');
    const from = shapes().length;
    await ask('COMPAT_Q1 What does the open file do? Answer in one line.', 'ask');
    await waitFor((r) => r.q === 'Q1', from, askMs);
    await drain();
  }
  results.s1Attempts = s1Attempts;
  save();

  const askScenario = async (
    name: string,
    query: string,
    open: string | undefined,
    attach: string | undefined,
  ): Promise<void> => {
    results.phase = name;
    save();
    const started = Date.now();
    await fresh(open);
    const from = shapes().length;
    await ask(query, 'ask', attach ? [uri(attach)] : undefined);
    const record = await waitFor((r) => r.q === `Q${name.slice(1)}`, from, askMs);
    timings[name] = record ? Date.now() - started : null;
    save();
    await drain();
  };
  await askScenario(
    'S2',
    'COMPAT_Q2 What does the attached file do? One line.',
    undefined,
    'src/util.ts',
  );
  await askScenario('S3', 'COMPAT_Q3 What does the open file do? One line.', '.env', undefined);
  await askScenario(
    'S4',
    'COMPAT_Q4 What does the attached file do? One line.',
    undefined,
    'secrets/token.txt',
  );

  // S5: agent mode with tool calling on; the fake CLI picks the read-file tool (D7) with the input
  // the launcher set for its synthetic file (D7a), Copilot runs it and sends the result back. The
  // question names neither that file nor its marker.
  results.phase = 'S5';
  save();
  const magipilot = vscode.workspace.getConfiguration('magipilot');
  await magipilot.update('chat.toolCalling', true, vscode.ConfigurationTarget.Global);
  const toolsUntil = Date.now() + 60_000;
  while (Date.now() < toolsUntil) {
    const info = (await api.chatModelInfo()).find((m) => m.id === MODEL);
    if (info?.capabilities?.toolCalling === true) break;
    await sleep(500);
  }
  await fresh(undefined);
  const agentStart = Date.now();
  let first: ShapeRecord | undefined;
  let s5Attempts = 0;
  // The agent host may take minutes to start: the question is asked again until a request with
  // the question and offered tools arrives.
  while (!first && Date.now() - agentStart < agentMs) {
    s5Attempts++;
    const from = shapes().length;
    await ask('COMPAT_Q5 Read the file src/cart.ts, then say what it does in one line.', 'agent');
    first = await waitFor((r) => r.q === 'Q5' && r.offeredTools.length > 0, from, 30_000);
  }
  let paired: ShapeRecord | undefined;
  if (first) {
    paired = await waitFor((r) => r.q === 'Q5' && r.toolPairing, 0, askMs);
  }
  results.s5Attempts = s5Attempts;
  timings.S5 = first ? Date.now() - agentStart : null;
  timings.S5paired = paired ? Date.now() - agentStart : null;
  await drain();
  await magipilot.update('chat.toolCalling', undefined, vscode.ConfigurationTarget.Global);

  results.records = shapes();
  results.phase = 'done';
  save();
}
