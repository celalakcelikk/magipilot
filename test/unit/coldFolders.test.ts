// WIN-NORMAL-CLEANUP-1, the cold paths (round 21 build, verifier finding 1b). The warm pool's
// folders go before dispose returns (claudeCliCleanup.test.ts), but every other CLI call removed
// its private folder in a `finally` that runs only after the killed child's exit arrives: a cold
// completion (warmPoolSize 0), chat (`run`), tool mode (`runStructured`, with its system prompt
// folder), the Codex run and its preparation, the model probes and the `--version` probe. The
// extension host may exit as soon as deactivate returns, so those folders stayed (the verifier's
// pool-0 smoke: 2 of 10 runs). These tests stand in for that host exit: they look with no await
// after `backend.dispose()` and `registry.dispose()`, what deactivate calls.
// Attribution: each test gives the process a private temp folder (TMPDIR, TEMP and TMP, which
// `os.tmpdir()` reads on every call), so every folder a call made is listed exactly, whatever code
// made it, and no other test's folder is ever counted.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCliBackend } from '../../src/core/backends/claudeCli';
import { CodexCliBackend } from '../../src/core/backends/codexCli';
import type { CompletionRequest } from '../../src/core/backends/types';
import { runClaudeOnce, runCodexOnce } from '../../src/core/process/oneShot';
import {
  leftoverDirs,
  probeExecutable,
  ProcessRegistry,
  sleep,
  type FoldersLeftReport,
} from '../../src/core/process/runner';
import {
  probeClaudeModels,
  probeClaudeWindow,
  probeCodexModels,
} from '../../src/features/chat/modelProbes';
import { fakeCliCommand } from '../../scripts/lib/fakeCli.mjs';

vi.setConfig({ testTimeout: 20_000 });

const FAKE = fakeCliCommand(resolve(__dirname, '../..'));
const TEMP_KEYS = ['TMPDIR', 'TEMP', 'TMP'] as const;

let savedTemp: Record<string, string | undefined>;
let logDir: string;
let logFile: string;
/** The process's temp folder during the test: every call's private folder is made here. */
let privateTemp: string;
let registry: ProcessRegistry;
/** What the registry's `onFoldersLeft` reported (numbers only). */
let foldersLeft: FoldersLeftReport[];
const backends: { dispose(): void }[] = [];
/** Folders a test made outside `privateTemp`; removed after it. */
const own: string[] = [];
/** Folders a test made read-only; made writable again before the temp folder goes. */
const unlock: string[] = [];

beforeEach(() => {
  logDir = mkdtempSync(join(tmpdir(), 'magipilot-fake-log-'));
  logFile = join(logDir, 'log.jsonl');
  privateTemp = mkdtempSync(join(tmpdir(), 'mp-cold-temp-'));
  savedTemp = Object.fromEntries(TEMP_KEYS.map((key) => [key, process.env[key]]));
  for (const key of TEMP_KEYS) process.env[key] = privateTemp;
  expect(tmpdir(), 'premise: os.tmpdir() follows the environment').toBe(privateTemp);
  process.env.FAKE_CLI_LOG = logFile;
  process.env.FAKE_CLI_MODE = 'hang';
  foldersLeft = [];
  registry = new ProcessRegistry({ onFoldersLeft: (left) => void foldersLeft.push(left) });
});

afterEach(async () => {
  for (const backend of backends.splice(0)) backend.dispose();
  registry.dispose();
  // Let the killed fakes exit, and the late `finally` blocks run, before the folders go.
  await waitFor(() => registry.leakedPids().length === 0).catch(() => undefined);
  await sleep(200);
  for (const key of TEMP_KEYS) {
    if (savedTemp[key] === undefined) delete process.env[key];
    else process.env[key] = savedTemp[key];
  }
  for (const dir of unlock.splice(0)) chmodSync(dir, 0o700);
  for (const dir of own.splice(0)) rmSync(dir, { recursive: true, force: true });
  rmSync(privateTemp, { recursive: true, force: true });
  rmSync(logDir, { recursive: true, force: true });
  for (const key of ['FAKE_CLI_LOG', 'FAKE_CLI_MODE', 'FAKE_CLI_SLEEP']) delete process.env[key];
});

async function waitFor(check: () => boolean, ms = 8000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not reached');
    await sleep(20);
  }
}

type Entry = { hung?: boolean; catalog?: boolean; promptInput?: boolean };

function entries(): Entry[] {
  try {
    return readFileSync(logFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Entry);
  } catch {
    return [];
  }
}

const hung = (): number => entries().filter((entry) => entry.hung === true).length;

/**
 * The calls' private folders still in the temp folder, by name, those on removeDir's retry list
 * (L7) included (round 22, WIN-DISPOSE-BUDGET-1: leaving them out hid a folder never removed).
 */
function folders(): string[] {
  return readdirSync(privateTemp)
    .filter((name) => name.startsWith('magipilot-'))
    .sort();
}

/**
 * What deactivate leaves, accounted for. POSIX: nothing. win32 (L7): a live process's cwd cannot be
 * removed yet, so a folder may still be on disk, but only on the retry list, and the list empties
 * once the calls' processes have exited and a later dispose retries it.
 */
async function expectNoneLeft(): Promise<void> {
  const kept = new Set(process.platform === 'win32' ? leftoverDirs() : []);
  expect(
    folders().filter((name) => !kept.has(join(privateTemp, name))),
    'a folder left off the retry list',
  ).toEqual([]);
  if (process.platform !== 'win32') return;
  await waitFor(() => registry.leakedPids().length === 0);
  await waitFor(() => {
    new ProcessRegistry({ watchdog: false }).dispose();
    return folders().length === 0;
  });
  expect(leftoverDirs().filter((dir) => dir.startsWith(privateTemp))).toEqual([]);
}

/** The folder names with their random part cut off, e.g. `magipilot-claude-system-`. */
function prefixes(names: readonly string[]): string[] {
  return names.map((name) => name.slice(0, -6)).sort();
}

function request(): CompletionRequest {
  return {
    prefix: 'function add(a: number, b: number) {\n  return ',
    suffix: '\n}\n',
    languageId: 'typescript',
    filePath: 'src/add.ts',
    snippets: [],
    maxTokens: 64,
    signal: new AbortController().signal,
  };
}

function claude(warmPoolSize = 0): ClaudeCliBackend {
  const backend = new ClaudeCliBackend({
    path: FAKE,
    model: 'haiku',
    effort: 'low',
    warmPoolSize,
    disableNonessentialTraffic: true,
    timeoutMs: 60_000,
    processes: registry,
  });
  backends.push(backend);
  return backend;
}

function codex(): CodexCliBackend {
  const backend = new CodexCliBackend({
    path: FAKE,
    model: 'gpt-6-luna',
    effort: 'low',
    timeoutMs: 60_000,
    processes: registry,
  });
  backends.push(backend);
  return backend;
}

const PARTS = { stable: 'the stable part', conversation: 'hello' };
const signal = (): AbortSignal => new AbortController().signal;

/** What deactivate does: the backends, then the registry; the host may exit right after. */
function deactivate(): void {
  for (const backend of backends) backend.dispose();
  registry.dispose();
}

describe('cold CLI calls: their private folders when deactivate returns (WIN-NORMAL-CLEANUP-1)', () => {
  it('complete() with no warm pool (cold): no folder of the request in flight is left', async () => {
    claude(0)
      .complete(request())
      .catch(() => undefined);
    await waitFor(() => hung() === 1);
    expect(prefixes(folders()), 'premise: the request made its folder').toEqual([
      'magipilot-claude-',
    ]);
    deactivate();
    await expectNoneLeft();
  });

  it('run() (chat, always cold): no folder of the request in flight is left', async () => {
    const consume = (async () => {
      for await (const chunk of claude(2).run('hello', { signal: signal() })) void chunk;
    })();
    consume.catch(() => undefined);
    await waitFor(() => hung() === 1);
    expect(prefixes(folders()), 'premise: the request made its folder').toEqual([
      'magipilot-claude-',
    ]);
    deactivate();
    await expectNoneLeft();
  });

  it('runStructured() (tool mode): neither the cwd nor the system prompt folder is left', async () => {
    claude(2)
      .runStructured(PARTS, { signal: signal() })
      .catch(() => undefined);
    await waitFor(() => hung() === 1);
    expect(prefixes(folders()), 'premise: the request made both folders').toEqual([
      'magipilot-claude-',
      'magipilot-claude-system-',
    ]);
    deactivate();
    await expectNoneLeft();
  });

  it('the Codex request in flight: neither its cwd nor its output folder is left', async () => {
    codex()
      .complete(request())
      .catch(() => undefined);
    await waitFor(() => hung() === 1);
    expect(prefixes(folders()), 'premise: the run made both folders').toEqual([
      'magipilot-codex-',
      'magipilot-codex-out-',
    ]);
    deactivate();
    await expectNoneLeft();
  });

  it('the Codex preparation in flight (debug models hangs): no folder of the run or the check is left', async () => {
    process.env.FAKE_CLI_MODE = 'catalog-hang';
    codex()
      .complete(request())
      .catch(() => undefined);
    await waitFor(() => entries().some((entry) => entry.catalog === true && entry.hung === true));
    expect(
      prefixes(folders()),
      'premise: the run and the catalog check made their folders',
    ).toEqual(['magipilot-codex-', 'magipilot-codex-check-', 'magipilot-codex-out-']);
    deactivate();
    await expectNoneLeft();
  });

  it('the Codex tool check in flight (debug prompt-input hangs): no CODEX_HOME or check folder is left', async () => {
    process.env.FAKE_CLI_MODE = 'prompt-hang';
    codex()
      .complete(request())
      .catch(() => undefined);
    // Both tool checks (the patched entry and the control) run at once and hang.
    await waitFor(() => entries().filter((entry) => entry.promptInput === true).length === 2);
    const made = prefixes(folders());
    expect(
      made.filter((name) => name === 'magipilot-codex-home-'),
      'premise: two homes',
    ).toHaveLength(2);
    expect(
      made.filter((name) => name === 'magipilot-codex-check-'),
      'premise: two checks',
    ).toHaveLength(2);
    deactivate();
    await expectNoneLeft();
  });

  it('isAvailable() (the --version probe) in flight: its folder is not left', async () => {
    // The fake as a sleeper: it ignores its arguments and waits, so --version never answers.
    process.env.FAKE_CLI_SLEEP = '1';
    void claude(0).isAvailable();
    await waitFor(() => registry.leakedPids().length === 1);
    expect(prefixes(folders()), 'premise: the probe made its folder').toEqual(['magipilot-probe-']);
    deactivate();
    await expectNoneLeft();
  });

  it('the Claude model and window probes in flight: no folder of either is left', async () => {
    void probeClaudeModels(registry, FAKE);
    void probeClaudeWindow(registry, FAKE, 'sonnet');
    await waitFor(() => hung() === 2);
    expect(prefixes(folders()), 'premise: each probe made its folder').toEqual([
      'magipilot-models-',
      'magipilot-window-',
    ]);
    deactivate();
    await expectNoneLeft();
  });

  it('the Codex model probe in flight: its folder is not left', async () => {
    process.env.FAKE_CLI_MODE = 'catalog-hang';
    void probeCodexModels(registry, FAKE);
    await waitFor(() => entries().some((entry) => entry.catalog === true && entry.hung === true));
    expect(prefixes(folders()), 'premise: the probe made its folder').toEqual([
      'magipilot-models-',
    ]);
    deactivate();
    await expectNoneLeft();
  });

  it('pending cleanup after dispose: a folder made again at a removed path is left alone, and a link inside a folder is never followed', async () => {
    const outside = mkdtempSync(
      join(savedTemp.TMPDIR ?? savedTemp.TEMP ?? '/tmp', 'mp-cold-link-'),
    );
    own.push(outside);
    writeFileSync(join(outside, 'precious.txt'), 'outside');
    const tool = claude(0).runStructured(PARTS, { signal: signal() });
    const cold = claude(0).complete(request());
    tool.catch(() => undefined);
    cold.catch(() => undefined);
    await waitFor(() => hung() === 2);
    const made = folders();
    expect(made, 'premise: three folders').toHaveLength(3);
    for (const name of made) {
      symlinkSync(
        outside,
        join(privateTemp, name, 'link'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    }
    deactivate();
    await expectNoneLeft();
    expect(readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('outside');
    // Someone else now makes a folder at each removed path: the calls' own `finally` blocks, which
    // still wait for the children's exits, must leave them alone. POSIX only: on win32 a live
    // process's cwd is still there at this point (L7).
    if (process.platform !== 'win32') {
      for (const name of made) {
        mkdirSync(join(privateTemp, name));
        writeFileSync(join(privateTemp, name, 'keep.txt'), 'not the call');
      }
    }
    await expect(tool).rejects.toThrow();
    await expect(cold).rejects.toThrow();
    await waitFor(() => registry.leakedPids().length === 0);
    await sleep(200);
    if (process.platform !== 'win32') {
      expect(made.filter((name) => !existsSync(join(privateTemp, name, 'keep.txt')))).toEqual([]);
    }
    expect(readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('outside');
  });

  it.skipIf(process.platform === 'win32')(
    'a folder that cannot be removed neither stops the rest nor escapes registry.dispose() (POSIX)',
    async () => {
      claude(0)
        .runStructured(PARTS, { signal: signal() })
        .catch(() => undefined);
      claude(0)
        .complete(request())
        .catch(() => undefined);
      await waitFor(() => hung() === 2);
      const made = folders();
      expect(made, 'premise: three folders').toHaveLength(3);
      // One folder holds a file in a folder with no write permission: rmSync throws on it.
      const stuck = join(privateTemp, made[0]!);
      const locked = join(stuck, 'locked');
      mkdirSync(locked);
      writeFileSync(join(locked, 'file'), 'x');
      chmodSync(locked, 0o500);
      unlock.push(locked);
      expect(() => rmSync(stuck, { recursive: true, force: true })).toThrow();
      for (const backend of backends) backend.dispose();
      expect(() => registry.dispose()).not.toThrow();
      expect(folders()).toEqual([made[0]]);
      // Round 22 (L7): the folder left is reported once, as numbers.
      expect(foldersLeft).toEqual([{ count: 1, cut: false }]);
    },
  );

  it('a call on a disposed registry leaves no folder (a folder made, then a refused start)', async () => {
    registry.dispose();
    await expect(
      runClaudeOnce(registry, { command: FAKE, args: [], prompt: 'x', timeoutMs: 1000 }),
    ).rejects.toThrow(/process registry disposed/);
    await expect(
      runCodexOnce(registry, {
        command: FAKE,
        model: 'gpt-6-luna',
        effort: 'low',
        prompt: 'x',
        timeoutMs: 1000,
      }),
    ).rejects.toThrow(/process registry disposed/);
    expect(await probeExecutable(registry, FAKE)).toBe(false);
    expect(folders()).toEqual([]);
  });
});
