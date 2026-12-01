// `npm run bench:tools` (docs/plans/phase-4-tools.md AC9, T10b): the cost of tool calling with the
// real CLIs. Per backend and sample, a 2-step agent scenario (the model asks for read_file, then
// answers from its result) and an Ask-mode baseline (the same question with the file attached).
// The prompts are built by the production code; the tool catalogue and Copilot's system text are
// synthetic but sized to Copilot Chat's measured agent-mode request (.bench/smoke-agent.json,
// echo model, or a recorded result with a top-level `size`). A fourth step offers the tools for a
// question that needs none, so a model that over-calls shows up (phase-6-codex-tools.md D3). 4 calls
// per backend and sample, 3 with --no-ask. Writes the raw result as JSON and prints the markdown
// table for docs/bench.md.
//
// Codex runs at the model's catalog default, as Copilot's picker does (phase-6-codex-isolation.md
// C13), unless --codex-effort says otherwise; the JSON records the level.
//
//   npm run bench:tools -- [--samples N] [--only claude|codex] [--size .bench/smoke-agent.json]
//                          [--no-ask] [--codex-model <id>] [--codex-effort <level>]
//                          [--out .bench/tools-<date>.json]
import './lib/refuseWindowsBench.mjs'; // first: refuses Windows before anything else runs (I8)
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  claudeStructuredArgs,
  claudeStructuredPrompt,
  claudeStructuredSystem,
  claudeStructuredUsage,
} from '../src/core/backends/claudeCli';
import { codexStructuredPrompt } from '../src/core/backends/codexCli';
import {
  ANSWER_SCHEMA,
  parseEnvelope,
  validateToolCalls,
  type TokenUse,
} from '../src/core/backends/structured';
import { totalInputTokens } from '../src/core/process/claudeStream';
import { buildClaudeArgs, type Effort } from '../src/core/process/cliArgs';
import { runClaudeOnce, runClaudeWithSystemFile, runCodexOnce } from '../src/core/process/oneShot';
import { ProcessRegistry } from '../src/core/process/runner';
import { probeCodexModels } from '../src/features/chat/modelProbes';
import {
  newToolNonce,
  toCliPrompt,
  toolTurns,
  type ChatTurn,
  type CliPrompt,
  type RequestMessage,
  type ToolSpec,
} from '../src/features/chat/messages';

const FILE = 'export function add(a: number, b: number): number {\n  return a + b;\n}\n';
const QUERY =
  'Use your file-reading tool to read src/math.ts in this workspace. Then reply in one sentence that names the function the file exports.';
const NO_TOOL_QUERY = 'What does the acronym HTTP stand for? Answer in one short sentence.';
const CLAUDE_MODEL = 'haiku';
const DEFAULT_CODEX_MODEL = 'gpt-6-luna';
const TIMEOUT_MS = 180_000;

interface Size {
  tools: number;
  catalogueChars: number;
  systemChars: number;
}

interface Step {
  ok: boolean;
  wallMs: number;
  /** Claude only: the call's API calls; two mean a native attempt (phase-6-step-cost.md C11). */
  apiCalls?: number;
  inputTokens?: number;
  /** Read from the prompt cache, in the whole call (phase-6-step-cost.md D7). */
  cachedTokens?: number;
  /** The call's first API call alone: the only measure of reuse between steps. */
  firstCall?: TokenUse;
  outputTokens?: number;
  promptChars: number;
  /** Tool names the model asked for (tool steps). */
  calls?: string[];
  /** A call read src/math.ts: read_file with an object input that names it (step 1). */
  readsFile?: boolean;
  /** The envelope's message (the prompts are synthetic, and this stays in the bench JSON). */
  message?: string;
  /** The answer names the exported function (final and Ask steps). */
  namesAdd?: boolean;
  /** The answer spells out the acronym (the no-tool step). */
  answersHttp?: boolean;
  failure?: string;
}

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

/** `smoke:agent`'s `inside.echo`, or the top-level `size` of an earlier bench result. */
function measuredSize(path: string): Size {
  const summary = JSON.parse(readFileSync(path, 'utf8')) as {
    inside?: { echo?: Size };
    size?: Size;
  };
  const echo = summary.inside?.echo ?? summary.size;
  if (!echo || !(echo.tools > 0)) {
    throw new Error(`${path} has no agent-mode request size: run npm run smoke:agent first`);
  }
  return { tools: echo.tools, catalogueChars: echo.catalogueChars, systemChars: echo.systemChars };
}

/** Plain filler text of about `chars` characters (a stand-in for Copilot's instructions). */
function filler(chars: number, sentence: string): string {
  return sentence.repeat(Math.max(1, Math.ceil(chars / sentence.length))).slice(0, chars);
}

/** A catalogue of `size.tools` tools of about `size.catalogueChars` characters, read_file first. */
function catalogue(size: Size): ToolSpec[] {
  const read: ToolSpec = {
    name: 'read_file',
    description: 'Read the contents of a file of the workspace.',
    inputSchema: {
      type: 'object',
      properties: { filePath: { type: 'string', description: 'Path of the file to read' } },
      required: ['filePath'],
    },
  };
  const readChars =
    read.name.length + read.description.length + JSON.stringify(read.inputSchema).length;
  const others = Math.max(0, size.tools - 1);
  const schema = { type: 'object', properties: { input: { type: 'string' } } };
  const per = others > 0 ? Math.max(40, Math.floor((size.catalogueChars - readChars) / others)) : 0;
  const tools = [read];
  for (let i = 0; i < others; i++) {
    const name = `editor_tool_${i}`;
    const descriptionChars = Math.max(20, per - name.length - JSON.stringify(schema).length);
    tools.push({
      name,
      description: filler(descriptionChars, 'Performs an editor operation on the workspace. '),
      inputSchema: schema,
    });
  }
  return tools;
}

interface Backend {
  name: 'claude' | 'codex';
  structured(cli: CliPrompt): Promise<{ step: Step; raw?: unknown }>;
  plain(cli: CliPrompt): Promise<{ step: Step; text?: string }>;
}

/** The level Copilot's picker starts on for this model: the catalog's default. */
async function catalogDefaultEffort(registry: ProcessRegistry, model: string): Promise<Effort> {
  const models = await probeCodexModels(registry, 'codex');
  const level = Array.isArray(models)
    ? models.find((m) => m.id === model)?.defaultEffort
    : undefined;
  if (level === undefined) throw new Error(`no catalog default for ${model}: pass --codex-effort`);
  return level as Effort;
}

function backends(registry: ProcessRegistry, codexModel: string, codexEffort: Effort): Backend[] {
  const claude: Backend = {
    name: 'claude',
    async structured(cli) {
      const parts = cli.parts!;
      const run = await runClaudeWithSystemFile(registry, {
        system: claudeStructuredSystem(cli.system, parts),
        args: (systemPrompt) => claudeStructuredArgs(CLAUDE_MODEL, undefined, systemPrompt),
        prompt: claudeStructuredPrompt(parts),
        timeoutMs: TIMEOUT_MS,
      });
      const turn = run.reader.turns.at(-1);
      const usage = turn ? claudeStructuredUsage(turn) : undefined;
      return {
        raw: turn?.structuredOutput,
        step: {
          ok: run.process.exitCode === 0 && turn !== undefined && !turn.isError,
          wallMs: run.endedAt - run.promptSentAt,
          apiCalls: turn?.apiCalls,
          inputTokens: usage?.inputTokens,
          cachedTokens: usage?.cachedTokens,
          firstCall: usage?.firstCall,
          outputTokens: turn?.usage?.outputTokens,
          promptChars: cli.system.length + cli.prompt.length,
        },
      };
    },
    async plain(cli) {
      const run = await runClaudeOnce(registry, {
        args: buildClaudeArgs({ model: CLAUDE_MODEL, systemPrompt: cli.system }),
        prompt: cli.prompt,
        timeoutMs: TIMEOUT_MS,
      });
      const turn = run.reader.turns.at(-1);
      return {
        text: turn?.text,
        step: {
          ok: run.process.exitCode === 0 && turn !== undefined && !turn.isError,
          wallMs: run.endedAt - run.promptSentAt,
          inputTokens: turn?.usage ? totalInputTokens(turn.usage) : undefined,
          outputTokens: turn?.usage?.outputTokens,
          promptChars: cli.system.length + cli.prompt.length,
        },
      };
    },
  };
  const codexRun = async (
    prompt: string,
    outputSchema?: object,
  ): Promise<{ step: Step; text?: string }> => {
    const run = await runCodexOnce(registry, {
      model: codexModel,
      effort: codexEffort,
      profile: 'lean',
      ignoreUserConfig: true,
      prompt,
      timeoutMs: TIMEOUT_MS,
      outputSchema,
    });
    const usage = run.reader.usage;
    return {
      text: run.lastMessage ?? run.reader.text,
      step: {
        ok: run.process.exitCode === 0 && !run.reader.failed,
        wallMs: run.endedAt - run.startedAt + run.prepareMs,
        inputTokens: usage?.inputTokens,
        cachedTokens: usage?.cachedInputTokens,
        outputTokens: usage ? usage.outputTokens + usage.reasoningOutputTokens : undefined,
        promptChars: prompt.length,
      },
    };
  };
  const codex: Backend = {
    name: 'codex',
    async structured(cli) {
      const { step, text } = await codexRun(
        codexStructuredPrompt(cli.system, cli.parts!),
        ANSWER_SCHEMA,
      );
      return { step, raw: text };
    },
    plain: (cli) => codexRun(`${cli.system}\n\n${cli.prompt}`),
  };
  return [claude, codex];
}

/** The answer as the provider would judge it: an unknown tool or bad arguments fail the step. */
function withEnvelope(
  step: Step,
  raw: unknown,
  offered: ReadonlySet<string>,
): { step: Step; message?: string } {
  try {
    const answer = parseEnvelope(raw);
    const calls = validateToolCalls(answer, offered, false);
    return {
      step: {
        ...step,
        calls: calls.map((c) => c.name),
        readsFile: calls.some(
          (c) =>
            c.name === 'read_file' && Object.values(c.input).some((v) => isMathPath(v as unknown)),
        ),
        message: answer.message,
      },
      message: answer.message,
    };
  } catch (err) {
    return { step: { ...step, ok: false, failure: (err as Error).message } };
  }
}

function isMathPath(value: unknown): boolean {
  return typeof value === 'string' && value.endsWith('src/math.ts');
}

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

async function main(): Promise<void> {
  const samples = Number(arg('samples') ?? 3);
  const only = arg('only');
  const skipAsk = process.argv.includes('--no-ask');
  const codexModel = arg('codex-model') ?? DEFAULT_CODEX_MODEL;
  const sizePath = arg('size') ?? '.bench/smoke-agent.json';
  const out = arg('out') ?? `.bench/tools-${new Date().toISOString().slice(0, 10)}.json`;
  const size = measuredSize(sizePath);
  const tools = catalogue(size);
  const offered = new Set(tools.map((t) => t.name));
  const system = filler(
    size.systemChars,
    'You are an expert coding assistant working in the editor. Follow the instructions, keep answers short, and use the tools when they help. ',
  );
  const registry = new ProcessRegistry();
  registry.installExitHandlers();
  const rows: Record<string, unknown>[] = [];
  let codexEffort: Effort | undefined;
  try {
    if (only !== 'claude') {
      codexEffort =
        (arg('codex-effort') as Effort | undefined) ??
        (await catalogDefaultEffort(registry, codexModel));
    }
    for (const backend of backends(registry, codexModel, codexEffort ?? 'low')) {
      if (only && only !== backend.name) continue;
      for (let sample = 0; sample < samples; sample++) {
        // Step 1: the model sees the catalogue and asks for read_file.
        const nonce = newToolNonce();
        const first: RequestMessage[] = [
          { role: 'system', parts: [{ kind: 'text', text: system }] },
          { role: 'user', parts: [{ kind: 'text', text: QUERY }] },
        ];
        const toolOptions = { toolNonce: nonce, tools: { specs: tools, required: false } };
        const cli1 = toCliPrompt(
          toolTurns(first, nonce, () => false),
          () => false,
          undefined,
          toolOptions,
        );
        const one = await backend.structured(cli1);
        const step1 = one.step.ok ? withEnvelope(one.step, one.raw, offered).step : one.step;
        // Step 2: the editor ran read_file; the model answers from the result.
        const second: RequestMessage[] = [
          ...first,
          {
            role: 'assistant',
            parts: [
              {
                kind: 'toolCall',
                callId: 'call_bench',
                name: 'read_file',
                input: { filePath: 'src/math.ts' },
              },
            ],
          },
          { role: 'user', parts: [{ kind: 'toolResult', callId: 'call_bench', texts: [FILE] }] },
        ];
        const cli2 = toCliPrompt(
          toolTurns(second, nonce, () => false),
          () => false,
          undefined,
          toolOptions,
        );
        const two = await backend.structured(cli2);
        const final = two.step.ok ? withEnvelope(two.step, two.raw, offered) : { step: two.step };
        const step2: Step = {
          ...final.step,
          namesAdd: final.message !== undefined ? /\badd\b/.test(final.message) : undefined,
        };
        // The tools are offered and the question needs none: the model should just answer.
        const plainQuestion: RequestMessage[] = [
          { role: 'system', parts: [{ kind: 'text', text: system }] },
          { role: 'user', parts: [{ kind: 'text', text: NO_TOOL_QUERY }] },
        ];
        const cli3 = toCliPrompt(
          toolTurns(plainQuestion, nonce, () => false),
          () => false,
          undefined,
          toolOptions,
        );
        const three = await backend.structured(cli3);
        const answered = three.step.ok
          ? withEnvelope(three.step, three.raw, offered)
          : { step: three.step };
        const noTool: Step = {
          ...answered.step,
          answersHttp:
            answered.message !== undefined ? /hypertext/i.test(answered.message) : undefined,
        };
        // Ask baseline: the same question with the file attached, no tools.
        let askStep: Step | undefined;
        if (!skipAsk) {
          const askTurns: ChatTurn[] = [
            { role: 'system', text: system },
            { role: 'user', text: `${QUERY}\n\n// filepath: src/math.ts\n${FILE}` },
          ];
          const ask = await backend.plain(toCliPrompt(askTurns, () => false));
          askStep = {
            ...ask.step,
            namesAdd: ask.text !== undefined ? /\badd\b/.test(ask.text) : undefined,
          };
        }
        const row = { backend: backend.name, sample, step1, step2, noTool, ask: askStep };
        rows.push(row);
        console.error(`[bench:tools] ${JSON.stringify(row)}`);
      }
    }
  } finally {
    registry.dispose();
  }

  const summary: Record<string, unknown> = {};
  for (const name of ['claude', 'codex']) {
    const mine = rows.filter((r) => r.backend === name) as {
      step1: Step;
      step2: Step;
      noTool: Step;
      ask?: Step;
    }[];
    if (mine.length === 0) continue;
    const pick = (
      key: 'step1' | 'step2' | 'noTool' | 'ask',
      field: 'wallMs' | 'inputTokens' | 'outputTokens' | 'cachedTokens',
    ) => median(mine.map((r) => r[key]?.[field]).filter((v): v is number => typeof v === 'number'));
    const noCall = (step: Step): boolean => step.ok && step.calls?.length === 0;
    // Gate G1 (phase-6-step-cost.md D5): the smallest share, so one miss shows. Undefined, and so
    // a failed gate, when a sample has no first-call numbers (Codex has none).
    const shares = mine.map((r) =>
      r.step2.firstCall && r.step2.firstCall.inputTokens > 0
        ? r.step2.firstCall.cachedTokens / r.step2.firstCall.inputTokens
        : undefined,
    );
    summary[name] = {
      samples: mine.length,
      step2FirstCallCachedShare: shares.every((share) => share !== undefined)
        ? Math.min(...shares)
        : undefined,
      step1Ok: mine.filter(
        (r) => r.step1.ok && r.step1.readsFile && (name !== 'claude' || r.step1.apiCalls === 1),
      ).length,
      step2Ok: mine.filter((r) => noCall(r.step2) && r.step2.namesAdd).length,
      noToolOk: mine.filter((r) => noCall(r.noTool) && r.noTool.answersHttp).length,
      askOk: mine.filter((r) => r.ask?.ok && r.ask.namesAdd).length,
      p50: {
        step1: {
          wallMs: pick('step1', 'wallMs'),
          inputTokens: pick('step1', 'inputTokens'),
          outputTokens: pick('step1', 'outputTokens'),
        },
        step2: {
          wallMs: pick('step2', 'wallMs'),
          inputTokens: pick('step2', 'inputTokens'),
          outputTokens: pick('step2', 'outputTokens'),
        },
        noTool: {
          wallMs: pick('noTool', 'wallMs'),
          inputTokens: pick('noTool', 'inputTokens'),
          outputTokens: pick('noTool', 'outputTokens'),
        },
        ask: {
          wallMs: pick('ask', 'wallMs'),
          inputTokens: pick('ask', 'inputTokens'),
          outputTokens: pick('ask', 'outputTokens'),
        },
      },
      promptChars: {
        step1: mine[0]!.step1.promptChars,
        step2: mine[0]!.step2.promptChars,
        noTool: mine[0]!.noTool.promptChars,
        ask: mine[0]!.ask?.promptChars,
      },
    };
  }
  const result = {
    generatedAt: new Date().toISOString(),
    models: { claude: CLAUDE_MODEL, codex: codexModel },
    codexEffort,
    size,
    catalogueChars: tools.reduce(
      (sum, t) => sum + t.name.length + t.description.length + JSON.stringify(t.inputSchema).length,
      0,
    ),
    summary,
    rows,
  };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`written: ${out}`);
  console.log(
    '| Backend | Step | p50 wall | p50 input tokens | p50 output tokens | prompt chars | ok |',
  );
  console.log('|---|---|---|---|---|---|---|');
  for (const [name, value] of Object.entries(summary)) {
    const s = value as {
      samples: number;
      step2FirstCallCachedShare?: number;
      step1Ok: number;
      step2Ok: number;
      noToolOk: number;
      askOk: number;
      p50: Record<string, { wallMs?: number; inputTokens?: number; outputTokens?: number }>;
      promptChars: Record<string, number>;
    };
    const ok: Record<string, number> = {
      step1: s.step1Ok,
      step2: s.step2Ok,
      noTool: s.noToolOk,
      ask: s.askOk,
    };
    for (const step of ['step1', 'step2', 'noTool', ...(skipAsk ? [] : ['ask'])]) {
      const p = s.p50[step]!;
      console.log(
        `| ${name} | ${step} | ${p.wallMs !== undefined ? (p.wallMs / 1000).toFixed(1) : '–'} s | ${p.inputTokens ?? '–'} | ${p.outputTokens ?? '–'} | ${s.promptChars[step]} | ${ok[step]}/${s.samples} |`,
      );
    }
    if (s.step2FirstCallCachedShare !== undefined) {
      const percent = (s.step2FirstCallCachedShare * 100).toFixed(1);
      console.log(`${name}: step 2's first API call read at least ${percent} % from the cache`);
    }
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
