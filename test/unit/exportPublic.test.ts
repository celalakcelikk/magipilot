import { describe, expect, it } from 'vitest';
import { WINDOWS_USER_PLACEHOLDER, windowsUserPaths } from '../../scripts/lib/userPaths.mjs';
import { sanitizeJsonLine, sanitizeText } from '../../scripts/lib/cli/sanitize';

// The paths are built at run time: the export scans this file too, so no literal Windows home
// path with a real-looking name may appear in it.
const home = (name: string, sep: string): string => ['C:', 'Users', name, 'x'].join(sep);
/** One separator before `Users` and the other after it. */
const mixedHome = (name: string, before: string, after: string): string =>
  `C:${before}Users${after}${name}${after}x`;
const MIXED: [string, string][] = [
  ['\\', '/'],
  ['/', '\\'],
];

describe('export: Windows home paths (I2)', () => {
  it('fails on a user name in either separator form, and in the JSON-escaped form', () => {
    expect(windowsUserPaths(`see ${home('someone', '\\')}`)).toEqual([
      ['C:', 'Users', 'someone'].join('\\'),
    ]);
    expect(windowsUserPaths(home('someone', '/'))).toHaveLength(1);
    expect(windowsUserPaths(JSON.stringify({ cwd: home('someone', '\\') }))).toHaveLength(1);
    expect(windowsUserPaths(home('someone', '\\').toLowerCase())).toHaveLength(1);
    expect(windowsUserPaths(`d:${home('magi', '\\').slice(2)}`)).toHaveLength(1);
  });

  it('fails on a user name when the separators around Users differ', () => {
    for (const [before, after] of MIXED) {
      expect(windowsUserPaths(`see ${mixedHome('someone', before, after)}`)).toEqual([
        `C:${before}Users${after}someone`,
      ]);
      expect(
        windowsUserPaths(JSON.stringify({ cwd: mixedHome('someone', before, after) })),
      ).toHaveLength(1);
      expect(windowsUserPaths(mixedHome(WINDOWS_USER_PLACEHOLDER, before, after))).toEqual([]);
    }
  });

  it('a name with a space is caught by its first word', () => {
    expect(windowsUserPaths(home('John Smith', '\\'))).toEqual([
      ['C:', 'Users', 'John'].join('\\'),
    ]);
  });

  it('passes on the placeholder and on a placeholder in angle brackets', () => {
    expect(windowsUserPaths(home(WINDOWS_USER_PLACEHOLDER, '\\'))).toEqual([]);
    expect(windowsUserPaths(home(WINDOWS_USER_PLACEHOLDER, '/'))).toEqual([]);
    expect(windowsUserPaths(JSON.stringify(home(WINDOWS_USER_PLACEHOLDER, '\\')))).toEqual([]);
    expect(windowsUserPaths(home('<name>', '\\'))).toEqual([]);
    expect(windowsUserPaths('/Users/someone/x and %USERPROFILE%\\x')).toEqual([]);
  });

  it('what the fixture sanitiser writes passes the check', () => {
    const context = { homeDir: '/Users/nobody' };
    for (const sep of ['\\', '/']) {
      const raw = home('someone', sep);
      expect(windowsUserPaths(raw)).toHaveLength(1);
      expect(windowsUserPaths(sanitizeText(raw, context))).toEqual([]);
      const line = JSON.stringify({ message: `error in ${raw}` });
      expect(windowsUserPaths(sanitizeJsonLine(line, context))).toEqual([]);
    }
    for (const [before, after] of MIXED) {
      const raw = mixedHome('someone', before, after);
      expect(windowsUserPaths(raw)).toHaveLength(1);
      expect(windowsUserPaths(sanitizeText(raw, context))).toEqual([]);
      expect(windowsUserPaths(sanitizeText(JSON.stringify(raw), context))).toEqual([]);
      const line = JSON.stringify({ message: `error in ${raw}` });
      expect(windowsUserPaths(sanitizeJsonLine(line, context))).toEqual([]);
    }
  });
});
