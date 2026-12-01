// docs/plans/phase-6-chat-switch.md C1, C5, C7: the setting and the two commands as package.json
// contributes them, and the status bar tooltips.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHAT_SWITCH_LINE, statusText } from '../../src/ui/statusText';

const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
  contributes: {
    commands: { command: string; title: string; category?: string }[];
    menus: { commandPalette: { command: string; when?: string }[] };
    configuration: {
      properties: Record<
        string,
        { type?: string; default?: unknown; scope?: string; markdownDescription?: string }
      >;
    };
  };
};

describe('magipilot.chat.enabled (C1)', () => {
  const setting = pkg.contributes.configuration.properties['magipilot.chat.enabled'];

  it('is a boolean, on by default, in window scope', () => {
    expect(setting?.type).toBe('boolean');
    expect(setting?.default).toBe(true);
    // Absent scope = window, like magipilot.inline.enabled (D1).
    expect(setting?.scope).toBeUndefined();
  });

  it('names both commands and says the status bar item is for inline completion', () => {
    expect(setting?.markdownDescription).toContain('Magipilot: Turn Chat Models Off');
    expect(setting?.markdownDescription).toContain('Magipilot: Turn Chat Models On');
    expect(setting?.markdownDescription).toContain(
      'status bar item switches inline completion only',
    );
  });
});

describe('the chat switch commands (C5, D2)', () => {
  it('are contributed with their titles', () => {
    const byId = new Map(pkg.contributes.commands.map((c) => [c.command, c]));
    expect(byId.get('magipilot.turnChatModelsOff')).toMatchObject({
      title: 'Turn Chat Models Off',
      category: 'Magipilot',
    });
    expect(byId.get('magipilot.turnChatModelsOn')).toMatchObject({
      title: 'Turn Chat Models On',
      category: 'Magipilot',
    });
  });

  it('show in the Command Palette only when they change something', () => {
    const when = new Map(pkg.contributes.menus.commandPalette.map((e) => [e.command, e.when]));
    expect(when.get('magipilot.turnChatModelsOff')).toBe('config.magipilot.chat.enabled');
    expect(when.get('magipilot.turnChatModelsOn')).toBe('!config.magipilot.chat.enabled');
  });
});

describe('status bar tooltips (C7)', () => {
  it('say that the chat models are switched separately, when on and when off', () => {
    expect(CHAT_SWITCH_LINE).toBe(
      'Chat models are switched separately ("Magipilot: Turn Chat Models Off" / "On").',
    );
    expect(statusText({ kind: 'enabled', backend: 'ollama' }).tooltip).toBe(
      `Inline completion on (ollama). Click to turn off.\n${CHAT_SWITCH_LINE}`,
    );
    expect(statusText({ kind: 'disabled' }).tooltip).toBe(
      `Inline completion off. Click to turn on.\n${CHAT_SWITCH_LINE}`,
    );
  });

  it('keep the busy and failure tooltips and every text as before', () => {
    expect(statusText({ kind: 'busy', backend: 'ollama' })).toEqual({
      text: '$(loading~spin) Magipilot',
      tooltip: 'Waiting for ollama…',
    });
    expect(statusText({ kind: 'error', backend: 'ollama', message: 'down' })).toEqual({
      text: '$(warning) Magipilot',
      tooltip: 'ollama: down. Details in the Magipilot output.',
    });
    expect(statusText({ kind: 'enabled', backend: 'ollama' }).text).toBe('$(wand) Magipilot');
    expect(statusText({ kind: 'disabled' }).text).toBe('$(circle-slash) Magipilot');
  });
});
