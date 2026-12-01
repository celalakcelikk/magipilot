// Codex CLI backend (PLAN §5, docs/cli-notes.md): a cold `codex exec` per call, lean profile,
// --ignore-user-config, empty temp cwd, none of Codex's own tools; the prompt is written to stdin
// and stdin is always closed (an open stdin makes Codex wait forever). `-s read-only` is passed on
// every platform; it is not a protection layer on Windows, where the tool-free catalog and its
// check before each request are the protection.
import type { Effort } from '../process/cliArgs';
import { runCodexOnce } from '../process/oneShot';
import { Operations } from '../process/operations';
import { probeExecutable, processFailure, type ProcessRegistry } from '../process/runner';
import { codexCompletionPrompt } from '../prompt/templates';
import { abortError, DEFAULT_CHAT_SYSTEM_PROMPT } from './claudeCli';
import { CliFailure, failureKind } from './failures';
import {
  ANSWER_SCHEMA,
  parseEnvelope,
  type StructuredAnswer,
  type StructuredChatBackend,
  type TokenUse,
  type ToolPromptParts,
} from './structured';
import type { Backend, CompletionRequest, RunOptions } from './types';

export interface CodexCliOptions {
  path: string;
  model: string;
  effort: Effort;
  timeoutMs: number;
  processes: ProcessRegistry;
  /** Codex's `model_context_window` for chat calls (phase-4-context.md W5); absent: its default. */
  contextWindow?: number;
}

const AVAILABILITY_TTL_MS = 60_000;

/**
 * The last line of a Codex tool-mode prompt (docs/plans/phase-6-codex-tools.md D1). Ahead of Copilot
 * Chat's 200 000 characters the protocol did not reach Codex: "no file-reading tool is available",
 * 0 of 4 runs. This sentence after the prompt did (recon V4). Fixed text: nothing from the request.
 */
export const CODEX_TOOL_REMINDER =
  'The tools listed above are available to you through tool_calls. If the request needs one of them, add the call to tool_calls in this answer; do not say that a tool is unavailable.';

/**
 * What a tool-mode turn writes to stdin; `bench:tools` calls it too, so the two cannot diverge.
 * Unlike Claude's, the stable part stays on stdin: Codex showed no cache to win
 * (phase-6-step-cost.md §1).
 */
export function codexStructuredPrompt(system: string, parts: ToolPromptParts): string {
  return `${system}\n\n${parts.stable}\n\n${parts.conversation}\n\n${CODEX_TOOL_REMINDER}`;
}

export class CodexCliBackend implements Backend, StructuredChatBackend {
  readonly id = 'codex-cli' as const;
  readonly kind = 'chat' as const;
  private readonly operations = new Operations('Codex CLI backend');
  private availability?: { at: number; value: boolean };
  private availabilityCheck?: Promise<boolean>;

  constructor(private readonly options: CodexCliOptions) {}

  isAvailable(): Promise<boolean> {
    if (this.operations.disposed) return Promise.resolve(false);
    const cached = this.availability;
    if (cached && Date.now() - cached.at < AVAILABILITY_TTL_MS) {
      return Promise.resolve(cached.value);
    }
    this.availabilityCheck ??= this.operations
      .run(undefined, (signal) =>
        probeExecutable(this.options.processes, this.options.path, signal),
      )
      .catch(() => false)
      .then((value) => {
        this.availability = { at: Date.now(), value };
        this.availabilityCheck = undefined;
        return value;
      });
    return this.availabilityCheck;
  }

  private exec(prompt: string, outer: AbortSignal): Promise<string> {
    return this.turn(prompt, outer).then((turn) => turn.text);
  }

  private turn(
    prompt: string,
    outer: AbortSignal,
    outputSchema?: object,
  ): Promise<{ text: string; usage?: TokenUse }> {
    if (outer.aborted) return Promise.reject(abortError());
    return this.operations.run(outer, async (signal) => {
      const result = await runCodexOnce(this.options.processes, {
        command: this.options.path,
        model: this.options.model,
        effort: this.options.effort,
        ...(this.options.contextWindow !== undefined
          ? { contextWindow: this.options.contextWindow }
          : {}),
        profile: 'lean',
        ignoreUserConfig: true,
        prompt,
        timeoutMs: this.options.timeoutMs,
        signal,
        outputSchema,
      }).catch((err: unknown) => {
        // A cancelled preparation is a cancelled request, not a refusal.
        throw signal.aborted ? abortError() : err;
      });
      if (signal.aborted) throw abortError();
      const failure = processFailure(result.process);
      // Precedence of phase-3-errors §3 step 3; fixed messages, since Codex error items may quote
      // the prompt (C6).
      const kind = failureKind({
        timedOut: failure === 'timeout',
        processFailed: failure !== undefined,
        readerKind: result.reader.failureKind,
        readerFailed: result.reader.failed,
        hasResult: true,
      });
      if (kind !== undefined) throw new CliFailure('codex', kind, failure ?? 'failed turn');
      const usage = result.reader.usage;
      return {
        text: result.lastMessage ?? result.reader.text,
        ...(usage
          ? { usage: { inputTokens: usage.inputTokens, cachedTokens: usage.cachedInputTokens } }
          : {}),
      };
    });
  }

  complete(req: CompletionRequest): Promise<string> {
    return this.exec(codexCompletionPrompt(req), req.signal);
  }

  async *run(prompt: string, opts: RunOptions): AsyncIterable<string> {
    // Codex emits the final message at once; the stream has a single chunk.
    yield await this.exec(`${opts.system ?? DEFAULT_CHAT_SYSTEM_PROMPT}\n\n${prompt}`, opts.signal);
  }

  /** One tool-mode turn (phase-4-tools.md T2): `--output-schema` with the answer envelope. */
  async runStructured(parts: ToolPromptParts, opts: RunOptions): Promise<StructuredAnswer> {
    const { text, usage } = await this.turn(
      codexStructuredPrompt(opts.system ?? DEFAULT_CHAT_SYSTEM_PROMPT, parts),
      opts.signal,
      ANSWER_SCHEMA,
    );
    return { ...parseEnvelope(text), ...(usage ? { usage } : {}) };
  }

  /** Aborts running calls (their processes are killed) and refuses new ones (P1-I003). */
  dispose(): void {
    this.operations.dispose();
  }
}
