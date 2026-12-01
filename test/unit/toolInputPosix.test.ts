// The POSIX verdict table (docs/plans/phase-5c-windows-tools.md §1, Z5, Z6, D-g): macOS and Linux
// are unchanged by phase 5c. A corpus of POSIX command lines, with each line's verdicts computed at
// R0 (`5eb0277`, phase 5b's final head) and written below as literal expected values. The corpus is
// today's `toolInput.test.ts` command cases (each group names its lines there) plus the recon's
// POSIX lines (plan §2, review log TST-L10) and the integration suites' POSIX-shaped command lines
// (plan §2 F9). Every line is read as a command line under each column's deps; a list of values is
// one conversation, and its last value is the one asserted.
//
// Each row holds three strings with one character per column of `VARIANTS` (deps, wild, none,
// deeper, listed, viaLink, odd: the deps of `toolInput.test.ts`'s describes):
// - `checker`: the checker alone, as `isExcludedToolValue(value, deps, true)` (x excluded, . kept);
// - `conversation`: as the provider runs it, `commandFolders` over every value of the
//   conversation, then the checker with those folders (x or .);
// - `unknown`: `commandFolders(values).unknown` (u unknown, . known).
// The R0 run also checked every verdict that `toolInput.test.ts` itself asserts for a line against
// the column of its deps (scratch `c5/s1/posix/r0-verdicts.json`: 220 checks, 0 differences).
//
// "5c POSIX verdicts" (Z5) must hold at every commit of phase 5c. "5c POSIX behaviour" (Z6) holds
// the W15 and W16 POSIX pins: off Windows a throw still propagates and no lookup budget applies.
// The file runs where `sep` is "/" and is not in `vitest.win32.config.mts`.
//
// One exception, ruled by the owner on 2026-11-30: tar's folder-flag bundles (`-hC src`, `--direc`,
// `--cd`, the dashless `hcfC`), which real tar reads through a link while the R0 reading kept them.
// "5c POSIX folder-flag bundles" at the end pins them; the table above is unchanged.
import { posix, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isExcluded } from '../../src/core/context/exclude';
import {
  EXCLUDED_CONTENT,
  toolTurns,
  type ChatTurn,
  type RequestMessage,
} from '../../src/features/chat/messages';
import {
  commandFolders,
  commandValues,
  inputExcluded,
  isCommandValue,
  toolInputChecker,
  type ToolInputDeps,
} from '../../src/features/chat/toolInput';

// =================================================================================================
// The fixture: `toolInput.test.ts`'s tree, in memory
// =================================================================================================
// The same folders, files and links as `toolInput.test.ts`'s `beforeAll` (with the root
// `ro{o}t [1]*` and the link `linkroot` of its later cases), under `/ws` instead of a temporary
// folder. Lookups are exact-case and follow links as `realpathSync` and `statSync` do, so the
// verdicts are the same on macOS and on Linux, whatever the case rules of the temporary folder's
// volume. The matcher is `isExcluded` with the default (case-sensitive) options, as there.

const EXCLUDE = ['.env*', '*.pem', 'secrets/**'];
const BASE = '/ws';
const ROOT_A = `${BASE}/a`;
const ROOT_B = `${BASE}/b`;
const LINK_ROOT = `${BASE}/linkroot`;
const ODD = `${BASE}/ro{o}t [1]*`;

const FOLDERS = [
  BASE,
  ROOT_A,
  `${ROOT_A}/secrets`,
  `${ROOT_A}/src`,
  `${ROOT_A}/sp ace`,
  ROOT_B,
  `${ROOT_B}/src`,
  ODD,
  `${ODD}/secrets`,
];
const FILES = [
  `${ROOT_A}/.env`,
  `${ROOT_A}/secrets/key`,
  `${ROOT_A}/secrets/sp ace.txt`,
  `${ROOT_B}/src/only-b.ts`,
  `${ROOT_A}/src/math.ts`,
  `${ODD}/.env`,
  `${ODD}/secrets/key`,
];
/** Each link and its target as `symlinkSync` was given it (relative to the link's folder or absolute). */
const LINKS = new Map<string, string>([
  [`${ROOT_A}/alias.txt`, 'secrets/key'],
  [`${ROOT_A}/src/abs-alias.txt`, `${ROOT_A}/.env`],
  [`${ROOT_A}/sp ace/alias.txt`, '../.env'],
  [`${ROOT_A}/linkdir`, 'secrets'],
  [LINK_ROOT, ROOT_A],
]);
const KINDS = new Map<string, 'dir' | 'file'>([
  ['/', 'dir'],
  ...FOLDERS.map((path) => [path, 'dir'] as const),
  ...FILES.map((path) => [path, 'file'] as const),
]);

/** The real path of an existing entry, segment by segment, following links; else undefined. */
function realOf(path: string, hops = 0): string | undefined {
  if (!path.startsWith('/') || hops > 40) return undefined;
  const segments = path.split('/').filter((segment) => segment !== '' && segment !== '.');
  let current = '/';
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if (segment === '..') {
      current = posix.dirname(current);
      continue;
    }
    let next = posix.join(current, segment);
    const link = LINKS.get(next);
    if (link !== undefined) {
      const resolved = realOf(link.startsWith('/') ? link : posix.join(current, link), hops + 1);
      if (resolved === undefined) return undefined;
      next = resolved;
    } else if (!KINDS.has(next)) {
      return undefined;
    }
    if (i < segments.length - 1 && KINDS.get(next) !== 'dir') return undefined;
    current = next;
  }
  return current;
}

/** `matches` as `toolInput.test.ts` builds it: an absolute path relative to its root. */
function matcherFor(roots: readonly string[], equalRoot: boolean): (path: string) => boolean {
  return (path) => {
    let candidate = path;
    if (posix.isAbsolute(path)) {
      const root = roots.find((r) => (equalRoot && path === r) || path.startsWith(r + '/'));
      if (root) candidate = posix.relative(root, path);
    }
    return isExcluded(candidate, EXCLUDE);
  };
}

/** `deps`: no list of the excluded files (wildcards and directory arguments fail closed). */
const DEPS: ToolInputDeps = {
  roots: [ROOT_A, ROOT_B],
  matches: matcherFor([ROOT_A, ROOT_B], true),
  realpath: (path) => realOf(path),
  isDirectory: (path) => {
    const real = realOf(path);
    return real !== undefined && KINDS.get(real) === 'dir';
  },
};
/** `wild`: with a complete list of the excluded files. */
const WILD: ToolInputDeps = {
  ...DEPS,
  excludedPaths: new Set([
    `${ROOT_A}/.env`,
    `${ROOT_A}/secrets/key`,
    `${ROOT_A}/secrets/sp ace.txt`,
  ]),
  excludedPathsComplete: true,
};

/** The deps of each column, in the order of a verdict string. */
const VARIANTS: readonly (readonly [string, ToolInputDeps])[] = [
  ['deps', DEPS],
  ['wild', WILD],
  // A complete list without any excluded file.
  ['none', { ...WILD, excludedPaths: new Set<string>() }],
  // With an excluded file deeper in the tree (only its path matters for the tail rules).
  [
    'deeper',
    {
      ...WILD,
      excludedPaths: new Set([...WILD.excludedPaths!, `${ROOT_A}/pkg/conf/settings.json`]),
    },
  ],
  // With the folder listings: a glob's matches are checked by their realpath.
  [
    'listed',
    {
      ...WILD,
      readdir: (path) => {
        const real = realOf(path);
        if (real === undefined || KINDS.get(real) !== 'dir') return undefined;
        const prefix = real === '/' ? '/' : real + '/';
        return [...KINDS.keys(), ...LINKS.keys()]
          .filter(
            (entry) =>
              entry.startsWith(prefix) &&
              entry !== real &&
              !entry.slice(prefix.length).includes('/'),
          )
          .map((entry) => entry.slice(prefix.length))
          .sort();
      },
    },
  ],
  // A workspace root reached through a link (re-inspection P4T-RI002).
  [
    'viaLink',
    {
      ...WILD,
      roots: [LINK_ROOT],
      matches: (path) => {
        const root = [LINK_ROOT, ROOT_A].find((r) => path.startsWith(r + '/'));
        return isExcluded(root ? posix.relative(root, path) : path, EXCLUDE);
      },
      excludedPaths: new Set([`${LINK_ROOT}/.env`, `${LINK_ROOT}/secrets/key`]),
    },
  ],
  // Wildcard characters in a root's own name (security review of 9cbceaa).
  [
    'odd',
    {
      ...WILD,
      roots: [ODD],
      matches: (path) =>
        isExcluded(path.startsWith(ODD + '/') ? posix.relative(ODD, path) : path, EXCLUDE),
      excludedPaths: new Set([`${ODD}/.env`, `${ODD}/secrets/key`]),
    },
  ],
];

/** One row's three verdict strings, one character per column of `VARIANTS`. */
interface Verdicts {
  /** The checker alone, the last value as a command line (`isExcludedToolValue(…, true)`): x or . */
  checker: string;
  /** As the provider runs it: `commandFolders` over every value, then the checker: x or . */
  conversation: string;
  /** `commandFolders(values).unknown`: u or . */
  unknown: string;
}

function verdictsOf(lines: string | readonly string[]): Verdicts {
  const values = typeof lines === 'string' ? [lines] : [...lines];
  const last = values.at(-1)!;
  let checker = '';
  let conversation = '';
  let unknown = '';
  for (const [, deps] of VARIANTS) {
    checker += toolInputChecker(deps)(last, true) ? 'x' : '.';
    const folders = commandFolders(values, deps);
    unknown += folders.unknown ? 'u' : '.';
    const check = toolInputChecker({
      ...deps,
      commandFolders: folders.folders,
      foldersUnknown: folders.unknown,
    });
    conversation += check(last, true) ? 'x' : '.';
  }
  return { checker, conversation, unknown };
}

// =================================================================================================
// The corpus
// =================================================================================================

interface Row {
  lines: string | readonly string[];
  verdicts: Verdicts;
}
interface Group {
  title: string;
  rows: readonly Row[];
}
function group(title: string, rows: readonly Row[]): Group {
  return { title, rows };
}
/** One row: the line (or conversation) and its R0 verdicts, per column of `VARIANTS`. */
function row(
  lines: string | readonly string[],
  checker: string,
  conversation: string,
  unknown: string,
): Row {
  return { lines, verdicts: { checker, conversation, unknown } };
}

const CORPUS: readonly Group[] = [
  group('words of a value (toolInput.test.ts:158-201)', [
    row('cat .env', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('grep -r KEY secrets/key', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('tool --file=.env.local', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('head -n 1 ./alias.txt', 'xxxxxx.', 'xxxxxx.', '.......'),
    row('wc -l "/ws/a/src/abs-alias.txt"', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat src/math.ts; cat alias.txt', 'xxxxxx.', 'xxxxxx.', '.......'),
    row('npm test', 'x......', 'x......', '.......'),
    row('git status --short', 'x......', 'x......', '.......'),
    row('cat src/math.ts', 'x......', 'x......', '.......'),
    row('ls src', 'x......', 'x......', '.......'),
    row('x '.repeat(3000) + 'cat alias.txt', 'xxxxxx.', 'xxxxxx.', '.......'),
    row('x '.repeat(3000) + 'cat src/math.ts', 'x......', 'x......', '.......'),
    row(
      Array.from({ length: 20_001 }, (_, i) => `w${i}`).join(' '),
      'xxxxxxx',
      'xxxxxxx',
      '.......',
    ),
    row("cat '.e'nv", 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat ".e"nv', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat \\.env', 'xxxxxxx', 'xxxxxxx', '.......'),
    row("cat 'ali'as.txt", 'xxxxxx.', 'xxxxxx.', '.......'),
    row("echo 'hello world'", 'x......', 'x......', '.......'),
    row('cat "sp ace/alias.txt"', 'xxxxxx.', 'xxxxxx.', '.......'),
    row("cat 'sp ace/alias.txt'", 'xxxxxx.', 'xxxxxx.', '.......'),
    row('cat sp\\ ace/alias.txt', 'xxxxxx.', 'xxxxxx.', '.......'),
    row('cat "/ws/a/sp ace/alias.txt"', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat "sp ace/missing.txt"', 'x......', 'x......', '.......'),
  ]),
  group('command lines (toolInput.test.ts:203-280)', [
    row('cat $(ls -a | grep e)', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat `ls`', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat "src/math.ts', 'xxxxxxx', 'xxxxxxx', 'uuuuuuu'),
    row('ls | xargs cat', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('find src -name x -exec cat {} ;', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('sh -c "cat x"', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('eval something', 'xxxxxxx', 'xxxxxxx', 'uuuuuuu'),
    row('grep -r KEY .', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -r KEY /ws/a', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -r KEY secrets/', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -r KEY linkdir', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('cat secrets/', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('cat .e$X', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('cat $F', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('cat src/$F', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('cat src/x${F}.ts', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('echo $HOME', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('rg KEY', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -rn KEY', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -R KEY', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('git grep KEY', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('find -name x', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('ls -laR', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('tree', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -n KEY src/math.ts', 'x......', 'x......', '.......'),
    row('ls -la', 'x......', 'x......', '.......'),
    row('git status', 'x......', 'x......', '.......'),
    row("cat $'\\x2eenv'", 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat $"x"', 'xxxxxxx', 'xxxxxxx', '.......'),
  ]),
  group('wildcards (toolInput.test.ts:282-325)', [
    row('cat .e*', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('cat .en?', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('cat .[e]nv', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('cat {.env,README.md}', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat secret*/*', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('cat /ws/a/.e*', 'xx.xxx.', 'xx.xxx.', '.......'),
    row('grep -r KEY **/k*', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('cat linkdir/*', 'xx.xxx.', 'xx.xxx.', '.......'),
    row('ls src/*', 'x...x..', 'x...x..', '.......'),
    row('grep -n add src/**/*.ts', 'x......', 'x......', '.......'),
    row('src/**/*.ts', 'x......', 'x......', '.......'),
    row('foo.*bar', 'x......', 'x......', '.......'),
    row('grep -r KEY src', 'xx.xxxx', 'xx.xxxx', '.......'),
    row(`cat ${'*'.repeat(9)}x`, 'xx.xxxx', 'xx.xxxx', '.......'),
    row(`cat ${'a'.repeat(600)}*`, 'xx.xxxx', 'xx.xxxx', '.......'),
    row(`grep -n a ${'**/'.repeat(50)}*.ts`, 'x......', 'x......', '.......'),
  ]),
  group('a root through a link, wildcard characters in a root (toolInput.test.ts:327-403)', [
    row('grep -r KEY linkdir', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('cat /ws/a/linkdir/*', 'xx.xxx.', 'xx.xxx.', '.......'),
    row('cat src/*', 'x...x..', 'x...x..', '.......'),
    row('cat secrets/*', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat src/*/../.env', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat src/*/./x', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('cat src/*/.*/.env', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat src/*/.?/.env', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat src/*/.[.]/.env', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat src/*/{..,a}/.env', 'xxxxxxx', 'xxxxxxx', 'uuuuuuu'),
    row('ls src/*/.git*', 'x......', 'x......', '.......'),
    row('ls src/*/*.ts', 'x......', 'x......', '.......'),
    row('cat src/../secrets/*', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat src/../src/*', 'x...x..', 'x...x..', '.......'),
  ]),
  group('brace expansion and variable segments (toolInput.test.ts:405-459)', [
    row('cat src/{../,x/}secrets/key 2>/dev/null', 'xxxxxxx', 'xxxxxxx', 'uuuuuuu'),
    row('cat src/{x,{..,y}}/secrets/key', 'xxxxxxx', 'xxxxxxx', 'uuuuuuu'),
    row('cat {src,secrets}/key', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat {a,.env}', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat {a,b}.ts', 'x......', 'x......', '.......'),
    row('cat src/{math,b}.ts', 'x......', 'x......', '.......'),
    row('cat src/{math}.ts', 'x......', 'x......', '.......'),
    row('cat s{e..e}crets/key', 'xxxxxxx', 'xxxxxxx', 'uuuuuuu'),
    row('echo {1..3}', 'xxxxxxx', 'xxxxxxx', 'uuuuuuu'),
    row(`echo ${'{'.repeat(50_000)}`, 'xxxxxxx', 'xxxxxxx', 'uuuuuuu'),
    row(
      Array.from(
        { length: 30 },
        (_, i) => `const {a${i}, b${i}} = f({x, y}); const p${i} = a * b ? c[0] : d?.e ?? '*';`,
      ).join('\n'),
      'xxxxxxx',
      'xxxxxxx',
      '.......',
    ),
    row('echo {a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}', 'xxxxxxx', 'xxxxxxx', 'uuuuuuu'),
    row('cat $D/secrets/key', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat src/*/${X}/.env', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat src/$X.ts', 'xx.xxxx', 'xx.xxxx', '.......'),
  ]),
  group('command lines from an unknown folder (toolInput.test.ts:488-640)', [
    row('cat key', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('cat ../.env', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('head ./key', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('cat conf/settings.json', 'x..x...', 'x..x...', '.......'),
    row('cat settings.json', 'x..x...', 'x..x...', '.......'),
    row('cat ../../pkg/conf/settings.json', 'x..x...', 'x..x...', '.......'),
    row('cat other/settings.json', 'x......', 'x......', '.......'),
    row('cat k*', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('cat ../secrets/k?y', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat conf/*.json', 'x..x...', 'x..x...', '.......'),
    row('cat src/*.ts', 'x......', 'x......', '.......'),
    row('ls *.md', 'x......', 'x......', '.......'),
    row('rg TOKEN conf', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -r TOKEN pkg', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('ls conf', 'x......', 'x......', '.......'),
    row('echo hi', 'x......', 'x......', '.......'),
    row(
      [
        'cd src && cat abs-alias.txt',
        "pushd 'sp ace'",
        'git -C secrets status',
        'npm --prefix=src test',
        'make -Csrc',
        'cd -P linkdir',
      ],
      'xx.xxx.',
      'xx.xxx.',
      '.......',
    ),
    row(['cd ..', 'cd src'], 'x......', 'x......', '.......'),
    row('cd nowhere', 'x......', 'x......', '.......'),
    row('chdir src', 'x......', 'x......', '.......'),
    row(['src', 'npm test'], 'x......', 'x......', '.......'),
    row('cd src && cat abs-alias.txt', 'x......', 'xxxxxx.', '.......'),
    row(['cd src', 'cat abs-alias.txt'], 'x......', 'xxxxxx.', '.......'),
    row(["cd 'sp ace'", 'cat alias.txt'], 'xxxxxx.', 'xxxxxx.', '.......'),
    row('cat abs-alias.txt', 'x......', 'x......', '.......'),
    row('cd $D', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row('cd "$(git rev-parse --show-toplevel)"', 'xxxxxxx', 'xxxxxxx', 'uuuuuuu'),
    row('cd `pwd`', 'xxxxxxx', 'xxxxxxx', 'uuuuuuu'),
    row('cd', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('cd && ls', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('cd -', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('cd ~/x', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('cd sr*', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('cd {a,b}', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('pushd +1', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('cd "unclosed', 'xxxxxxx', 'xxxxxxx', 'uuuuuuu'),
    row('chdir', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('cd src lib', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row(['cd $D', 'echo hi'], 'x......', 'xxxxxxx', 'uuuuuuu'),
  ]),
  group('recursive searches and glob matches (toolInput.test.ts:642-817)', [
    row('grep -r K src', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -rn K src; grep -rn K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -r src', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -r --include=src K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -r --regexp src', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -r abc < src/input.txt', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep --recursive K src', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -d recurse K src', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep --directories=recurse K src', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('rg -t ts K src', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('rg K --ignore-file src', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('git grep K -- src', 'xx.xxxx', 'xx.xxxx', '.......'),
    row("find src -name '*.ts'", 'xx.xxxx', 'xx.xxxx', '.......'),
    row('ls -R src', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('tree src', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('ls src && rg K src', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('rg K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -n K src/math.ts', 'x......', 'x......', '.......'),
    row('ls sec*', 'x......', 'x......', '.......'),
    row('cat .e\\\nnv', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cat "secrets/k\\\ney"', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('grep -\\\nr K src', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep --rec K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep --recur K src', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep --directories recurse K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep --dir=recurse K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -drecurse K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -nd recurse K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('egrep -r K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('fgrep -R K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('zgrep -r K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('rgrep K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('ugrep K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('ls --recursive', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('ls --rec', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('ls -1R', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('gls -R', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -5r K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('grep -0R K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('ggrep -r K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('pcre2grep -r K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('zstdgrep -r K', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('gfind . -name x', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('npm test | grep FAIL', 'x......', 'x......', '.......'),
    row('ls --reverse', 'x......', 'x......', '.......'),
    row('grep -i -- K src/math.ts', 'x......', 'x......', '.......'),
    row("alias g='grep -r'", 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('function g { grep -r "$@"; }', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row('g() { grep -r "$@"; }', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row('export GREP_OPTIONS=-r', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('GREP_OPTIONS=-r grep K', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('X=1 alias g=ls', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('builtin alias g=ls', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('command alias g=ls', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('g () { grep -r "$@"; }', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row('g() if true; then grep -r K; fi', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row('g() grep -r K', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row('eval "$(cat x)"', 'xxxxxxx', 'xxxxxxx', 'uuuuuuu'),
    row('\\alias g=ls', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('"alias" g=ls', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row("al''ias g=ls", 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('"eval" x', 'xxxxxxx', 'xxxxxxx', 'uuuuuuu'),
    row('GREP_OPT""IONS=-r grep K', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('GREP\\_OPTIONS=-r grep K', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('env $V=-r grep K', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row('export ${V}=-r', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row('$c g=ls', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row('`echo alias` g=ls', 'xxxxxxx', 'xxxxxxx', 'uuuuuuu'),
    row('command $c g=ls', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row('GREP_OPT\\\nIONS=-r grep K', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('ali\\\nas g=ls', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('command -p $c g=ls', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row('time -p $c g=ls', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row('builtin -- $c g=ls', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row('{alias,} g=ls', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row('{ali,x}as g=ls', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('export GREP_{OPTIONS,X}=-r', 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('{$c,x} g=ls', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row('time X=1 $c g=ls', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row('noglob X=1 $c g=ls', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row('command -p X=1 builtin $c g=ls', 'xx.xxxx', 'xxxxxxx', 'uuuuuuu'),
    row("grep -n 'alias' src/math.ts", 'x......', 'xxxxxxx', 'uuuuuuu'),
    row('git config alias.co checkout', 'x......', 'x......', '.......'),
    row('grep -n "export function" src/math.ts', 'x......', 'x......', '.......'),
    row('python3 -c "print()"', 'x......', 'x......', '.......'),
    row('source .venv/bin/activate', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('export PATH=$PATH:/opt/bin', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('echo {a,b}', 'x......', 'x......', '.......'),
    row('{ ls; }', 'x......', 'x......', '.......'),
    row('nice -n 5 make test', 'x......', 'x......', '.......'),
    row('cat src/*', 'x...x..', 'x...x..', '.......'),
    row('cat src/*.txt', 'x...x..', 'x...x..', '.......'),
    row('cat l*/key', 'x...x..', 'x...x..', '.......'),
    row("cat 'sp ace'/*.txt", 'x...x..', 'x...x..', '.......'),
  ]),
  // The recon's POSIX bundle (plan §2, review log TST-L10): the command-name probes that the recon
  // ran through the POSIX build of the reader (scratch `ti/posix.txt`), committed here as a list.
  group('the recon POSIX lines (plan §2, TST-L10)', [
    row('ls | xargs cat', 'xxxxxxx', 'xxxxxxx', '.......'),
    row('ls | XARGS cat', 'x......', 'x......', '.......'),
    row('rg TOKEN', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('RG TOKEN', 'x......', 'x......', '.......'),
    row('Rg TOKEN', 'x......', 'x......', '.......'),
    row('GREP -r TOKEN', 'x......', 'x......', '.......'),
    row('grep -r TOKEN', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('FIND -name x', 'x......', 'x......', '.......'),
    row('/opt/homebrew/bin/rg TOKEN', 'xx.xxxx', 'xx.xxxx', '.......'),
    row('SH -c x', 'x......', 'x......', '.......'),
    row('grep.exe -r TOKEN', 'x......', 'x......', '.......'),
    row('cat key', 'xx.xxxx', 'xx.xxxx', '.......'),
  ]),
  // Plan §2 F9: the integration suites' POSIX-shaped command lines (`chatTools.test.ts`), whose
  // `win32` verdicts §3.7 reads. Here they run on this file's fixture, where `tooltest` is absent.
  group('the integration command lines (plan §2 F9)', [
    row('head -n 2 tooltest/link-short.txt', 'x......', 'x......', '.......'),
    row("cat tooltest/'.e'nv.short", 'xxxxxxx', 'xxxxxxx', '.......'),
    row('cd tooltest && cat link-short.txt', 'x......', 'x......', '.......'),
    row(['cd tooltest', 'cat link-short.txt'], 'x......', 'x......', '.......'),
    row(['cd tooltest', 'cat allowed.txt'], 'x......', 'x......', '.......'),
    row('grep -n API src/b.ts notes.txt', 'x......', 'x......', '.......'),
  ]),
];

/** A row's title: its index and its value, shortened, with control characters escaped. */
function titleOf(index: number, lines: string | readonly string[]): string {
  const shown = JSON.stringify(lines);
  return `#${index} ${shown.length > 90 ? `${shown.slice(0, 90)}… (${shown.length} chars)` : shown}`;
}

describe.skipIf(sep !== '/')('5c POSIX verdicts', () => {
  it('5c POSIX verdicts: every row has one character per column', () => {
    for (const g of CORPUS) {
      for (const r of g.rows) {
        for (const field of [r.verdicts.checker, r.verdicts.conversation, r.verdicts.unknown]) {
          expect(field).toHaveLength(VARIANTS.length);
        }
      }
    }
  });

  for (const g of CORPUS) {
    describe(`5c POSIX verdicts: ${g.title}`, () => {
      g.rows.forEach((r, index) => {
        it(`5c POSIX verdicts ${titleOf(index + 1, r.lines)}`, () => {
          expect(verdictsOf(r.lines)).toEqual(r.verdicts);
        });
      });
    });
  }
});

// =================================================================================================
// 5c POSIX behaviour: the W15 and W16 POSIX pins (Z6)
// =================================================================================================
// Off Windows the D-l composition returns today's lazy checker unchanged (D-l, D-g): a throw inside
// the reader still propagates (F10 is unchanged off Windows) and no lookup budget applies. These
// pins use today's exported functions with plain POSIX deps, so they hold at R0 and must hold at the
// head. If the composition gets a POSIX-reachable entry point, the pins should call it as well.

const LATE_NONCE = 'c'.repeat(32);

/** One tool call of a request, with its result text. */
interface LateCall {
  name: string;
  input: unknown;
}

/** The terminal tool and its key, as Copilot Chat names them (`isCommandValue` reads both). */
function terminal(command: string): LateCall {
  return { name: 'run_in_terminal', input: { command } };
}

function resultMarker(index: number): string {
  return `RESULT-MARKER-${index}-5c`;
}

/** A request: a user turn, then each call in an assistant turn and its result in a user turn. */
function requestOf(calls: readonly LateCall[]): RequestMessage[] {
  const messages: RequestMessage[] = [{ role: 'user', parts: [{ kind: 'text', text: 'go' }] }];
  calls.forEach((call, index) => {
    const callId = `call-${index}`;
    messages.push({
      role: 'assistant',
      parts: [{ kind: 'toolCall', callId, name: call.name, input: call.input }],
    });
    messages.push({
      role: 'user',
      parts: [{ kind: 'toolResult', callId, texts: [resultMarker(index)] }],
    });
  });
  return messages;
}

/** W16's history of 200 commands with distinct relative words, sized from the budget. */
function relativeHistory(budget: number): string[] {
  const perCommand = Math.ceil(budget / 200);
  return Array.from(
    { length: 200 },
    (_, i) => `type ${Array.from({ length: perCommand }, (_, j) => `w16_${i}_${j}.txt`).join(' ')}`,
  );
}

/** W16's history of 200 commands with distinct `cd` targets, sized from the budget. */
function cdHistory(budget: number): string[] {
  const perCommand = Math.ceil(budget / 200);
  return Array.from({ length: 200 }, (_, i) =>
    Array.from({ length: perCommand }, (_, j) => `cd w16dir_${i}_${j}`).join(' && '),
  );
}

function posixDeps(realpath: (path: string) => string | undefined): ToolInputDeps {
  const folders = new Set(['/ws', '/ws/sub', '/ws/src', '/ws/secrets']);
  return {
    roots: ['/ws'],
    matches: (path) => /(^|\/)\.env[^/]*$|\.pem$|(^|\/)secrets\//.test(path),
    realpath,
    isDirectory: (path) => folders.has(path),
    readdir: () => undefined,
    excludedPaths: new Set(['/ws/.env', '/ws/secrets/key']),
    excludedPathsComplete: true,
  };
}

function posixThrowing(on: (path: string) => boolean): ToolInputDeps {
  return posixDeps((path) => {
    if (on(path)) throw new Error("ENOENT: … '/ws/.env'");
    return undefined;
  });
}

/** D-m's terminal-output tools (the three names D-m gives as examples; step 0b's list replaces it). */
const D_M_TOOLS = ['get_terminal_output', 'terminal_last_command', 'get_task_output'];

/** Today's provider path off Windows: the folders, one lazy checker, `toolTurns`. */
function posixToolTurns(calls: readonly LateCall[], deps: ToolInputDeps): ChatTurn[] {
  const messages = requestOf(calls);
  const folders = commandFolders(commandValues(calls), deps);
  const checker = toolInputChecker({
    ...deps,
    commandFolders: folders.folders,
    foldersUnknown: folders.unknown,
  });
  return toolTurns(messages, LATE_NONCE, (input, toolName) =>
    inputExcluded(input, (value, key) => checker(value, isCommandValue(toolName, key))),
  );
}

describe.skipIf(sep !== '/')('5c POSIX behaviour', () => {
  it('5c POSIX behaviour W15 [regression][c]: a throw inside the checker still propagates', () => {
    const deps = posixThrowing((path) => /README\.md$/.test(path));
    expect(() => toolInputChecker(deps)('type README.md', true)).toThrow('ENOENT');
  });

  it('5c POSIX behaviour W15 [regression][c]: a throw inside commandFolders still propagates', () => {
    const deps = posixThrowing((path) => path === '/ws/src');
    expect(() => commandFolders(['cd src'], deps)).toThrow('ENOENT');
  });

  it('5c POSIX behaviour W15 [regression][c]: a throw inside withRealExcludedPaths still propagates', () => {
    const deps = posixThrowing((path) => path === '/ws/.env');
    expect(() => toolInputChecker(deps)).toThrow('ENOENT');
  });

  for (const [id, values] of [
    ['second', ['npm test', 'type README.md', 'git status']],
    ['third', ['npm test', 'git status', 'type README.md']],
  ] as const) {
    it(`5c POSIX behaviour W15 [regression][c]: a deferred throw on the ${id} call still propagates from toolTurns`, () => {
      const deps = posixThrowing((path) => /README\.md$/.test(path));
      expect(() => posixToolTurns(values.map(terminal), deps)).toThrow('ENOENT');
    });
  }

  it('5c POSIX behaviour W15 [regression][c]: a throw on the earliest value still propagates', () => {
    const deps = posixThrowing((path) => path === '/ws/src');
    expect(() => posixToolTurns(['cd src', 'npm test', 'git status'].map(terminal), deps)).toThrow(
      'ENOENT',
    );
  });

  it('5c POSIX behaviour W16 [regression][c]: no budget applies', () => {
    let lookups = 0;
    const counted = posixDeps(() => {
      lookups++;
      return undefined;
    });
    const deps: ToolInputDeps = {
      ...counted,
      isDirectory: (path) => {
        lookups++;
        return counted.isDirectory!(path);
      },
      readdir: (path) => {
        lookups++;
        return counted.readdir!(path);
      },
    };
    const history = [...relativeHistory(2000), ...cdHistory(2000)];
    const turns = posixToolTurns(history.map(terminal), deps);
    // Over the provisional Windows budget, and still no value excluded: no budget off Windows.
    expect(lookups).toBeGreaterThan(2000);
    for (let index = 0; index < history.length; index++) {
      expect(turns[1 + 2 * index]!.text).not.toContain(EXCLUDED_CONTENT);
    }
  });

  // Red ref (scratch, rebased onto phase-5c `f1f14f9`): the D-m POSIX pins of the red ref's own
  // copy of this file (D-m's "unchanged off Windows" half), kept beside the branch's W15 and W16
  // pins. They land on the branch with D-m.
  for (const name of D_M_TOOLS) {
    it(`5c POSIX behaviour D-m [regression][c]: ${name} {} keeps its result off Windows, as at R0`, () => {
      const turns = posixToolTurns(
        [{ name, input: {} }],
        posixDeps(() => undefined),
      );
      expect(turns[2]!.text).toContain(resultMarker(0));
      expect(turns[2]!.text).not.toContain(EXCLUDED_CONTENT);
    });
  }
});

// =================================================================================================
// 5c POSIX folder-flag bundles: the owner's Z5 exception (2026-11-30)
// =================================================================================================
// The owner approved on 2026-11-30 a POSIX change against Z5: real tar reads a link through each
// leak form below (bsdtar 3.5.3 on macOS; GNU tar 1.35 on Linux for the forms it accepts; scratch
// `c5/s15/`), and the R0 reading kept each one with no folder. The reading now matches folder flags
// as the Windows argv model does (`folderFlagValue` in `winCommands.ts`). Each leak form must give
// the verdicts of the spaced `-h -C src` form, measured at `8122d3f`; tar's dashless first word with
// a `C` makes the folders unknown; the keeps hold their `8122d3f` verdicts and folders.

/** The verdicts of `tar -h -C src -cf - abs-alias.txt` at `8122d3f`. */
const SPACED = { checker: 'x......', conversation: 'xxxxxx.', unknown: '.......' };
const SRC_FOLDERS = [`${ROOT_A}/src`, `${ROOT_B}/src`];

describe.skipIf(sep !== '/')('5c POSIX folder-flag bundles', () => {
  for (const line of [
    'tar -h -C src -cf - abs-alias.txt',
    'tar -hC src -cf - abs-alias.txt',
    'tar -hCsrc -cf - abs-alias.txt',
    'tar -LC src -cf - abs-alias.txt',
    'tar -HC src -cf - abs-alias.txt',
    'tar -h --direc src -cf - abs-alias.txt',
    'tar -h --cd src -cf - abs-alias.txt',
    'tar -h --directory=src -cf - abs-alias.txt',
    // GNU tar's no-value letters (`tar --usage`; G and i read through on Lima, c5/s15).
    'tar -hGC src -cf - abs-alias.txt',
    'tar -hiC src -cf - abs-alias.txt',
  ]) {
    it(`5c POSIX folder-flag bundles [leak]: ${line} reads src as the spaced -C does`, () => {
      expect(verdictsOf(line)).toEqual(SPACED);
      expect(commandFolders([line], DEPS)).toEqual({ folders: SRC_FOLDERS, unknown: false });
    });
  }

  it('5c POSIX folder-flag bundles [leak]: tar hcfC - src abs-alias.txt makes the folders unknown', () => {
    expect(commandFolders(['tar hcfC - src abs-alias.txt'], DEPS).unknown).toBe(true);
    expect(verdictsOf('tar hcfC - src abs-alias.txt').unknown).toBe('uuuuuuu');
  });

  for (const [line, checker, folders] of [
    ['tar -cf - app.ts', 'x......', []],
    ['tar -C src -cf - app.ts', 'x......', SRC_FOLDERS],
    ['git -c x=y status', 'x......', []],
    ['cmake -DCMAKE_BUILD_TYPE=Release ..', 'xx.xxxx', []],
    ['git diff --dirstat', 'x......', []],
  ] as const) {
    it(`5c POSIX folder-flag bundles [keep]: ${line} as at 8122d3f`, () => {
      expect(verdictsOf(line)).toEqual({ checker, conversation: checker, unknown: '.......' });
      expect(commandFolders([line], DEPS)).toEqual({ folders, unknown: false });
    });
  }
});

// The review of `af8c760` (2026-11-30), measured on real tools (scratch `c5/s15/r2/`): GNU env reads
// a link through `--chdir` and every start of it (`--c` too; coreutils 9.4 on Lima); bash and zsh
// expand a brace list in the flag word before tar runs (both tars); GNU tar reads `TAR_OPTIONS`
// (Lima; bsdtar on macOS does not), so a line that names it makes the folders unknown, as
// `GREP_OPTIONS` does. The keeps are the review's over-exclusions of `af8c760`: each must hold its
// `8122d3f` verdicts. `env -C src cat abs-alias.txt` gives `SPACED` at `8122d3f`.
describe.skipIf(sep !== '/')('5c POSIX folder-flag bundles, review of af8c760', () => {
  for (const line of [
    'env --chdir=src cat abs-alias.txt',
    'env --ch src cat abs-alias.txt',
    'env --c src cat abs-alias.txt',
    'tar -{h,C} src -cf - abs-alias.txt',
    'tar -h {-C,src} -cf - abs-alias.txt',
    // GNU make's `-d` takes no value: GNU make 3.81 and 4.3 read through `make -dC sub -pf
    // alias.mk` (c5/s15/r2/probe4-*.txt), and `make -C src -pf abs-alias.txt` gives `SPACED`.
    'make -dC src -pf abs-alias.txt',
    // `--chdir` is matched for any program (sudo needs a runcwd grant to honour it).
    'sudo --chdir=src cat abs-alias.txt',
  ]) {
    it(`5c POSIX folder-flag bundles [leak]: ${line} reads src as the spaced -C does`, () => {
      expect(verdictsOf(line)).toEqual(SPACED);
      expect(commandFolders([line], DEPS)).toEqual({ folders: SRC_FOLDERS, unknown: false });
    });
  }

  for (const lines of [
    "TAR_OPTIONS='-h -C src' tar -cf - abs-alias.txt",
    "TAR_OPTIONS='-h --directory src' tar -cf - abs-alias.txt",
    "env TAR_OPTIONS='-h -C src' tar -cf - abs-alias.txt",
    ["export TAR_OPTIONS='-h -C src'", 'tar -cf - abs-alias.txt'],
    // tar's dashless word after a wrapper or an assignment stays unknown.
    'env tar hcfC - src abs-alias.txt',
    'X=1 tar hcfC - src abs-alias.txt',
    'nice -n 5 tar hcfC - src abs-alias.txt',
    // The mode in a later word: both tars read through these (c5/s15/r2/probe3-*.txt).
    'tar hfC - src -c abs-alias.txt',
    'tar hC src -cf - abs-alias.txt',
  ]) {
    it(`5c POSIX folder-flag bundles [leak]: ${JSON.stringify(lines)} makes the folders unknown`, () => {
      expect(commandFolders(typeof lines === 'string' ? [lines] : lines, DEPS).unknown).toBe(true);
      expect(verdictsOf(lines)).toEqual({
        checker: 'x......',
        conversation: 'xxxxxxx',
        unknown: 'uuuuuuu',
      });
    });
  }

  for (const [lines, checker] of [
    ['grep -rn tar CHANGELOG', 'xx.xxxx'],
    ['echo tar Config', 'x......'],
    [['grep tar Config', 'cat src/math.ts'], 'x......'],
    ['pip install --pre "torch[cuda]"', 'x......'],
    [['pip install --pre "torch[cuda]"', 'cat src/math.ts'], 'x......'],
  ] as const) {
    it(`5c POSIX folder-flag bundles [keep]: ${JSON.stringify(lines)} as at 8122d3f`, () => {
      expect(verdictsOf(lines)).toEqual({ checker, conversation: checker, unknown: '.......' });
      expect(commandFolders(typeof lines === 'string' ? [lines] : lines, DEPS)).toEqual({
        folders: [],
        unknown: false,
      });
    });
  }

  it('5c POSIX folder-flag bundles [cost]: "ls -dC */" makes the folders unknown (d stays for make)', () => {
    expect(verdictsOf('ls -dC */')).toEqual({
      checker: 'xx.xxxx',
      conversation: 'xxxxxxx',
      unknown: 'uuuuuuu',
    });
  });
});

// POSIX round 3 (2026-11-30), measured on real tools (scratch `c5/s17/out/`): bsdtar takes a long
// option through `-W name=value` and `-W name value`, a start of the name too (`-W dir=sub`; the
// Mac's `/usr/bin/tar`, bsdtar 3.5.3; GNU tar's `-W` is `--verify`); GNU make's `-e` and `-b` take
// no value (make 3.81 and 4.3 read through `-eC`, `-bC`, `-ebC`); util-linux `unshare --wd` and its
// start `--w`, and `nsenter --wd=` (Lima, 2.39.3). A folder value that holds `=` (`-C x=y`) is read
// whole: tar, env and unshare read through such a folder on the Mac and on Lima.
describe.skipIf(sep !== '/')('5c POSIX folder-flag bundles, POSIX round 3', () => {
  for (const line of [
    'tar -h -W directory=src -cf - abs-alias.txt',
    'tar -h -Wdirectory=src -cf - abs-alias.txt',
    'tar -hWdirectory=src -cf - abs-alias.txt',
    'tar -hW directory=src -cf - abs-alias.txt',
    'tar -h -W directory src -cf - abs-alias.txt',
    'tar -h -Wdirectory src -cf - abs-alias.txt',
    'tar -h -W dir=src -cf - abs-alias.txt',
    'tar -h -cf - -W directory=src abs-alias.txt',
    // `C_BUNDLE` comes first: `-hWC` is read as `-C` (bsdtar refuses it; a folder only adds).
    'tar -hWC src -cf - abs-alias.txt',
    'make -eC src -pf abs-alias.txt',
    'make -bC src -pf abs-alias.txt',
    'make -ebC src -pf abs-alias.txt',
    // `-w` (`--print-directory`): both makes read through `-wC` (c5/s17); `w` was in the set.
    'make -wC src -pf abs-alias.txt',
    'unshare --wd=src cat abs-alias.txt',
    'unshare --wd src cat abs-alias.txt',
    'unshare --w src cat abs-alias.txt',
    'nsenter --wd=src cat abs-alias.txt',
  ]) {
    it(`5c POSIX folder-flag bundles [leak]: ${line} reads src as the spaced -C does`, () => {
      expect(verdictsOf(line)).toEqual(SPACED);
      expect(commandFolders([line], DEPS)).toEqual({ folders: SRC_FOLDERS, unknown: false });
    });
  }

  // `-W cd=src`: the split reading's `cd src -cf …` is zsh's `cd old new` (unknown, as before).
  it('5c POSIX folder-flag bundles [leak]: tar -h -W cd=src -cf - abs-alias.txt makes the folders unknown', () => {
    expect(commandFolders(['tar -h -W cd=src -cf - abs-alias.txt'], DEPS).unknown).toBe(true);
  });

  // A folder `x=y` beside the fixture's tree, with a link in it to `.env`; local deps, so that the
  // shared tree (and the R0 table's folder listings) stay as they are.
  const EQ_FOLDER = `${ROOT_A}/x=y`;
  const EQ_LINK = `${EQ_FOLDER}/eq-alias.txt`;
  const EQ: ToolInputDeps = {
    ...WILD,
    realpath: (path) =>
      path === EQ_FOLDER ? path : path === EQ_LINK ? `${ROOT_A}/.env` : realOf(path),
    isDirectory: (path) => path === EQ_FOLDER || DEPS.isDirectory!(path),
  };
  for (const line of [
    'tar -h -C x=y -cf - eq-alias.txt',
    'tar -h --directory=x=y -cf - eq-alias.txt',
    'tar -h --directory x=y -cf - eq-alias.txt',
    'tar -h -W directory=x=y -cf - eq-alias.txt',
    'env -C x=y cat eq-alias.txt',
    'env --chdir=x=y cat eq-alias.txt',
    'unshare --wd=x=y cat eq-alias.txt',
  ]) {
    it(`5c POSIX folder-flag bundles [leak]: ${line} reads the folder x=y`, () => {
      const folders = commandFolders([line], EQ);
      expect(folders).toEqual({ folders: [EQ_FOLDER], unknown: false });
      expect(toolInputChecker(EQ)(line, true)).toBe(false);
      const check = toolInputChecker({
        ...EQ,
        commandFolders: folders.folders,
        foldersUnknown: false,
      });
      expect(check(line, true)).toBe(true);
    });
  }

  // An assignment before the command keeps its reading (the split at `=` still runs).
  for (const [lines, checker] of [
    ['X=1 cat src/math.ts', 'x......'],
    [['A=b=c make', 'cat src/math.ts'], 'x......'],
  ] as const) {
    it(`5c POSIX folder-flag bundles [keep]: ${JSON.stringify(lines)} as at 2487ced`, () => {
      expect(verdictsOf(lines)).toEqual({ checker, conversation: checker, unknown: '.......' });
      expect(commandFolders(typeof lines === 'string' ? [lines] : lines, DEPS)).toEqual({
        folders: [],
        unknown: false,
      });
    });
  }

  // Round 2's Low 1: the wider letter set and the dashless rule make these whole conversations
  // unknown (fail closed); accepted costs, as `ls -dC */` is.
  for (const [line, checker] of [
    ['scp -rC src/* host:/tmp/', 'x...x..'],
    ['rsync -avC ~/a host:b', 'x......'],
    ['rg tar Cargo src', 'xx.xxxx'],
    // Round 3's finding 5: `e` joined the letter set (make's `-eC`), so grep's `-eC` reads as a folder.
    ['grep -eC src/*.ts', 'x......'],
  ] as const) {
    it(`5c POSIX folder-flag bundles [cost]: ${line} makes the folders unknown`, () => {
      expect(verdictsOf(line)).toEqual({ checker, conversation: 'xxxxxxx', unknown: 'uuuuuuu' });
    });
  }
});

// The host's ruling 1 (2026-11-30): the checker's own split at an unquoted `=` is in scope. Real
// `cat` and `dd` read a link through `x=y/<link>`, `a=b` and `if=a=b` on the Mac and on Lima
// (scratch `c5/s21/out/real-*.txt`), and the checker alone kept the unquoted forms, because its
// words were split at `=`. Local deps over `WILD`, so that the shared tree and the R0 table stay as
// they are: a folder `x=y` with a link to `.env`, and links `a=b` and `if=a=b` to it.
describe.skipIf(sep !== '/')('5c POSIX checker words with =, host ruling 1', () => {
  const EQ_REAL = new Map<string, string>([
    [`${ROOT_A}/x=y`, `${ROOT_A}/x=y`],
    [`${ROOT_A}/x=y/eq-alias.txt`, `${ROOT_A}/.env`],
    [`${ROOT_A}/a=b`, `${ROOT_A}/.env`],
    [`${ROOT_A}/if=a=b`, `${ROOT_A}/.env`],
  ]);
  const EQ: ToolInputDeps = {
    ...WILD,
    realpath: (path) => EQ_REAL.get(path) ?? realOf(path),
    isDirectory: (path) => path === `${ROOT_A}/x=y` || DEPS.isDirectory!(path),
  };
  const check = toolInputChecker(EQ);

  for (const line of [
    'cat x=y/eq-alias.txt',
    'cat ./x=y/eq-alias.txt',
    'cat a=b',
    'cat ./a=b',
    'head -n 1 a=b',
    'dd if=a=b status=none',
    'dd if=x=y/eq-alias.txt status=none',
    // dd reads the file `if=a=b`: the part after the first `=`.
    'dd if=if=a=b status=none',
  ]) {
    it(`5c POSIX checker words with = [leak]: ${line} is excluded by the checker alone`, () => {
      expect(check(line, true)).toBe(true);
    });
  }

  // The quoted forms were excluded before the fix (the split reading keeps a quoted `=`).
  for (const line of [`cat 'a=b'`, 'cat "x=y/eq-alias.txt"', `dd if='a=b' status=none`]) {
    it(`5c POSIX checker words with = [pin]: ${line} is excluded by the checker alone`, () => {
      expect(check(line, true)).toBe(true);
    });
  }

  // Beside those links, a word with `=` that names no file stays kept.
  for (const line of [
    'X=1 npm test',
    'NODE_ENV=test npm test',
    'npm --prefix=./x test',
    'ls --width=80',
    'cat src/math.ts',
  ]) {
    it(`5c POSIX checker words with = [keep]: ${line} stays kept beside the links`, () => {
      expect(check(line, true)).toBe(false);
    });
  }

  // On the shared tree (no file with `=`), the keeps hold their `499dc57` verdicts and folders.
  for (const line of [
    'X=1 npm test',
    'NODE_ENV=test npm test',
    'git -c a=b status',
    'npm --prefix=./x test',
    'ls --width=80',
  ]) {
    it(`5c POSIX checker words with = [keep]: ${line} as at 499dc57`, () => {
      expect(verdictsOf(line)).toEqual({
        checker: 'x......',
        conversation: 'x......',
        unknown: '.......',
      });
      expect(commandFolders([line], DEPS)).toEqual({ folders: [], unknown: false });
    });
  }

  // The cost (fail closed): beside a link named `a=b`, the option value `a=b` is read as that file.
  it('5c POSIX checker words with = [cost]: git -c a=b status is excluded beside a link a=b', () => {
    expect(check('git -c a=b status', true)).toBe(true);
  });
});

// The same root in the other shapes of a word (the last round's check, 2026-11-30): a wildcard, a
// brace list, a folder argument and a folder change. Real `cat`, `tar` and `cd` read through each on
// the Mac and on Lima (scratch `c5/s21/out/real2-*.txt`). Deps with folder listings and a real
// excluded file `x=y/k.pem` (a folder argument needs one; a link inside is the README's `tar -h`
// residual). At `499dc57` the checker alone kept every row but `cat a=*`; the `cd` rows were already
// excluded through unknown folders.
describe.skipIf(sep !== '/')('5c POSIX checker words with =, other shapes', () => {
  const X = `${ROOT_A}/x=y`;
  const REAL = new Map<string, string>([
    [X, X],
    [`${X}/eq-alias.txt`, `${ROOT_A}/.env`],
    [`${X}/k.pem`, `${X}/k.pem`],
    [`${ROOT_A}/a=b`, `${ROOT_A}/.env`],
  ]);
  const LIST = new Map<string, string[]>([
    [ROOT_A, ['.env', 'a=b', 'alias.txt', 'linkdir', 'secrets', 'sp ace', 'src', 'x=y']],
    [X, ['eq-alias.txt', 'k.pem']],
  ]);
  const SHAPES: ToolInputDeps = {
    ...WILD,
    excludedPaths: new Set([...WILD.excludedPaths!, `${X}/k.pem`]),
    realpath: (path) => REAL.get(path) ?? realOf(path),
    isDirectory: (path) => path === X || DEPS.isDirectory!(path),
    readdir: (path) => LIST.get(path) ?? (DEPS.isDirectory!(path) ? [] : undefined),
  };
  const conversation = (values: readonly string[]): boolean => {
    const folders = commandFolders(values, SHAPES);
    return toolInputChecker({
      ...SHAPES,
      commandFolders: folders.folders,
      foldersUnknown: folders.unknown,
    })(values.at(-1)!, true);
  };

  for (const line of [
    'cat x=y/*',
    'cat ./x=y/*.txt',
    'cat a=?',
    'cat a=*',
    'cat {a=b,zz}',
    'cat x=y/{eq-alias.txt,zz}',
    'dd if=x=y/* status=none',
    'tar -cf - x=y',
    'cp -r x=y out',
  ]) {
    it(`5c POSIX checker words with = [leak]: ${line} is excluded by the checker alone`, () => {
      expect(toolInputChecker(SHAPES)(line, true)).toBe(true);
      expect(conversation([line])).toBe(true);
    });
  }

  for (const lines of [
    'cd x=y && cat eq-alias.txt',
    'cd ./x=y; cat eq-alias.txt',
    ['cd x=y', 'cat eq-alias.txt'],
  ]) {
    it(`5c POSIX checker words with = [leak]: ${JSON.stringify(lines)} is excluded`, () => {
      const values = typeof lines === 'string' ? [lines] : lines;
      expect(conversation(values)).toBe(true);
    });
  }
});
