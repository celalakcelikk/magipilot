// docs/plans/phase-3-package.md AC4, K7: README.md documents every user-facing command and every
// setting that package.json contributes.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '..', '..');
const readme = readFileSync(join(root, 'README.md'), 'utf8');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  contributes: {
    commands: { command: string; title: string; category?: string }[];
    menus?: { commandPalette?: { command: string; when?: string }[] };
    configuration: { properties: Record<string, unknown> };
  };
};

// Commands hidden from the Command Palette (`when: false`) are not for users: the Faz 0 probe.
const hidden = new Set(
  (pkg.contributes.menus?.commandPalette ?? [])
    .filter((entry) => entry.when === 'false')
    .map((entry) => entry.command),
);

describe('README.md', () => {
  it('names every user-facing command as it appears in the Command Palette', () => {
    const commands = pkg.contributes.commands.filter((c) => !hidden.has(c.command));
    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) {
      expect(readme, command.command).toContain(
        `${command.category ?? 'Magipilot'}: ${command.title}`,
      );
    }
  });

  it('documents every setting', () => {
    const settings = Object.keys(pkg.contributes.configuration.properties);
    expect(settings.length).toBeGreaterThan(0);
    for (const setting of settings) expect(readme, setting).toContain(`\`${setting}\``);
  });

  it('keeps the disclaimer and the installation steps', () => {
    expect(readme).toContain(
      'Not affiliated with or endorsed by GitHub, Microsoft, Anthropic, or OpenAI.',
    );
    expect(readme).toContain('code --install-extension');
  });
});

// docs/plans/phase-5-windows.md G9: the two settings state their Windows behaviour (verifier
// findings at 4623a03: no test pinned these texts).
describe('Windows setting texts (phase-5-windows G9)', () => {
  const text = (setting: string): string =>
    (pkg.contributes.configuration.properties[setting] as { markdownDescription: string })
      .markdownDescription;

  // Phase 5c (§4.1): tool calling is available on Windows, so the sentence that said it was not is
  // gone.
  it('no longer limits tool calling by platform (phase 5c)', () => {
    const toolCalling = text('magipilot.chat.toolCalling');
    expect(toolCalling.endsWith(' User setting only.')).toBe(true);
    expect(toolCalling).not.toMatch(/windows/i);
  });

  it('says a backslash is a folder separator on Windows in the exclude patterns', () => {
    expect(
      text('magipilot.exclude').endsWith(
        ' On Windows, `\\` is a folder separator like `/`, in patterns and in paths.',
      ),
    ).toBe(true);
  });
});
