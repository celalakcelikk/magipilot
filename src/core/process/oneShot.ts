// One-shot helpers that run a CLI in an empty private directory and collect its parsed output.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CliFailure } from '../backends/failures';
import { buildCodexArgs, type CodexArgsOptions } from './cliArgs';
import { ClaudeStreamReader } from './claudeStream';
import { CodexJsonlReader } from './codexJsonl';
import { prepareToolFree } from './codexToolFree';
import type { ProcessRegistry, ProcessResult } from './runner';

export interface ClaudeRunOptions {
  args: readonly string[];
  prompt: string;
  timeoutMs: number;
  /** CLI executable (default `claude`). */
  command?: string;
  env?: NodeJS.ProcessEnv;
  /** Use an existing directory as cwd (cli-verify plants files there); otherwise a fresh empty one. */
  cwd?: string;
  /** Collects raw stdout lines (fixtures). */
  rawLines?: string[];
  /** Called with every partial text chunk (streaming callers). */
  onTextDelta?: (text: string) => void;
  signal?: AbortSignal;
}

export interface ClaudeRunResult {
  reader: ClaudeStreamReader;
  process: ProcessResult;
  startedAt: number;
  promptSentAt: number;
  endedAt: number;
}

export async function runClaudeOnce(
  registry: ProcessRegistry,
  options: ClaudeRunOptions,
): Promise<ClaudeRunResult> {
  const cwd = options.cwd ?? registry.makeDir('magipilot-claude-');
  const reader = new ClaudeStreamReader(options.onTextDelta);
  try {
    const handle = registry.start(options.command ?? 'claude', options.args, {
      cwd,
      env: options.env,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      onLine: (line, at) => {
        options.rawLines?.push(line);
        reader.push(line, at);
      },
    });
    const promptSentAt = Date.now();
    handle.end(options.prompt);
    const result = await handle.done;
    return {
      reader,
      process: result,
      startedAt: handle.startedAt,
      promptSentAt,
      endedAt: Date.now(),
    };
  } finally {
    if (options.cwd === undefined) registry.releaseDir(cwd);
  }
}

export interface ClaudeSystemFileOptions extends Omit<ClaudeRunOptions, 'args' | 'cwd'> {
  /** Written to a private file for `--system-prompt-file`; removed when the run ends. */
  system: string;
  /** The arguments for that file. */
  args: (systemPrompt: { file: string }) => string[];
}

/**
 * `runClaudeOnce` with the system prompt in a file (phase-6-step-cost.md D1, D6). The file sits in
 * a private directory of its own, never in the CLI's empty cwd, and is gone when this settles,
 * whatever the outcome. Only a killed extension host leaves it behind.
 */
export async function runClaudeWithSystemFile(
  registry: ProcessRegistry,
  options: ClaudeSystemFileOptions,
): Promise<ClaudeRunResult> {
  const { system, args, ...run } = options;
  const dir = registry.makeDir('magipilot-claude-system-');
  try {
    const file = join(dir, 'system.md');
    writeFileSync(file, system, { mode: 0o600 });
    return await runClaudeOnce(registry, { ...run, args: args({ file }) });
  } finally {
    registry.releaseDir(dir);
  }
}

export interface CodexRunOptions extends Omit<
  CodexArgsOptions,
  'cwd' | 'lastMessagePath' | 'outputSchemaPath' | 'catalogPath'
> {
  prompt: string;
  /**
   * JSON Schema of the final message (`--output-schema`). Written next to the `-o` file, outside
   * the agent's working root (phase-4-tools.md §4).
   */
  outputSchema?: object;
  timeoutMs: number;
  /** CLI executable (default `codex`). */
  command?: string;
  env?: NodeJS.ProcessEnv;
  rawLines?: string[];
  signal?: AbortSignal;
}

export interface CodexRunResult {
  reader: CodexJsonlReader;
  process: ProcessResult;
  /** Content of the `-o` file, if Codex wrote it. */
  lastMessage?: string;
  /** When `codex exec` started, after the preparation. */
  startedAt: number;
  endedAt: number;
  /** The tool-free preparation before `codex exec` (phase-6-codex-isolation.md); 0 without it. */
  prepareMs: number;
  args: string[];
}

/**
 * One `codex exec`. The lean profile runs only with Codex's own tools proven gone: `CliFailure`
 * (`isolation`) otherwise, and also when a native tool item shows up anyway (C7). The check cannot
 * see every tool, and such an answer is not one the docs describe, so the run stops at once.
 */
export async function runCodexOnce(
  registry: ProcessRegistry,
  options: CodexRunOptions,
): Promise<CodexRunResult> {
  const cwd = registry.makeDir('magipilot-codex-');
  // The -o file lives in a sibling directory so the agent's working root stays empty.
  const outDir = registry.makeDir('magipilot-codex-out-');
  const lastMessagePath = join(outDir, 'last-message.txt');
  const reader = new CodexJsonlReader();
  const outputSchemaPath =
    options.outputSchema !== undefined ? join(outDir, 'output-schema.json') : undefined;
  try {
    const command = options.command ?? 'codex';
    const preparing = Date.now();
    const catalogPath =
      (options.profile ?? 'lean') === 'lean'
        ? await prepareToolFree(registry, {
            command,
            model: options.model,
            effort: options.effort,
            dir: outDir,
            env: options.env,
            signal: options.signal,
          })
        : undefined;
    const prepareMs = catalogPath !== undefined ? Date.now() - preparing : 0;
    // The preparation awaits; a request stopped meanwhile must not reach the CLI (B4-I001).
    if (options.signal?.aborted) throw new Error('Codex CLI backend: aborted');
    const args = buildCodexArgs({
      ...options,
      cwd,
      lastMessagePath,
      outputSchemaPath,
      catalogPath,
    });
    if (outputSchemaPath !== undefined) {
      writeFileSync(outputSchemaPath, JSON.stringify(options.outputSchema));
    }
    const handle = registry.start(command, args, {
      cwd,
      env: options.env,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      onLine: (line, at) => {
        options.rawLines?.push(line);
        reader.push(line, at);
        if (reader.nativeToolSeen && catalogPath !== undefined) handle.kill();
      },
    });
    // Codex waits for EOF on stdin when the prompt is "-": always write and close.
    handle.end(options.prompt);
    const result = await handle.done;
    if (reader.nativeToolSeen && catalogPath !== undefined) {
      throw new CliFailure('codex', 'isolation', 'native tool item');
    }
    const lastMessage = existsSync(lastMessagePath)
      ? readFileSync(lastMessagePath, 'utf8')
      : undefined;
    return {
      reader,
      process: result,
      lastMessage,
      startedAt: handle.startedAt,
      endedAt: Date.now(),
      prepareMs,
      args,
    };
  } finally {
    registry.releaseDir(cwd);
    registry.releaseDir(outDir);
  }
}
