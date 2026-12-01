import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  chatModels,
  cliOverhead,
  hiddenModelsNotice,
  HiddenModelsNotices,
  type HiddenModelsLogMeta,
  supportsToolCalling,
  toolCallingFor,
  CONVERSION_RESERVE,
  maxInputTokens,
  overridingScope,
  parseChatModelId,
  type ChatGates,
} from '../../src/features/chat/models';

const OPEN: ChatGates = {
  trusted: true,
  platform: 'darwin',
  claudeAvailable: true,
  codexAvailable: true,
};
const SETTINGS = { claudeModels: ['sonnet', 'haiku'], codexModels: ['gpt-6.1-sol'] };

describe('chatModels (D1, D5, D6, D7)', () => {
  it('empty settings → no models (PLAN §8 default)', () => {
    expect(chatModels({ claudeModels: [], codexModels: [] }, OPEN)).toEqual([]);
  });

  it('lists the Claude and Codex models with ids, names and limits', () => {
    const models = chatModels(SETTINGS, OPEN);
    expect(models.map((m) => m.id)).toEqual([
      'claude-cli.sonnet',
      'claude-cli.haiku',
      'codex-cli.gpt-6.1-sol',
    ]);
    expect(models[0]).toMatchObject({
      // A configured id without discovery: the id is the name; the detail is the size Magipilot
      // can use, input and output (phase-4-picker.md U6).
      name: 'sonnet',
      detail: '194K',
      maxContextWindowTokens: 194_000,
      family: 'claude-cli',
      model: 'sonnet',
      maxInputTokens: 200_000 - 32_000 - cliOverhead('claude-cli') - CONVERSION_RESERVE,
      maxOutputTokens: 32_000,
    });
    expect(models[2]).toMatchObject({
      name: 'gpt-6.1-sol',
      detail: '106K',
      // 95 % of Codex's window is usable (phase-4-context.md W3).
      maxInputTokens:
        Math.floor(128_000 * 0.95) - 16_000 - cliOverhead('codex-cli') - CONVERSION_RESERVE,
      maxOutputTokens: 16_000,
    });
    // The CLI's own instructions are reserved too (phase-4-tokens.md, P4TOK-R001).
    expect(cliOverhead('claude-cli')).toBe(2_000);
    expect(cliOverhead('codex-cli')).toBe(12_000);
    expect(maxInputTokens('claude-cli')).toBe(162_000);
    expect(maxInputTokens('codex-cli')).toBe(89_600);
  });

  it('untrusted → no models', () => {
    expect(chatModels(SETTINGS, { ...OPEN, trusted: false })).toEqual([]);
  });

  // G7 is trust only: no availability lets an untrusted workspace list a model (step 7 verifier
  // findings at bb056af: a gate that also asked for Claude survived every suite).
  it('untrusted → no models, whichever CLIs are available, on every OS (G7)', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      for (const claudeAvailable of [true, false]) {
        for (const codexAvailable of [true, false]) {
          const gates = { trusted: false, platform, claudeAvailable, codexAvailable };
          expect(chatModels(SETTINGS, gates), JSON.stringify(gates)).toEqual([]);
        }
      }
    }
  });

  // docs/plans/phase-5-windows.md T13: flipped with the gates in the opening commit (G7).
  it('Windows → the same models as macOS (T13)', () => {
    const windows = chatModels(SETTINGS, { ...OPEN, platform: 'win32' });
    expect(windows).toEqual(chatModels(SETTINGS, OPEN));
    expect(windows).toHaveLength(3);
  });

  it('Windows and untrusted → no models (T13)', () => {
    expect(chatModels(SETTINGS, { ...OPEN, platform: 'win32', trusted: false })).toEqual([]);
  });

  it('a missing CLI hides only its own models', () => {
    expect(chatModels(SETTINGS, { ...OPEN, claudeAvailable: false }).map((m) => m.id)).toEqual([
      'codex-cli.gpt-6.1-sol',
    ]);
  });

  it('skips unusable and duplicate ids', () => {
    const models = chatModels(
      { claudeModels: ['sonnet', ' sonnet ', 'a/b', '--tools', '', 'x y'], codexModels: [] },
      OPEN,
    );
    expect(models.map((m) => m.model)).toEqual(['sonnet']);
  });
});

describe('parseChatModelId', () => {
  it('parses Magipilot ids and rejects anything else', () => {
    expect(parseChatModelId('claude-cli.sonnet')).toEqual({
      backend: 'claude-cli',
      model: 'sonnet',
    });
    expect(parseChatModelId('codex-cli.gpt-6.1-sol')).toEqual({
      backend: 'codex-cli',
      model: 'gpt-6.1-sol',
    });
    expect(parseChatModelId('magipilot-echo')).toBeUndefined();
    expect(parseChatModelId('claude-cli.--tools')).toBeUndefined();
  });
});

describe('overridingScope (P2-R003, P2-I002)', () => {
  const value = 'magipilot/claude-cli.haiku';

  it('reports a workspace or folder value that differs', () => {
    expect(overridingScope({ workspaceValue: 'copilot/x' }, value)).toBe('Workspace');
    expect(overridingScope({ workspaceFolderValue: 'copilot/x' }, value)).toBe('Workspace Folder');
  });

  it('accepts matching or missing values', () => {
    expect(overridingScope(undefined, value)).toBeUndefined();
    expect(overridingScope({}, value)).toBeUndefined();
    expect(overridingScope({ workspaceValue: value }, value)).toBeUndefined();
  });

  it('a matching folder value shadows a different workspace value', () => {
    expect(
      overridingScope({ workspaceValue: 'copilot/x', workspaceFolderValue: value }, value),
    ).toBeUndefined();
  });
});

describe('tool calling per CLI (phase-6-codex-tools.md D4)', () => {
  it('is declared for Claude and Codex', () => {
    expect(supportsToolCalling('claude-cli')).toBe(true);
    expect(supportsToolCalling('codex-cli')).toBe(true);
  });
});

// docs/plans/phase-5c-windows-tools.md §4.1 (A25 restated as Z9): tool calling depends on the
// setting and the CLI only, on every platform. The filter of the row is this describe's title.
describe('tool calling on every platform (5c)', () => {
  const read = (path: string): string =>
    readFileSync(new URL(`../../src/features/chat/${path}`, import.meta.url), 'utf8');

  it('models.ts holds no win32 condition', () => {
    expect(read('models.ts')).not.toMatch(/win32/);
  });

  it('is exactly the setting and the CLI', () => {
    for (const backend of ['claude-cli', 'codex-cli'] as const) {
      expect(toolCallingFor(true, backend)).toBe(supportsToolCalling(backend));
      expect(toolCallingFor(true, backend)).toBe(true);
      expect(toolCallingFor(false, backend)).toBe(false);
    }
  });

  it('provider.ts decides tool calling only through toolCallingFor, with no platform', () => {
    // provider.ts imports vscode and cannot load here; its two sites (the declared capability and
    // the request's tools) are checked as text, as notStartedLog.test.ts checks extension.ts.
    const source = read('provider.ts');
    const calls = [...source.matchAll(/toolCallingFor\(([^()]*)\)/g)].map((m) => m[1]!.trim());
    expect(calls).toEqual(['toolCalling, model.family', 'settings.toolCalling, parsed.backend']);
    expect(source).not.toMatch(/supportsToolCalling\(/);
    expect(source).not.toMatch(/\.toolCalling\s*&&/);
    expect(source).toMatch(/const tools = toolCalling \? \(options\.tools \?\? \[\]\) : \[\];/);
    // The tool-mode rendering (nonce, tool turns, the tool-input checker) follows the same decision.
    expect(source).toMatch(/const toolNonce = toolCalling \? newToolNonce\(\) : undefined;/);
  });
});

// docs/plans/phase-5-windows.md G4 and G6: the untrusted sentence stays byte for byte, and the
// request gate has its fixed message and condition. provider.ts imports vscode and cannot load
// here, and the integration suite runs trusted, so both texts are pinned as whole lines
// (verifier findings at fe0b440: changing either survived every suite).
/** provider.ts noticeHidden, exactly (G4). */
const NOTICE_HIDDEN = [
  '  private noticeHidden(',
  '    cli: CliName,',
  '    inPlay: boolean,',
  '    configured: boolean,',
  '    shown: boolean,',
  '    trusted: boolean,',
  '  ): void {',
  '    // What to log and show is decided in models.ts (HiddenModelsNotices, G4): once per key in a',
  '    // session, and without a configured model once per installation (inspection P4M-I004).',
  '    const show = this.hiddenModels.take(',
  '      cli,',
  '      { inPlay, configured, shown, trusted },',
  '      {',
  "        log: (meta) => this.deps.log.warn('chat models hidden', meta),",
  '        memory: this.deps.noticeMemory,',
  '      },',
  '    );',
  '    if (show === undefined) return;',
  "    if (show === 'not-installed') {",
  "      const label = cli === 'claude' ? 'Claude (CLI)' : 'Codex (CLI)';",
  '      void vscode.window',
  '        .showWarningMessage(',
  "          `Magipilot: ${failureMessage(cli, 'not-installed')} The ${label} models are hidden from the model picker until then.`,",
  "          'Open Settings',",
  '        )',
  '        .then((choice) => {',
  "          if (choice === 'Open Settings') {",
  '            void vscode.commands.executeCommand(',
  "              'workbench.action.openSettings',",
  '              `magipilot.${cli}.path`,',
  '            );',
  '          }',
  '        });',
  '      return;',
  '    }',
  '    void vscode.window.showWarningMessage(',
  "      'Magipilot: the Claude (CLI) and Codex (CLI) models are hidden in untrusted workspaces. Trust the workspace to use them.',",
  '    );',
  '  }',
].join('\n');

describe('trust gate texts (phase-5-windows G4, G6)', () => {
  it('the hidden-models warning and the request refusal keep their exact texts', () => {
    const source = readFileSync(
      new URL('../../src/features/chat/provider.ts', import.meta.url),
      'utf8',
    );
    const lines = source.split('\n');
    const count = (line: string): number => lines.filter((l) => l === line).length;
    expect(
      count(
        "      'Magipilot: the Claude (CLI) and Codex (CLI) models are hidden in untrusted workspaces. Trust the workspace to use them.',",
      ),
    ).toBe(1);
    expect(count('    if (!this.deps.isTrusted()) {')).toBe(1);
    expect(
      count("      throw new Error('Magipilot: CLI models are disabled in untrusted workspaces');"),
    ).toBe(1);
    expect(source).toMatch(
      /\n {4}if \(!this\.deps\.isTrusted\(\)\) \{\n {6}throw new Error\('Magipilot: CLI models are disabled in untrusted workspaces'\);\n {4}\}\n/,
    );
    expect(source).not.toMatch(/untrusted workspaces?[^'\n]*Windows/);
    // G5: trust is the only gate left on the start-up probes. provider.ts cannot load here, and
    // every launcher disables workspace trust, so these lines are pinned as text (verifier
    // findings at c9d7e1c).
    expect(count('    const trusted = this.deps.isTrusted();')).toBe(1);
    expect(count('    const gatesOpen = trusted;')).toBe(1);
    expect(count('      gatesOpen && inPlay && (await this.isAvailable(path));')).toBe(1);
    expect(source.match(/\bgatesOpen\b/g)).toHaveLength(2);
    // Both probes go through that check: the only call of isAvailable is inside it.
    expect(count('      available(settings.claudePath, claudeInPlay),')).toBe(1);
    expect(count('      available(settings.codexPath, codexInPlay),')).toBe(1);
    expect(source.match(/\bthis\.isAvailable\(/g)).toHaveLength(1);
    // G4: the hidden-models notice says `untrusted` (one notice for both CLIs) or `not-installed`
    // (one per CLI), and both calls hand it the trust state (verifier findings at 32ac28a: a
    // reason that is never `untrusted` left the sentence above dead and survived every suite).
    // The decision is HiddenModelsNotices' (cases below; step 7 verifier findings at bb056af and
    // the review of 6c2a208: an inserted line in provider.ts silenced the untrusted notice). The
    // whole method is pinned, so provider.ts only logs and shows what it is told.
    const start = source.indexOf('  private noticeHidden(\n');
    const method = source.slice(start, source.indexOf('\n  }\n', start) + 4);
    expect(method).toBe(NOTICE_HIDDEN);
    expect(source.match(/\bthis\.hiddenModels\.take\(/g)).toHaveLength(1);
    expect(source.match(/\bthis\.hiddenModels\b/g)).toHaveLength(2); // take and keys
    // One gate per provider, made once, and the test API reads it as is (review of bf0270f).
    expect(source).toContain('  private readonly hiddenModels = new HiddenModelsNotices();\n');
    expect(source).toContain(
      '  get hiddenModelNotices(): readonly string[] {\n    return this.hiddenModels.keys();\n  }\n',
    );
    expect(source.match(/\bhiddenModels\b/g)).toHaveLength(3); // the field, take and keys
    expect(source.match(/\bHiddenModelsNotices\b/g)).toHaveLength(3); // import, field, a comment
    for (const cli of ['claude', 'codex']) {
      const shape =
        `    this.noticeHidden(\n      '${cli}',\n      ${cli}InPlay,\n` +
        `      settings.${cli}Models.length > 0,\n      ${cli}Available,\n      trusted,\n    );\n`;
      expect(source.split(shape), cli).toHaveLength(2);
    }
    expect(source.match(/\bthis\.noticeHidden\(/g)).toHaveLength(2);
  });
});

describe('hiddenModelsNotice (phase-5-windows G4)', () => {
  it('untrusted: one `untrusted` notice covers both CLIs', () => {
    for (const cli of ['claude', 'codex'] as const) {
      expect(hiddenModelsNotice(cli, true, true, false, false)).toEqual({
        reason: 'untrusted',
        key: 'untrusted',
        remembered: undefined,
      });
      expect(hiddenModelsNotice(cli, true, false, false, false)).toEqual({
        reason: 'untrusted',
        key: 'untrusted',
        remembered: 'discovery:untrusted',
      });
    }
  });

  it('trusted and not installed: one `not-installed` notice per CLI', () => {
    for (const cli of ['claude', 'codex'] as const) {
      expect(hiddenModelsNotice(cli, true, true, false, true)).toEqual({
        reason: 'not-installed',
        key: `${cli}:not-installed`,
        remembered: undefined,
      });
      expect(hiddenModelsNotice(cli, true, false, false, true)).toEqual({
        reason: 'not-installed',
        key: `${cli}:not-installed`,
        remembered: `discovery:${cli}:not-installed`,
      });
    }
  });

  it('no notice for a CLI that is not in play or whose models are shown', () => {
    for (const cli of ['claude', 'codex'] as const) {
      for (const trusted of [true, false]) {
        for (const configured of [true, false]) {
          expect(hiddenModelsNotice(cli, false, configured, false, trusted)).toBeUndefined();
          expect(hiddenModelsNotice(cli, true, configured, true, trusted)).toBeUndefined();
          expect(hiddenModelsNotice(cli, false, configured, true, trusted)).toBeUndefined();
        }
      }
    }
  });
});

describe('HiddenModelsNotices (phase-5-windows G4, phase-3 AC5)', () => {
  const state = (inPlay: boolean, configured: boolean, shown: boolean, trusted: boolean) => ({
    inPlay,
    configured,
    shown,
    trusted,
  });
  /** One take(), with the log line it wrote (or undefined) and the warning it asks for. */
  const take = (
    gate: HiddenModelsNotices,
    cli: 'claude' | 'codex',
    st: ReturnType<typeof state>,
    mem?: { has(k: string): boolean; add(k: string): void },
  ) => {
    let log: HiddenModelsLogMeta | undefined;
    const show = gate.take(cli, st, {
      log: (meta) => {
        expect(log).toBeUndefined();
        log = meta;
      },
      memory: mem,
    });
    return { log, show };
  };
  const memory = () => {
    const keys = new Set<string>();
    return { keys, has: (k: string) => keys.has(k), add: (k: string) => void keys.add(k) };
  };

  it('untrusted: one log line and one warning cover both CLIs, and a second round gives none', () => {
    const gate = new HiddenModelsNotices();
    const untrusted = state(true, true, false, false);
    expect(take(gate, 'claude', untrusted)).toEqual({
      log: { cli: 'claude', reason: 'untrusted' },
      show: 'untrusted',
    });
    expect(take(gate, 'codex', untrusted)).toEqual({ log: undefined, show: undefined });
    expect(take(gate, 'claude', untrusted)).toEqual({ log: undefined, show: undefined });
    expect(take(gate, 'codex', untrusted)).toEqual({ log: undefined, show: undefined });
    expect(gate.keys()).toEqual(['untrusted']);
  });

  it('trusted and not installed: one log line and one warning per CLI, once per session', () => {
    const gate = new HiddenModelsNotices();
    const missing = state(true, true, false, true);
    for (const cli of ['claude', 'codex'] as const) {
      expect(take(gate, cli, missing)).toEqual({
        log: { cli, reason: 'not-installed' },
        show: 'not-installed',
      });
      expect(take(gate, cli, missing)).toEqual({ log: undefined, show: undefined });
    }
    expect(gate.keys()).toEqual(['claude:not-installed', 'codex:not-installed']);
  });

  it('nothing for a CLI not in play or whose models are shown', () => {
    const gate = new HiddenModelsNotices();
    const mem = memory();
    for (const trusted of [true, false]) {
      expect(take(gate, 'claude', state(false, true, false, trusted), mem)).toEqual({
        log: undefined,
        show: undefined,
      });
      expect(take(gate, 'codex', state(true, false, true, trusted), mem)).toEqual({
        log: undefined,
        show: undefined,
      });
    }
    expect(gate.keys()).toEqual([]);
    expect([...mem.keys]).toEqual([]);
  });

  it('discovery only: the warning once per installation, the log line once per session', () => {
    const mem = memory();
    const first = new HiddenModelsNotices();
    const discovered = state(true, false, false, true);
    expect(take(first, 'codex', discovered, mem)).toEqual({
      log: { cli: 'codex', reason: 'not-installed' },
      show: 'not-installed',
    });
    expect([...mem.keys]).toEqual(['discovery:codex:not-installed']);
    // The next session (a new gate, the same memory): logged again, not shown again.
    const next = new HiddenModelsNotices();
    expect(take(next, 'codex', discovered, mem)).toEqual({
      log: { cli: 'codex', reason: 'not-installed' },
      show: undefined,
    });
    expect(next.keys()).toEqual([]);
    // A configured model ignores the memory: shown once in this session.
    expect(take(next, 'codex', state(true, true, false, true), mem)).toEqual({
      log: undefined,
      show: 'not-installed',
    });
    // Untrusted and discovery only: remembered under its own key.
    const third = new HiddenModelsNotices();
    expect(take(third, 'claude', state(true, false, false, false), mem).show).toBe('untrusted');
    expect(
      take(new HiddenModelsNotices(), 'claude', state(true, false, false, false), mem),
    ).toEqual({ log: { cli: 'claude', reason: 'untrusted' }, show: undefined });
    expect([...mem.keys]).toEqual(['discovery:codex:not-installed', 'discovery:untrusted']);
  });

  it('works without a memory', () => {
    const gate = new HiddenModelsNotices();
    expect(take(gate, 'claude', state(true, false, false, true)).show).toBe('not-installed');
    expect(take(gate, 'claude', state(true, false, false, true)).show).toBeUndefined();
  });

  it('the memory entry is written when this session already showed the key (bb056af order)', () => {
    for (const [trusted, key] of [
      [false, 'discovery:untrusted'],
      [true, 'discovery:codex:not-installed'],
    ] as const) {
      const mem = memory();
      const gate = new HiddenModelsNotices();
      // A configured list shows the warning; a later discovery-only call of the same key shows
      // nothing again but still remembers it, so the next session stays quiet.
      expect(take(gate, 'codex', state(true, true, false, trusted), mem).show).toBeDefined();
      expect(take(gate, 'codex', state(true, false, false, trusted), mem)).toEqual({
        log: undefined,
        show: undefined,
      });
      expect([...mem.keys]).toEqual([key]);
      expect(
        take(new HiddenModelsNotices(), 'codex', state(true, false, false, trusted), mem).show,
      ).toBeUndefined();
    }
  });

  it('the log meta keeps its key order: cli, then reason (rule 7 meta)', () => {
    const { log } = take(new HiddenModelsNotices(), 'claude', state(true, true, false, false));
    expect(JSON.stringify(log)).toBe('{"cli":"claude","reason":"untrusted"}');
  });

  it('the side effects run in order: log, memory, shown; a throwing log leaves the rest for later', () => {
    const events: string[] = [];
    const mem = {
      has: (k: string) => (events.push(`has ${k}`), false),
      add: (k: string) => void events.push(`add ${k}`),
    };
    const gate = new HiddenModelsNotices();
    const show = gate.take('claude', state(true, false, false, true), {
      log: (meta) => void events.push(`log ${meta.reason}`),
      memory: mem,
    });
    expect(events).toEqual([
      'log not-installed',
      'has discovery:claude:not-installed',
      'add discovery:claude:not-installed',
    ]);
    expect(show).toBe('not-installed');
    // A log that throws: no memory entry and no shown key yet, so the next call still shows it.
    const failing = new HiddenModelsNotices();
    const seen: string[] = [];
    expect(() =>
      failing.take('codex', state(true, false, false, true), {
        log: () => {
          throw new Error('log failed');
        },
        memory: { has: () => false, add: (k) => void seen.push(k) },
      }),
    ).toThrow('log failed');
    expect(seen).toEqual([]);
    expect(failing.keys()).toEqual([]);
    // The key counts as logged before the log call (bb056af): the next call does not log again.
    const again: unknown[] = [];
    expect(
      failing.take('codex', state(true, false, false, true), {
        log: (meta) => void again.push(meta),
        memory: { has: () => false, add: (k) => void seen.push(k) },
      }),
    ).toBe('not-installed');
    expect(again).toEqual([]);
    expect(seen).toEqual(['discovery:codex:not-installed']);
  });

  it('a memory that throws: the error goes out, nothing is shown, the next call asks again', () => {
    for (const where of ['has', 'add'] as const) {
      const gate = new HiddenModelsNotices();
      const calls: string[] = [];
      const broken = {
        has: (k: string) => {
          calls.push(`has ${k}`);
          if (where === 'has') throw new Error('memory failed');
          return false;
        },
        add: (k: string) => {
          calls.push(`add ${k}`);
          if (where === 'add') throw new Error('memory failed');
        },
      };
      const discovered = state(true, false, false, true);
      expect(
        () => gate.take('claude', discovered, { log: () => undefined, memory: broken }),
        where,
      ).toThrow('memory failed');
      expect(gate.keys(), where).toEqual([]);
      const mem = memory();
      calls.length = 0;
      expect(
        gate.take('claude', discovered, {
          log: () => undefined,
          memory: {
            has: (k) => (calls.push(`has ${k}`), mem.has(k)),
            add: (k) => (calls.push(`add ${k}`), mem.add(k)),
          },
        }),
        where,
      ).toBe('not-installed');
      expect(calls, where).toEqual([
        'has discovery:claude:not-installed',
        'add discovery:claude:not-installed',
      ]);
      expect(gate.keys(), where).toEqual(['claude:not-installed']);
    }
  });
});
