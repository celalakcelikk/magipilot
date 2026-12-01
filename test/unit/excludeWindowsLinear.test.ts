// Verdict preservation of the Windows matcher (docs/plans/phase-5c-windows-tools.md W16, Codex
// WIN5C-008, group c3). On win32 (`windowsNames`) `isExcluded` now matches by a linear automaton
// and trims trailing dots and spaces with a loop; off win32 it runs the matcher it ran at R0. This
// file compares `isExcluded` with R0's matcher, copied below verbatim from `5eb0277`
// (`src/core/context/exclude.ts:75-238`, the names prefixed with `r0`), over the shared fixture's
// patterns, the cases of the Windows names (drives, streams, trailing dots and spaces, `.` and `..`
// segments, NFC and case) and seeded random paths and globs (`*`, `**`, `?`, braces, unclosed
// braces, escapes), under the win32, darwin and linux options. Any difference fails the case.
import { describe, expect, it } from 'vitest';
import {
  globMatches,
  isExcluded,
  platformExcludeOptions,
  withMatchBudget,
  type ExcludeOptions,
} from '../../src/core/context/exclude';

// -------------------------------------------------------------------------------------------------
// R0's matcher, verbatim from 5eb0277 (only the names are prefixed).
// -------------------------------------------------------------------------------------------------

/**
 * The form `T` in which paths and patterns are compared (H8a): NFC, and NFC → `toLowerCase()` →
 * NFC when case-insensitive. Lowercasing can change the length (U+0130 becomes `i` + U+0307).
 */
function r0MatchKey(text: string, options: ExcludeOptions = {}): string {
  const nfc = text.normalize('NFC');
  return options.caseInsensitive ? nfc.toLowerCase().normalize('NFC') : nfc;
}

function r0GlobToRegExp(glob: string): RegExp {
  let source = '';
  let i = 0;
  while (i < glob.length) {
    const char = glob[i]!;
    if (char === '*') {
      if (glob[i + 1] === '*') {
        // "**/" → zero or more directories; trailing "**" → anything.
        if (glob[i + 2] === '/') {
          source += '(?:.*/)?';
          i += 3;
        } else {
          source += '.*';
          i += 2;
        }
      } else {
        source += '[^/]*';
        i += 1;
      }
    } else if (char === '?') {
      source += '[^/]';
      i += 1;
    } else if (char === '{') {
      const close = glob.indexOf('}', i);
      if (close < 0) {
        source += '\\{';
        i += 1;
      } else {
        const options = glob
          .slice(i + 1, close)
          .split(',')
          .map((part) => r0GlobToRegExp(part).source.slice(1, -1));
        source += `(?:${options.join('|')})`;
        i = close + 1;
      }
    } else {
      source += char.replace(/[.+^$()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  // `s`: "**" must also cross a U+2028/U+2029 or a CR in a file name (red-team case tags-r1-2).
  return new RegExp(`^${source}$`, 's');
}

// "\" is read as "/" unless `backslashIsSeparator` is false (POSIX, where it is part of a name).
function r0Normalize(path: string, options: ExcludeOptions): string {
  const slashed = options.backslashIsSeparator === false ? path : path.replace(/\\/g, '/');
  return slashed.replace(/^\.\//, '');
}

/**
 * A pattern as the matcher reads it: trimmed, `\` as `/` (see `backslashIsSeparator`), without a
 * leading `./`, and a trailing `/` expanded to `/**` (H8c). A pattern of slashes only names no
 * directory and stays empty.
 */
function r0ExpandPattern(raw: string, options: ExcludeOptions = {}): string {
  const pattern = r0Normalize(raw.trim(), options);
  if (!pattern.endsWith('/')) return pattern;
  const directory = pattern.replace(/\/+$/, '');
  return directory === '' ? '' : `${directory}/**`;
}

/** The forms compared: as written, NFC, and the case-insensitive key when asked for. */
function r0Forms(text: string, options: ExcludeOptions): string[] {
  const all = [text, text.normalize('NFC')];
  if (options.caseInsensitive) all.push(r0MatchKey(text, options));
  return all;
}

function r0Matches(path: string, pattern: string): boolean {
  const segments = path
    .replace(/^\/+/, '')
    .split('/')
    .filter((segment) => segment !== '');
  if (!pattern.includes('/')) return r0GlobToRegExp(pattern).test(segments.at(-1) ?? '');
  const regex = r0GlobToRegExp(pattern.replace(/^\/+/, ''));
  for (let start = 0; start < segments.length; start++) {
    if (regex.test(segments.slice(start).join('/'))) return true;
  }
  return false;
}

/**
 * A normalized path with its `.` segments dropped and each `name/..` pair removed, as Windows and
 * Node collapse them before a file is opened (`cert.pem/.`, `cert.pem/x/..`; review of step 3). A
 * leading `..`, the empty segment of a leading "/" and a drive are kept.
 */
function r0CollapseDots(path: string): string {
  const out: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '.') continue;
    const last = out.at(-1);
    if (
      segment === '..' &&
      last !== undefined &&
      last !== '..' &&
      last !== '' &&
      !/^[A-Za-z]:$/.test(last)
    ) {
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return out.join('/');
}

/**
 * The names Windows may open for a normalized path (P5): each segment cut at its first `:` and
 * stripped of trailing dots and spaces (`.` and `..` stay), once with a leading drive removed (also
 * from `C:rel`) and once as written, since `x::$DATA` is both the stream of a file `x` and a path on
 * drive X; and each of these again with its `.` and `..` segments collapsed.
 */
function r0WindowsNames(path: string): string[] {
  const strip = (text: string): string =>
    text
      .split('/')
      .map((segment) => {
        if (segment === '.' || segment === '..') return segment;
        const colon = segment.indexOf(':');
        return (colon < 0 ? segment : segment.slice(0, colon)).replace(/[. ]+$/, '');
      })
      .join('/');
  const drive = /^[A-Za-z]:/.test(path);
  const names = drive ? [strip(path.slice(2)), strip(path)] : [strip(path)];
  return [...new Set([...names, ...names.map(r0CollapseDots)])];
}

function r0IsExcluded(
  path: string,
  patterns: readonly string[],
  options: ExcludeOptions = {},
): boolean {
  const written = r0Normalize(path, options);
  if (r0MatchesAny(written, patterns, options)) return true;
  if (!options.windowsNames) return false;
  return r0WindowsNames(written).some(
    (stripped) => stripped !== written && r0MatchesAny(stripped, patterns, options),
  );
}

function r0MatchesAny(path: string, patterns: readonly string[], options: ExcludeOptions): boolean {
  const paths = r0Forms(path, options);
  for (const raw of patterns) {
    const expanded = r0ExpandPattern(raw, options);
    if (expanded === '') continue;
    const keys = r0Forms(expanded, options);
    for (let form = 0; form < keys.length; form++) {
      // Skip a form identical to the previous one (ASCII text, already-NFC text).
      if (form > 0 && keys[form] === keys[form - 1] && paths[form] === paths[form - 1]) continue;
      if (r0Matches(paths[form]!, keys[form]!)) return true;
    }
  }
  return false;
}

// -------------------------------------------------------------------------------------------------
// The comparison.
// -------------------------------------------------------------------------------------------------

const OPTIONS: ReadonlyArray<readonly [string, ExcludeOptions]> = [
  ['win32', platformExcludeOptions('win32')],
  ['darwin', platformExcludeOptions('darwin')],
  ['linux', platformExcludeOptions('linux')],
  ['windowsNames only', { windowsNames: true }],
  ['windowsNames, "\\" not a separator', { windowsNames: true, backslashIsSeparator: false }],
];

/** A seeded generator (mulberry32), so every run compares the same cases. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PATH_PARTS = [
  'a',
  'b',
  'x',
  'A',
  '.',
  '..',
  ' ',
  '/',
  '//',
  '\\',
  ':',
  '::$DATA',
  'C:',
  'c:',
  'env',
  '.env',
  '.env.local',
  'secrets',
  'Secrets',
  'key',
  'cert.pem',
  'cert.pem.',
  'cert.pem. ',
  'caf\u00e9',
  'cafe\u0301',
  '\u0130',
  'ß',
  '\n',
  '\r',
  '\u2028',
  '*',
  '?',
  '{',
  '}',
  ',',
  '[',
  ']',
  '(',
  '$',
  '^',
  '+',
  '|',
  'node_modules',
  'ENV~1',
  'sub',
  '-',
  '~',
];
const GLOB_PARTS = [
  '*',
  '**',
  '**/',
  '?',
  '/',
  'a',
  'b',
  'x',
  '.',
  '.env',
  '.env*',
  '*.pem',
  'secrets',
  'secrets/**',
  '{a,b}',
  '{,x}',
  '{a,{b,c}}',
  '{a',
  'a}',
  '}',
  '{',
  ',',
  '[',
  ']',
  '(',
  ')',
  '\\',
  '$',
  '^',
  '+',
  '|',
  'caf\u00e9',
  'cafe\u0301',
  'C:',
  ':',
  ' ',
  'key',
  'cert.pem',
  'SECRETS',
  '\u0130',
  '-',
  '~',
];

function pick<T>(random: () => number, list: readonly T[]): T {
  return list[Math.floor(random() * list.length)]!;
}

function joined(random: () => number, parts: readonly string[], most: number): string {
  const count = Math.floor(random() * (most + 1));
  let text = '';
  for (let i = 0; i < count; i++) text += pick(random, parts);
  return text;
}

const FIXTURE_PATTERNS = ['.env*', '*.pem', 'secrets/**'];
const FIXTURE_PATHS = [
  '.env',
  '.env.local',
  'secrets/key',
  'secrets\\key',
  'C:\\ws\\.env',
  'C:\\ws\\secrets\\key',
  'C:.env',
  'C:secrets\\key',
  '.env::$DATA',
  '.env.',
  '.env. . ',
  'secrets./key',
  'secrets /key',
  'secrets\\key.',
  'a/../secrets/key',
  'secrets/x/../key',
  './secrets/key',
  'sub/alias.txt',
  'src/app.ts',
  'README.md',
  'x' + '.'.repeat(200) + 'x',
  'o/'.repeat(300),
  'C:' + 'o\\'.repeat(300),
  'SECRETS/KEY',
  'Secrets\\Key',
  '.ENV',
  'cert.pem',
  'cert.PEM.',
  'a:b/secrets/key',
  '//host/share/.env',
  '',
  '/',
  '//',
  'secrets',
  'secrets/',
  '.e\u0301nv',
];

describe('5c W16 the Windows matcher keeps R0 verdicts (group c3)', () => {
  for (const [name, options] of OPTIONS) {
    it(`[keep][c] the fixture's patterns and the Windows-name paths, ${name}`, () => {
      const differences: string[] = [];
      for (const path of FIXTURE_PATHS) {
        for (const patterns of [FIXTURE_PATTERNS, ...FIXTURE_PATTERNS.map((p) => [p])]) {
          const want = r0IsExcluded(path, patterns, options);
          if (isExcluded(path, patterns, options) !== want) {
            differences.push(`${JSON.stringify(path)} ${JSON.stringify(patterns)} R0 ${want}`);
          }
        }
      }
      expect(differences).toEqual([]);
    });

    it(`[keep][c] 20,000 seeded random paths and globs, ${name}`, () => {
      const random = seeded(0x5c3 + name.length);
      const differences: string[] = [];
      for (let n = 0; n < 20_000; n++) {
        const path = joined(random, PATH_PARTS, 8);
        const patterns = Array.from({ length: 1 + Math.floor(random() * 3) }, () =>
          joined(random, GLOB_PARTS, 5),
        );
        const want = r0IsExcluded(path, patterns, options);
        if (isExcluded(path, patterns, options) !== want) {
          differences.push(`${JSON.stringify(path)} ${JSON.stringify(patterns)} R0 ${want}`);
          if (differences.length >= 20) break;
        }
      }
      expect(differences).toEqual([]);
    });
  }

  it('[keep][c] a budget that pays every match changes no verdict (win32)', () => {
    const random = seeded(0x5c3b);
    const options = platformExcludeOptions('win32');
    const budget = { left: Number.MAX_SAFE_INTEGER, exhausted: false };
    for (let n = 0; n < 2_000; n++) {
      const path = joined(random, PATH_PARTS, 8);
      const patterns = [joined(random, GLOB_PARTS, 5), ...FIXTURE_PATTERNS];
      const want = r0IsExcluded(path, patterns, options);
      expect(withMatchBudget(budget, () => isExcluded(path, patterns, options))).toBe(want);
    }
    expect(budget.exhausted).toBe(false);
  });

  it('[leak][c] a budget that cannot pay a match excludes the path, and stays exhausted (win32)', () => {
    const options = platformExcludeOptions('win32');
    const budget = { left: 10, exhausted: false };
    expect(withMatchBudget(budget, () => isExcluded('README.md', FIXTURE_PATTERNS, options))).toBe(
      true,
    );
    expect(budget).toEqual({ left: 0, exhausted: true });
    expect(isExcluded('README.md', FIXTURE_PATTERNS, options)).toBe(false);
  });

  it('[keep][c] off win32 no budget is charged', () => {
    const budget = { left: 10, exhausted: false };
    for (const platform of ['darwin', 'linux'] as const) {
      const options = platformExcludeOptions(platform);
      expect(
        withMatchBudget(budget, () => isExcluded('README.md', FIXTURE_PATTERNS, options)),
      ).toBe(false);
    }
    expect(budget).toEqual({ left: 10, exhausted: false });
  });
});

// -------------------------------------------------------------------------------------------------
// `globMatches` (code inspection 3, WIN5C-INSPECT-007, step 2 (h)): the tool-input checker's
// wildcard tests on Windows, by the same automata. Its verdict equals R0's regular expression of the
// glob on the whole text, and with `starts` on the text's rest from any start; its work is charged
// before it runs; a near-match that makes the regular expression backtrack combinatorially is linear.
// -------------------------------------------------------------------------------------------------

describe('5c W16 bounded wildcard tests keep the regular expression verdicts (group h)', () => {
  it('[keep][c] 20,000 seeded random globs and texts, whole text and from starts', () => {
    const random = seeded(0x5c8);
    const differences: string[] = [];
    for (let n = 0; n < 20_000; n++) {
      const glob = joined(random, GLOB_PARTS, 5);
      const text = joined(random, PATH_PARTS, 8);
      const regex = r0GlobToRegExp(glob);
      if (globMatches(glob, text) !== regex.test(text)) {
        differences.push(`${JSON.stringify(glob)} ${JSON.stringify(text)} whole`);
      }
      const starts: number[] = [];
      for (let at = text.indexOf('/'); at >= 0; at = text.indexOf('/', at + 1)) starts.push(at + 1);
      const want = starts.some((at) => regex.test(text.slice(at)));
      if (globMatches(glob, text, starts) !== want) {
        differences.push(`${JSON.stringify(glob)} ${JSON.stringify(text)} starts`);
      }
      if (differences.length >= 20) break;
    }
    expect(differences).toEqual([]);
  });

  it('[keep][c] the fixture patterns and long texts', () => {
    for (const glob of FIXTURE_PATTERNS) {
      for (const text of [...FIXTURE_PATHS, 'a'.repeat(100) + '.pem', 'a'.repeat(30)]) {
        expect(globMatches(glob, text), `${glob} ${text}`).toBe(r0GlobToRegExp(glob).test(text));
      }
    }
    // The near-match globs are not run through the regular expression here: on a long run of `a`
    // that does not match, it backtracks combinatorially (the finding). Their verdicts, by hand:
    const near = 'a*'.repeat(8);
    expect(globMatches(near + 'b', 'a'.repeat(100) + '.pem')).toBe(false);
    expect(globMatches(near + '.pem', 'a'.repeat(100) + '.pem')).toBe(true);
    expect(globMatches(near + 'b', 'a'.repeat(30) + 'b')).toBe(true);
    expect(globMatches(near + 'b', 'a'.repeat(7) + 'b')).toBe(false);
    expect(globMatches(near + 'b', 'a'.repeat(8) + 'b')).toBe(true);
    expect(globMatches(near + 'b', 'a'.repeat(50) + '/b')).toBe(false);
  });

  it("[keep][c] a repeated-star near-match ('a*'.repeat(8) + 'b' against 100 a's) is linear", () => {
    const start = performance.now();
    expect(globMatches('a*'.repeat(8) + 'b', 'a'.repeat(100) + '.pem')).toBe(false);
    expect(globMatches('a*'.repeat(8) + 'b', 'x/' + 'a'.repeat(10_000), [2])).toBe(false);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it('[leak][c] a run the budget cannot pay is unpaid, and the budget stays exhausted', () => {
    const budget = { left: 10, exhausted: false };
    expect(withMatchBudget(budget, () => globMatches('*.pem', 'a'.repeat(100) + '.pem'))).toBe(
      'unpaid',
    );
    expect(budget).toEqual({ left: 0, exhausted: true });
    expect(withMatchBudget(budget, () => globMatches('x', 'x'))).toBe('unpaid');
    const paid = { left: 1e9, exhausted: false };
    expect(withMatchBudget(paid, () => globMatches('*.pem', 'a.pem'))).toBe(true);
    expect(paid.left).toBeLessThan(1e9);
    expect(paid.exhausted).toBe(false);
  });
});
