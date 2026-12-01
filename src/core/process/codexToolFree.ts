// Codex without its own tools (docs/plans/phase-6-codex-isolation.md). The model catalog forces a
// native tool mode that no flag overrides, so each run gets a private one-model catalog patched from
// the installed CLI's own `codex debug models`. Before the run, `codex debug prompt-input` must show
// that the model gets no tool. Only that evidence starts a run; everything else refuses (D1, D6).
// Neither command is a model call, and neither sees anything of the request. vscode-free.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CliFailure } from '../backends/failures';
import { buildCodexModelProbeArgs, buildCodexPromptInputArgs, type Effort } from './cliArgs';
import type { ProcessRegistry, ProcessResult } from './runner';

export const TOOL_FREE_TIMEOUT_MS = 10_000;
/** The catalog was 685 026 characters on 2026-11-06; far more is not read. */
const MAX_OUTPUT_CHARS = 8 * 1024 * 1024;
/** What Codex 0.164.0 prints when it refuses our flags or catalog (R5, R7). */
const REFUSED_BY_CLI = /Unknown feature flag|failed to parse model_catalog_json/;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function catalogEntry(raw: string, model: string): Json | undefined {
  const catalog = parsed(raw);
  if (!isObject(catalog) || !Array.isArray(catalog.models)) return undefined;
  const entry: unknown = catalog.models.find((m) => isObject(m) && m.slug === model);
  return isObject(entry) ? entry : undefined;
}

/**
 * The one-entry catalog with the entry as Codex has it: the check's negative control. It needs the
 * entry, not "no catalog": an empty CODEX_HOME knows only the models built into the CLI, and an
 * unknown model lists no tools, so `gpt-6.1-terra` would fail the control (phase-6 B4, R10).
 */
export function unpatchedCatalog(raw: string, model: string): string | undefined {
  const entry = catalogEntry(raw, model);
  return entry === undefined ? undefined : JSON.stringify({ models: [entry] });
}

/**
 * The one-entry catalog for `model`, or undefined when `raw` does not hold it. Only the tool fields
 * change; the rest of the entry stays whole (D3). `null` is refused for the two deleted keys.
 */
export function toolFreeCatalog(raw: string, model: string): string | undefined {
  const entry = catalogEntry(raw, model);
  if (entry === undefined) return undefined;
  const { multi_agent_version: _version, apply_patch_tool_type: _patch, ...kept } = entry;
  return JSON.stringify({
    models: [
      {
        ...kept,
        tool_mode: 'direct',
        supports_search_tool: false,
        experimental_supported_tools: [],
      },
    ],
  });
}

/**
 * The tools a prompt-input output lists, or undefined when its shape is unknown: a list of items
 * with at least one message. A renamed tool item would read as "no tools"; the check's negative
 * control is what catches that.
 */
export function toolsInPromptInput(stdout: string): string[] | undefined {
  const items = parsed(stdout);
  if (!Array.isArray(items) || !items.every(isObject)) return undefined;
  if (!items.some((item) => item.type === 'message')) return undefined;
  const names: string[] = [];
  for (const item of items) {
    if (item.type !== 'additional_tools') continue;
    if (!Array.isArray(item.tools)) return undefined;
    for (const tool of item.tools as unknown[]) {
      if (!isObject(tool)) return undefined;
      if (tool.type === 'namespace' && Array.isArray(tool.tools)) {
        for (const inner of tool.tools as unknown[]) {
          names.push(`${String(tool.name)}.${String(isObject(inner) ? inner.name : inner)}`);
        }
      } else {
        names.push(String(tool.name ?? tool.type));
      }
    }
  }
  return names;
}

export interface ToolFreeOptions {
  command: string;
  model: string;
  effort: Effort;
  /** Private folder that receives the catalog, outside the agent's working root. */
  dir: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Per command (default `TOOL_FREE_TIMEOUT_MS`). */
  timeoutMs?: number;
}

function refused(detail: string): CliFailure {
  return new CliFailure('codex', 'isolation', detail);
}

/** A command's whole stdout, in an empty private folder, killed by a timeout or the signal. */
async function capture(
  registry: ProcessRegistry,
  args: readonly string[],
  options: ToolFreeOptions,
  env: NodeJS.ProcessEnv | undefined,
): Promise<{ result: ProcessResult; stdout: string }> {
  const cwd = registry.makeDir('magipilot-codex-check-');
  try {
    const lines: string[] = [];
    const handle = registry.start(options.command, args, {
      cwd,
      env,
      timeoutMs: options.timeoutMs ?? TOOL_FREE_TIMEOUT_MS,
      signal: options.signal,
      maxStdoutChars: MAX_OUTPUT_CHARS,
      onLine: (line) => lines.push(line),
    });
    handle.end();
    const result = await handle.done;
    // An overflow is killed, so it never reads as clean: its exit is not 0.
    return { result, stdout: result.stdoutOverflow ? '' : lines.join('\n') };
  } finally {
    registry.releaseDir(cwd);
  }
}

function notStarted(result: ProcessResult): boolean {
  return result.exitCode === null && result.signal === null && !result.timedOut && !result.aborted;
}

/** The tools one prompt-input run lists, each run in an empty CODEX_HOME: no config, no auth file. */
async function listTools(
  registry: ProcessRegistry,
  options: ToolFreeOptions,
  catalogPath: string,
): Promise<string[]> {
  const home = registry.makeDir('magipilot-codex-home-');
  try {
    const { result, stdout } = await capture(
      registry,
      buildCodexPromptInputArgs(options.model, options.effort, catalogPath),
      options,
      { ...(options.env ?? process.env), CODEX_HOME: home },
    );
    if (result.timedOut) throw refused('tool check timed out');
    if (result.exitCode !== 0) {
      throw refused(
        REFUSED_BY_CLI.test(result.stderrTail) ? 'flags refused by the CLI' : 'tool check failed',
      );
    }
    const names = toolsInPromptInput(stdout);
    if (names === undefined) throw refused('tool check unreadable');
    return names;
  } finally {
    registry.releaseDir(home);
  }
}

/**
 * Writes the private catalog into `options.dir` and proves it: with it the model gets no tool, and
 * with the same entry unpatched the same reader sees some. Returns the catalog's path, or throws a
 * `CliFailure`.
 */
export async function prepareToolFree(
  registry: ProcessRegistry,
  options: ToolFreeOptions,
): Promise<string> {
  const { result, stdout } = await capture(
    registry,
    buildCodexModelProbeArgs(),
    options,
    options.env,
  );
  if (notStarted(result)) throw new CliFailure('codex', 'not-installed', 'catalog not read');
  if (result.timedOut) throw refused('catalog timed out');
  if (result.exitCode !== 0) throw refused('catalog not read');
  const catalog = toolFreeCatalog(stdout, options.model);
  const original = unpatchedCatalog(stdout, options.model);
  if (catalog === undefined || original === undefined) throw refused('model not in catalog');
  const path = join(options.dir, 'model-catalog.json');
  const controlPath = join(options.dir, 'model-catalog-control.json');
  try {
    writeFileSync(path, catalog, { mode: 0o600 });
    writeFileSync(controlPath, original, { mode: 0o600 });
  } catch {
    throw refused('catalog not written');
  }
  // Settled, not raced: neither process nor its empty home outlives a refusal (C5).
  const [patched, control] = await Promise.allSettled([
    listTools(registry, options, path),
    listTools(registry, options, controlPath),
  ]);
  if (patched.status === 'rejected') throw patched.reason;
  if (control.status === 'rejected') throw control.reason;
  if (patched.value.length > 0) throw refused('tools still listed');
  if (control.value.length === 0) throw refused('tool check saw no tools');
  return path;
}
