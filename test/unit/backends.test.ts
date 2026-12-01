// ClaudeCliBackend / CodexCliBackend against the fake CLI (test/fixtures/fake-cli/fake-cli.mjs).
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLAUDE_TOOL_REMINDER,
  ClaudeCliBackend,
  type ClaudeCliOptions,
} from '../../src/core/backends/claudeCli';
import {
  CODEX_TOOL_REMINDER,
  CodexCliBackend,
  codexStructuredPrompt,
} from '../../src/core/backends/codexCli';
import { failureMessage } from '../../src/core/backends/failures';
import type { CompletionRequest } from '../../src/core/backends/types';
import { isGroupAlive, ProcessRegistry, sleep } from '../../src/core/process/runner';
import { fakeCliCommand } from '../../scripts/lib/fakeCli.mjs';
import { broadEntries, broadGroupNames } from './helpers/acl';

// T12: every test here starts the fake CLI.
vi.setConfig({ testTimeout: 10_000 });

// The .mjs on POSIX, out/test/fake-cli/fake-cli.exe on win32 (docs/plans/phase-5-windows.md T2).
const FAKE = fakeCliCommand(resolve(__dirname, '../..'));

interface LogEntry {
  pid: number;
  args: string[];
  cwd: string;
  cwdEntries: string[];
  stdinEnded: boolean;
  stdinChars: number;
  stdinSha256: string;
  answered: boolean;
}

let logDir: string;
let logFile: string;
let registry: ProcessRegistry;
const backends: { dispose(): void }[] = [];

beforeEach(() => {
  logDir = mkdtempSync(join(tmpdir(), 'magipilot-fake-log-'));
  logFile = join(logDir, 'log.jsonl');
  process.env.FAKE_CLI_LOG = logFile;
  process.env.FAKE_CLI_MODE = 'ok';
  // win32: the fake reports the ACL of the private files it is given (T9).
  process.env.FAKE_CLI_ACL = '1';
  delete process.env.FAKE_CLI_TEXT;
  registry = new ProcessRegistry();
});

afterEach(() => {
  for (const backend of backends.splice(0)) backend.dispose();
  registry.dispose();
  rmSync(logDir, { recursive: true, force: true });
  delete process.env.FAKE_CLI_LOG;
  delete process.env.FAKE_CLI_MODE;
  delete process.env.FAKE_CLI_ACL;
});

/**
 * A4: a CLI's cwd lies inside the native real temp folder and outside the workspace (rule 1).
 * The folder is gone by now, so the comparison is on the path the fake reported. Either spelling
 * of the temp folder counts: macOS reports the real path (`/private/var/…`), while a Windows
 * runner whose user name is long reports the 8.3 short form of that name (`RUNNER~1`), as
 * `tmpdir()` returns it, which the native real path expands.
 */
function expectPrivateCwd(cwd: string): void {
  const inside = (folder: string): boolean => {
    const rel = relative(folder, cwd);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  };
  expect(inside(tmpdir()) || inside(realpathSync.native(tmpdir())), cwd).toBe(true);
  expect(inside(process.cwd()), cwd).toBe(false);
}

function entries(): LogEntry[] {
  try {
    return readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LogEntry);
  } catch {
    return [];
  }
}

/** The `codex exec` calls, without the preparation's `debug` commands. */
function execEntries(): LogEntry[] {
  return entries().filter((entry) => entry.args[0] === 'exec');
}

function request(signal: AbortSignal = new AbortController().signal): CompletionRequest {
  return {
    prefix: 'function add(a: number, b: number) {\n  return ',
    suffix: '\n}\n',
    languageId: 'typescript',
    filePath: 'src/add.ts',
    snippets: [],
    maxTokens: 64,
    signal,
  };
}

function claude(overrides: Partial<ClaudeCliOptions> = {}): ClaudeCliBackend {
  const backend = new ClaudeCliBackend({
    path: FAKE,
    model: 'haiku',
    effort: 'low',
    warmPoolSize: 0,
    disableNonessentialTraffic: true,
    timeoutMs: 10_000,
    processes: registry,
    ...overrides,
  });
  backends.push(backend);
  return backend;
}

function codex(timeoutMs = 10_000): CodexCliBackend {
  const backend = new CodexCliBackend({
    path: FAKE,
    model: 'gpt-6-luna',
    effort: 'low',
    timeoutMs,
    processes: registry,
  });
  backends.push(backend);
  return backend;
}

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not reached');
    await sleep(20);
  }
}

describe('ClaudeCliBackend (fake CLI)', () => {
  it('cold: returns the raw text; isolated args, empty temp cwd, stdin closed', async () => {
    expect(await claude().complete(request())).toBe('a + b;');
    const [entry] = entries();
    expect(entry!.stdinEnded).toBe(true);
    expect(entry!.cwdEntries).toEqual([]);
    expect(entry!.cwd).not.toBe(process.cwd());
    expectPrivateCwd(entry!.cwd);
    const args = entry!.args;
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    for (const flag of ['-p', '--no-session-persistence', '--safe-mode', '--strict-mcp-config']) {
      expect(args).toContain(flag);
    }
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
    expect(args[args.indexOf('--model') + 1]).toBe('haiku');
    expect(registry.leakedPids()).toEqual([]);
  });

  it('warm: uses a pre-started stream-json process and starts a replacement', async () => {
    const backend = claude({ warmPoolSize: 1 });
    backend.prime();
    await sleep(300);
    expect(await backend.complete(request())).toBe('a + b;');
    const used = entries().find((e) => e.answered)!;
    expect(used.args).toContain('--input-format');
    await waitFor(() => entries().some((e) => e.pid === used.pid && e.stdinEnded));
    // The replacement spare is alive and waiting; dispose stops it.
    expect(registry.startedCount).toBe(2);
    backend.dispose();
    await waitFor(() => registry.leakedPids().length === 0);
  });

  it('rejects on timeout and kills the process', async () => {
    process.env.FAKE_CLI_MODE = 'hang';
    const startedAt = Date.now();
    await expect(claude({ timeoutMs: 400 }).complete(request())).rejects.toMatchObject({
      kind: 'timeout',
    });
    expect(Date.now() - startedAt).toBeLessThan(5000);
    expect(registry.leakedPids()).toEqual([]);
  });

  it('warm: rejects on timeout and kills the process', async () => {
    process.env.FAKE_CLI_MODE = 'hang';
    const backend = claude({ warmPoolSize: 1, timeoutMs: 400 });
    await expect(backend.complete(request())).rejects.toMatchObject({ kind: 'timeout' });
    const hung = entries()[0]!;
    await waitFor(() => !isGroupAlive(hung.pid));
  });

  it('a non-zero exit after a result event is a failure (Faz 0 P0-R2-001)', async () => {
    process.env.FAKE_CLI_MODE = 'exit-after-result';
    await expect(claude().complete(request())).rejects.toMatchObject({
      kind: 'other',
      detail: 'exit 3',
    });
  });

  it('an error result is a failure', async () => {
    process.env.FAKE_CLI_MODE = 'error-result';
    await expect(claude().complete(request())).rejects.toMatchObject({
      kind: 'other',
      message: failureMessage('claude', 'other'),
    });
  });

  for (const warmPoolSize of [0, 1]) {
    it(`abort kills the process (warmPoolSize ${warmPoolSize})`, async () => {
      process.env.FAKE_CLI_MODE = 'hang';
      const controller = new AbortController();
      const pending = claude({ warmPoolSize }).complete(request(controller.signal));
      await waitFor(() => entries().length > 0);
      const pid = entries()[0]!.pid;
      controller.abort();
      await expect(pending).rejects.toThrow(/aborted/);
      await waitFor(() => !isGroupAlive(pid));
    });
  }

  it('an already aborted request never spawns', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(claude().complete(request(controller.signal))).rejects.toThrow(/aborted/);
    expect(registry.startedCount).toBe(0);
  });

  it('run() streams text deltas', async () => {
    process.env.FAKE_CLI_TEXT = 'hello world';
    const chunks: string[] = [];
    for await (const chunk of claude().run('hi', { signal: new AbortController().signal })) {
      chunks.push(chunk);
    }
    expect(chunks.join('')).toBe('hello world');
    expect(chunks.length).toBeGreaterThan(1);
  });

  it('isAvailable() reflects whether the executable runs', async () => {
    expect(await claude().isAvailable()).toBe(true);
    expect(await claude({ path: join(logDir, 'missing-claude') }).isAvailable()).toBe(false);
  });

  it('isAvailable() runs --version tracked by the registry, in an empty temp dir (P1-I004)', async () => {
    const backend = claude();
    const [first, second] = await Promise.all([backend.isAvailable(), backend.isAvailable()]);
    expect(first && second).toBe(true);
    expect(registry.startedCount).toBe(1); // concurrent checks share one probe
    const [entry] = entries();
    expect(entry!.args).toEqual(['--version']);
    expect(entry!.cwdEntries).toEqual([]);
    expect(entry!.cwd).not.toBe(process.cwd());
  });

  it('warm: an abort right after the call still stops the process taken from the pool (P1-I001)', async () => {
    const backend = claude({ warmPoolSize: 1 });
    backend.prime();
    await sleep(200);
    const controller = new AbortController();
    const pending = backend.complete(request(controller.signal));
    controller.abort(); // before the prompt is written
    await expect(pending).rejects.toThrow(/aborted/);
    // Only the replacement spare may be alive; the taken one is gone.
    await waitFor(() => registry.leakedPids().length === 1);
    backend.dispose();
    await waitFor(() => registry.leakedPids().length === 0);
  });

  it('warm: an abort while waiting for the idle minimum stops the taken process (P1-I001)', async () => {
    const backend = claude({ warmPoolSize: 1, warmPoolMinIdleMs: 1000 });
    const controller = new AbortController();
    const pending = backend.complete(request(controller.signal));
    await sleep(100);
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
    await waitFor(() => registry.leakedPids().length === 1);
    expect(entries().filter((e) => e.answered)).toEqual([]);
  });

  for (const warmPoolSize of [0, 1]) {
    it(`dispose() aborts a running request and refuses new ones (warmPoolSize ${warmPoolSize}, P1-I003)`, async () => {
      process.env.FAKE_CLI_MODE = 'hang';
      const backend = claude({ warmPoolSize });
      const pending = backend.complete(request());
      await waitFor(() => entries().some((e) => e.stdinChars > 0));
      const pid = entries().find((e) => e.stdinChars > 0)!.pid;
      backend.dispose();
      await expect(pending).rejects.toThrow(/aborted/);
      await waitFor(() => !isGroupAlive(pid));
      await expect(backend.complete(request())).rejects.toThrow(/disposed/);
      expect(await backend.isAvailable()).toBe(false);
      await waitFor(() => registry.leakedPids().length === 0);
    });
  }

  it('run(): a consumer that stops early kills the CLI', async () => {
    process.env.FAKE_CLI_TEXT = 'hello world';
    process.env.FAKE_CLI_MODE = 'ok';
    const iterator = claude().run('hi', { signal: new AbortController().signal });
    for await (const chunk of iterator) {
      expect(chunk).toBeTruthy();
      break;
    }
    await waitFor(() => registry.leakedPids().length === 0);
  });

  it('sets CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC only when enabled', () => {
    // Checked on the env the backend passes to spawn (private method).
    const backend = claude();
    expect((backend as unknown as { env(): NodeJS.ProcessEnv }).env()).toMatchObject({
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    });
    const off = claude({ disableNonessentialTraffic: false });
    expect(
      (off as unknown as { env(): NodeJS.ProcessEnv }).env()
        .CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC,
    ).toBe(process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC);
  });
});

describe('CLI error messages are content-free (docs/plans/phase-1-local.md C6, C-AC5)', () => {
  const MARKER = 'PROMPT_ECHO_7f3a';

  afterEach(() => {
    delete process.env.FAKE_CLI_MARKER;
  });

  async function rejection(promise: Promise<unknown>): Promise<string> {
    try {
      await promise;
    } catch (err) {
      return (err as Error).message;
    }
    throw new Error('expected a rejection');
  }

  for (const warmPoolSize of [0, 1]) {
    it(`Claude: stderr of a failing CLI never reaches the error (warmPoolSize ${warmPoolSize})`, async () => {
      process.env.FAKE_CLI_MODE = 'exit-after-result';
      process.env.FAKE_CLI_MARKER = MARKER;
      const message = await rejection(claude({ warmPoolSize }).complete(request()));
      expect(message).toBe(failureMessage('claude', 'other'));
      expect(message).not.toContain(MARKER);
    });

    it(`Claude: an error result's subtype never reaches the error (warmPoolSize ${warmPoolSize}, C-R001)`, async () => {
      process.env.FAKE_CLI_MODE = 'error-result';
      process.env.FAKE_CLI_MARKER = MARKER;
      const message = await rejection(claude({ warmPoolSize }).complete(request()));
      expect(message).toBe(failureMessage('claude', 'other'));
    });
  }

  it('Codex: a failed turn and its stderr never reach the error', async () => {
    process.env.FAKE_CLI_MODE = 'fail-turn';
    process.env.FAKE_CLI_MARKER = MARKER;
    const message = await rejection(codex().complete(request()));
    expect(message).toBe(failureMessage('codex', 'other'));
    expect(message).not.toContain(MARKER);
  });
});

const PARTS = { stable: 'the catalogue', conversation: 'read it' };
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

describe('ClaudeCliBackend in tool mode (fake CLI, phase-6-step-cost.md)', () => {
  interface FileEntry extends LogEntry {
    systemFile?: string;
    systemFileInCwd?: boolean;
    systemFileMode?: number;
    systemFileSha256?: string;
    systemFileAcl?: string;
  }
  const logged = (): FileEntry[] => entries();
  const signal = (): AbortSignal => new AbortController().signal;

  beforeEach(() => {
    process.env.FAKE_CLI_STRUCTURED = JSON.stringify({ message: 'x', tool_calls: [] });
  });

  afterEach(() => {
    delete process.env.FAKE_CLI_STRUCTURED;
    delete process.env.FAKE_CLI_API_USAGE;
    delete process.env.FAKE_CLI_MODE;
  });

  it('puts the stable part in a private file and the conversation on stdin (C1, C2)', async () => {
    await claude().runStructured(PARTS, { system: 'the protocol', signal: signal() });
    const entry = logged().find((e) => e.answered)!;
    const args = entry.args;
    expect(args).toContain('--system-prompt-file');
    expect(args).not.toContain('--system-prompt');
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    for (const flag of ['--safe-mode', '--strict-mcp-config', '--json-schema']) {
      expect(args).toContain(flag);
    }
    // The reminder comes last, after the conversation, outside the cached part (D8).
    expect(entry.stdinSha256).toBe(sha(`read it\n\n${CLAUDE_TOOL_REMINDER}`));
    expect(entry.systemFileSha256).toBe(sha('the protocol\n\nthe catalogue'));
    expect(entry.systemFileInCwd).toBe(false);
    if (process.platform === 'win32') {
      // T9: the mode says nothing on Windows; the folder's ACL grants no broad group.
      const names = broadGroupNames();
      expect([...names.keys()].sort()).toEqual(['S-1-1-0', 'S-1-5-11', 'S-1-5-32-545']);
      expect(entry.systemFileAcl).toMatch(/Successfully processed 1 files/);
      expect(broadEntries(entry.systemFileAcl!, names)).toEqual([]);
    } else {
      expect(entry.systemFileMode).toBe(0o600);
    }
    expect(entry.cwdEntries).toEqual([]);
    expect(existsSync(entry.systemFile!)).toBe(false);
  });

  it('removes the file after a failed CLI (C2)', async () => {
    process.env.FAKE_CLI_MODE = 'error-result';
    await expect(
      claude().runStructured(PARTS, { system: 'p', signal: signal() }),
    ).rejects.toBeInstanceOf(Error);
    expect(existsSync(logged().find((e) => e.systemFile)!.systemFile!)).toBe(false);
  });

  it('removes the file after a timeout (C2)', async () => {
    process.env.FAKE_CLI_MODE = 'hang';
    await expect(
      claude({ timeoutMs: 400 }).runStructured(PARTS, { system: 'p', signal: signal() }),
    ).rejects.toMatchObject({ kind: 'timeout' });
    expect(existsSync(logged().find((e) => e.systemFile)!.systemFile!)).toBe(false);
  });

  it('removes the file after an abort (C2)', async () => {
    process.env.FAKE_CLI_MODE = 'hang';
    const controller = new AbortController();
    const running = claude().runStructured(PARTS, { system: 'p', signal: controller.signal });
    while (!logged().some((e) => e.systemFile)) await sleep(20);
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: 'AbortError' });
    expect(existsSync(logged().find((e) => e.systemFile)!.systemFile!)).toBe(false);
  });

  it('keeps --system-prompt in Ask mode (C1)', async () => {
    delete process.env.FAKE_CLI_STRUCTURED;
    for await (const chunk of claude().run('hi', { system: 'the protocol', signal: signal() })) {
      expect(chunk).not.toBe('');
    }
    const args = logged().find((e) => e.answered)!.args;
    expect(args[args.indexOf('--system-prompt') + 1]).toBe('the protocol');
    expect(args).not.toContain('--system-prompt-file');
  });

  it('reports the first API call apart from the total: a hit inside one call does not count (C6)', async () => {
    // As the recon's step 1: the second API call reads what the first wrote.
    process.env.FAKE_CLI_API_USAGE = JSON.stringify([
      { input_tokens: 2, cache_creation_input_tokens: 24_492, cache_read_input_tokens: 736 },
      { input_tokens: 2, cache_creation_input_tokens: 237, cache_read_input_tokens: 25_228 },
    ]);
    const answer = await claude().runStructured(PARTS, { system: 'p', signal: signal() });
    expect(answer.usage).toEqual({
      inputTokens: 50_697,
      cachedTokens: 25_964,
      firstCall: { inputTokens: 25_230, cachedTokens: 736 },
    });
  });
});

describe('CodexCliBackend (fake CLI)', () => {
  it('runs a structured turn: --output-schema next to -o, outside the empty root (phase-4-tools T2)', async () => {
    process.env.FAKE_CLI_STRUCTURED = JSON.stringify({
      message: '',
      tool_calls: [{ name: 'read_file', arguments: '{"path":"a.ts"}' }],
    });
    try {
      const answer = await codex().runStructured(PARTS, {
        signal: new AbortController().signal,
      });
      expect(answer).toMatchObject({
        message: '',
        toolCalls: [{ name: 'read_file', arguments: '{"path":"a.ts"}' }],
      });
      const [entry] = execEntries() as (LogEntry & {
        schemaExists?: boolean;
        schemaInCwd?: boolean;
      })[];
      expect(entry!.args).toContain('--output-schema');
      expect(entry!.args[entry!.args.indexOf('-s') + 1]).toBe('read-only');
      expect(entry!.schemaExists).toBe(true);
      expect(entry!.schemaInCwd).toBe(false);
      expect(entry!.cwdEntries).toEqual([]);
    } finally {
      delete process.env.FAKE_CLI_STRUCTURED;
    }
  });

  it('ends a tool-mode prompt with the reminder and adds no CLI argument (phase-6-codex-tools C1, C6)', async () => {
    const signal = new AbortController().signal;
    const backend = codex();
    process.env.FAKE_CLI_STRUCTURED = JSON.stringify({ message: 'x', tool_calls: [] });
    try {
      await backend.runStructured(PARTS, { system: 'the protocol', signal });
    } finally {
      delete process.env.FAKE_CLI_STRUCTURED;
    }
    for await (const chunk of backend.run('read it', { system: 'the protocol', signal })) {
      expect(chunk).not.toBe('');
    }
    const [tool, ask] = execEntries().filter((entry) => entry.answered);
    expect(tool!.stdinSha256).toBe(sha(codexStructuredPrompt('the protocol', PARTS)));
    // Everything stays on stdin, in today's order (phase-6-step-cost.md C3).
    expect(codexStructuredPrompt('the protocol', PARTS)).toBe(
      `the protocol\n\nthe catalogue\n\nread it\n\n${CODEX_TOOL_REMINDER}`,
    );
    // Ask mode sends what it always sent.
    expect(ask!.stdinSha256).toBe(sha('the protocol\n\nread it'));
    // The only difference in arguments is the schema; temp paths differ per run.
    const shape = (args: string[]): string[] =>
      args
        .filter((arg, i) => !isAbsolute(arg) && args[i - 1] !== '--output-schema')
        .map((arg) => (arg.startsWith('model_catalog_json=') ? 'model_catalog_json' : arg));
    expect(shape(tool!.args).filter((arg) => arg !== '--output-schema')).toEqual(shape(ask!.args));
    expect(tool!.args.join(' ')).not.toContain('developer_instructions');
  });

  it('returns the final message; read-only sandbox, lean profile, stdin closed, empty cwd', async () => {
    expect(await codex().complete(request())).toBe('a + b;');
    const [entry] = execEntries();
    expect(entry!.stdinEnded).toBe(true);
    expect(entry!.stdinChars).toBeGreaterThan(0);
    expect(entry!.cwdEntries).toEqual([]);
    expectPrivateCwd(entry!.cwd);
    const args = entry!.args;
    expect(args[0]).toBe('exec');
    expect(args[args.indexOf('-s') + 1]).toBe('read-only');
    for (const flag of ['--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config']) {
      expect(args).toContain(flag);
    }
    expect(args.at(-1)).toBe('-');
  });

  it('rejects on timeout and kills the process', async () => {
    process.env.FAKE_CLI_MODE = 'hang';
    await expect(codex(400).complete(request())).rejects.toMatchObject({ kind: 'timeout' });
    expect(registry.leakedPids()).toEqual([]);
  });

  it('a failed turn is a failure', async () => {
    process.env.FAKE_CLI_MODE = 'fail-turn';
    await expect(codex().complete(request())).rejects.toMatchObject({ kind: 'other' });
  });

  it('dispose() aborts a running call and refuses new ones (P1-I003)', async () => {
    process.env.FAKE_CLI_MODE = 'hang';
    const backend = codex();
    const pending = backend.complete(request());
    await waitFor(() => execEntries().length > 0);
    const pid = execEntries()[0]!.pid;
    backend.dispose();
    await expect(pending).rejects.toThrow(/aborted/);
    await waitFor(() => !isGroupAlive(pid));
    await expect(backend.complete(request())).rejects.toThrow(/disposed/);
  });

  it('isAvailable() runs --version tracked, in an empty temp dir (P1-I004)', async () => {
    expect(await codex().isAvailable()).toBe(true);
    expect(registry.startedCount).toBe(1);
    expect(entries()[0]!.cwdEntries).toEqual([]);
  });

  it('abort kills the process', async () => {
    process.env.FAKE_CLI_MODE = 'hang';
    const controller = new AbortController();
    const pending = codex().complete(request(controller.signal));
    await waitFor(() => execEntries().length > 0);
    const pid = execEntries()[0]!.pid;
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
    await waitFor(() => !isGroupAlive(pid));
  });

  it('a cancelled preparation is a cancelled request, not a refusal (phase-6-codex-isolation)', async () => {
    process.env.FAKE_CLI_MODE = 'prompt-hang';
    const controller = new AbortController();
    const pending = codex().complete(request(controller.signal));
    await waitFor(() => entries().some((e) => (e as { promptInput?: boolean }).promptInput));
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
    expect(registry.leakedPids()).toEqual([]);
  });

  it('a refused run tells the user, and no CLI text reaches the message', async () => {
    process.env.FAKE_CLI_TOOLS = '1';
    process.env.FAKE_CLI_MARKER = 'quoted-prompt';
    try {
      const failure = await codex()
        .complete(request())
        .catch((err: unknown) => err as { kind: string; detail: string; message: string });
      expect(failure).toMatchObject({ kind: 'isolation', detail: 'tools still listed' });
      expect(String((failure as { message: string }).message)).toBe(
        failureMessage('codex', 'isolation'),
      );
      expect(execEntries()).toEqual([]);
    } finally {
      delete process.env.FAKE_CLI_TOOLS;
      delete process.env.FAKE_CLI_MARKER;
    }
  });
});

// docs/plans/phase-5c-windows-tools.md Z15 (rule 8): the timeout and deactivate halves of a
// tool-mode turn, on every platform. The integration case "5c: a cancelled tool-mode turn leaves no
// process" covers cancellation; the provider fixes a backend's timeout when it creates it, and
// deactivate ends the extension host, so these halves run here, on the backends the provider
// builds, with the fake CLI.
describe('5c Z15: a tool-mode turn that times out or is deactivated leaves no process', () => {
  const started = (cli: 'claude' | 'codex'): LogEntry[] =>
    cli === 'claude' ? entries() : execEntries();
  const turn = (backend: ClaudeCliBackend | CodexCliBackend): Promise<unknown> =>
    backend.runStructured(PARTS, { system: 'p', signal: new AbortController().signal });

  for (const cli of ['claude', 'codex'] as const) {
    it(`${cli}: a tool-mode turn that times out is killed, and no process is left`, async () => {
      process.env.FAKE_CLI_MODE = 'hang';
      const backend = cli === 'claude' ? claude({ timeoutMs: 400 }) : codex(400);
      await expect(turn(backend)).rejects.toMatchObject({ kind: 'timeout' });
      // One process, logged when it hangs and again at its stdin's end.
      const pids = [...new Set(started(cli).map((entry) => entry.pid))];
      expect(pids).toHaveLength(1);
      await waitFor(() => !isGroupAlive(pids[0]!));
      // The registry's leak audit, as the integration case's TestApi auditLeaks() reads it.
      expect(await registry.auditLeaks()).toEqual([]);
    });

    it(`${cli}: deactivate during a tool-mode turn kills it, and no process is left`, async () => {
      process.env.FAKE_CLI_MODE = 'hang';
      const backend = cli === 'claude' ? claude() : codex();
      const settled = turn(backend).catch((err: unknown) => err);
      await waitFor(() => started(cli).length > 0);
      const pid = started(cli)[0]!.pid;
      // extension.ts deactivate(): the backends first, then the process registry.
      backend.dispose();
      registry.dispose();
      expect(await settled).toBeInstanceOf(Error);
      await waitFor(() => !isGroupAlive(pid));
      expect(await registry.auditLeaks()).toEqual([]);
    });
  }
});

describe('classified failures and their precedence (phase-3-errors §3 step 3, E6)', () => {
  async function failureOf(
    run: () => Promise<unknown>,
  ): Promise<{ kind: string; message: string }> {
    try {
      await run();
    } catch (err) {
      return err as { kind: string; message: string };
    }
    throw new Error('expected a rejection');
  }
  const drain = async (iterable: AsyncIterable<string>): Promise<void> => {
    for await (const _chunk of iterable) {
      /* drain */
    }
  };

  // Each mode classifies the failure and then exits 1: the classification wins over the exit.
  for (const [mode, kind] of [
    ['auth', 'not-logged-in'],
    ['limit', 'limit'],
  ] as const) {
    for (const warmPoolSize of [0, 1]) {
      it(`Claude complete, warmPoolSize ${warmPoolSize}: ${mode} then exit 1 is ${kind}`, async () => {
        process.env.FAKE_CLI_MODE = mode;
        const failure = await failureOf(() => claude({ warmPoolSize }).complete(request()));
        expect(failure.kind).toBe(kind);
        expect(failure.message).toBe(failureMessage('claude', kind));
      });
    }

    it(`Claude chat (run): ${mode} then exit 1 is ${kind}`, async () => {
      process.env.FAKE_CLI_MODE = mode;
      const failure = await failureOf(() =>
        drain(claude().run('hi', { signal: new AbortController().signal })),
      );
      expect(failure.kind).toBe(kind);
    });

    it(`Codex exec: ${mode} then exit 1 is ${kind}`, async () => {
      process.env.FAKE_CLI_MODE = mode;
      const failure = await failureOf(() => codex().complete(request()));
      expect(failure.kind).toBe(kind);
      expect(failure.message).toBe(failureMessage('codex', kind));
    });
  }

  it('a successful turn followed by an abnormal exit stays other (P0-R2-001)', async () => {
    process.env.FAKE_CLI_MODE = 'exit-after-result';
    expect((await failureOf(() => codex().complete(request()))).kind).toBe('other');
    expect((await failureOf(() => claude().complete(request()))).kind).toBe('other');
    expect(
      (await failureOf(() => drain(claude().run('hi', { signal: new AbortController().signal }))))
        .kind,
    ).toBe('other');
  });
});
