// The model card: description, plan line and change detection (docs/plans/phase-6-model-card.md
// C1, C2, C5). vscode-free.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  claudeDescription,
  claudeModelsFromLine,
  codexModelsFromCatalog,
  descriptionText,
  ModelDiscovery,
  sanitizeStored,
  type DiscoveredModel,
  type DiscoveryFailure,
} from '../../src/features/chat/modelDiscovery';
import { chatModels } from '../../src/features/chat/models';

const fixture = (path: string): string =>
  readFileSync(join(__dirname, '..', 'fixtures', path), 'utf8');

const GATES = {
  trusted: true,
  platform: 'darwin' as NodeJS.Platform,
  claudeAvailable: true,
  codexAvailable: true,
};

/** Claude's `initialize` answer around a recorded model list. */
function initializeLine(models: unknown): string {
  return JSON.stringify({
    type: 'control_response',
    response: { subtype: 'success', response: { models } },
  });
}

const CLAUDE_PLAN =
  'Billed to your Claude Code sign-in (Claude plan or API key), not to Copilot. Higher effort and a larger context cost more.';
const CODEX_PLAN =
  'Billed to your Codex sign-in (ChatGPT plan or API key), not to Copilot. Higher effort and a larger context cost more.';

describe('the description (C1)', () => {
  it("is Claude's own line, in both of Claude Code's forms", () => {
    const plain = claudeModelsFromLine(
      initializeLine(JSON.parse(fixture('claude/models.json')) as unknown[]),
    )!;
    const byId = (list: DiscoveredModel[], id: string) => list.find((m) => m.id === id)!;
    expect(byId(plain, 'opus')).toMatchObject({
      displayName: 'Opus 5.5',
      description: 'For complex work and everyday tasks',
    });
    expect(byId(plain, 'haiku').description).toBe('Fastest for quick answers');
    // With the privacy variable the name is "Opus" and the line starts with "Opus 5.5 · ".
    const privacy = claudeModelsFromLine(
      initializeLine(JSON.parse(fixture('claude/models-privacy.json')) as unknown[]),
    )!;
    expect(byId(privacy, 'opus')).toMatchObject({
      displayName: 'Opus 5.5',
      description: 'Best for everyday, complex tasks',
    });
    expect(byId(privacy, 'sonnet')).toMatchObject({
      displayName: 'Sonnet 5.5',
      description: 'Efficient for routine tasks',
    });
    for (const model of [...plain, ...privacy]) {
      expect(model.description, model.id).toBeDefined();
      expect(model.description!, model.id).not.toContain(' · ');
    }
  });

  it("keeps a prefix that is not the model's name", () => {
    expect(claudeDescription('Opus', 'Opus 5.5 · Best')).toBe('Best');
    // Already the full name: the same prefix still goes.
    expect(claudeDescription('Opus 5.5', 'Opus 5.5 · Best')).toBe('Best');
    expect(claudeDescription('Opus', 'Fast · cheap')).toBe('Fast · cheap');
    expect(claudeDescription('Opus', 'Sonnet 5.5 · Best')).toBe('Sonnet 5.5 · Best');
    expect(claudeDescription('Opus', 42)).toBeUndefined();
  });

  it("is the Codex catalog's own line", () => {
    const models = codexModelsFromCatalog(fixture('codex/models.json'))!;
    const luna = models.find((m) => m.id === 'gpt-6-luna')!;
    expect(luna.description).toBe('Fast and affordable model for easier tasks.');
    for (const model of models) expect(model.description, model.id).toBeDefined();
  });

  it('collapses whitespace and control characters, and keeps at most 200 characters', () => {
    expect(descriptionText('  Fast\n\tand\u0000 cheap\u007f.  ')).toBe('Fast and cheap .');
    expect(descriptionText('x'.repeat(10_000))).toBe('x'.repeat(200));
    expect(descriptionText(`${'a'.repeat(199)} b`)).toBe('a'.repeat(199));
    expect(descriptionText(' \n ')).toBeUndefined();
    expect(descriptionText(42)).toBeUndefined();
    expect(descriptionText(undefined)).toBeUndefined();
  });

  it('is the tooltip, with a fallback that names the CLI', () => {
    const models = chatModels(
      {
        claudeModels: [
          {
            id: 'opus',
            displayName: 'Opus 5.5',
            description: 'For complex work and everyday tasks',
          },
          { id: 'haiku', displayName: 'Haiku 5.5' },
          'claude-x',
        ],
        codexModels: [
          { id: 'gpt-6-luna', displayName: 'GPT-6-Luna', description: 'Fast and affordable.' },
          'gpt-y',
        ],
      },
      GATES,
    );
    expect(models.map((m) => m.tooltip)).toEqual([
      'For complex work and everyday tasks',
      'Haiku 5.5 through Claude Code',
      'claude-x through Claude Code',
      'Fast and affordable.',
      'gpt-y through Codex',
    ]);
  });
});

describe('the plan line (C2)', () => {
  it('is one info line per CLI model, and nothing about prices', () => {
    const models = chatModels(
      {
        claudeModels: ['opus'],
        codexModels: codexModelsFromCatalog(fixture('codex/models.json'))!,
      },
      GATES,
    );
    for (const model of models) {
      expect(model.infoText).toEqual({
        plan: model.backend === 'claude-cli' ? CLAUDE_PLAN : CODEX_PLAN,
      });
      for (const field of [
        'pricing',
        'inputCost',
        'outputCost',
        'cacheCost',
        'cacheWriteCost',
        'priceCategory',
        'multiplierNumeric',
      ]) {
        expect(model, `${model.id} ${field}`).not.toHaveProperty(field);
      }
    }
  });
});

describe('discovery keeps the description (C5)', () => {
  const WITHOUT: DiscoveredModel[] = [{ id: 'haiku', displayName: 'Haiku 5.5' }];
  const WITH: DiscoveredModel[] = [
    { id: 'haiku', displayName: 'Haiku 5.5', description: 'Fastest for quick answers' },
  ];

  function setup(results: DiscoveredModel[][], stored?: unknown) {
    let now = 1_000;
    const store = new Map<string, unknown>();
    if (stored !== undefined) store.set('claude:claude', stored);
    const probe = vi.fn(() =>
      Promise.resolve<DiscoveredModel[] | DiscoveryFailure>(results.shift() ?? 'no-models'),
    );
    const onChange = vi.fn();
    const discovery = new ModelDiscovery({
      probe,
      store: { get: (key) => store.get(key), set: (key, models) => store.set(key, models) },
      onChange,
      log: () => undefined,
      now: () => now,
    });
    return { discovery, probe, onChange, store, advance: (ms: number) => (now += ms) };
  }

  it('checks a stored description again, and loads a list stored without one', () => {
    expect(
      sanitizeStored(
        [
          { id: 'a', displayName: 'A', description: ' Fast\nmodel ' },
          { id: 'b', displayName: 'B', description: 42 },
          { id: 'c', displayName: 'C', description: 'x'.repeat(10_000) },
          { id: 'd', displayName: 'D', description: '\u0000\u0001' },
          // A list stored by 0.2.0.
          { id: 'e', displayName: 'E' },
        ],
        'claude',
      ),
    ).toEqual([
      { id: 'a', displayName: 'A', description: 'Fast model' },
      { id: 'b', displayName: 'B' },
      { id: 'c', displayName: 'C', description: 'x'.repeat(200) },
      { id: 'd', displayName: 'D' },
      { id: 'e', displayName: 'E' },
    ]);
  });

  it('stores it, and a list that only gains descriptions is a change that refuses nothing', async () => {
    // A list stored before descriptions existed, then one with them.
    const t = setup([WITH], WITHOUT);
    expect(await t.discovery.models('claude', 'claude')).toEqual(WITHOUT);
    await vi.waitFor(() => expect(t.onChange).toHaveBeenCalledTimes(1));
    expect(t.onChange).toHaveBeenCalledWith(false);
    expect(t.store.get('claude:claude')).toEqual(WITH);
    expect(await t.discovery.models('claude', 'claude')).toEqual(WITH);
  });

  it('reports any other change as one that may affect a request', async () => {
    const wider: DiscoveredModel[] = [{ ...WITH[0]!, contextWindow: 1_000_000 }];
    const renamed: DiscoveredModel[] = [{ ...WITH[0]!, displayName: 'Haiku 6' }];
    for (const next of [wider, renamed]) {
      const t = setup([next], WITH);
      await t.discovery.models('claude', 'claude');
      await vi.waitFor(() => expect(t.onChange).toHaveBeenCalledTimes(1));
      expect(t.onChange).toHaveBeenCalledWith(true);
    }
    // Only the description changes, beside a window that stays: nothing refused.
    const both: DiscoveredModel[] = [{ ...WITHOUT[0]!, contextWindow: 1_000_000 }];
    const t = setup([[{ ...both[0]!, description: 'new' }]], both);
    await t.discovery.models('claude', 'claude');
    await vi.waitFor(() => expect(t.onChange).toHaveBeenCalledTimes(1));
    expect(t.onChange).toHaveBeenCalledWith(false);
    // A description and a window at once: the window decides.
    const u = setup([[{ ...WITH[0]!, contextWindow: 500_000 }]], WITHOUT);
    await u.discovery.models('claude', 'claude');
    await vi.waitFor(() => expect(u.onChange).toHaveBeenCalledTimes(1));
    expect(u.onChange).toHaveBeenCalledWith(true);
  });

  it('fires no change for the same list, description included', async () => {
    const t = setup([WITH], WITH);
    await t.discovery.models('claude', 'claude');
    await vi.waitFor(() => expect(t.probe).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 10));
    expect(t.onChange).not.toHaveBeenCalled();
  });
});
