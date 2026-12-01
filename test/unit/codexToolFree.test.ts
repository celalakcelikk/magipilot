// Codex without its own tools (docs/plans/phase-6-codex-isolation.md): the catalog patch and the
// prompt-input reader on reduced real output, and the whole preparation against the fake CLI.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failureMessage } from '../../src/core/backends/failures';
import { CodexJsonlReader } from '../../src/core/process/codexJsonl';
import {
  toolFreeCatalog,
  toolsInPromptInput,
  unpatchedCatalog,
} from '../../src/core/process/codexToolFree';
import { runCodexOnce, type CodexRunResult } from '../../src/core/process/oneShot';
import { isGroupAlive, ProcessRegistry } from '../../src/core/process/runner';

const FIXTURES = resolve(__dirname, '../fixtures/codex');
import { fakeCliCommand } from '../../scripts/lib/fakeCli.mjs';
import { broadEntries, broadGroupNames } from './helpers/acl';

// T12: the preparation tests start the fake CLI.
vi.setConfig({ testTimeout: 10_000 });

// The .mjs on POSIX, out/test/fake-cli/fake-cli.exe on win32 (docs/plans/phase-5-windows.md T2).
const FAKE = fakeCliCommand(resolve(__dirname, '../..'));
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');

type Json = Record<string, unknown>;

describe('toolFreeCatalog', () => {
  const raw = fixture('catalog-tool-fields.json');

  for (const slug of ['gpt-6-luna', 'gpt-5.6-luna']) {
    it(`patches only the tool fields of ${slug}, in a one-model catalog`, () => {
      const original = (JSON.parse(raw) as { models: Json[] }).models.find((m) => m.slug === slug)!;
      expect(original.tool_mode).toBe('code_mode_only');
      expect(original.multi_agent_version).toBeDefined();
      const { models } = JSON.parse(toolFreeCatalog(raw, slug)!) as { models: Json[] };
      expect(models).toHaveLength(1);
      const entry = models[0]!;
      expect(entry.tool_mode).toBe('direct');
      expect(entry.supports_search_tool).toBe(false);
      expect(entry.experimental_supported_tools).toEqual([]);
      // Codex refuses null here, so these two must be gone.
      expect(entry).not.toHaveProperty('multi_agent_version');
      expect(entry).not.toHaveProperty('apply_patch_tool_type');
      for (const key of ['slug', 'display_name', 'context_window', 'shell_type']) {
        expect(entry[key]).toEqual(original[key]);
      }
    });
  }

  it('the control is the same one-model catalog, untouched', () => {
    const { models } = JSON.parse(unpatchedCatalog(raw, 'gpt-6-luna')!) as { models: Json[] };
    expect(models).toEqual(
      (JSON.parse(raw) as { models: Json[] }).models.filter((m) => m.slug === 'gpt-6-luna'),
    );
    expect(unpatchedCatalog(raw, 'gpt-nope')).toBeUndefined();
  });

  it('gives nothing for an absent model or an unknown shape', () => {
    expect(toolFreeCatalog(raw, 'gpt-nope')).toBeUndefined();
    expect(toolFreeCatalog('not json', 'gpt-6-luna')).toBeUndefined();
    expect(toolFreeCatalog('{"x":[]}', 'gpt-6-luna')).toBeUndefined();
    expect(toolFreeCatalog('[]', 'gpt-6-luna')).toBeUndefined();
    expect(toolFreeCatalog('{"models":["gpt-6-luna"]}', 'gpt-6-luna')).toBeUndefined();
  });
});

describe('toolsInPromptInput', () => {
  it('reads the tools of a real prompt, namespaces included', () => {
    const names = toolsInPromptInput(fixture('prompt-input-tools.json'))!;
    expect(names).toContain('functions.exec');
    expect(names).toContain('collaboration.spawn_agent');
  });

  it('reads no tool from a real tool-free prompt', () => {
    expect(toolsInPromptInput(fixture('prompt-input-none.json'))).toEqual([]);
  });

  it('calls an unknown shape unreadable, not clean', () => {
    expect(toolsInPromptInput('not json')).toBeUndefined();
    expect(toolsInPromptInput('{}')).toBeUndefined();
    expect(toolsInPromptInput('[]')).toBeUndefined();
    expect(toolsInPromptInput('[1]')).toBeUndefined();
    expect(toolsInPromptInput('[{"type":"other"}]')).toBeUndefined();
    expect(
      toolsInPromptInput('[{"type":"message"},{"type":"additional_tools","tools":"x"}]'),
    ).toBeUndefined();
  });
});

describe('CodexJsonlReader, native tool items (C7)', () => {
  it('flags real captures of native tools', () => {
    for (const line of fixture('native-tool-items.jsonl').trim().split('\n')) {
      const reader = new CodexJsonlReader();
      expect(reader.nativeToolSeen).toBe(false);
      reader.push(line, 1);
      expect(reader.nativeToolSeen).toBe(true);
    }
  });

  it('does not flag an ordinary run', () => {
    const reader = new CodexJsonlReader();
    for (const line of fixture('exec-json-basic.jsonl').trim().split('\n')) reader.push(line, 1);
    expect(reader.nativeToolSeen).toBe(false);
  });
});

describe('runCodexOnce, the preparation (fake CLI)', () => {
  interface Entry {
    pid: number;
    args: string[];
    cwd: string;
    catalog?: boolean;
    promptInput?: boolean;
    catalogMode?: number;
    catalogFile?: string;
    catalogInCwd?: boolean;
    catalogModels?: string[];
    catalogEntry?: Json;
    catalogAcl?: string;
    homeEntries?: string[] | null;
    homePath?: string;
    stdinChars?: number;
  }
  let logDir: string;
  let logFile: string;
  let registry: ProcessRegistry;
  const VARIABLES = ['FAKE_CLI_CATALOG', 'FAKE_CLI_TOOLS', 'FAKE_CLI_CHECK', 'FAKE_CLI_ACL'];

  beforeEach(() => {
    logDir = mkdtempSync(join(tmpdir(), 'magipilot-toolfree-'));
    logFile = join(logDir, 'log.jsonl');
    process.env.FAKE_CLI_LOG = logFile;
    process.env.FAKE_CLI_MODE = 'ok';
    // win32: the fake reports the catalog file's ACL (T9).
    process.env.FAKE_CLI_ACL = '1';
    registry = new ProcessRegistry();
  });

  afterEach(() => {
    registry.dispose();
    rmSync(logDir, { recursive: true, force: true });
    delete process.env.FAKE_CLI_LOG;
    delete process.env.FAKE_CLI_MODE;
    for (const name of VARIABLES) delete process.env[name];
  });

  function entries(): Entry[] {
    if (!existsSync(logFile)) return [];
    return readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Entry);
  }
  const execs = (): Entry[] => entries().filter((e) => e.args[0] === 'exec');
  const checks = (): Entry[] => entries().filter((e) => e.promptInput);

  function run(extra: { signal?: AbortSignal; model?: string } = {}): Promise<CodexRunResult> {
    return runCodexOnce(registry, {
      command: FAKE,
      model: extra.model ?? 'gpt-6-luna',
      effort: 'low',
      prompt: 'the secret question',
      timeoutMs: 5000,
      ...(extra.signal ? { signal: extra.signal } : {}),
    });
  }

  it('runs with a private patched catalog outside the working root, and removes it (C1, C2)', async () => {
    const result = await run();
    expect(result.reader.text).toBe('a + b;');
    expect(result.prepareMs).toBeGreaterThan(0);
    const [entry] = execs();
    expect(entry!.catalogModels).toEqual(['gpt-6-luna']);
    expect(entry!.catalogEntry!.tool_mode).toBe('direct');
    expect(entry!.catalogEntry).not.toHaveProperty('multi_agent_version');
    if (process.platform === 'win32') {
      // T9: the mode says nothing on Windows; the folder's ACL grants no broad group. If it
      // did, that is a product finding for the owner, not a test to weaken.
      const names = broadGroupNames();
      expect([...names.keys()].sort()).toEqual(['S-1-1-0', 'S-1-5-11', 'S-1-5-32-545']);
      expect(entry!.catalogAcl).toMatch(/Successfully processed 1 files/);
      expect(broadEntries(entry!.catalogAcl!, names)).toEqual([]);
    } else {
      expect(entry!.catalogMode).toBe(0o600);
    }
    expect(entry!.catalogInCwd).toBe(false);
    expect(existsSync(entry!.catalogFile!)).toBe(false);
    expect(entry!.args).toContain('goals');
    expect(entry!.args).toContain('sleep_tool');
    expect(entry!.args).toContain('web_search="disabled"');
    expect(entry!.args).toContain('tools.experimental_request_user_input.enabled=false');
  });

  it('the check runs twice with empty homes and nothing of the request (C4, C5)', async () => {
    await run();
    const all = checks();
    // The control runs on the same model's entry, unpatched (R10).
    expect(all.map((e) => e.catalogEntry!.tool_mode).sort()).toEqual(['code_mode_only', 'direct']);
    for (const entry of all) expect(entry.catalogModels).toEqual(['gpt-6-luna']);
    expect(new Set(all.map((e) => e.homePath)).size).toBe(2);
    for (const entry of all) {
      expect(entry.homeEntries).toEqual([]);
      expect(existsSync(entry.homePath!)).toBe(false);
      expect(existsSync(entry.cwd)).toBe(false);
      expect(entry.stdinChars).toBe(0);
      expect(entry.args.join(' ')).not.toContain('secret');
    }
    // What is checked is what runs: the same flags, apart from exec's own.
    const flags = (args: string[]): string[] =>
      args.flatMap((a, i) => (args[i - 1] === '--disable' ? [a] : []));
    expect(flags(execs()[0]!.args)).toEqual(flags(all[0]!.args));
  });

  it('the profile that keeps the defaults has no preparation (cli-verify control)', async () => {
    const result = await runCodexOnce(registry, {
      command: FAKE,
      model: 'gpt-6-luna',
      effort: 'low',
      profile: 'default',
      prompt: 'x',
      timeoutMs: 5000,
    });
    expect(result.prepareMs).toBe(0);
    expect(entries().filter((e) => e.catalog || e.promptInput)).toEqual([]);
    expect(execs()[0]!.args.join(' ')).not.toContain('model_catalog_json');
  });

  const REFUSALS: [string, Record<string, string>, string][] = [
    ['the catalog fails', { FAKE_CLI_CATALOG: 'fail' }, 'catalog not read'],
    ['the catalog is unreadable', { FAKE_CLI_CATALOG: 'garbage' }, 'model not in catalog'],
    ['the patch is ignored', { FAKE_CLI_TOOLS: '1' }, 'tools still listed'],
    ['the control sees no tools', { FAKE_CLI_CHECK: 'no-control' }, 'tool check saw no tools'],
    ['the CLI refuses a flag', { FAKE_CLI_CHECK: 'refuse' }, 'flags refused by the CLI'],
    ['the check exits non-zero', { FAKE_CLI_CHECK: 'exit' }, 'tool check failed'],
    ['the check is unreadable', { FAKE_CLI_CHECK: 'garbage' }, 'tool check unreadable'],
  ];
  for (const [name, env, detail] of REFUSALS) {
    it(`refuses, with no exec, when ${name} (C3, C4)`, async () => {
      Object.assign(process.env, env);
      const failure = await run().catch((err: unknown) => err);
      expect(failure).toMatchObject({ cli: 'codex', kind: 'isolation', detail });
      expect((failure as Error).message).toBe(failureMessage('codex', 'isolation'));
      expect(execs()).toEqual([]);
      expect(registry.leakedPids()).toEqual([]);
    });
  }

  it('refuses a model the catalog does not hold', async () => {
    await expect(run({ model: 'gpt-nope' })).rejects.toMatchObject({
      kind: 'isolation',
      detail: 'model not in catalog',
    });
    expect(execs()).toEqual([]);
  });

  it('a missing executable stays "not installed"', async () => {
    await expect(
      runCodexOnce(registry, {
        command: join(logDir, 'no-such-cli'),
        model: 'gpt-6-luna',
        effort: 'low',
        prompt: 'x',
        timeoutMs: 5000,
      }),
    ).rejects.toMatchObject({ kind: 'not-installed' });
  });

  it('an abort during the check kills it and leaves no temp folder of the check', async () => {
    process.env.FAKE_CLI_MODE = 'prompt-hang';
    const controller = new AbortController();
    const pending = run({ signal: controller.signal });
    while (checks().length < 2) await new Promise((r) => setTimeout(r, 10));
    const started = checks();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ kind: 'isolation' });
    for (const entry of started) {
      expect(isGroupAlive(entry.pid)).toBe(false);
      expect(existsSync(entry.homePath!)).toBe(false);
    }
    expect(execs()).toEqual([]);
  });

  it('a native tool item kills the run and returns no answer (C7)', async () => {
    process.env.FAKE_CLI_MODE = 'native-tool';
    await expect(run()).rejects.toMatchObject({ kind: 'isolation', detail: 'native tool item' });
    const [entry] = execs();
    expect(isGroupAlive(entry!.pid)).toBe(false);
    expect(registry.leakedPids()).toEqual([]);
  });

  it('leaves no private folder of its own behind after a refusal', async () => {
    process.env.FAKE_CLI_TOOLS = '1';
    await run().catch(() => undefined);
    // Only this run's folders: other test files use the same prefixes in parallel.
    const used = checks().flatMap((e) => [e.cwd, e.homePath!, dirname(e.catalogFile!)]);
    expect(used.length).toBe(6);
    for (const path of used) expect(existsSync(path)).toBe(false);
  });

  it('kills a check whose output passes the cap without a newline', async () => {
    process.env.FAKE_CLI_CHECK = 'flood';
    const started = Date.now();
    await expect(run()).rejects.toMatchObject({ kind: 'isolation', detail: 'tool check failed' });
    expect(Date.now() - started).toBeLessThan(8000);
    expect(registry.leakedPids()).toEqual([]);
  });
});
