import { describe, expect, it } from 'vitest';
import { sanitizeJsonLine, sanitizeText } from '../../scripts/lib/cli/sanitize';

const context = {
  homeDir: '/Users/someone',
  extraPaths: ['/private/var/folders/x/T/magipilot-abc'],
};

describe('fixture sanitization', () => {
  it('replaces the home directory and temp paths in plain text', () => {
    expect(sanitizeText('see /Users/someone/.codex/config.toml', context)).toBe(
      'see /Users/USER/.codex/config.toml',
    );
    expect(sanitizeText('cwd /private/var/folders/x/T/magipilot-abc/sub', context)).toBe(
      'cwd /tmp/magipilot-fixture/sub',
    );
  });

  it('redacts installed plugin/skill lists and machine paths in JSON events', () => {
    const line = JSON.stringify({
      type: 'system',
      subtype: 'init',
      cwd: '/private/var/folders/x/T/magipilot-abc',
      original_cwd: '/somewhere/else',
      additional_directories: ['/Users/someone/project'],
      messaging_socket_path: '/tmp/cc-socks/1.sock',
      plugins: ['secret-plugin', 'another'],
      skills: ['my-skill'],
      tools: [],
      nested: { message: 'error in /Users/someone/file' },
    });
    const out = JSON.parse(sanitizeJsonLine(line, context)) as Record<string, unknown>;
    expect(out.cwd).toBe('/tmp/magipilot-fixture');
    expect(out.original_cwd).toBe('/tmp/magipilot-fixture');
    expect(out.additional_directories).toEqual(['/tmp/magipilot-fixture-extra']);
    expect(out.messaging_socket_path).toBe('/tmp/redacted.sock');
    expect(out.plugins).toEqual(['<redacted>', '<redacted>']);
    expect(out.skills).toEqual(['<redacted>']);
    expect(out.tools).toEqual([]);
    expect(out.nested).toEqual({ message: 'error in /Users/USER/file' });
  });

  it('sanitizes non-JSON lines as text', () => {
    expect(sanitizeJsonLine('oops /Users/someone/x', context)).toBe('oops /Users/USER/x');
  });
});

describe('fixture sanitization: Windows home folders (I7)', () => {
  // Built at run time, so this file holds no Windows home path with a real-looking name.
  const winHome = (name: string, sep: string, rest: string[]): string =>
    ['C:', 'Users', name, ...rest].join(sep);

  it('replaces the user name in both separator forms and keeps the rest', () => {
    expect(sanitizeText(`at ${winHome('someone', '\\', ['AppData', 'x'])}`, context)).toBe(
      `at ${winHome('USER', '\\', ['AppData', 'x'])}`,
    );
    expect(sanitizeText(winHome('someone', '/', ['x']), context)).toBe(winHome('USER', '/', ['x']));
    expect(sanitizeText(winHome('First Last', '\\', ['x']), context)).toBe(
      winHome('USER', '\\', ['x']),
    );
  });

  it('replaces the JSON-escaped form of a raw line and the value of a JSON line', () => {
    const raw = JSON.stringify(winHome('someone', '\\', ['x']));
    expect(sanitizeText(raw, context)).toBe(JSON.stringify(winHome('USER', '\\', ['x'])));
    const line = JSON.stringify({ message: `in ${winHome('someone', '\\', ['T', 'y'])}` });
    expect(JSON.parse(sanitizeJsonLine(line, context))).toEqual({
      message: `in ${winHome('USER', '\\', ['T', 'y'])}`,
    });
  });

  it('replaces the user name when the separators around Users differ', () => {
    // `C:` + one separator + `Users` + the other separator + name + `x`, built at run time.
    const mixed = (name: string, before: string, after: string): string =>
      `C:${before}Users${after}${name}${after}x`;
    for (const [before, after] of [
      ['\\', '/'],
      ['/', '\\'],
    ]) {
      expect(sanitizeText(`at ${mixed('someone', before!, after!)}`, context)).toBe(
        `at ${mixed('USER', before!, after!)}`,
      );
      const raw = JSON.stringify(mixed('someone', before!, after!));
      expect(sanitizeText(raw, context)).toBe(JSON.stringify(mixed('USER', before!, after!)));
    }
  });

  it('leaves POSIX paths and the placeholder as they are', () => {
    expect(sanitizeText('/Users/USER/x', context)).toBe('/Users/USER/x');
    expect(sanitizeText(winHome('USER', '\\', ['x']), context)).toBe(winHome('USER', '\\', ['x']));
  });
});
