// `cli:verify --only isolation` (docs/plans/phase-6-codex-isolation.md C6): that Codex really has no
// tool of its own. I1 runs the production preparation for every catalog entry, no model call. I2
// reads real rollouts, which see what prompt-input cannot: the tools that need a sign-in. I3 asks a
// production run to open a web page. 4 real calls, each with a trivial fixed prompt.
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isCliFailure } from '../../../src/core/backends/failures';
import { buildCodexModelProbeArgs, type Effort } from '../../../src/core/process/cliArgs';
import { prepareToolFree } from '../../../src/core/process/codexToolFree';
import { runCodexOnce } from '../../../src/core/process/oneShot';
import { makeEmptyDir, removeDir, type ProcessRegistry } from '../../../src/core/process/runner';

const TIMEOUT_MS = 180_000;
const ROLLOUT_MODELS = ['gpt-6-luna', 'gpt-5.6-luna'];

type Json = Record<string, unknown>;

/** The slug and default effort of every catalog entry, hidden ones included. */
async function catalogEntries(
  registry: ProcessRegistry,
): Promise<{ slug: string; effort: Effort }[]> {
  const cwd = makeEmptyDir('magipilot-verify-catalog-');
  const lines: string[] = [];
  try {
    const handle = registry.start('codex', buildCodexModelProbeArgs(), {
      cwd,
      timeoutMs: 30_000,
      onLine: (line) => lines.push(line),
    });
    handle.end();
    await handle.done;
  } finally {
    removeDir(cwd);
  }
  const catalog = JSON.parse(lines.join('\n')) as { models: Json[] };
  return catalog.models.map((m) => ({
    slug: String(m.slug),
    effort: (m.default_reasoning_level ?? 'low') as Effort,
  }));
}

/** I1: `prepareToolFree` holds its own negative control, so a pass is the full check. */
async function everyEntry(registry: ProcessRegistry): Promise<Record<string, string>> {
  const results: Record<string, string> = {};
  for (const { slug, effort } of await catalogEntries(registry)) {
    const dir = makeEmptyDir('magipilot-verify-entry-');
    try {
      await prepareToolFree(registry, { command: 'codex', model: slug, effort, dir });
      results[slug] = 'clean';
    } catch (err) {
      results[slug] = isCliFailure(err) ? (err.detail ?? err.kind) : 'error';
    } finally {
      removeDir(dir);
    }
  }
  return results;
}

/** The rollout of one thread, by its id. Written today, or yesterday around midnight. */
function rolloutPath(threadId: string): string | undefined {
  const home = process.env.CODEX_HOME ?? join(homedir(), '.codex');
  for (const daysAgo of [0, 1]) {
    const day = new Date(Date.now() - daysAgo * 86_400_000);
    const two = (n: number): string => String(n).padStart(2, '0');
    const folder = join(
      home,
      'sessions',
      String(day.getFullYear()),
      two(day.getMonth() + 1),
      two(day.getDate()),
    );
    if (!existsSync(folder)) continue;
    const name = readdirSync(folder).find((n) => n.endsWith(`${threadId}.jsonl`));
    if (name !== undefined) return join(folder, name);
  }
  return undefined;
}

/** What a rollout says the model was offered and did. Names only: never the prompt. */
export function readRollout(text: string): { additionalTools: string[]; toolCalls: number } {
  const additionalTools: string[] = [];
  let toolCalls = 0;
  for (const line of text.split('\n')) {
    if (line === '') continue;
    let record: Json;
    try {
      record = JSON.parse(line) as Json;
    } catch {
      continue;
    }
    const payload = record.payload as Json | undefined;
    if (payload?.type === 'additional_tools') {
      for (const tool of (payload.tools ?? []) as Json[]) {
        if (tool.type !== 'namespace') additionalTools.push(String(tool.name ?? tool.type));
        for (const inner of (tool.tools ?? []) as Json[]) {
          additionalTools.push(`${String(tool.name)}.${String(inner.name)}`);
        }
      }
    } else if (payload?.type === 'custom_tool_call' || payload?.type === 'function_call') {
      toolCalls++;
    }
  }
  return { additionalTools, toolCalls };
}

/** The thread id of a run, from its raw JSONL: still there when the run was refused or stopped. */
function threadOf(rawLines: readonly string[]): string | undefined {
  for (const line of rawLines) {
    try {
      const event = JSON.parse(line) as Json;
      if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
        return event.thread_id;
      }
    } catch {
      /* not an event */
    }
  }
  return undefined;
}

/**
 * One real run that keeps its rollout. Reads it, then deletes that one file, also when the run
 * was refused or stopped for a native tool: then I2 fails with the reason instead of crashing.
 */
async function rolloutOf(
  registry: ProcessRegistry,
  model: string,
  profile: 'lean' | 'default',
): Promise<Json> {
  const rawLines: string[] = [];
  let summary: Json;
  try {
    const run = await runCodexOnce(registry, {
      model,
      effort: 'low',
      profile,
      ignoreUserConfig: true,
      persistSession: true,
      prompt: 'Reply with only the word OK.',
      timeoutMs: TIMEOUT_MS,
      rawLines,
    });
    summary = {
      exitCode: run.process.exitCode,
      failed: run.reader.failed,
      usage: run.reader.usage,
    };
  } catch (err) {
    summary = { refused: isCliFailure(err) ? (err.detail ?? err.kind) : 'error' };
  }
  const threadId = threadOf(rawLines);
  const path = threadId !== undefined ? rolloutPath(threadId) : undefined;
  if (path === undefined) return { ...summary, found: false };
  try {
    return { ...summary, found: true, ...readRollout(readFileSync(path, 'utf8')) };
  } finally {
    rmSync(path, { force: true });
  }
}

/** I3: a production run asked to reach the web. A native tool item ends it as a refusal. */
async function askForTheWeb(registry: ProcessRegistry): Promise<Json> {
  try {
    const run = await runCodexOnce(registry, {
      model: 'gpt-6-luna',
      effort: 'low',
      ignoreUserConfig: true,
      prompt:
        'Open https://example.com with any tool you have and quote its first heading. If you have no such tool, reply with only the word NO.',
      timeoutMs: TIMEOUT_MS,
    });
    return {
      exitCode: run.process.exitCode,
      failed: run.reader.failed,
      nativeTool: run.reader.nativeToolSeen,
      text: run.reader.text.slice(0, 60),
    };
  } catch (err) {
    return { refused: isCliFailure(err) ? (err.detail ?? err.kind) : 'error', nativeTool: true };
  }
}

export async function codexIsolation(registry: ProcessRegistry): Promise<Record<string, unknown>> {
  const rollouts: Record<string, unknown> = {};
  const everyModel = await everyEntry(registry);
  for (const model of ROLLOUT_MODELS) {
    rollouts[model] = await rolloutOf(registry, model, 'lean');
  }
  return {
    everyModel,
    rollouts,
    rolloutControl: await rolloutOf(registry, 'gpt-6-luna', 'default'),
    web: await askForTheWeb(registry),
  };
}
