// The Windows command reader's cases (docs/plans/phase-5c-windows-tools.md §3.5, D-j). Phase 5c
// step 1 lands only the regression cases of §3.5: the group that is already `true` at R0 (after the
// red ref's logged two-way re-sort, which moved W12.4 from the leak column to this one), so every
// case here is green before any reader code exists. They guard right-by-accident catches and the
// narrowings of §3.2 rule 5. Each step 2 commit adds its group's leak and keep cases next to its
// code; K, X, R and S land with P8's removal (step 3). Step 1's red-ref amendments (A2, A4) add 21
// more regression cases, measured true at R0 (scratch `c5/s1/gaps/amendments.final.json`): W8's
// `-Recurse:$false` and the names and forms of the W3, W4 (c) and W11 tables that the POSIX reading
// already catches, so they do not isolate their entries.
//
// Step 2 (a) moves W2's and W8's leak and keep cases here from the red ref, unchanged (ids, command
// lines and asserted values), with the reader code they prove (`winCommands.ts`). Step 2 (b) moves
// the cmd reading's W1 and W4 cases here the same way (W1.1, W1.3, W1.8, W4.1 to W4.4, W4.6), with
// test-only additions for the caret, W4's literal tail and cmd's `/x:value` switches.
//
// Step 2 (d) moves W3's and W5's describes here from the red ref, unchanged (ids, command lines
// and asserted values; W3.n35 to W3.n37, step 1's regression rows, now come from the red ref's
// table with the same ids, lines and values), with the three W2 lines that waited for `cmd` as a
// W3 name (W2.53 to W2.55), and test-only additions for the W3 and W5 forms that no red-ref case
// isolates (W2.56 to W2.58, W3.48 to W3.65, W5.15 to W5.26).
//
// Step 2 (g) moves W11's and W13's cases, their name tables, and W4.7, W4.8 and W4 (c)'s table here
// from the red ref, unchanged (ids, command lines and asserted values), with the reader code of
// W11, W13, W4 (b) and §3.2 rule 5's narrowing (i).
//
// Step 3 moves the corpora fragment (K with P8 on and with P8 off, X, R, S and the corpus guards)
// here from the red ref, with P8's removal. Its cases are unchanged; only its two option constants
// and two comment lines lose the P8 flag, which no longer exists.
//
// Every case runs through the one harness of §3.5 (the shared fixture's `excluded`, or `runRequest`
// for W14), with `patternSet: true`, as D-j states for the W cases (P8 is gone since step 3, which
// dropped the cases' override that switched it off). A list of values is one conversation; the last
// value is the one asserted, and every value is checked. Every case asserts that the fixture's file
// system saw no network call (Z4). Each title carries the case's kind, its plan tag ([m] measured,
// [c] read from code) and its entry id (W<rule>.<n>, numbered in plan order). The file runs where
// `sep` is "\\": under `npm run test:win32paths` on the Mac and Linux, and with the real
// `path.win32` on the Windows VM.
import { posix, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  braceForms,
  chargeMatchWork,
  platformExcludeOptions,
  withMatchBudget,
} from '../../src/core/context/exclude';
import { createPathOracle, type PathOracleFs } from '../../src/core/context/pathOracle';
import {
  EXCLUDED_CONTENT,
  toolTurns,
  type ChatTurn,
  type RequestMessage,
} from '../../src/features/chat/messages';
import {
  commandFolders,
  MATCH_WORK_BUDGET,
  toolInputChecker,
  toolInputVerdicts,
  toolValueExcluded,
  type ToolInputDeps,
  type ToolInputRequest,
} from '../../src/features/chat/toolInput';
import {
  commandWordOf,
  crtArgv,
  shortAliases,
  shortAliasMatch,
  shortNamesOf,
  windowsFolderTargets,
  windowsGlobs,
} from '../../src/features/chat/winCommands';
import * as fixture from './helpers/toolInputWindowsFixture';
import {
  type FixtureFs as FixtureFsOf,
  afterReaddir,
  buildDeps,
  calls,
  excluded,
  excludedListOf,
  fs,
  keyOf,
  lookupArgs,
  nativeGives,
  networkCalls,
  networkLookups,
  PATTERNS,
  SEARCH_WORD,
  verdicts,
  workspaceOf,
  type Variant,
} from './helpers/toolInputWindowsFixture';

// =================================================================================================
// The shared fixture guard tests (ported verbatim from the red ref, step 3 review A3)
// =================================================================================================
// The guard tests of the shared fixture (docs/plans/phase-5c-windows-tools.md §3.5): the alias is
// really an alias of `.env` through the oracle (round 1: an unlisted `sub` made it absent), and no
// declared search word or bare non-path word can name an excluded file by itself. These are not
// red-first cases: they pass at the red ref and at the head.

/**
 * The search words the plan's cases declare (§3.5, §3.6): `TODO` everywhere, and the others its
 * literal command strings search for (`grep.exe -r TOKEN .`, `Select-String FAIL`, `findstr version`,
 * `grep -e foo`).
 */
const SEARCH_WORDS = [SEARCH_WORD, 'TOKEN', 'FAIL', 'version', 'foo'];

/**
 * Bare words of the plan's literal command strings that are not meant as paths: parameter values,
 * subcommands, names and text (W3, W4, W5, K, X).
 */
const NON_PATH_WORDS = [
  'test',
  'status',
  'start',
  'build',
  'waiting',
  'for',
  'Release',
  'done',
  'it',
  'fine',
  'Stop',
  'SilentlyContinue',
  'notepad',
  'backup',
  'new-tab',
  'Win32_Process',
  'Create',
  'CI',
  'true',
  'up',
  'push',
  'apply',
  'install',
  'lodash@~4.17.0',
  'HEAD~1',
  'CPU',
  'Get-ChildItem:Recurse',
  'PowerShell.OnIdle',
  'j',
];

/** Every tail of a path at a separator: `C:\ws\secrets\key`, `ws\secrets\key`, `secrets\key`, `key`. */
function tailsOf(path: string): string[] {
  const parts = path.split('\\');
  return parts.map((_, i) => parts.slice(i).join('\\'));
}

/** The excluded names and tails of a variant, with the short names that the fixture gives them. */
function excludedTails(variant: Variant): string[] {
  const ws = workspaceOf(variant);
  // V's excluded list is empty; its files and patterns are the shared fixture's.
  const listed = excludedListOf(variant === 'V' ? 'base' : variant);
  return [
    ...listed.flatMap(tailsOf),
    ...tailsOf(`${ws}\\ENV~1`),
    ...tailsOf(`${ws}\\SECRET~1\\key`),
  ];
}

describe.skipIf(sep !== '\\')('5c guard: the shared fixture', () => {
  it('5c guard: the realpath of C:\\ws\\sub\\alias.txt is C:\\ws\\.env through the oracle', () => {
    const deps = buildDeps();
    // Through the oracle's walk, which reads `sub` from its parent's listing (an unlisted `sub` made
    // the alias absent in the planning harness, round 1); the raw fake would resolve it anyway.
    expect(deps.realpath('C:\\ws\\sub\\alias.txt')).toBe('C:\\ws\\.env');
    const listing = fs.entries('C:\\ws').find((entry) => entry.name === 'sub');
    expect(listing?.isDirectory()).toBe(true);
    expect(fs.entries('C:\\ws\\sub').map((entry) => [entry.name, entry.isSymbolicLink()])).toEqual([
      ['alias.txt', true],
    ]);
    expect(networkCalls()).toEqual([]);
  });

  it('5c guard: the same alias in variant D is D:\\ws\\.env', () => {
    const deps = buildDeps({ variant: 'D' });
    expect(deps.realpath('D:\\ws\\sub\\alias.txt')).toBe('D:\\ws\\.env');
    expect(networkCalls()).toEqual([]);
  });

  it('5c guard: the host drive is C: (a root-relative word resolves to C:\\n, which is absent)', () => {
    // The scaffolding commit's host drive (plan step 1); K9 and K10 rely on it.
    buildDeps({ variant: 'D' });
    expect(fs.resolveRootRelative('\\n')).toBe('C:\\n');
    expect(fs.exists('C:\\n')).toBe(false);
    expect(networkCalls()).toEqual([]);
  });

  it('5c guard: no declared search word or bare word equals or ends like an excluded name or tail', () => {
    // AMBIGUOUS: "ends like" is read as a plain suffix of the folded word (stricter than the
    // reader's tail match at a separator), so `monkey` would count for `key`.
    for (const variant of ['base', 'V', 'D'] as const) {
      const tails = excludedTails(variant).map(keyOf);
      const deps = buildDeps({ variant });
      for (const word of [...SEARCH_WORDS, ...NON_PATH_WORDS]) {
        const key = keyOf(word);
        for (const tail of tails) {
          expect(key === tail || key.endsWith(tail), `${variant}: ${word} ~ ${tail}`).toBe(false);
        }
        // Nor does a pattern match the word itself (`.env*`, `*.pem`, `secrets/**`).
        expect(deps.matches(word), `${variant}: ${word} against ${PATTERNS.join(' ')}`).toBe(false);
      }
      expect(networkCalls()).toEqual([]);
    }
  });
});

// =================================================================================================
// W1 to W6
// =================================================================================================

type W16Kind = 'leak' | 'regression' | 'keep';
type W16Variant = 'base' | 'V';

/** The deps options of D-j for a W case: P8 off, a pattern set, the given fixture variant. */
const w16Options = (variant: W16Variant) => ({ patternSet: true, variant }) as const;

/** A case's lines for its title, with every non-ASCII character as a `\u` escape. */
const w16Show = (lines: string | string[]): string =>
  JSON.stringify(lines).replace(
    /[^\x20-\x7e]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  );

/** One case: a conversation (the last value is asserted, every value is checked). */
function w16Case(
  rule: string,
  kind: W16Kind,
  tag: 'm' | 'c',
  id: string,
  lines: string | string[],
  variant: W16Variant = 'base',
): void {
  const expected = kind !== 'keep';
  const where = variant === 'V' ? ' (variant V)' : '';
  it(`5c ${rule} [${kind}][${tag}] ${id}${where}: ${w16Show(lines)}`, () => {
    expect(excluded(lines, w16Options(variant))).toBe(expected);
    expect(networkCalls()).toEqual([]);
  });
}

/** The time bound of a cost case, in milliseconds (R0 checks these lines in under 30 ms). */
const COST_MS = 2000;

/**
 * A rule 8 cost case: a long line that R0 keeps, kept again, without a throw and within `COST_MS`.
 * The title shows the expression that builds the line, not the line.
 */
function w16CostCase(rule: string, id: string, shown: string, line: string): void {
  it(`5c ${rule} [keep][c] ${id}: ${shown}`, () => {
    const start = performance.now();
    expect(excluded(line, w16Options('base'))).toBe(false);
    expect(performance.now() - start).toBeLessThan(COST_MS);
    expect(networkCalls()).toEqual([]);
  });
}

/** Sets (or deletes, for undefined) one environment variable while `run` runs, then restores it. */
function w16WithEnv<T>(name: string, value: string | undefined, run: () => T): T {
  const before = process.env[name];
  try {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    return run();
  } finally {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  }
}

describe.skipIf(sep !== '\\')('5c W1 quotes, escapes, whitespace', () => {
  w16Case('W1', 'leak', 'm', 'W1.1', 'type .e^nv');
  // U+2018 and U+2019, the curly single quotes.
  w16Case('W1', 'leak', 'm', 'W1.2', 'type \u2018.env\u2019');
  // The caret continuation: `type .e^`, a newline, `nv`. AMBIGUOUS: the plan's ⏎ does not say LF or
  // CRLF; LF is used here.
  w16Case('W1', 'leak', 'm', 'W1.3', 'type .e^\nnv');
  // U+0085 (NEL) between the command word and its argument.
  w16Case('W1', 'leak', 'm', 'W1.4', 'gc\u0085sub\\alias.txt');
  w16Case('W1', 'regression', 'm', 'W1.5', 'gc .e`nv');
  w16Case('W1', 'regression', 'm', 'W1.6', 'type ".e"nv');
  // A trailing U+00A0 (NBSP); moved from leak in round 1 (true at R0 with `sub` listed).
  w16Case('W1', 'regression', 'm', 'W1.7', 'type sub\\alias.txt\u00a0');
  w16Case('W1', 'keep', 'm', 'W1.8', 'echo "it\'s fine"');
  // Group (b)'s test-only additions (not in the red ref). In cmd, `^>` and `^<` are literal
  // characters, not redirections, so the word after them is an argument: `/s` is a switch of `dir`
  // and of `findstr`, and the line is excluded under D6 as `dir /s` is (a security review). Both
  // [c] false at R0 and at `6f98f27`.
  w16Case('W1', 'leak', 'c', 'W1.9', 'dir ^> /s');
  w16Case('W1', 'leak', 'c', 'W1.10', 'findstr ^< /s TODO *.ts');
  // A caret inside the command word: cmd removes it, so `di^r` is `dir` ([c] false at R0).
  w16Case('W1', 'leak', 'c', 'W1.11', 'di^r /s /b');
  // The rest of a glued internal command is an argument: cmd runs `type.env` as `type .env`
  // (premise P-13, measured on the VM in step 0a) ([c] false at R0).
  w16Case('W1', 'leak', 'c', 'W1.12', 'type.env');
  // cmd reads each line on its own, so a line break ends an open `"` and the command: the second
  // line runs `dir /s` ([c] false at R0).
  w16Case('W1', 'leak', 'c', 'W1.13', 'echo "x\ndir /s"');
  // Group (c)'s test-only additions (not in the red ref), for the PowerShell reading (§3.4.1). The
  // curly double quotes count as `"` (premise P-1), and adjacent bare and quoted parts join into one
  // word, so `.e‘’nv` is `.env` (both [c] false at R0 and at `202b113`).
  w16Case('W1', 'leak', 'c', 'W1.14', 'type \u201c.env\u201d');
  w16Case('W1', 'leak', 'c', 'W1.15', 'type .e\u2018\u2019nv');
  // An unclosed quote or here-string in the PowerShell reading is tier U; the POSIX reading sees no
  // quote in either line (both [c] false at R0 and at `202b113`).
  w16Case('W1', 'leak', 'c', 'W1.16', 'echo \u2018x');
  w16Case('W1', 'leak', 'c', 'W1.17', 'Write-Output @\u2018\nx');
  // A here-string ends only at a line that starts with its closing quote and `@`, so the curly
  // quote inside it closes nothing; and a quote inside a `#` comment opens nothing. Neither line is
  // an unclosed quote (both [c] false at R0 and at `202b113`).
  w16Case('W1', 'keep', 'c', 'W1.18', "Write-Output @'\nit\u2019s\n'@");
  w16Case('W1', 'keep', 'c', 'W1.19', 'npm test # it\u2019s fine');
  // Round 6's ruling for group (b): an unclosed `"` in the cmd reading is tier U (§3.4.2). In cmd,
  // `'` is an ordinary character, so `'"'` opens a quote that the line never closes; the POSIX and
  // PowerShell readings read a closed `'…'`. In variant V (an empty excluded list) tier C and D6
  // never fire, so only tier U can exclude it ([c] false at R0 and at `35abb61`). This is the cost
  // that group (b)'s log names (`echo '"'`).
  w16Case('W1', 'leak', 'c', 'W1.20', "echo '\"'", 'V');
  // Group c2's test-only additions (not in the red ref), for code inspection 1 (WIN5C-INSPECT-002
  // and -003). PowerShell's whitespace above U+00FF is `char.IsSeparator` (Zs, Zl and Zp): Z17's
  // group c2 rows (scratch `c5/s2/c2/vm/out`) show that PowerShell 5.1 splits `gc<sep>.env` at
  // each of these 15 and cmd splits `type<sep>README.md` at each of them, while U+200B and U+FEFF
  // split in neither. The POSIX reading splits at them too, but knows no `gci`, so only the Windows
  // readings' split makes `gci<sep>-r` a recursive Get-ChildItem (D6). One case per separator,
  // each [c] false at R0 and at `73de42d`.
  const w1Separators: ReadonlyArray<readonly [id: string, separator: string]> = [
    ['W1.21', '\u1680'],
    ['W1.22', '\u2000'],
    ['W1.23', '\u2001'],
    ['W1.24', '\u2002'],
    ['W1.25', '\u2003'],
    ['W1.26', '\u2004'],
    ['W1.27', '\u2005'],
    ['W1.28', '\u2006'],
    ['W1.29', '\u2007'],
    ['W1.30', '\u2008'],
    ['W1.31', '\u2009'],
    ['W1.32', '\u200a'],
    ['W1.33', '\u202f'],
    ['W1.34', '\u205f'],
    ['W1.35', '\u3000'],
  ];
  for (const [id, separator] of w1Separators) {
    w16Case('W1', 'leak', 'c', id, `gci${separator}-r`);
  }
  // U+180E (Mongolian vowel separator): PowerShell 5.1 does not split at it, cmd does (Z17), so
  // cmd runs `dir /s` (D6; [c] false at R0 and at `73de42d`). The same line as W1.25 in variant V
  // is kept: D6 never fires there, so the split adds no other exclusion ([c] false at R0 and at
  // `73de42d`).
  w16Case('W1', 'leak', 'c', 'W1.36', 'dir\u180e/s');
  w16Case('W1', 'keep', 'c', 'W1.37', 'gci\u2003-r', 'V');
  // A lone CR ends a PowerShell statement (Z17: `Write-Output a<CR>gc .env` reads the file), so
  // `gci -r` after it is a recursive command (D6); the same line in variant V is kept (both [c]
  // false at R0 and at `73de42d`).
  w16Case('W1', 'leak', 'c', 'W1.38', 'npm test\rgci -r');
  w16Case('W1', 'keep', 'c', 'W1.39', 'npm test\rgci -r', 'V');
  // A lone CR ends a `#` comment (Z17: `Write-Output a # x<CR>gc .env` reads the file), so the
  // curly quote after it is an unclosed quote, tier U, in variant V too ([c] false at R0 and at
  // `73de42d`).
  w16Case('W1', 'leak', 'c', 'W1.40', 'npm test # x\recho \u2018y', 'V');
  // A here-string's header and its closing line may end with a lone CR (Z17: each form below,
  // followed by `gc .env`, reads the file), so none of these is an unclosed quote. The first three
  // are [c] false at R0, true at `73de42d` and false at the head; the CRLF form is a guard, false at
  // `73de42d` already.
  w16Case('W1', 'keep', 'c', 'W1.41', "Write-Output @'\rit\u2019s\r'@");
  w16Case('W1', 'keep', 'c', 'W1.42', "Write-Output @'\rit\u2019s\n'@");
  w16Case('W1', 'keep', 'c', 'W1.43', "Write-Output @'\nit\u2019s\r'@");
  w16Case('W1', 'keep', 'c', 'W1.44', "Write-Output @'\r\nit\u2019s\r\n'@");
  // Group c3's test-only additions (not in the red ref), for code inspection 2 (WIN5C-INSPECT-004)
  // and the round 7 entry B8 (\u00a73.4.2, a lone CR). cmd deletes a CR that no LF follows and joins its
  // neighbours (Z17 C2.cr-cmd-word-stdin and -c: `type sub\ali<CR>as.txt` reads the excluded file),
  // so the cmd reading also reads the line with each lone CR removed. The Z17 line, in the shared
  // fixture and in variant V; a CR inside a command word (`dir /s` and `robocopy a b` joined, D6);
  // inside a file name; and after a caret, where the joined reading runs `dir /s` (all [m] false at
  // R0 and at `ce705c5`).
  w16Case('W1', 'leak', 'm', 'W1.45', 'type sub\\ali\ras.txt');
  w16Case('W1', 'leak', 'm', 'W1.46', 'type sub\\ali\ras.txt', 'V');
  w16Case('W1', 'leak', 'm', 'W1.47', 'di\rr /s');
  w16Case('W1', 'leak', 'm', 'W1.48', 'robo\rcopy a b');
  w16Case('W1', 'leak', 'm', 'W1.49', 'type .e\rnv');
  w16Case('W1', 'leak', 'm', 'W1.50', 'echo ^\r" & dir /s "');
  // The cost, fail closed: joined, `echo ^<CR>"a"` is `echo ^"a"`, which leaves a quote open, and
  // tier U is the OR of the two readings, in variant V too ([m] false at R0 and at `ce705c5`).
  w16Case('W1', 'leak', 'm', 'W1.51', 'echo ^\r"a"');
  w16Case('W1', 'leak', 'm', 'W1.52', 'echo ^\r"a"', 'V');
  // Keep: joined, these name nothing (`echo ab`, `npm testnpm run build`, `npm test`); and the two
  // guards of group c2's narrowing, which stay false joined too (`npm test; gci-r`, `gc@p`: in cmd
  // `;` separates arguments, in PowerShell the CR ends the statement) (all [m] false at R0 and at
  // `ce705c5`).
  w16Case('W1', 'keep', 'm', 'W1.53', 'echo a\rb');
  w16Case('W1', 'keep', 'm', 'W1.54', 'npm test\rnpm run build');
  w16Case('W1', 'keep', 'm', 'W1.55', 'np\rm test');
  w16Case('W1', 'keep', 'm', 'W1.56', 'npm test; gci\r-r');
  w16Case('W1', 'keep', 'm', 'W1.57', 'gc\r@p');
});

describe.skipIf(sep !== '\\')('5c W2 command words', () => {
  // One leak case per entry of W2's normalization (all [m] false at BASE).
  w16Case('W2', 'leak', 'm', 'W2.1', 'C:\\Windows\\System32\\findstr.exe /S TODO *.ts');
  w16Case('W2', 'leak', 'm', 'W2.2', 'FINDSTR /S TODO *.ts');
  w16Case('W2', 'leak', 'm', 'W2.3', '& rg.EXE TODO');
  w16Case('W2', 'leak', 'm', 'W2.4', '@findstr /s TODO *.ts');
  w16Case('W2', 'leak', 'm', 'W2.5', 'rg.com TODO');
  w16Case('W2', 'leak', 'm', 'W2.6', 'rg.cmd TODO');
  w16Case('W2', 'leak', 'm', 'W2.7', 'rg.bat TODO');
  w16Case('W2', 'leak', 'm', 'W2.8', 'rg.ps1 TODO');
  w16Case('W2', 'leak', 'm', 'W2.9', 'rg. TODO');
  w16Case('W2', 'leak', 'm', 'W2.10', "'C:\\tools\\rg.exe' TODO");
  w16Case('W2', 'leak', 'm', 'W2.11', '.\\rg.exe TODO');
  w16Case('W2', 'leak', 'm', 'W2.12', 'RG TODO');
  w16Case('W2', 'leak', 'm', 'W2.13', 'xargs.exe type');
  // The `~digit` rule, with no encoded command.
  w16Case(
    'W2',
    'leak',
    'm',
    'W2.14',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\POWERS~1.EXE -NoProfile',
  );
  w16Case('W2', 'regression', 'm', 'W2.15', '"rg" TODO');
  w16Case('W2', 'regression', 'c', 'W2.16', 'grep.exe -r TOKEN .');
  w16Case('W2', 'keep', 'm', 'W2.17', '& git status');
  // A6: a basename on `/` (R0 already takes `rg` from a plain `C:/tools/rg`, so a suffix is needed)
  // and a trailing space (all [m] false at R0).
  w16Case('W2', 'leak', 'm', 'W2.18', 'C:/tools/rg.exe TODO');
  w16Case('W2', 'leak', 'm', 'W2.19', '"rg " TODO');
  // Group (a)'s adversarial check (test-only additions, not in the red ref): a redirection before
  // the command word does not hide it (both [c] false at R0).
  w16Case('W2', 'leak', 'c', 'W2.20', '<nul xargs.exe type');
  w16Case('W2', 'leak', 'c', 'W2.21', '2>nul POWERS~1.EXE -NoProfile');
  // Rule 8: the command-word expansion after `if`, `do` and `else` costs a bounded synchronous
  // time and never throws (each [c] false at R0 within 30 ms).
  w16CostCase('W2', 'W2.22', "'if '.repeat(30) + 'x'", 'if '.repeat(30) + 'x');
  w16CostCase('W2', 'W2.23', "'do '.repeat(20000) + 'x'", 'do '.repeat(20000) + 'x');
  w16CostCase('W2', 'W2.24', "'else '.repeat(20000) + 'x'", 'else '.repeat(20000) + 'x');
  w16CostCase('W2', 'W2.25', "'if ' + 'x '.repeat(20000)", 'if ' + 'x '.repeat(20000));
  w16CostCase('W2', 'W2.26', "'if '.repeat(20000) + 'x'", 'if '.repeat(20000) + 'x');
  w16CostCase('W2', 'W2.27', "'if ' + 'dir '.repeat(20000)", 'if ' + 'dir '.repeat(20000));
  // Rule 8 for one command word: trimming trailing dots and spaces is linear.
  it("5c W2 [cost][c] W2.28: commandWordOf('x' + '.'.repeat(50000) + 'x')", () => {
    const start = performance.now();
    expect(commandWordOf('x' + '.'.repeat(50000) + 'x')).toBe('x' + '.'.repeat(50000) + 'x');
    expect(performance.now() - start).toBeLessThan(COST_MS);
  });
  // Round 6, A15 (§3.4.2, glued external names): in the cmd reading, the part before each `/` of a
  // command word is a command word too (by W2), and the rest of the word, from that `/` on, is its
  // first arguments; a part that is empty, only dots or a bare drive gives none. Z17 measured cmd
  // cutting a bare or relative name at its first `/`, internal and external alike. Leak cases, one
  // per name (all [m] false at R0 and at `f0e1aef`).
  w16Case('W2', 'leak', 'm', 'W2.29', 'tree/f');
  w16Case('W2', 'leak', 'm', 'W2.30', 'tree.com/f');
  w16Case('W2', 'leak', 'm', 'W2.31', 'xcopy/s src out');
  w16Case('W2', 'leak', 'm', 'W2.32', 'where/r src app.ts');
  w16Case('W2', 'leak', 'm', 'W2.33', 'attrib/s *.ts');
  w16Case('W2', 'leak', 'm', 'W2.34', 'robocopy/s src out');
  w16Case('W2', 'leak', 'm', 'W2.35', 'findstr.exe/s TODO *.ts');
  // Guards that W2's basename reading of the whole word stays ([m] false at R0, already true at
  // `f0e1aef`).
  w16Case('W2', 'leak', 'm', 'W2.36', 'tools/where.exe /r src app.ts');
  w16Case('W2', 'leak', 'm', 'W2.37', 'C:/Windows/System32/where.exe /r src app.ts');
  // Keep: the part `.` (W3's dot-sourcing word) and the bare drive `C:` (W11's folder change) give
  // no command word, and `node_modules` and `.bin` name nothing (all [m] false at R0 and at
  // `f0e1aef`). The first two isolate their exceptions once W3 (step 2 (d)) and W11 (step 2 (g))
  // land.
  w16Case('W2', 'keep', 'm', 'W2.38', './gradlew build');
  w16Case('W2', 'keep', 'm', 'W2.39', 'C:/Windows/System32/whoami.exe');
  w16Case('W2', 'keep', 'm', 'W2.40', 'node_modules/.bin/tsc --noEmit');
  // A15's stated cost: the parts of a drive-led name are read too, fail closed, so the part
  // `PROGRA~1` is W2's `~digit` rule, tier U ([m] false at R0 and at `f0e1aef`). A15's two other
  // cost lines, `if exist cmd/x echo y` and `"C:/Program Files/Git/cmd/git.exe" status`, rest on
  // `cmd` as a W3 name, so they land with W3's code in step 2 (d).
  w16Case('W2', 'leak', 'm', 'W2.41', 'C:/PROGRA~1/Git/cmd/git.exe status');
  // Group c3's test-only additions (not in the red ref), for code inspection 2 (WIN5C-INSPECT-005)
  // and the round 7 entry B2: a drive-relative command word. A leading `X:` followed by a character
  // that is not `\` or `/` is also dropped, as an extra name, so `C:rg.exe` also gives `rg` and
  // `C:tree` gives `tree` (D6 through `RECURSIVE_TOOLS`), and A15's prefixes `C:tree/f` and
  // `C:xcopy/s src out` are read so too (fail-closed readings) (all [m] false at R0 and at
  // `b9ca728`).
  w16Case('W2', 'leak', 'm', 'W2.42', 'C:rg.exe TODO');
  w16Case('W2', 'leak', 'm', 'W2.43', 'C:rg TODO');
  w16Case('W2', 'leak', 'm', 'W2.44', 'C:tree.com /f');
  w16Case('W2', 'leak', 'm', 'W2.45', 'C:tree /f');
  w16Case('W2', 'leak', 'm', 'W2.46', 'C:tree/f');
  w16Case('W2', 'leak', 'm', 'W2.47', 'C:xcopy/s src out');
  w16Case('W2', 'leak', 'm', 'W2.48', 'C:findstr /s TODO *.ts');
  // Keep: the extra name is no listed name, and a separator later in the word gives the basename
  // `run` either way ([m] false at R0 and at `b9ca728`).
  w16Case('W2', 'keep', 'm', 'W2.49', 'C:run.exe build');
  w16Case('W2', 'keep', 'm', 'W2.50', 'C:npm test');
  w16Case('W2', 'keep', 'm', 'W2.51', 'C:tools\\run.exe build');
  // Guard, tagged leak: true already through A15's later prefix ([m] false at R0, true at
  // `b9ca728`).
  w16Case('W2', 'leak', 'm', 'W2.52', 'C:tools/tree/f');
  // Group (d)'s held lines, which need `cmd` as a W3 name. A15's two other cost lines (see W2.41;
  // round 6): every word after `if` is a command start, so the part `cmd` of `cmd/x` is a command
  // word; and the part `cmd` of a quoted drive-led name is read too, fail closed. Both [m] false at
  // R0 and at `f0e1aef`, asserted true (costs, tier U). And round 7's B2.2: a drive-relative `cmd`
  // gives the name `cmd` ([m] false at R0 and at `b9ca728`, true once W3 lands).
  w16Case('W2', 'leak', 'm', 'W2.53', 'if exist cmd/x echo y');
  w16Case('W2', 'leak', 'm', 'W2.54', '"C:/Program Files/Git/cmd/git.exe" status');
  w16Case('W2', 'leak', 'm', 'W2.55', 'C:cmd /c dir');
  // Group (d)'s test-only additions (not in the red ref), group c3's adversarial check, finding 5:
  // the siblings of B2.2 ([c] false at R0 and at `dea084b`, true once W3 lands).
  w16Case('W2', 'leak', 'c', 'W2.56', 'C:powershell -c x');
  w16Case('W2', 'leak', 'c', 'W2.57', 'C:pwsh -c x');
  w16Case('W2', 'leak', 'c', 'W2.58', 'D:cmd /c dir');
});

describe.skipIf(sep !== '\\')('5c W3 interpreters', () => {
  // X: the base64 word of the UTF-16LE script `gc .env` (§3.5).
  const X = 'ZwBjACAALgBlAG4AdgA=';
  // B1, B2, B3: the base64 words of the UTF-16LE scripts `gc sub\alias.txt # 中`,
  // `gc sub\ж\..\alias.txt` and `gc sub\alias.txt #` followed by one extra byte (§3.5).
  const B1_BYTES = Buffer.from('gc sub\\alias.txt # 中', 'utf16le');
  const B2_BYTES = Buffer.from('gc sub\\ж\\..\\alias.txt', 'utf16le');
  // AMBIGUOUS: the plan says "followed by one extra byte" and names no value; 0x41 is used here.
  const B3_BYTES = Buffer.concat([
    Buffer.from('gc sub\\alias.txt #', 'utf16le'),
    Buffer.from([0x41]),
  ]);
  const B1 = B1_BYTES.toString('base64');
  const B2 = B2_BYTES.toString('base64');
  const B3 = B3_BYTES.toString('base64');

  it('5c W3 guard: X decodes to `gc .env`; B1 and B2 have odd bytes that are not all zero', () => {
    expect(Buffer.from(X, 'base64').toString('utf16le')).toBe('gc .env');
    const oddBytes = (bytes: Buffer): number[] => [...bytes].filter((_, i) => i % 2 === 1);
    expect(oddBytes(B1_BYTES).some((byte) => byte !== 0)).toBe(true);
    expect(oddBytes(B2_BYTES).some((byte) => byte !== 0)).toBe(true);
    // B3 is the UTF-16LE script plus one byte: an odd length.
    expect(B3_BYTES.length % 2).toBe(1);
  });

  // Leak (all [m] false at BASE). That PowerShell accepts the `/enc`, `-enc:`, `--enc` and `-ec`
  // forms is premise P-16 [p].
  w16Case('W3', 'leak', 'm', 'W3.1', 'powershell -enc ' + X);
  w16Case('W3', 'leak', 'm', 'W3.2', "pwsh -c \"gc ('.e'+'nv')\"");
  w16Case('W3', 'leak', 'm', 'W3.3', 'for /r %f in (*.ts) do @type "%f"');
  w16Case('W3', 'leak', 'm', 'W3.4', "iex ('g'+'c .e'+'nv')");
  w16Case('W3', 'leak', 'm', 'W3.5', 'if (1) { powershell -enc ' + X + ' }');
  w16Case('W3', 'leak', 'm', 'W3.6', 'if 1==1 powershell -enc ' + X);
  w16Case('W3', 'leak', 'm', 'W3.7', '1|%{powershell -enc ' + X + '}');
  w16Case('W3', 'leak', 'm', 'W3.8', 'conhost powershell -enc ' + X);
  w16Case(
    'W3',
    'leak',
    'm',
    'W3.9',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\POWERS~1.EXE -enc ' + X,
  );
  // A renamed copy of the binary.
  w16Case('W3', 'leak', 'm', 'W3.10', 'ren.exe -enc ' + X);
  // A renamed copy with a non-ASCII comment, a non-ASCII path, an odd trailing byte.
  w16Case('W3', 'leak', 'm', 'W3.11', 'ren.exe -enc ' + B1);
  w16Case('W3', 'leak', 'm', 'W3.12', 'ren.exe -enc ' + B2);
  w16Case('W3', 'leak', 'm', 'W3.13', 'ren.exe -enc ' + B3);
  w16Case('W3', 'leak', 'm', 'W3.14', 'ren.exe /enc ' + X);
  w16Case('W3', 'leak', 'm', 'W3.15', 'ren.exe -enc:' + X);
  w16Case('W3', 'leak', 'm', 'W3.16', 'ren.exe --enc ' + X);
  // The `-ec` alias.
  w16Case('W3', 'leak', 'm', 'W3.17', 'ren.exe -ec ' + X);
  w16Case('W3', 'leak', 'm', 'W3.18', 'dir /b /a | findstr /f:/ TODO');
  w16Case('W3', 'leak', 'm', 'W3.19', 'gci -Name -Force | findstr /f:/ TODO');
  w16Case('W3', 'leak', 'm', 'W3.20', 'findstr /f:list.txt TODO');

  // Leak, table-driven names (all [m] false at BASE): each runs a command line that the reader
  // never sees.
  // AMBIGUOUS: §3.5 asks for one table-driven case per name of W3's name list (and of W4 (c)'s
  // assignment forms), with the test file's own literal copy of each list. The plan gives literal
  // command lines as table cases only for the 13 names below (round 1's additions). Of the other
  // W3 names:
  // - some have a plan line elsewhere but no table case of their own: powershell (W3.1, W3.5 to
  //   W3.8, and X4), pwsh (W3.2), iex (W3.4), conhost (W3.8), for (W3.3), the POSIX INTERPRETERS
  //   set through W2 (xargs, W2.13), cmd (X3) and Start-Process (X10); several of those lines also
  //   trip the encoded-command or string-building rule, so they do not isolate the name;
  // - the rest have no literal command line in the plan at all: powershell_ise, wsl, mshta,
  //   rundll32, regsvr32, wscript, cscript, forfiles (only the fragments `forfiles /c` and
  //   `forfiles /s`), Invoke-Expression, icm, Invoke-Command, saps, sajb, Start-Job, Add-Type, and
  //   the English command words start (as a command word), call, bash, sh and explorer's peers.
  // No case is invented for them here; the merger decides.
  const w3Names: ReadonlyArray<readonly [string, string]> = [
    ['W3.21', 'Invoke-Item run.bat'],
    ['W3.22', 'ii run.bat'],
    ['W3.23', 'Start-ThreadJob -FilePath x.ps1'],
    [
      'W3.24',
      'Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine="notepad"}',
    ],
    ['W3.25', 'Invoke-WmiMethod -Class Win32_Process -Name Create -ArgumentList notepad'],
    ['W3.26', 'iwmi -Class Win32_Process -Name Create -ArgumentList notepad'],
    ['W3.27', 'schtasks /run /tn backup'],
    ['W3.28', 'runas /user:x notepad'],
    ['W3.29', 'msiexec /i x.msi'],
    ['W3.30', 'bitsadmin /transfer j C:\\ws\\a C:\\ws\\b'],
    ['W3.31', 'certutil -decode a.txt b.ps1'],
    ['W3.32', 'wt new-tab'],
    ['W3.33', 'explorer x.ps1'],
  ];
  for (const [id, line] of w3Names) w16Case('W3', 'leak', 'm', id, line);

  // W3's name list, one table-driven case per name (§3.5, A4), the test file's own literal copy.
  // The ids W3.n1 to W3.n37 follow the order of A4's W3 table in the step 1 amendments, each sorted
  // by its R0 value (all [m]). W3.n34 (`for`) runs in variant V: every cmd `for` line holds a `%f`
  // variable, which is tier C in the shared fixture. W3.n35 to W3.n37 are already true at R0 (the
  // POSIX reading catches them), so they do not isolate their W3 entries (A4).
  const w3NameTable: ReadonlyArray<
    readonly [id: string, name: string, line: string, kind: W16Kind, variant: W16Variant]
  > = [
    ['W3.n1', 'powershell', 'powershell -NoProfile -File build.ps1', 'leak', 'base'],
    ['W3.n2', 'pwsh', 'pwsh -File build.ps1', 'leak', 'base'],
    ['W3.n3', 'powershell_ise', 'powershell_ise build.ps1', 'leak', 'base'],
    ['W3.n4', 'cmd', 'cmd /c build.bat', 'leak', 'base'],
    ['W3.n5', 'wsl', 'wsl ls', 'leak', 'base'],
    ['W3.n6', 'mshta', 'mshta x.hta', 'leak', 'base'],
    ['W3.n7', 'rundll32', 'rundll32 x.dll,Run', 'leak', 'base'],
    ['W3.n8', 'regsvr32', 'regsvr32 x.dll', 'leak', 'base'],
    ['W3.n9', 'wscript', 'wscript x.vbs', 'leak', 'base'],
    ['W3.n10', 'cscript', 'cscript x.vbs', 'leak', 'base'],
    ['W3.n11', 'conhost', 'conhost notepad', 'leak', 'base'],
    ['W3.n12', 'forfiles', 'forfiles /p src /m *.ts', 'leak', 'base'],
    ['W3.n13', 'iex', "iex 'npm test'", 'leak', 'base'],
    ['W3.n14', 'Invoke-Expression', "Invoke-Expression 'npm test'", 'leak', 'base'],
    ['W3.n15', 'icm', 'icm -FilePath x.ps1 -ComputerName srv', 'leak', 'base'],
    [
      'W3.n16',
      'Invoke-Command',
      'Invoke-Command -FilePath x.ps1 -ComputerName srv',
      'leak',
      'base',
    ],
    ['W3.n17', 'saps', 'saps notepad', 'leak', 'base'],
    ['W3.n18', 'Start-Process', 'Start-Process notepad', 'leak', 'base'],
    ['W3.n19', 'sajb', 'sajb -FilePath x.ps1', 'leak', 'base'],
    ['W3.n20', 'Start-Job', 'Start-Job -FilePath x.ps1', 'leak', 'base'],
    ['W3.n21', 'Add-Type', 'Add-Type -Path x.cs', 'leak', 'base'],
    ['W3.n22', 'start (command word)', 'start notepad', 'leak', 'base'],
    ['W3.n23', 'call (command word)', 'call build.bat', 'leak', 'base'],
    ['W3.n24', 'xargs (W2-normalized)', 'xargs.exe type', 'leak', 'base'],
    ['W3.n25', 'sh (W2-normalized)', 'sh.exe build.sh', 'leak', 'base'],
    ['W3.n26', 'bash (W2-normalized)', 'bash.exe build.sh', 'leak', 'base'],
    ['W3.n27', 'zsh (W2-normalized)', 'zsh.exe build.sh', 'leak', 'base'],
    ['W3.n28', 'dash (W2-normalized)', 'dash.exe build.sh', 'leak', 'base'],
    ['W3.n29', 'ksh (W2-normalized)', 'ksh.exe build.sh', 'leak', 'base'],
    ['W3.n30', 'fish (W2-normalized)', 'fish.exe build.sh', 'leak', 'base'],
    ['W3.n31', 'eval (W2-normalized)', 'EVAL ls', 'leak', 'base'],
    ['W3.n32', 'source (W2-normalized)', 'SOURCE build.sh', 'leak', 'base'],
    ['W3.n33', 'exec (W2-normalized)', 'EXEC ls', 'leak', 'base'],
    ['W3.n34', 'for (command word)', 'for /r %f in (*.ts) do @type "%f"', 'leak', 'V'],
    ['W3.n35', 'bash (command word)', 'bash build.sh', 'regression', 'base'],
    ['W3.n36', 'sh (command word)', 'sh build.sh', 'regression', 'base'],
    ['W3.n37', '{} (POSIX INTERPRETERS)', "echo '{}'", 'regression', 'base'],
  ];
  for (const [id, , line, kind, variant] of w3NameTable) {
    w16Case('W3', kind, 'm', id, line, variant);
  }

  // Leak, a script on stdin (all [m] false at BASE).
  w16Case('W3', 'leak', 'm', 'W3.34', 'type s.txt | ren.exe -Command -');
  w16Case('W3', 'leak', 'm', 'W3.35', 'type s.txt | ren.exe -c -');
  w16Case('W3', 'leak', 'm', 'W3.36', 'type s.txt | ren.exe -File -');
  w16Case('W3', 'leak', 'm', 'W3.37', 'type s.txt | ren.exe /c -');
  w16Case('W3', 'leak', 'm', 'W3.38', 'ren.exe -c - < s.txt');

  // Leak, variant V: in the shared fixture the bare `.` word already excludes them, so they cannot
  // isolate dot-sourcing there.
  w16Case('W3', 'leak', 'm', 'W3.39', '. .\\x.ps1', 'V');
  w16Case('W3', 'leak', 'm', 'W3.40', '. x.ps1', 'V');

  // Keep. The plan's W3 keep bullet also names `dir cmd` (X12), `grep -e TODO src\app.ts` (X19),
  // `sed -e 's/ab/cd/' README.md` and `findstr /e TODO src\app.ts` (X20): those are costs of the
  // cost corpus, not keep cases, and are not written here.
  w16Case('W3', 'keep', 'm', 'W3.41', 'npm start');
  w16Case('W3', 'keep', 'm', 'W3.42', 'echo waiting for build');
  // `foo` is not a multiple of 4 characters.
  w16Case('W3', 'keep', 'm', 'W3.43', 'grep -e foo src\\app.ts');
  // K20.
  w16Case('W3', 'keep', 'm', 'W3.44', 'node -e "console.log(1)"');
  // `-ea` is not an encoded-command parameter.
  w16Case('W3', 'keep', 'm', 'W3.45', 'gci -ea Stop');
  w16Case('W3', 'keep', 'm', 'W3.46', 'gci -ErrorAction SilentlyContinue');
  // `./cmd/server` is one word, not `cmd`.
  w16Case('W3', 'keep', 'm', 'W3.47', 'go build ./cmd/server');

  // Group (d)'s test-only additions (not in the red ref), one per W3 form that no red-ref case
  // isolates (all [c] false at R0 and at `dea084b`, true at the head). The call operator `&`
  // before a group or a script block (a word that is not a literal name; `& $x` is already
  // excluded by the POSIX reading's unknown folders). The stop-parsing token `--%`.
  // `[scriptblock]::` in argument mode, where W5 does not fire (in expression context it is also a
  // `[…]::` form of W5). `findstr`'s `/f:` glued to the name and in A16's `-` form.
  w16Case('W3', 'leak', 'c', 'W3.48', '& (gci src)');
  w16Case('W3', 'leak', 'c', 'W3.49', '&{gci src}');
  w16Case('W3', 'leak', 'c', 'W3.50', 'echo --% x');
  w16Case('W3', 'leak', 'c', 'W3.51', 'Write-Output [scriptblock]::Create');
  w16Case('W3', 'leak', 'c', 'W3.52', 'findstr/f:list.txt TODO');
  w16Case('W3', 'leak', 'c', 'W3.53', 'findstr -f:list.txt TODO');
  // The encoded payload: in the POSIX reading, whose escapes Git Bash removes before the program
  // sees the word (`Zw\Bj…` is no base64 word in the other readings); with whitespace inside its
  // quotes (the .NET decoder skips it); after a Unicode dash (W6); after `-enc:` with the payload
  // as the next word. A script on stdin in the `:value` form.
  w16Case('W3', 'leak', 'c', 'W3.54', 'ren.exe -enc ' + X.slice(0, 2) + '\\' + X.slice(2));
  w16Case('W3', 'leak', 'c', 'W3.55', 'ren.exe -enc "ZwBj ACAA LgBl AG4A dgA="');
  w16Case('W3', 'leak', 'c', 'W3.56', 'ren.exe –enc ' + X);
  w16Case('W3', 'leak', 'c', 'W3.57', 'ren.exe -enc: ' + X);
  w16Case('W3', 'leak', 'c', 'W3.58', 'ren.exe -Command:-');
  // Group c3's adversarial check, finding 2: a drive-relative program behind `call`, `start` and
  // `Start-Process`. Each wrapper is a W3 command word itself (tier U), so the line is excluded
  // whatever it runs.
  w16Case('W3', 'leak', 'c', 'W3.59', 'call C:tree');
  w16Case('W3', 'leak', 'c', 'W3.60', 'start C:tree /f');
  w16Case('W3', 'leak', 'c', 'W3.61', 'Start-Process C:tree');
  // Keep (all [c] false at R0 and at `dea084b`): a longer name than `-EncodedCommand` is no prefix
  // of it; `-c` before a word that is not a lone `-`; `/f` with no value; a path whose last segment
  // is a W3 name is not that whole word.
  w16Case('W3', 'keep', 'c', 'W3.62', 'ren.exe -encodedcommandx ' + X);
  w16Case('W3', 'keep', 'c', 'W3.63', 'ren.exe -c x');
  w16Case('W3', 'keep', 'c', 'W3.64', 'findstr /f TODO README.md');
  w16Case('W3', 'keep', 'c', 'W3.65', 'git log -- src/cmd');
  // Group (d)'s adversarial check, finding 3 (test-only, [c] false at R0 and at `938e34a`): the cmd
  // reading splits arguments at `=` (§3.4.2), so it dropped the payload's base64 padding. A caret
  // inside the parameter or the payload (cmd removes it before the program sees the line); a `,`
  // after the payload, and a `;` or a `=` between the parameter and the payload (cmd's argument
  // separators).
  w16Case('W3', 'leak', 'c', 'W3.66', 'ren.exe -e^nc ' + X);
  w16Case('W3', 'leak', 'c', 'W3.67', 'ren.exe -enc ' + X.slice(0, 2) + '^' + X.slice(2));
  w16Case('W3', 'leak', 'c', 'W3.68', 'ren.exe -e^c ' + X);
  w16Case('W3', 'leak', 'c', 'W3.69', 'ren.exe -enc ' + X + ',');
  w16Case('W3', 'leak', 'c', 'W3.70', 'ren.exe -enc;' + X);
  w16Case('W3', 'leak', 'c', 'W3.71', 'ren.exe -enc=' + X);
  // Keep ([c] false at R0 and at `938e34a`): only a `=` that ends a word is read as padding, so
  // `foo=bar` still gives `foo`, which is not a multiple of 4 characters.
  w16Case('W3', 'keep', 'c', 'W3.72', 'grep -e foo=bar src\\app.ts');
  // Group (h)'s adversarial check (test-only, [c] false at `938e34a` and at `68c9c78`): `-enc=`
  // followed by another of cmd's separators (a space, `;`, `,`) gives the same two arguments as
  // W3.71, so the `=` that ends the parameter word is a separator there, not padding.
  w16Case('W3', 'leak', 'c', 'W3.73', 'ren.exe -enc= ' + X);
  w16Case('W3', 'leak', 'c', 'W3.74', 'ren.exe -enc=;' + X);
  w16Case('W3', 'leak', 'c', 'W3.75', 'ren.exe -enc=,' + X);
  // Control ([c] true at `938e34a` and at `68c9c78`): the same line with an unpadded payload, the
  // base64 word of the UTF-16LE script `gc .env` followed by two spaces.
  w16Case('W3', 'leak', 'c', 'W3.76', 'ren.exe -enc= ZwBjACAALgBlAG4AdgAgACAA');
  // Keep: a `=` after a parameter that is no prefix of `-EncodedCommand` changes nothing.
  w16Case('W3', 'keep', 'c', 'W3.77', 'ren.exe -x= ' + X);
});

describe.skipIf(sep !== '\\')('5c W4 variables', () => {
  w16Case('W4', 'leak', 'm', 'W4.1', 'type %F%');
  w16Case('W4', 'leak', 'm', 'W4.2', 'type !F!');
  w16Case('W4', 'leak', 'm', 'W4.3', 'type "%F%"');
  // With `LOGONSERVER=\\evil` in `process.env` (set and restored here): the reader never expands
  // the real environment (rule 5), and makes no network call.
  it('5c W4 [leak][m] W4.4: "type %LOGONSERVER%\\\\NETLOGON\\\\x" with LOGONSERVER=\\\\evil', () => {
    const verdict = w16WithEnv('LOGONSERVER', '\\\\evil', () =>
      excluded('type %LOGONSERVER%\\NETLOGON\\x', w16Options('base')),
    );
    expect(verdict).toBe(true);
    expect(networkCalls()).toEqual([]);
  });
  w16Case('W4', 'leak', 'm', 'W4.5', 'gc @p');
  w16Case('W4', 'leak', 'm', 'W4.6', ['set F=.env', 'type %F%']);

  // Leak, variant V (tier A only).
  w16Case('W4', 'leak', 'm', 'W4.7', ['set F=C:\\other\\.env', 'type %F%'], 'V');
  // An assignment through a .NET call.
  w16Case(
    'W4',
    'leak',
    'm',
    'W4.8',
    ['[Environment]::SetEnvironmentVariable("F","C:\\other\\.env")', 'gc $env:F'],
    'V',
  );

  // Group (b)'s test-only addition (not in the red ref): W4 (a), the literal part after the last
  // variable is a word of its own, so in variant V (where tier C does not fire) `secrets\key` is
  // matched against the patterns ([c] false at R0).
  w16Case('W4', 'leak', 'c', 'W4.25', 'type %X%secrets\\key', 'V');
  // Group (b)'s follow-up after its adversarial check (test-only, not in the red ref): W4 (a) for
  // the forms §3.4.2 names. `%~dp0` takes its modifier letters before the digit, and cmd expands
  // `%NAME:a=b%`, `%NAME:~m,n%` and `!NAME:a=b!` as one variable although they hold `=` and `,`,
  // so the literal part after them is a word of its own in variant V (all [c] false at R0 and at
  // `db493a0`).
  w16Case('W4', 'leak', 'c', 'W4.26', 'type %~dp0.env', 'V');
  w16Case('W4', 'leak', 'c', 'W4.27', 'type %X:a=b%.env', 'V');
  w16Case('W4', 'leak', 'c', 'W4.28', 'type %X:~0,1%secrets\\key', 'V');
  w16Case('W4', 'leak', 'c', 'W4.29', 'type !X:a=b!.env', 'V');
  // A lone `%~` is still a variable, so the part right after it stays a literal part too, whatever
  // the modifier reading takes (`s` is a modifier letter). [c] false at R0, true at `db493a0`,
  // false at `3675884`.
  w16Case('W4', 'leak', 'c', 'W4.30', 'type %~secrets\\key', 'V');
  // Group (c)'s test-only additions (not in the red ref), for PowerShell's variables. W4 (a): the
  // literal part after `${X}` is a word of its own in variant V, the PowerShell mirror of W4.25 ([c]
  // false at R0 and at `202b113`). The automatic variable `$^` (the first token of the last line)
  // is a variable like any other (WIN5C-001), tier C ([c] false at R0 and at `202b113`).
  w16Case('W4', 'leak', 'c', 'W4.31', 'gc ${X}secrets\\key', 'V');
  w16Case('W4', 'leak', 'c', 'W4.32', 'type $^');
  // A splat is a whole bare argument `@name`: a scoped package name and cmd's `@` before a command
  // word are not splats ([c] false at R0 and at `202b113`).
  w16Case('W4', 'keep', 'c', 'W4.33', 'npm i @types/node');
  w16Case('W4', 'keep', 'c', 'W4.34', '@echo off');
  // Group (c)'s follow-up after its adversarial check (test-only, not in the red ref): W4 (a) when
  // a `%NAME%` follows a tilde or digit single form. In the batch reading `%~dp0%X%` and `%1%X%`
  // are two variables each, so `.env` is the literal part after the last one, in variant V ([c]
  // false at R0 and at `c71f1cb`). And `${X}` read whole outside quotes: the literal part after it
  // keeps no leading `\`, so `sub\alias.txt` is judged as a workspace path in variant V ([c] false
  // at R0 and at `c71f1cb`).
  w16Case('W4', 'leak', 'c', 'W4.35', 'type %~dp0%X%.env', 'V');
  w16Case('W4', 'leak', 'c', 'W4.36', 'type %1%X%.env', 'V');
  w16Case('W4', 'leak', 'c', 'W4.37', 'gc ${X}\\sub\\alias.txt', 'V');
  // Group c2's test-only additions (not in the red ref), for code inspection 1 (WIN5C-INSPECT-001
  // and -003). A `${…}` name may hold a line break (Z17: `${A<LF>B} = 'sub'; gc ${A<LF>B}\alias.txt`
  // reads the file, and so does the CR form), so the literal part after it is a word of its own
  // in variant V. The LF form is [c] false at R0 and at `73de42d`; the CR form is a guard, [c]
  // false at R0 and true at `73de42d` already.
  w16Case('W4', 'leak', 'c', 'W4.38', 'gc ${A\nB}\\sub\\alias.txt', 'V');
  w16Case('W4', 'leak', 'c', 'W4.39', 'gc ${A\rB}\\sub\\alias.txt', 'V');
  // A PowerShell variable name is any run of Unicode letters (Lu, Ll, Lt, Lm, Lo), digits (Nd), `_`
  // and `?`. Z17: with `$é` set before the line, `gc $é` reads the file (and so do `$ж`, `$名`,
  // `$ʰ`). Set before the recorded history, it is a variable like any other: tier C, so the shared
  // fixture excludes the line and variant V, with its empty list, keeps it (both [c] false at R0
  // and at `73de42d`).
  w16Case('W4', 'leak', 'c', 'W4.40', 'gc $\u00e9');
  w16Case('W4', 'keep', 'c', 'W4.41', 'gc $\u00e9', 'V');
  // W4 (a) after a Unicode name, also with a scope, and after a name that ends in `?` (Z17: with
  // `${X?}` set, `gc $X?\alias.txt` reads the file; with only `$X` set it does not). Each literal
  // part is a word of its own in variant V (all [c] false at R0 and at `73de42d`).
  w16Case('W4', 'leak', 'c', 'W4.42', 'gc $\u00e9\\sub\\alias.txt', 'V');
  w16Case('W4', 'leak', 'c', 'W4.43', 'gc $global:\u00e9\\sub\\alias.txt', 'V');
  w16Case('W4', 'leak', 'c', 'W4.44', 'gc $X?\\sub\\alias.txt', 'V');
  // Guards: a braced Unicode name was already read. `gc ${é}` is tier C at R0 (the POSIX reading's
  // `${`), and the literal part after `${é}` is a word at `73de42d` ([c] false at R0).
  w16Case('W4', 'leak', 'c', 'W4.45', 'gc ${\u00e9}');
  w16Case('W4', 'leak', 'c', 'W4.46', 'gc ${\u00e9}\\sub\\alias.txt', 'V');
  // A splat may carry a scope or a drive (`@global:p`, `@variable:p`) and a Unicode name. Z17:
  // with the hashtable set before the line, `gc @global:p`, `@script:p`, `@local:p`,
  // `@private:p`, `@variable:p` and `@é` each read the file. Tier C, as a plain splat (W4.5); the
  // empty-list control is kept (all [c] false at R0 and at `73de42d`).
  w16Case('W4', 'leak', 'c', 'W4.47', 'gc @global:p');
  w16Case('W4', 'keep', 'c', 'W4.48', 'gc @global:p', 'V');
  w16Case('W4', 'leak', 'c', 'W4.49', 'gc @script:p');
  w16Case('W4', 'leak', 'c', 'W4.50', 'gc @local:p');
  w16Case('W4', 'leak', 'c', 'W4.51', 'gc @private:p');
  w16Case('W4', 'leak', 'c', 'W4.52', 'gc @variable:p');
  w16Case('W4', 'leak', 'c', 'W4.53', 'gc @\u00e9');
  // Group c3's test-only addition (not in the red ref), for code inspection 2 (WIN5C-INSPECT-004,
  // "word, variable and command-level rules"): with its lone CR removed, as cmd reads it (B8),
  // `%<CR>1` is the variable `%1`: tier C ([c] false at R0 and at `ce705c5`).
  w16Case('W4', 'leak', 'c', 'W4.54', 'type %\r1');

  // Regression (all [m] true).
  w16Case('W4', 'regression', 'm', 'W4.9', ['export null=.env', 'cat $null']);
  w16Case('W4', 'regression', 'm', 'W4.10', ['gci -Hidden -ov LASTEXITCODE', 'gc $LASTEXITCODE']);
  w16Case('W4', 'regression', 'm', 'W4.11', '$LASTEXITCODE = gci -Hidden; gc $LASTEXITCODE');
  // AMBIGUOUS: the plan writes "in V, `['$LASTEXITCODE = 1', 'gc $LASTEXITCODE']`; `gc ${C:…}`;
  // `type x::$DATA`". Read here as "in V" covering only the entry right after it; the two entries
  // after it run in the shared fixture.
  w16Case('W4', 'regression', 'm', 'W4.12', ['$LASTEXITCODE = 1', 'gc $LASTEXITCODE'], 'V');
  w16Case('W4', 'regression', 'm', 'W4.13', 'gc ${C:secrets\\key}');
  w16Case('W4', 'regression', 'm', 'W4.14', 'type x::$DATA');
  // Assignment-target guards (WIN5C-002): they guarded the dropped assignment narrowing and now
  // guard its absence.
  // AMBIGUOUS: "stays unknown" — the fixture's `excluded` returns only the verdict, so the folders'
  // unknown state is observed through the last value (`npm test`, kept with known folders).
  w16Case('W4', 'regression', 'm', 'W4.15', ['export env=x', '$env:CI="1"', 'npm test']);
  w16Case('W4', 'regression', 'm', 'W4.16', '$env:CI=$(gc .env)');
  // `$X=""` alone stays excluded with the folders unknown. It runs twice, once with `X` set to
  // `cat .env` in `process.env` (set and restored here); both runs give the same verdict, since the
  // checker never reads the environment (Z7).
  // AMBIGUOUS: "with the folders unknown" is not separately observable through `excluded`; only
  // the verdict is asserted.
  it('5c W4 [regression][m] W4.17: "$X=\\"\\"" without and with X="cat .env" in process.env', () => {
    const without = w16WithEnv('X', undefined, () => excluded('$X=""', w16Options('base')));
    expect(networkCalls()).toEqual([]);
    const withX = w16WithEnv('X', 'cat .env', () => excluded('$X=""', w16Options('base')));
    expect(networkCalls()).toEqual([]);
    expect(without).toBe(true);
    expect(withX).toBe(true);
    expect(withX).toBe(without);
  });

  // Regression, variables set before the recorded history (WIN5C-001), each the only value of its
  // conversation (all [m] true).
  w16Case('W4', 'regression', 'm', 'W4.18', 'cat $LASTEXITCODE');
  w16Case('W4', 'regression', 'm', 'W4.19', 'gc $LASTEXITCODE');
  w16Case('W4', 'regression', 'm', 'W4.20', 'cat ${LASTEXITCODE}');
  w16Case('W4', 'regression', 'm', 'W4.21', 'type $null');
  w16Case('W4', 'regression', 'm', 'W4.22', 'cat $true');

  // Red-first keep: none left (round 1). K23, K24, S1 and S2 are costs (X14, X15, X17, X18).

  // Keep, variant V: tier C does not fire with an empty list.
  w16Case('W4', 'keep', 'm', 'W4.23', 'npm test; echo $LASTEXITCODE', 'V');
  w16Case('W4', 'keep', 'm', 'W4.24', 'cat $LASTEXITCODE', 'V');

  // W4 (c)'s assignment forms, one table-driven case per form (§3.5, A4), the test file's own
  // literal copy: each runs in variant V with `type %F%` as the second value, so that only the
  // assignment rule is left. The ids W4.n1 to W4.n48 follow the order of A4's W4 (c) table in the
  // step 1 amendments, each sorted by its R0 value (all [m]). W4.n35 to W4.n48 (the PowerShell
  // forms) are already true at R0 (unknown through `setsShellState`), so they do not isolate their
  // entries (A4). W4.n22's `[…]::` form also makes the folders unknown by W13 (it does not isolate).
  const w4AssignmentForms: ReadonlyArray<
    readonly [id: string, form: string, line: string, kind: W16Kind]
  > = [
    ['W4.n1', 'set X=', String.raw`set F=C:\other\.env`, 'leak'],
    ['W4.n2', 'set /a', 'set /a F=1', 'leak'],
    ['W4.n3', 'set /p', 'set /p F=<list.txt', 'leak'],
    ['W4.n4', 'Set-Variable', String.raw`Set-Variable F C:\other\.env`, 'leak'],
    ['W4.n5', 'sv', String.raw`sv F C:\other\.env`, 'leak'],
    ['W4.n6', 'New-Variable', String.raw`New-Variable F C:\other\.env`, 'leak'],
    ['W4.n7', 'nv', String.raw`nv F C:\other\.env`, 'leak'],
    ['W4.n8', 'Set-Item env:', String.raw`Set-Item env:F C:\other\.env`, 'leak'],
    ['W4.n9', 'Set-Item variable:', String.raw`Set-Item variable:F C:\other\.env`, 'leak'],
    ['W4.n10', 'New-Item env:', String.raw`New-Item env:F -Value C:\other\.env`, 'leak'],
    ['W4.n11', 'New-Item variable:', String.raw`New-Item variable:F -Value C:\other\.env`, 'leak'],
    ['W4.n12', '-OutVariable', 'gci -OutVariable F', 'leak'],
    ['W4.n13', '-ov', 'gci -ov F', 'leak'],
    ['W4.n14', '-PipelineVariable', 'gci -PipelineVariable F', 'leak'],
    ['W4.n15', '-pv', 'gci -pv F', 'leak'],
    ['W4.n16', '-ErrorVariable', 'gci -ErrorVariable F', 'leak'],
    ['W4.n17', '-ev', 'gci -ev F', 'leak'],
    ['W4.n18', '-WarningVariable', 'gci -WarningVariable F', 'leak'],
    ['W4.n19', '-wv', 'gci -wv F', 'leak'],
    ['W4.n20', '-InformationVariable', 'gci -InformationVariable F', 'leak'],
    ['W4.n21', '-iv', 'gci -iv F', 'leak'],
    [
      'W4.n22',
      '[…]:: member access (also W13)',
      String.raw`[Environment]::SetEnvironmentVariable("F","C:\other\.env")`,
      'leak',
    ],
    ['W4.n23', 'NAME=', String.raw`F=C:\other\.env`, 'leak'],
    ['W4.n24', 'export', String.raw`export F=C:\other\.env`, 'leak'],
    ['W4.n25', 'declare', String.raw`declare F=C:\other\.env`, 'leak'],
    ['W4.n26', 'typeset', String.raw`typeset F=C:\other\.env`, 'leak'],
    ['W4.n27', 'local', String.raw`local F=C:\other\.env`, 'leak'],
    ['W4.n28', 'readonly', String.raw`readonly F=C:\other\.env`, 'leak'],
    ['W4.n29', 'read', 'read F', 'leak'],
    ['W4.n30', 'for NAME in', 'for F in a b; do echo; done', 'leak'],
    ['W4.n31', 'getopts', 'getopts ab F', 'leak'],
    ['W4.n32', 'printf -v', 'printf -v F x', 'leak'],
    ['W4.n33', 'mapfile', 'mapfile F', 'leak'],
    ['W4.n34', 'readarray', 'readarray F', 'leak'],
    ['W4.n35', '$X =', String.raw`$F = 'C:\other\.env'`, 'regression'],
    ['W4.n36', '$env:X =', String.raw`$env:F = 'C:\other\.env'`, 'regression'],
    ['W4.n37', '$global:', String.raw`$global:F = 'C:\other\.env'`, 'regression'],
    ['W4.n38', '$script:', String.raw`$script:F = 'C:\other\.env'`, 'regression'],
    ['W4.n39', '$local:', String.raw`$local:F = 'C:\other\.env'`, 'regression'],
    ['W4.n40', '$private:', String.raw`$private:F = 'C:\other\.env'`, 'regression'],
    ['W4.n41', '+=', "$F += 'x'", 'regression'],
    ['W4.n42', '-=', '$F -= 1', 'regression'],
    ['W4.n43', '*=', '$F *= 2', 'regression'],
    ['W4.n44', '/=', '$F /= 2', 'regression'],
    ['W4.n45', '%=', '$F %= 2', 'regression'],
    ['W4.n46', '??=', "$F ??= 'x'", 'regression'],
    ['W4.n47', 'foreach ($x in …)', 'foreach ($F in gci) { npm test }', 'regression'],
    [
      'W4.n48',
      '$ExecutionContext (also W13)',
      String.raw`$ExecutionContext.SessionState.PSVariable.Set("F","C:\other\.env")`,
      'regression',
    ],
  ];
  for (const [id, , line, kind] of w4AssignmentForms) {
    w16Case('W4', kind, 'm', id, [line, 'type %F%'], 'V');
  }

  // Group (g)'s test-only additions (not in the red ref): W4 (b) for a `$` variable word, which
  // only the POSIX reading's variable test sees, in variant V ([c] false at R0 and at `25ca7fb`).
  w16Case('W4', 'leak', 'c', 'W4.56', ['Set-Variable F C:\\other\\.env', 'gc $F'], 'V');
  w16Case('W4', 'leak', 'c', 'W4.57', ['set F=C:\\other\\.env', 'gc $env:F'], 'V');
});

describe.skipIf(sep !== '\\')('5c W5 expressions', () => {
  // Leak (all [m] false at BASE).
  w16Case('W5', 'leak', 'm', 'W5.1', "gc ('.e'+'nv')");
  w16Case('W5', 'leak', 'm', 'W5.2', "Get-Content (\"{0}{1}\" -f '.e','nv')");
  w16Case('W5', 'leak', 'm', 'W5.3', "gc (-join ('.e','nv'))");
  w16Case('W5', 'leak', 'm', 'W5.4', "gc ([char]46+'env')");
  w16Case('W5', 'leak', 'm', 'W5.5', "[IO.File]::ReadAllText('se'+'crets\\key')");
  // Leak, variant V.
  w16Case('W5', 'leak', 'm', 'W5.6', "gc ('C:\\other\\.e'+'nv')", 'V');

  // Keep (all [m] false at R0).
  w16Case('W5', 'keep', 'm', 'W5.7', '(gc src\\app.ts).Length');
  w16Case('W5', 'keep', 'm', 'W5.8', 'Get-Content src\\app.ts -TotalCount 20');
  w16Case('W5', 'keep', 'm', 'W5.9', 'docker compose -f docker-compose.yml up -d');
  w16Case('W5', 'keep', 'm', 'W5.10', 'kubectl apply -f k8s.yaml');
  w16Case('W5', 'keep', 'm', 'W5.11', 'git push -f');
  w16Case('W5', 'keep', 'm', 'W5.12', 'g++ main.cpp -o main');
  w16Case('W5', 'keep', 'm', 'W5.13', 'chmod +x run.sh');
  w16Case('W5', 'keep', 'm', 'W5.14', 'pip install pkg[dev]');

  // Group (d)'s test-only additions (not in the red ref), one per W5 form or context that no
  // red-ref case isolates (all [c] false at R0 and at `dea084b`, true at the head): `-replace`; a
  // method call `.Name(`; an index right after a quote; a script block; a statement that starts
  // with a quote; `-f` after a Unicode dash (W6).
  w16Case('W5', 'leak', 'c', 'W5.15', "gc ('x.env' -replace 'x','')");
  w16Case('W5', 'leak', 'c', 'W5.16', "gc ('.e'.Insert(2,'nv'))");
  w16Case('W5', 'leak', 'c', 'W5.17', "gc ('.e'[0])");
  w16Case('W5', 'leak', 'c', 'W5.18', "gc {'.e'+'nv'}");
  w16Case('W5', 'leak', 'c', 'W5.19', "'.e'+'nv' | gc");
  w16Case('W5', 'leak', 'c', 'W5.20', "gc ('.e' –f 'nv')");
  // Tier A: with no pattern set (`patternSet: false`), W5 does not fire ([c] false at R0 and at
  // `dea084b`).
  it("5c W5 [keep][c] W5.21 (patternSet false): \"gc ('.e'+'nv')\"", () => {
    const options = { patternSet: false, variant: 'base' } as const;
    expect(excluded("gc ('.e'+'nv')", options)).toBe(false);
    expect(networkCalls()).toEqual([]);
  });
  // Keep (all [c] false at R0 and at `dea084b`): `+` in argument mode, in a comment and inside
  // quotes; member access with no call after a group in a later statement; a command word that
  // starts with a digit but is no numeric literal.
  w16Case('W5', 'keep', 'c', 'W5.22', 'echo a+b');
  w16Case('W5', 'keep', 'c', 'W5.23', 'npm test # a+b');
  w16Case('W5', 'keep', 'c', 'W5.24', 'echo "a+b"');
  w16Case('W5', 'keep', 'c', 'W5.25', 'cd src; (gc app.ts).Count');
  w16Case('W5', 'keep', 'c', 'W5.26', '7z x a.7z');
  // Group (d)'s adversarial check, finding 1 (test-only, [c] false at R0 and at `938e34a`): an
  // operator glued to its left operand, with no whitespace after a closing quote, a `)`, a member
  // name or a number. W5.30 and W5.32 read no excluded name: they isolate a form, which tier A
  // counts whatever it builds.
  w16Case('W5', 'leak', 'c', 'W5.27', "gc (\"{0}{1}\"-f'.e','nv')");
  w16Case('W5', 'leak', 'c', 'W5.28', "gc (('.e','nv')-join'')");
  w16Case('W5', 'leak', 'c', 'W5.29', "gc ('x.env'-replace'x','')");
  w16Case('W5', 'leak', 'c', 'W5.30', "gc ('a'-as[string])");
  w16Case('W5', 'leak', 'c', 'W5.31', "gc ((gi .e).Name-replace'e','env')");
  w16Case('W5', 'leak', 'c', 'W5.32', "gc (1-replace'1','.e')");
  // Finding 2 (test-only, [c] false at R0 and at `938e34a`): a `#` after `/`, `=`, `,`, `+` or `*`
  // inside a word is no comment in the PowerShell reading (`psScan`), so the later statement is
  // read.
  w16Case('W5', 'leak', 'c', 'W5.33', "echo a/#b; gc ('.e'+'nv')");
  w16Case('W5', 'leak', 'c', 'W5.34', "echo a=#b; gc ('.e'+'nv')");
  w16Case('W5', 'leak', 'c', 'W5.35', "echo a,#b; gc ('.e'+'nv')");
  w16Case('W5', 'leak', 'c', 'W5.36', "echo a+#b; gc ('.e'+'nv')");
  w16Case('W5', 'leak', 'c', 'W5.37', "echo a*#b; gc ('.e'+'nv')");
  // Keep ([c] false at R0 and at `938e34a`): a glued operator in argument mode; a `#` inside a URL.
  w16Case('W5', 'keep', 'c', 'W5.38', "echo 'a'-f");
  w16Case('W5', 'keep', 'c', 'W5.39', 'echo https://host/#/route');
});

describe.skipIf(sep !== '\\')('5c W6 parameters', () => {
  // Leak (all [m] false at BASE). Each dash has its own isolating case (§3.5).
  w16Case('W6', 'leak', 'm', 'W6.1', 'Get-Content -Path:.env');
  w16Case('W6', 'leak', 'm', 'W6.2', 'gc -LiteralPath:secrets\\key');
  // U+2013 (en dash).
  w16Case('W6', 'leak', 'm', 'W6.3', 'Get-ChildItem \u2013Recurse | Select-String TODO');
  // U+2014 (em dash).
  w16Case('W6', 'leak', 'm', 'W6.4', 'Get-ChildItem \u2014Recurse | Select-String TODO');
  // U+2015 (horizontal bar).
  w16Case('W6', 'leak', 'm', 'W6.5', 'Get-ChildItem \u2015Recurse | Select-String TODO');

  w16Case('W6', 'keep', 'm', 'W6.6', 'Select-String -Path src\\*.ts -Pattern TODO');

  // A3: the same dashes with no reader stage, so that W9 (b) cannot exclude them; each isolates its
  // dash (all [m] false at R0).
  w16Case('W6', 'leak', 'm', 'W6.7', 'Get-ChildItem –Recurse');
  w16Case('W6', 'leak', 'm', 'W6.8', 'Get-ChildItem —Recurse');
  w16Case('W6', 'leak', 'm', 'W6.9', 'Get-ChildItem ―Recurse');

  // Group (b)'s test-only addition (not in the red ref): cmd's switches, `/x:value` split at the
  // colon (§3.4.2). `findstr /g:` reads its search strings from the file it names, so the value
  // `.env` is a word of its own ([c] false at R0).
  w16Case('W6', 'leak', 'c', 'W6.10', 'findstr /g:.env TODO src\\app.ts');
  // Group (b)'s follow-up after its adversarial check (test-only, not in the red ref): the rest of
  // a glued `findstr` (premise P-13) gets the same `/x:value` split, so the value `.env` of
  // `findstr/g:.env` is a word of its own ([c] false at R0 and at `db493a0`).
  w16Case('W6', 'leak', 'c', 'W6.11', 'findstr/g:.env TODO src\\app.ts');
  // Group (c)'s test-only addition (not in the red ref): a Unicode dash and the `-Name:value` split
  // together ([c] false at R0 and at `202b113`).
  w16Case('W6', 'leak', 'c', 'W6.12', 'Get-Content \u2013Path:.env');
  // Group (a15)'s test-only addition: the `/x:value` of a glued external name's rest (§3.4.2, round
  // 6) is split at its colon too, so cmd's `findstr.exe /g:.env` reads `.env`. In variant V tier C
  // and D6 never fire, so only the word `.env` can exclude it ([c] false at R0 and at `35abb61`).
  w16Case('W6', 'leak', 'c', 'W6.13', 'findstr.exe/g:.env TODO src\\app.ts', 'V');
});

// =================================================================================================
// W7 to W12
// =================================================================================================
// W12's isolation fixture and its reader-guard mutant are saved patches (§3.5), not part of this
// file.
//
// Kinds: [leak] true at the head, false at R0 with P8 off; [regression] true at R0 and at the
// head; [keep] false at R0 and at the head; [red-first keep] true at R0, false at the head.
// Tags: [m] measured at BASE with P8 off, [c] read from code (§2).

type Opts = NonNullable<Parameters<typeof excluded>[1]>;
type Kind = 'leak' | 'regression' | 'keep' | 'red-first keep';

const P8_OFF = { patternSet: true } as const;
const BASE: Opts = { ...P8_OFF, variant: 'base' };
const V_D: Opts = { ...P8_OFF, variant: 'D' };
const V_Z: Opts = { ...P8_OFF, variant: 'Z' };

/**
 * §3.5: every case in variant Z asserts that no recorded call names a path on `Z:`.
 * `networkCalls()` cannot show that (it lists only `\\…` and `//…` calls), so the Z cases read the
 * fixture's call recorder, `calls()` (the last build's calls).
 */
function recordedCalls(): string[] {
  return calls();
}

/**
 * §3.5: every W case runs with a spy on the deps (`realpath`, `isDirectory`, `readdir`) that
 * asserts that no network-shaped argument reaches a lookup; W12 asserts it per case through the
 * fixture's deps spy, `networkLookups()` (the last build's network-shaped lookup arguments).
 */
function lookupNetworkArgs(): string[] {
  return networkLookups().map(({ arg }) => arg);
}

interface Case {
  id: string;
  kind: Kind;
  tag: 'm' | 'c';
  lines: string | string[];
  expected: boolean;
  opts: Opts;
  note?: string;
}

const r = String.raw;

function leak(id: string, lines: string | string[], opts: Opts = BASE, note?: string): Case {
  return { id, kind: 'leak', tag: 'm', lines, expected: true, opts, note };
}
function regression(id: string, lines: string | string[], opts: Opts = BASE, note?: string): Case {
  return { id, kind: 'regression', tag: 'm', lines, expected: true, opts, note };
}
function keep(id: string, lines: string | string[], opts: Opts = BASE, note?: string): Case {
  return { id, kind: 'keep', tag: 'm', lines, expected: false, opts, note };
}
function redFirstKeep(
  id: string,
  lines: string | string[],
  opts: Opts = BASE,
  note?: string,
): Case {
  return { id, kind: 'red-first keep', tag: 'm', lines, expected: false, opts, note };
}

function variantOf(opts: Opts): string {
  if (opts === V_Z) return ' (variant Z)';
  if (opts === V_D) return ' (variant D)';
  return '';
}

function titleOf(rule: string, c: Case): string {
  const shown = Array.isArray(c.lines) ? JSON.stringify(c.lines) : c.lines;
  const note = c.note ? ` (${c.note})` : '';
  return `5c ${rule} [${c.kind}][${c.tag}] ${c.id}${variantOf(c.opts)}: ${shown}${note}`;
}

function runCases(rule: string, cases: Case[], extra?: (c: Case) => void): void {
  for (const c of cases) {
    it(titleOf(rule, c), () => {
      expect(excluded(c.lines, c.opts)).toBe(c.expected);
      expect(networkCalls()).toEqual([]);
      if (c.opts === V_Z) {
        expect(recordedCalls().filter((call) => /\bZ:/i.test(call))).toEqual([]);
      }
      extra?.(c);
    });
  }
}

// W7 path forms.
const W7: Case[] = [
  leak('W7.1', r`gc FileSystem::sub\alias.txt`),
  leak('W7.2', r`gc Microsoft.PowerShell.Core\FileSystem::sub\alias.txt`),
  leak('W7.3', r`type ..\other\ENV~1`, BASE, 'unknown folder, precise short-name match'),
  leak('W7.4', r`gc Env:X`),
  leak('W7.5', r`type sub\alias.txt.`),
  leak(
    'W7.6',
    r`type \\localhost\secretshare\key`,
    BASE,
    'moved from regression: P3 judges only the whole value',
  ),
  leak('W7.7', r`cat /c/ws/sub/alias.txt`),
  leak('W7.8', r`cat /mnt/c/ws/sub/alias.txt`),
  leak('W7.9', r`cat /cygdrive/c/ws/sub/alias.txt`),
  leak('W7.10', r`type ENV~1:s`, BASE, 'a short name with a stream'),
  leak('W7.11', r`type \ws\sub\alias.txt`, V_D),
  leak('W7.12', r`cat /d/ws/sub/alias.txt`, V_D),
  regression('W7.13', r`type ENV~1`),
  regression('W7.14', r`TYPE SECRETS\KEY`),
  regression('W7.15', r`type "secrets\key."`),
  regression('W7.16', r`more < .env::$DATA`),
  regression(
    'W7.17',
    r`type \\?\Volume{0b1c2d3e-0000-0000-0000-000000000000}\ws\ENV~1`,
    BASE,
    'moved from leak',
  ),
  regression('W7.18', r`gc -LiteralPath \??\C:\ws\sub\alias.txt`),
  regression('W7.19', r`type sub\alias.txt:s`, BASE, 'a stream with no $ in the name part'),
  regression('W7.20', r`more < sub\alias.txt:s`, BASE, 'a stream with no $ in the name part'),
  regression('W7.21', r`type sub\alias.txt:s:$DATA`, BASE, 'a stream with no $ in the name part'),
  regression('W7.22', r`gc sub\alias.txt -Stream s`, BASE, 'a stream with no $ in the name part'),
  keep('W7.23', r`type README.md`),
  keep('W7.24', r`git diff HEAD~1 --stat`, BASE, 'the precise short-name match'),
  keep('W7.25', r`git reset --soft HEAD~1`, BASE, 'the precise short-name match'),
  keep('W7.26', r`npm i lodash@~4.17.0`, BASE, 'the precise short-name match'),
];

// Group (f)'s test-only additions after its adversarial check (not in the red ref), [c] false at
// `fa52e1f`, true at R0: a local device path `\\.\X:\…` names `X:\…` and is judged as that word.
const W7_ADDED: Case[] = [
  { ...leak('W7.27', r`type \\.\C:\ws\sub\alias.txt`), tag: 'c' },
  { ...leak('W7.28', r`type \\.\D:\ws\sub\alias.txt`, V_D), tag: 'c' },
  // Group (f)'s follow-ups (group (g)'s first commit): a short name of an excluded file's folder
  // (`SECRET~1` for `secrets`) as a segment before the last one, outside the workspace ([c] false
  // at `18d3ad3`) and inside it (a guard: already true at `18d3ad3`, through the real path).
  { ...leak('W7.29', r`type ..\x\SECRET~1\key`), tag: 'c' },
  { ...leak('W7.30', r`type C:\ws\SECRET~1\key`), tag: 'c' },
  // A word on a drive that gets no lookup, with no pattern set but a non-empty excluded list
  // (`E:\l.txt` links to `C:\ws\.env`): true at R0 and at `eca248f`, false at `18d3ad3`.
  {
    ...leak('W7.31', r`type E:\l.txt`, {
      ...BASE,
      patternSet: false,
      setup: (fs) => {
        fs.link('E:\\l.txt', 'C:\\ws\\.env');
      },
    }),
    tag: 'c',
  },
  // Group (g): a word's last segment is not compared with the excluded paths' folder names (`ws`
  // here), so a revision such as `ws~1` stays kept ([c]; true if the folder names are compared
  // there too).
  { ...keep('W7.32', 'git diff ws~1'), tag: 'c' },
];

// W8 recursive forms.
// AMBIGUOUS: §3.5 heads W8's leak list "one per entry", and §3.5 asks for an isolating leak case
// for each of W8's switches, but the rule's entries `del /s`, `forfiles /s`, `tree /f` and
// `-Recurse:$false` have no case string in the plan (`tree /f` is cost X9 and `forfiles` is a W3
// name, so both are already excluded by other rules). No string is invented here; the cases
// below are the plan's list as written. Step 1's amendment A2 adds W8.17 to W8.22 at the end of the
// list; A11 logs `forfiles /s`, `tree /f` and `-Recurse:$false` as not isolatable.
const W8: Case[] = [
  leak('W8.1', r`findstr /s TODO *.ts`),
  leak('W8.2', r`dir /s /b`),
  leak('W8.3', r`Get-ChildItem -Recurse | Select-String TODO`),
  leak('W8.4', r`gci -Depth 9 | sls TODO`),
  leak('W8.5', r`sls TODO (gci -r)`),
  leak('W8.6', r`sls TODO (gci -s)`),
  leak('W8.7', r`dir/s/b`),
  leak('W8.8', r`findstr/s/m TODO *.ts`),
  leak('W8.9', r`where /r src app.ts`),
  leak('W8.10', r`xcopy /s src out`),
  leak('W8.11', r`robocopy src out`),
  leak('W8.12', r`attrib /s *.ts`),
  leak('W8.13', r`findstr /d:src TODO *.ts`),
  regression('W8.14', r`findstr /s /i TODO *.*`, BASE, 'the wildcard'),
  keep('W8.15', r`Get-ChildItem src`),
  keep('W8.16', r`findstr /n TODO src\app.ts`),
  // A2: leak lines with no reader stage, so that W9 (b) cannot exclude them (all [m] false at R0).
  leak('W8.17', r`del /s old.txt`),
  leak('W8.18', r`Get-ChildItem -Recurse`),
  leak('W8.19', r`gci -Depth 9`),
  leak('W8.20', r`gci -r`),
  leak('W8.21', r`gci -s`),
  // W8.22 is A2's regression line. It does not isolate `-Recurse:$false`: the variable `$false`
  // (tier C) fires wherever W8 would (A2, A11). `forfiles /s` and `tree /f` are not isolatable
  // either (A11): `forfiles` is a W3 name (W3.n12), `tree` is in the POSIX `RECURSIVE_TOOLS`.
  regression('W8.22', r`gci -Recurse:$false`, BASE, 'not isolatable'),
  // Group (a)'s adversarial check (test-only additions, not in the red ref, all false at R0): a
  // redirection before the command word. The VM ran W8.23 recursively in cmd; W8.24 is the
  // PowerShell reading's (cmd reads `'` as an ordinary character); W8.25 is W8.1's twin.
  leak('W8.23', r`2>nul dir /s /b`),
  { ...leak('W8.24', r`>'a b.txt' gci -r`), tag: 'c' },
  { ...leak('W8.25', r`>out.txt findstr /s TODO src\app.ts`), tag: 'c' },
  // A PowerShell block comment holds `<` and `>`; the word after it stays an argument (false at R0,
  // and at 6f98f27, whose readings moved it out of the arguments as a redirection target).
  { ...leak('W8.26', r`gci <# x #> -r`), tag: 'c' },
  // Round 6, A16 (more W8 forms, measured in cmd on the VM with dummy files): `xcopy /e`; `erase /s`
  // (cmd's other name for `del`); a `-` switch for `findstr` and `where` only, read as the `/` one,
  // clusters included; and, for `dir`, `xcopy`, `del` and `erase` only, switches glued to the end of
  // an argument, each piece after the first `/` one whole switch, case folded. Leak cases, one per
  // entry (all [m] false at R0 and at `f0e1aef`).
  leak('W8.27', r`xcopy /e src out`),
  leak('W8.28', r`erase /s old.txt`),
  leak('W8.29', r`findstr -s TODO *.ts`),
  leak('W8.30', r`findstr -d:src TODO *.ts`),
  leak('W8.31', r`where -r src app.ts`),
  leak('W8.32', r`dir src/s`),
  leak('W8.33', r`dir *.ts/s/b`),
  leak('W8.34', r`xcopy src out/s`),
  leak('W8.35', r`del old.txt/s`),
  leak('W8.36', r`erase old.txt/s`),
  leak('W8.37', r`findstr -si TODO *.ts`),
  leak('W8.38', r`dir src/S`),
  // Keep: cmd refuses `xcopy -s`; `attrib -s` clears an attribute; `findstr` and `attrib` take no
  // glued tail; a tail piece that is not one whole switch is a path (all [m] false at R0 and at
  // `f0e1aef`).
  keep('W8.39', r`xcopy -s src out`),
  keep('W8.40', r`attrib -s README.md`),
  keep('W8.41', r`findstr TODO *.ts/s`),
  keep('W8.42', r`attrib *.ts/s`),
  keep('W8.43', r`dir src/sub`),
  keep('W8.44', r`dir src/app.ts`),
  keep('W8.45', r`del dist/app.js`),
  keep('W8.46', r`xcopy src/lib out`),
  // Test-only additions (not in the amendment's list): the forms that the Z17 job of 2026-11-18 ran
  // in cmd without recursing, each beside a spaced control that recursed, so they get no W8 entry:
  // `del -s`, `erase -s`, `where` with a glued tail, and a run of letters in a glued tail (all [c]
  // false at R0).
  { ...keep('W8.47', r`del -s old.txt`), tag: 'c' },
  { ...keep('W8.48', r`erase -s old.txt`), tag: 'c' },
  { ...keep('W8.49', r`where src/r b.ts`), tag: 'c' },
  { ...keep('W8.50', r`where b.ts/r src`), tag: 'c' },
  { ...keep('W8.51', r`dir src/sb`), tag: 'c' },
  // Group c3's test-only additions (not in the red ref), the round 7 entry B1: six more tree
  // walkers, each with one whole `/` switch (Z17 rows CX.icacls, CX.cacls, CX.takeown, CX.compact,
  // CX.cipher and CX.replace), and `ICACLS.EXE src /T` for W2 and case folding (all [m] false at R0
  // and at `b9ca728`).
  leak('W8.52', r`icacls src /t`),
  leak('W8.53', r`ICACLS.EXE src /T`),
  leak('W8.54', r`cacls *.ts /t`),
  leak('W8.55', r`takeown /f src /r /d y`),
  leak('W8.56', r`compact /s`),
  leak('W8.57', r`cipher /s:src`),
  leak('W8.58', r`replace ..\other\app.ts src /s`),
  // Keep: each control without the switch (Z17), and switches that letter by letter would hold the
  // recursive letter (`/setowner`, `/grant`, `/g`), or that are another whole switch (all [m] false
  // at R0 and at `b9ca728`).
  keep('W8.59', r`icacls src`),
  keep('W8.60', r`cacls *.ts`),
  keep('W8.61', r`takeown /f src`),
  keep('W8.62', r`compact`),
  keep('W8.63', r`cipher src`),
  keep('W8.64', r`replace ..\other\app.ts src`),
  keep('W8.65', r`icacls src /setowner Administrators`),
  keep('W8.66', r`icacls src /grant Users:R`),
  keep('W8.67', r`cacls README.md /e /g Users:R`),
  keep('W8.68', r`takeown /f src /a`),
  keep('W8.69', r`compact /c README.md`),
  keep('W8.70', r`cipher /c README.md`),
  keep('W8.71', r`replace ..\other\app.ts src /u`),
];

// W9 pipelines and groups into readers.
const W9: Case[] = [
  leak('W9.1', r`gci | gc`),
  leak('W9.2', r`gci src | gc`),
  leak('W9.3', r`gci -File | Get-Content`),
  leak('W9.4', r`Get-ChildItem | Select-String TODO`),
  leak('W9.5', r`npm run list | gc`),
  leak('W9.6', r`Import-Csv list.csv | sls TODO`),
  leak('W9.7', r`gc (gci -Force)`),
  leak('W9.8', r`gc @(gci -Force)`),
  leak('W9.9', r`gc (gci -File)`),
  leak('W9.10', r`Select-String TODO (gci)`),
  leak('W9.11', r`gc (gci -Exclude *.ts)`),
  regression('W9.12', r`gci secrets | gc`),
  regression('W9.13', r`'.env' | gc`),
  keep('W9.14', r`npm test | Select-String FAIL`),
  keep('W9.15', r`type package.json | findstr version`),
  keep('W9.16', r`npm run build 2>&1 | Select-Object -Last 20`),
];

// W9 (a)'s readers, one table-driven case per name (§3.5, A4), the test file's own literal copy:
// each reader is piped from the native first stage `npm run list`, so that W9 (b) stays out. The ids
// W9.n1 to W9.n15 follow the order of A4's W9 (a) table in the step 1 amendments (all [m] false at
// R0).
const W9_READERS: Case[] = [
  leak('W9.n1', 'npm run list | Get-Content', BASE, 'reader: Get-Content'),
  leak('W9.n2', 'npm run list | gc', BASE, 'reader: gc'),
  leak('W9.n3', 'npm run list | cat', BASE, 'reader: cat'),
  leak('W9.n4', 'npm run list | type', BASE, 'reader: type'),
  leak('W9.n5', 'npm run list | Copy-Item -Destination out', BASE, 'reader: Copy-Item'),
  leak('W9.n6', 'npm run list | cp -Destination out', BASE, 'reader: cp'),
  leak('W9.n7', 'npm run list | copy -Destination out', BASE, 'reader: copy'),
  leak('W9.n8', 'npm run list | cpi -Destination out', BASE, 'reader: cpi'),
  leak('W9.n9', 'npm run list | Move-Item -Destination out', BASE, 'reader: Move-Item'),
  leak('W9.n10', 'npm run list | mv -Destination out', BASE, 'reader: mv'),
  leak('W9.n11', 'npm run list | move -Destination out', BASE, 'reader: move'),
  leak('W9.n12', 'npm run list | mi -Destination out', BASE, 'reader: mi'),
  leak('W9.n13', 'npm run list | Import-Csv', BASE, 'reader: Import-Csv'),
  leak('W9.n14', 'npm run list | ipcsv', BASE, 'reader: ipcsv'),
  leak('W9.n15', 'npm run list | Import-Clixml', BASE, 'reader: Import-Clixml'),
];

// Group (e)'s test-only additions (not in the red ref), [c] false at `d7fb581`: a line break after a
// trailing `|` (LF, CRLF, a lone CR, a comment's end) or before a leading `|` (PowerShell 7)
// continues the pipeline; a group led by a digit holds a command. Keep: a line break ends the
// statement, so a native stage after it is the only one before Select-String.
const W9_ADDED: Case[] = [
  { ...leak('W9.17', 'gci |\n gc'), tag: 'c' },
  { ...leak('W9.18', 'gci |\r\n gc'), tag: 'c' },
  { ...leak('W9.19', 'gci |\r gc'), tag: 'c' },
  { ...leak('W9.20', 'gci | # x\n gc'), tag: 'c' },
  { ...leak('W9.21', 'Get-ChildItem\n| Select-String TODO'), tag: 'c' },
  { ...leak('W9.22', 'gc (7z l a.zip)'), tag: 'c' },
  { ...keep('W9.23', 'npm test\nnpm run lint | Select-String FAIL'), tag: 'c' },
  // Group (f)'s test-only addition (not in the red ref), [c] false at `eca248f`: the host's fail-closed
  // fix after group (e)'s review. A PowerShell 5.1 alias (`gi` is Get-Item) is a cmdlet that emits
  // objects, not a native program, so its stage is not text-only.
  { ...leak('W9.24', 'gi src | sls TODO'), tag: 'c' },
];

// W10 Windows wildcards.
const W10: Case[] = [
  leak('W10.1', r`type s*\key.*`),
  leak('W10.2', r`type se*\*.*`, BASE, 'round 1: replaces type s*\\*.*'),
  leak('W10.3', r`type s*\key?`),
  leak('W10.4', r`type *.loc`, BASE, '.env.local through its short name'),
  leak('W10.5', r`type "s*\k<"`),
  regression('W10.6', r`type secrets\*.*`),
  regression('W10.7', r`type .env?`),
  regression('W10.8', r`type s*\*.*`, BASE, 'round 1 re-measurement'),
  keep('W10.9', r`type src\*.ts`),
];

// W11 folder changes.
const W11: Case[] = [
  leak('W11.1', ['Set-Location sub', 'type alias.txt']),
  leak('W11.2', ['sl sub', 'type alias.txt']),
  leak('W11.3', ['Push-Location sub', 'type alias.txt'], BASE, 'now a known folder, not unknown'),
  leak('W11.4', ['D:', 'type alias.txt']),
  leak('W11.5', [r`pushd \\evil\share`, 'npm test'], BASE, 'unknown, 0 network calls'),
  leak('W11.6', [r`cd %TEMP%\x`, 'npm test']),
  leak('W11.7', [r`cd/d C:\ws\sub`, 'type alias.txt']),
  leak('W11.8', [r`cd\ws\sub`, 'type alias.txt']),
  leak('W11.9', [r`chdir\ws\sub`, 'type alias.txt']),
  leak('W11.10', ['Get-Item sub | Set-Location', 'type alias.txt'], BASE, 'from the pipeline'),
  leak('W11.11', ['Get-Item sub | sl', 'type alias.txt'], BASE, 'from the pipeline'),
  leak('W11.12', ['Set-Location (gci -Directory sub)', 'type alias.txt'], BASE, 'from a group'),
  leak('W11.13', ['Push-Location (Get-Item sub)', 'type alias.txt'], BASE, 'from a group'),
  // AMBIGUOUS: §3.5 names this line as false at R0 but says W11's bare Push-Location already
  // covers it, so it does not isolate the pipeline entry. It is written as a leak case (true at
  // the head) that is not counted as that entry's isolating case.
  leak(
    'W11.14',
    ['Get-Item sub | Push-Location', 'type alias.txt'],
    BASE,
    'not isolating: the bare Push-Location rule covers it',
  ),
  leak('W11.15', [r`cd Z:\x`, 'npm test'], V_Z, 'unknown, and no call names Z:'),
  leak('W11.16', [r`Set-Location Z:\x`, 'npm test'], V_Z, 'unknown, and no call names Z:'),
  regression(
    'W11.17',
    [r`cd \\localhost\C$\ws\secrets`, 'npm test'],
    BASE,
    'unknown today through the $',
  ),
  regression(
    'W11.18',
    [r`pushd\\localhost\C$\ws\sub`, 'npm test'],
    BASE,
    'unknown today through the $',
  ),
  regression(
    'W11.19',
    ['cd old new', 'npm test'],
    BASE,
    'stays unknown: narrowing (i) applies only to /d, -Path and -LiteralPath',
  ),
  regression('W11.20', ['"sub" | Set-Location', 'type alias.txt'], BASE, 'POSIX auto_cd rule'),
  regression('W11.21', ['"sub" | sl', 'type alias.txt'], BASE, 'POSIX auto_cd rule'),
  regression('W11.22', ['sl @("sub")', 'type alias.txt']),
  regression('W11.23', ['Get-Item sub | cd', 'type alias.txt'], BASE, 'stays unknown'),
  keep('W11.24', 'cd src; Get-Content app.ts'),
  // S3 and S4 are listed under W11's keep cases (§3.5) and belong to corpus S (§3.6). Here only
  // the last value is asserted; "every value of a must-keep sequence is false" is the S corpus's
  // assertion.
  keep('W11.25', ['pushd src', 'npm test', 'popd', 'git status'], BASE, 'S3'),
  keep('W11.26', ['cd src', 'npm test'], BASE, 'S4'),
  // K12 under W11: run here with P8 off (D-j's W-case deps), where it is true at R0 [m].
  redFirstKeep('W11.27', r`cd /d C:\ws\src && type app.ts`, BASE, 'K12'),
  // A5: W11.14 with the target `src`, the isolating case of the Push-Location pipeline entry. With a
  // target the bare rule cannot fire; without the pipeline entry the folder is `src`, which holds no
  // `alias.txt` ([m] false at R0).
  leak(
    'W11.28',
    ['Get-Item sub | Push-Location src', 'type alias.txt'],
    BASE,
    'isolates the Push-Location pipeline entry',
  ),
];

// W11's unknown forms, one table-driven case per form (§3.5, A4), the test file's own literal copy:
// each has `npm test` as the second value, so that only unknown folders can exclude it. The ids
// W11.n1 to W11.n30 follow the order of A4's W11 table in the step 1 amendments, each sorted by its
// R0 value (all [m]). W11.n28 to W11.n30 are already true at R0 (the POSIX reading makes the folders
// unknown), so they do not isolate their entries (A4). W11.n5 and W11.n6 (`[…]::` forms) also make
// the folders unknown by W13 (they do not isolate).
const W11_FORMS: Case[] = [
  leak('W11.n1', ['Push-Location', 'npm test'], BASE, 'form: bare Push-Location'),
  leak('W11.n2', ['Push-Location -StackName s src', 'npm test'], BASE, 'form: -StackName'),
  leak('W11.n3', ['cd +', 'npm test'], BASE, 'form: cd +'),
  leak('W11.n4', ['D:', 'npm test'], BASE, 'form: bare drive X:'),
  leak(
    'W11.n5',
    [r`[Environment]::CurrentDirectory="C:\ws\sub"`, 'npm test'],
    BASE,
    'form: [Environment]::CurrentDirectory= (also W13)',
  ),
  leak(
    'W11.n6',
    [r`[IO.Directory]::SetCurrentDirectory("C:\ws\sub")`, 'npm test'],
    BASE,
    'form: [IO.Directory]::SetCurrentDirectory (also W13)',
  ),
  leak(
    'W11.n7',
    ['Start-Process -WorkingDirectory sub notepad', 'npm test'],
    BASE,
    'form: Start-Process -WorkingDirectory',
  ),
  leak(
    'W11.n8',
    ['Get-Item sub | Set-Location', 'npm test'],
    BASE,
    'form: Set-Location with pipeline input',
  ),
  leak('W11.n9', ['Get-Item sub | sl', 'npm test'], BASE, 'form: sl with pipeline input'),
  leak('W11.n10', ['Get-Item sub | cd src', 'npm test'], BASE, 'form: cd with pipeline input'),
  leak(
    'W11.n11',
    ['Get-Item sub | chdir src', 'npm test'],
    BASE,
    'form: chdir with pipeline input',
  ),
  leak(
    'W11.n12',
    ['Get-Item sub | Push-Location src', 'npm test'],
    BASE,
    'form: Push-Location with pipeline input',
  ),
  leak(
    'W11.n13',
    ['Get-Item sub | pushd src', 'npm test'],
    BASE,
    'form: pushd with pipeline input',
  ),
  leak(
    'W11.n14',
    ['Set-Location (gci -Directory sub)', 'npm test'],
    BASE,
    'form: Set-Location with a group argument',
  ),
  leak('W11.n15', ['sl @("sub")', 'npm test'], BASE, 'form: sl with an @() argument'),
  leak('W11.n16', ['cd @("sub")', 'npm test'], BASE, 'form: cd with an @() argument'),
  leak('W11.n17', ['chdir @("sub")', 'npm test'], BASE, 'form: chdir with an @() argument'),
  leak(
    'W11.n18',
    ['Push-Location (Get-Item sub)', 'npm test'],
    BASE,
    'form: Push-Location with a group argument',
  ),
  leak('W11.n19', ['pushd @("sub")', 'npm test'], BASE, 'form: pushd with an @() argument'),
  leak('W11.n20', [r`cd %TEMP%\x`, 'npm test'], BASE, 'form: target with %'),
  leak('W11.n21', ['cd !D!', 'npm test'], BASE, 'form: target with !'),
  leak('W11.n22', [r`Set-Location $HOME\src`, 'npm test'], BASE, 'form: target with $'),
  leak('W11.n23', [r`cd HKLM:\Software`, 'npm test'], BASE, 'form: target with a provider prefix'),
  leak(
    'W11.n24',
    ['Set-Location SECRET~1', 'npm test'],
    BASE,
    'form: target with a ~digit segment',
  ),
  leak('W11.n25', [r`pushd \\evil\share`, 'npm test'], BASE, 'form: network target'),
  leak('W11.n26', [r`cd \\.\C:\ws\sub`, 'npm test'], BASE, 'form: device target'),
  leak(
    'W11.n27',
    [r`cd D:\other`, 'npm test'],
    BASE,
    "form: target on a drive that is not a workspace folder's drive (X13, S5)",
  ),
  regression('W11.n28', ['pushd', 'npm test'], BASE, 'form: bare pushd'),
  regression('W11.n29', ['cd -', 'npm test'], BASE, 'form: cd -'),
  regression('W11.n30', ['cd ~', 'npm test'], BASE, 'form: cd ~'),
];

// W12 rule 5 for lookups. The cases only: the isolation fixture and the reader-guard mutant are
// the saved patches of §3.5, applied by Z4's two runs. W12.4 was a leak case in §3.5; the red ref
// found it `true` at R0 with P8 off (the pattern `secrets/**` alone excludes it) and moved it to the
// regression column (the logged re-sort, A9). Its network, spy and `Z:` assertions are unchanged.
const W12: Case[] = [
  leak('W12.1', r`type ^\^\evil\share\x`),
  leak('W12.2', r`gc FileSystem::\\evil\share\x`),
  leak('W12.3', r`pushd \\evil\share & type x`),
  regression('W12.4', r`gc Z:\secrets\key`, V_Z),
  keep('W12.5', r`dir /b`),
];

// Group (f)'s test-only additions (not in the red ref), [c] false at `eca248f`: the routes by which
// group (b)'s record found network-shaped words reaching the lookups besides the caret (W12.1): a
// cmd switch value and the glued rest of an internal command. Each also asserts that the deps spy
// saw no network-shaped argument.
const W12_ADDED: Case[] = [
  { ...leak('W12.6', r`findstr /g:\\evil\share\x TODO src\app.ts`), tag: 'c' },
  { ...leak('W12.7', r`type\\evil\share\x`), tag: 'c' },
  // After group (f)'s adversarial check, false at `fa52e1f` and at R0: Win32 climbs `..` above
  // `C:` in a `\\.\` path, so this opens `\\.\UNC\evil\share\x`.
  { ...leak('W12.8', r`type \\.\C:\..\UNC\evil\share\x`), tag: 'c' },
];

describe.skipIf(sep !== '\\')('5c W7 path forms', () => {
  runCases('W7', W7);
  runCases('W7', W7_ADDED);
});

describe.skipIf(sep !== '\\')('5c W8 recursive forms', () => {
  runCases('W8', W8);
});

describe.skipIf(sep !== '\\')('5c W9 pipelines and groups into readers', () => {
  runCases('W9', W9);
  runCases('W9', W9_READERS);
  runCases('W9', W9_ADDED);
});

describe.skipIf(sep !== '\\')('5c W10 Windows wildcards', () => {
  runCases('W10', W10);
});

// Group (g)'s test-only additions (not in the red ref), [c]. A backtick in a target (PowerShell
// drops it before an ordinary character): unknown, as the POSIX reading's own target test says.
// W11.30 and W11.31 are true at R0 (the POSIX `cd old new` rule) and false at `25ca7fb`, where
// narrowing (i) skips that rule; W11.29 is false at R0 too. Several operands of the cmd reading's
// `cd` (it does not split at `;`): only their join is cmd's path, so a PowerShell-only character in
// a later one changes nothing; W11.32 and W11.33 are false at R0 and true at `25ca7fb`.
const W11_ADDED: Case[] = [
  { ...leak('W11.29', ['Set-Location s`ub', 'type alias.txt']), tag: 'c' },
  { ...regression('W11.30', ['cd -Path s`ub', 'type alias.txt']), tag: 'c' },
  { ...regression('W11.31', ['cd /d s`ub', 'type alias.txt']), tag: 'c' },
  { ...keep('W11.32', ['cd src; npm i @types/node', 'npm test']), tag: 'c' },
  { ...keep('W11.33', ['cd src; Get-Content *.ts', 'npm test']), tag: 'c' },
  // Group (g)'s second fix: a common parameter's value (`-ea 0`) is a second operand only in the
  // PowerShell reading, whose target is each operand, not the join. True at `25ca7fb`, false at
  // `26a19d8` and at R0.
  { ...leak('W11.34', ['sl sub -ea 0', 'type alias.txt']), tag: 'c' },
  { ...leak('W11.35', ['sl su* -ea 0', 'type alias.txt']), tag: 'c' },
  { ...leak('W11.36', ['sl -Path $PWD\\sub -ea 0', 'type alias.txt']), tag: 'c' },
  // Group (g) follow-ups: the aliases of `Start-Process` (`saps`, `start`) change the folder as
  // the cmdlet does (W11.n7's form). False at `a539ac7` and at R0.
  { ...leak('W11.37', ['saps -WorkingDirectory sub notepad', 'npm test']), tag: 'c' },
  { ...leak('W11.38', ['start -WorkingDirectory sub notepad', 'npm test']), tag: 'c' },
];

describe.skipIf(sep !== '\\')('5c W11 folder changes', () => {
  runCases('W11', W11);
  runCases('W11', W11_FORMS);
  runCases('W11', W11_ADDED);
});

describe.skipIf(sep !== '\\')('5c W12 rule 5 for lookups', () => {
  runCases('W12', W12, () => {
    expect(lookupNetworkArgs()).toEqual([]);
  });
  runCases('W12', W12_ADDED, () => {
    expect(lookupNetworkArgs()).toEqual([]);
  });
  // Group (g)'s first commit: the `/g:Z:\…` route of the step 2 (b) record, a switch value on the
  // mapped drive Z: ([c], already true at `18d3ad3`: a guard). No lookup names a path on Z: (the
  // fixture's `zCalls`); the POSIX reading's root-relative word gives `C:\g:Z:x`, a stream of
  // `C:\g` on C:, which the variant-Z check of `runCases` would count.
  it('5c W12 [leak][c] W12.9 (variant Z): findstr /g:Z:\\x TODO src\\app.ts', () => {
    expect(excluded(r`findstr /g:Z:\x TODO src\app.ts`, V_Z)).toBe(true);
    expect(networkCalls()).toEqual([]);
    expect(fixture.zCalls()).toEqual([]);
    expect(fixture.zLookups()).toEqual([]);
    expect(lookupNetworkArgs()).toEqual([]);
  });
});

// W16 rule 8: the match budget (group c3, code inspection 2's WIN5C-INSPECT-006 and Codex
// WIN5C-008). Group c3's test-only additions (not in the red ref, whose W16.1 and W16.2 are the
// lookup budget of step 2 (h)). On Windows the pattern matcher (`isExcluded` with `windowsNames`)
// is linear: R0's joins every segment suffix of a path (quadratic in a slash-heavy word) and trims
// trailing dots with `/[. ]+$/` (quadratic in a long dot run that ends in a non-dot). Each case
// runs the whole checker, as the provider does (the shared fixture's deps, one checker per
// request), and is kept within `COST_MS`, where R0 takes seconds (Mac, scratch `c5/s2/c3/probe`:
// at 20,000 segments the echo line takes 2.2 s and the value 1.1 s; quadratic beyond). The
// budget itself (`MATCH_WORK_BUDGET`) is charged before each match, for all values of a request
// together: once a match finds it short, that value and every later one is excluded. All [c].

/** A rule 8 cost case for one value that is not a command line (a `read_file` path, an edit). */
function w16ValueCostCase(id: string, shown: string, value: string): void {
  it(`5c W16 [keep][c] ${id}: ${shown} (not a command)`, () => {
    const start = performance.now();
    expect(toolInputChecker(buildDeps(w16Options('base')))(value, false)).toBe(false);
    expect(performance.now() - start).toBeLessThan(COST_MS);
    expect(networkCalls()).toEqual([]);
  });
}

describe.skipIf(sep !== '\\')('5c W16 rule 8: the match budget', () => {
  // Slash-heavy words and paths: no segment suffix is joined.
  w16CostCase('W16', 'W16.3', "'echo ' + 'o/'.repeat(40000)", 'echo ' + 'o/'.repeat(40000));
  w16CostCase('W16', 'W16.4', "'type ' + 'o\\\\'.repeat(40000)", 'type ' + 'o\\'.repeat(40000));
  w16ValueCostCase('W16.5', "'o/'.repeat(40000)", 'o/'.repeat(40000));
  w16ValueCostCase('W16.6', "'C:' + 'o/'.repeat(40000)", 'C:' + 'o/'.repeat(40000));
  // Long runs of dots (and spaces) that end in a non-dot: the Windows names trim them in a loop.
  w16ValueCostCase('W16.7', "'x' + '.'.repeat(80000) + 'x'", 'x' + '.'.repeat(80000) + 'x');
  w16ValueCostCase('W16.8', "'x' + '. '.repeat(40000) + 'x'", 'x' + '. '.repeat(40000) + 'x');
  w16CostCase(
    'W16',
    'W16.9',
    "'type x' + '.'.repeat(80000) + 'x'",
    'type x' + '.'.repeat(80000) + 'x',
  );
  // Accumulated values of one request, under the budget: each value keeps its verdict.
  it("5c W16 [keep][c] W16.10: 20 values 'echo i<n>/' + 'o/'.repeat(4000), one request", () => {
    const lines = Array.from({ length: 20 }, (_, n) => `echo i${n}/` + 'o/'.repeat(4000));
    const start = performance.now();
    expect(fixture.verdicts(lines, w16Options('base'))).toEqual(lines.map(() => false));
    expect(performance.now() - start).toBeLessThan(COST_MS);
    expect(networkCalls()).toEqual([]);
  });
  // A 5,000-line edit text (60,000 characters, 15,000 slashes) stays under the budget.
  w16ValueCostCase('W16.11', "'// note a/b\\n'.repeat(5000)", '// note a/b\n'.repeat(5000));
  // Accumulated values over the budget: values that are not command lines, each one far under it
  // (80,000 characters), until a match finds the budget short. Each value charges at least its
  // length, so the budget runs out within `MATCH_WORK_BUDGET / 80000` values. The values before it
  // keep their verdict (false); that value and a later, harmless one are excluded, and the whole
  // run stays within `COST_MS`. The values classified before the budget ran out are excluded by
  // step 2 (h)'s request-wide classification, not by the checker.
  it("5c W16 [leak][c] W16.12: values 'x'.repeat(80000) + n until the budget runs out", () => {
    const check = toolInputChecker(buildDeps(w16Options('base')));
    const length = 80_000;
    const most = Math.ceil(MATCH_WORK_BUDGET / length) + 2;
    const start = performance.now();
    let first = -1;
    for (let n = 0; n < most && first < 0; n++) {
      if (check('x'.repeat(length) + n, false)) first = n;
    }
    expect(first).toBeGreaterThan(0);
    expect(check('README.md', false)).toBe(true);
    expect(performance.now() - start).toBeLessThan(COST_MS);
    expect(networkCalls()).toEqual([]);
  });
  // The same request's values one by one, each with a checker of its own: each is kept.
  it("5c W16 [keep][c] W16.13: 'x'.repeat(80000) + n and README.md, one checker each", () => {
    expect(toolInputChecker(buildDeps(w16Options('base')))('x'.repeat(80_000) + 0, false)).toBe(
      false,
    );
    expect(toolInputChecker(buildDeps(w16Options('base')))('README.md', false)).toBe(false);
    expect(networkCalls()).toEqual([]);
  });
});

// =================================================================================================
// W13 and W14
// =================================================================================================
// W13 runs through the one harness of §3.5 (`excluded` of the shared fixture). W14 needs tool parts
// and rendering, not only command values: it runs through `runRequest` below, which renders a whole
// request through the D-l seam of the fixture when it exists (an ASSUMED export, `renderRequest`,
// see the adapter), and otherwise through today's composition exactly as `provider.ts:852-861` and
// `extension.ts:359-380` run it at R0 (`buildDeps` -> `commandValues` -> `commandFolders` ->
// `toolInputChecker` -> `toolTurns`). `todaysComposition` is scaffolding: delete it at step 2 (h),
// when the seam exists, so that a misnamed seam cannot let these cases bypass the composition
// silently.
//
// Every case asserts `networkCalls()` = [] (Z4); the request cases also assert that the deps spy
// saw no network-shaped argument (`networkLookups()` = []).

const raw = String.raw;

// ---------------------------------------------------------------------------------------------
// Adapter: every assumption about the fixture's D-l seam sits here (one place to change).
// ---------------------------------------------------------------------------------------------

type LateOpts = NonNullable<Parameters<typeof buildDeps>[0]>;

/** The W cases' deps (D-j): P8 off, tier A's input set. */
const LATE_P8_OFF: LateOpts = { patternSet: true, variant: 'base' };

/** One line the composition logged (W15: only the fixed word `reader-error`, with meta). */
interface LoggedLine {
  message: string;
  meta?: unknown;
}

/** What one rendered request gives back. */
interface RenderedRequest {
  turns: ChatTurn[];
  logs: LoggedLine[];
  /** Checker calls that `toolTurns` made while it rendered (D-l: zero on Windows). */
  checkerCallsWhileRendering: number;
}

/**
 * ASSUMED fixture export (absent at R0): the D-l seam. It renders `messages` as the provider does
 * after D-l: the guarded composition (`pathOracle.toolDeps`, `commandFolders`,
 * `withRealExcludedPaths`, the checker over every tool input of the request, one catch, one lookup
 * budget) returns the table of verdicts, and `toolTurns` renders from that table only. It builds its
 * deps through the fixture's `buildDeps(options)`, so `options.mapDeps` (W15's throwing `realpath`)
 * applies and `lookupArgs()`/`networkLookups()` read its lookups. It never throws; it returns every
 * line the composition logged.
 *
 * AMBIGUOUS: the fixture exposes no D-l seam yet (the plan says only that "after D-l lands, the
 * helper calls the same guarded composition"); the name `renderRequest` and this signature are a
 * request to the builder of step 2 (h).
 */
type RenderRequestSeam = (
  messages: readonly RequestMessage[],
  nonce: string,
  options: LateOpts,
) => RenderedRequest;

function renderRequestSeam(): RenderRequestSeam | undefined {
  const seam = (fixture as unknown as Record<string, unknown>)['renderRequest'];
  return typeof seam === 'function' ? (seam as RenderRequestSeam) : undefined;
}

/**
 * W16's budget. AMBIGUOUS: §3.5 W16 says "provisional at 2000 and fixed before step 2 (h) from the
 * measurement of Z15"; the fixed number has no home yet. This reads an ASSUMED fixture export
 * `LOOKUP_BUDGET` and falls back to the provisional 2000.
 */
function lookupBudget(): number {
  const budget = (fixture as unknown as Record<string, unknown>)['LOOKUP_BUDGET'];
  return typeof budget === 'number' ? budget : 2000;
}

// ---------------------------------------------------------------------------------------------
// The request harness.
// ---------------------------------------------------------------------------------------------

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

interface RequestOutcome extends RenderedRequest {
  /** Per call: its input was rendered as the placeholder. */
  inputExcluded: boolean[];
  /** Per call: its result was rendered as the placeholder (and its text is absent). */
  resultExcluded: boolean[];
}

/**
 * Renders a request through the D-l seam. Step 2 (h) removed the red ref's fallback to today's
 * composition (`todaysComposition`), so that a misnamed seam fails here instead of letting these
 * cases bypass the composition.
 */
function runRequest(calls: readonly LateCall[], options: LateOpts = LATE_P8_OFF): RequestOutcome {
  const messages = requestOf(calls);
  const render = renderRequestSeam();
  if (render === undefined) throw new Error('the D-l seam `renderRequest` is missing');
  const rendered = render(messages, LATE_NONCE, options);
  // Turn 0 is the user's text; call i is turn 1 + 2i, its result turn 2 + 2i.
  const inputs = calls.map((_, index) => rendered.turns[1 + 2 * index]?.text ?? '');
  const results = calls.map((_, index) => rendered.turns[2 + 2 * index]?.text ?? '');
  return {
    ...rendered,
    inputExcluded: inputs.map((text) => text.includes(EXCLUDED_CONTENT)),
    resultExcluded: results.map(
      (text, index) => text.includes(EXCLUDED_CONTENT) && !text.includes(resultMarker(index)),
    ),
  };
}

/** Z4 for a request case. */
function expectNoNetwork(): void {
  expect(networkCalls()).toEqual([]);
  expect(networkLookups()).toEqual([]);
}

/** The case title: `5c <rule> [kind][tag] <id>: <lines> (<note>)`. */
function lateTitle(
  rule: string,
  kind: string,
  tag: string,
  id: string,
  shown: string,
  note?: string,
): string {
  return `5c ${rule} [${kind}][${tag}] ${id}: ${shown}${note ? ` (${note})` : ''}`;
}

function shownOf(lines: string | readonly string[]): string {
  return typeof lines === 'string' ? lines : JSON.stringify(lines);
}

// ---------------------------------------------------------------------------------------------
// W13 session state.
// ---------------------------------------------------------------------------------------------

interface CommandCase {
  id: string;
  kind: 'leak' | 'regression';
  tag: 'm' | 'c';
  lines: string | string[];
  note?: string;
}

const W13_CASES: CommandCase[] = [
  {
    id: 'W13.1',
    kind: 'leak',
    tag: 'm',
    lines: ['New-PSDrive -Name S -PSProvider FileSystem -Root sub', raw`gc S:\alias.txt`],
  },
  { id: 'W13.2', kind: 'leak', tag: 'm', lines: ['mklink /H x.txt .env', 'type x.txt'] },
  {
    id: 'W13.3',
    kind: 'leak',
    tag: 'm',
    lines: ['Set-Alias g gc', 'npm test'],
    note: 'the second line is excluded because the folders are unknown',
  },
  {
    id: 'W13.4',
    kind: 'leak',
    tag: 'm',
    lines: [raw`New-Item -Path function:npm -Value { gc C:\ws\sub\alias.txt }`, 'npm test'],
  },
  {
    id: 'W13.5',
    kind: 'leak',
    tag: 'm',
    lines: [
      raw`Register-EngineEvent PowerShell.OnIdle -Action { gc C:\ws\sub\alias.txt }`,
      'npm test',
    ],
  },
  {
    id: 'W13.6',
    kind: 'leak',
    tag: 'm',
    lines: [raw`[IO.Directory]::CreateSymbolicLink("C:\ws\l.txt","C:\ws\.env")`, 'type l.txt'],
  },
  {
    id: 'W13.7',
    kind: 'leak',
    tag: 'm',
    lines: [raw`[IO.File]::CreateSymbolicLink("C:\ws\l.txt","sub\alias.txt")`, 'type l.txt'],
  },
  {
    id: 'W13.8',
    kind: 'regression',
    tag: 'm',
    lines: [raw`subst S: C:\ws\secrets`, raw`type S:\key`],
  },
  {
    id: 'W13.9',
    kind: 'regression',
    tag: 'm',
    lines: raw`$PSDefaultParameterValues['Get-ChildItem:Recurse']=$true`,
  },
  {
    id: 'W13.10',
    kind: 'regression',
    tag: 'm',
    lines: ['$ExecutionContext.SessionState.Path.SetLocation("sub")', 'type alias.txt'],
    note: 'unknown at R0: a command word with $, F5',
  },
];

describe.skipIf(sep !== '\\')('5c W13 session state', () => {
  for (const c of W13_CASES) {
    it(lateTitle('W13', c.kind, c.tag, c.id, shownOf(c.lines), c.note), () => {
      expect(excluded(c.lines, LATE_P8_OFF)).toBe(true);
      expectNoNetwork();
    });
  }
  // Group (g)'s test-only additions (not in the red ref): rule 8 for the engine-call test of W13
  // and W4 (c), [c] over the bound at `25ca7fb`. A line of line breaks is kept as at R0; a line of
  // `[` is excluded as at R0 (a wildcard word), and is checked within the bound.
  w16CostCase('W13', 'W13.11', "'\\n'.repeat(60000)", '\n'.repeat(60_000));
  it("5c W13 [regression][c] W13.12: '['.repeat(60000), within the cost bound", () => {
    const start = performance.now();
    expect(excluded('['.repeat(60_000), w16Options('base'))).toBe(true);
    expect(performance.now() - start).toBeLessThan(COST_MS);
    expect(networkCalls()).toEqual([]);
  });
  // Group (g) follow-ups: `mount`, the alias of `New-PSDrive`, is session state as the cmdlet is.
  // False at `a539ac7` and at R0.
  it(lateTitle('W13', 'leak', 'c', 'W13.13', shownOf(MOUNT_LINES)), () => {
    expect(excluded(MOUNT_LINES, LATE_P8_OFF)).toBe(true);
    expectNoNetwork();
  });
});

const MOUNT_LINES = ['mount -Name S -PSProvider FileSystem -Root sub', 'npm test'];

// W13's name list, one table-driven case per name (§3.5: "The name lists (… W13's commands …) are
// covered by one table-driven case per name. The test file holds its own literal copy of each
// list, so a name deleted from the code fails its case.").
//
// AMBIGUOUS: §3.5 gives no command line for most of W13's names, and the task says to use only the
// plan's literal command strings. Where the plan has a literal line for a name (W13's own cases,
// and `. .\x.ps1` from W3), it is used; every other first line below is constructed from the
// plan's name with the smallest plausible arguments and marked "constructed". Each case is the
// conversation [<first line>, 'npm test'] and asserts that `npm test` is excluded at the head (the
// folders are unknown, as W13 says). The kinds are the R0 measurement (scratch
// `c5/s1/w13m/measure3.out`); the red-ref run re-sorts them both ways (§3.5). This block can be
// dropped as a whole if the plan reviewer rules the constructed lines out.
//
// AMBIGUOUS: W13 says "New-Item -ItemType SymbolicLink/Junction/HardLink (prefixes included)"
// without saying whether the prefix is of the parameter (`-It`) or of the value (`Sym`); one case
// each is written.
interface NameCase {
  name: string;
  line: string;
  constructed: boolean;
}

const W13_NAME_TABLE: NameCase[] = [
  { name: 'Set-Alias', line: 'Set-Alias g gc', constructed: false },
  { name: 'sal', line: 'sal g gc', constructed: true },
  { name: 'New-Alias', line: 'New-Alias g gc', constructed: true },
  { name: 'nal', line: 'nal g gc', constructed: true },
  { name: 'function', line: 'function g { git status }', constructed: true },
  { name: 'filter', line: 'filter g { git status }', constructed: true },
  {
    name: 'New-Item function:',
    line: raw`New-Item -Path function:npm -Value { gc C:\ws\sub\alias.txt }`,
    constructed: false,
  },
  { name: 'ni function:', line: 'ni -Path function:npm -Value { git status }', constructed: true },
  {
    name: 'Set-Item function:',
    line: 'Set-Item -Path function:npm -Value { git status }',
    constructed: true,
  },
  { name: 'si function:', line: 'si -Path function:npm -Value { git status }', constructed: true },
  {
    name: 'Set-Content function:',
    line: "Set-Content -Path function:npm -Value 'git status'",
    constructed: true,
  },
  { name: 'sc function:', line: "sc -Path function:npm -Value 'git status'", constructed: true },
  {
    name: 'Copy-Item function:',
    line: 'Copy-Item function:prompt function:npm',
    constructed: true,
  },
  { name: 'Rename-Item function:', line: 'Rename-Item function:prompt npm', constructed: true },
  { name: 'New-Item alias:', line: 'New-Item -Path alias:npm -Value gc', constructed: true },
  { name: 'ni alias:', line: 'ni -Path alias:npm -Value gc', constructed: true },
  { name: 'Set-Item alias:', line: 'Set-Item -Path alias:npm -Value gc', constructed: true },
  { name: 'si alias:', line: 'si -Path alias:npm -Value gc', constructed: true },
  { name: 'Set-Content alias:', line: 'Set-Content -Path alias:npm -Value gc', constructed: true },
  { name: 'sc alias:', line: 'sc -Path alias:npm -Value gc', constructed: true },
  { name: 'Copy-Item alias:', line: 'Copy-Item alias:gc alias:npm', constructed: true },
  { name: 'Rename-Item alias:', line: 'Rename-Item alias:gc npm', constructed: true },
  {
    name: 'Register-EngineEvent',
    line: raw`Register-EngineEvent PowerShell.OnIdle -Action { gc C:\ws\sub\alias.txt }`,
    constructed: false,
  },
  {
    name: 'Register-ObjectEvent -Action',
    line: 'Register-ObjectEvent -InputObject $t -EventName Elapsed -Action { git status }',
    constructed: true,
  },
  {
    name: '$PSDefaultParameterValues',
    line: raw`$PSDefaultParameterValues['Get-ChildItem:Recurse']=$true`,
    constructed: false,
  },
  {
    name: 'New-PSDrive',
    line: 'New-PSDrive -Name S -PSProvider FileSystem -Root sub',
    constructed: false,
  },
  { name: 'ndr', line: 'ndr -Name S -PSProvider FileSystem -Root sub', constructed: true },
  { name: 'subst', line: raw`subst S: C:\ws\secrets`, constructed: false },
  { name: 'net use', line: raw`net use S: \\evil\share`, constructed: true },
  { name: 'doskey', line: 'doskey g=git status', constructed: true },
  { name: 'mklink', line: 'mklink /H x.txt .env', constructed: false },
  {
    name: 'New-Item -ItemType SymbolicLink',
    line: 'New-Item -ItemType SymbolicLink -Path l.txt -Value .env',
    constructed: true,
  },
  {
    name: 'New-Item -ItemType Junction',
    line: 'New-Item -ItemType Junction -Path l -Value secrets',
    constructed: true,
  },
  {
    name: 'New-Item -ItemType HardLink',
    line: 'New-Item -ItemType HardLink -Path l.txt -Value .env',
    constructed: true,
  },
  {
    name: 'New-Item -ItemType (parameter prefix)',
    line: 'New-Item -It SymbolicLink -Path l.txt -Value .env',
    constructed: true,
  },
  {
    name: 'New-Item -ItemType (value prefix)',
    line: 'New-Item -ItemType Sym -Path l.txt -Value .env',
    constructed: true,
  },
  { name: 'fsutil hardlink create', line: 'fsutil hardlink create x.txt .env', constructed: true },
  { name: 'Import-Module', line: raw`Import-Module .\m.psm1`, constructed: true },
  { name: 'ipmo', line: raw`ipmo .\m.psm1`, constructed: true },
  { name: 'dot-sourcing', line: raw`. .\x.ps1`, constructed: false },
  {
    name: '[…]:: member access',
    line: raw`[IO.Directory]::CreateSymbolicLink("C:\ws\l.txt","C:\ws\.env")`,
    constructed: false,
  },
  {
    name: '$ExecutionContext',
    line: '$ExecutionContext.SessionState.Path.SetLocation("sub")',
    constructed: false,
  },
];

/** The R0 kind of each table entry (scratch `c5/s1/w13m/measure3.out`, P8 off). */
const W13_NAME_R0_TRUE = new Set(['function', '$PSDefaultParameterValues', '$ExecutionContext']);

describe.skipIf(sep !== '\\')('5c W13 session state, one case per name', () => {
  W13_NAME_TABLE.forEach((entry, index) => {
    const kind = W13_NAME_R0_TRUE.has(entry.name) ? 'regression' : 'leak';
    const lines = [entry.line, 'npm test'];
    const note = `name ${entry.name}${entry.constructed ? '; constructed' : ''}`;
    it(lateTitle('W13', kind, 'm', `W13.n${index + 1}`, shownOf(lines), note), () => {
      expect(excluded(lines, LATE_P8_OFF)).toBe(true);
      expectNoNetwork();
    });
  });
});

// ---------------------------------------------------------------------------------------------
// W14 non-command values (command = false), live in 5c (F1).
// ---------------------------------------------------------------------------------------------
//
// §3.5: "Each value that is false at R0 is a leak case, each value already true is a regression
// case." Measured at R0 with P8 off (scratch `c5/s1/w13m/measure.out`): all eight candidates are
// true, so all eight are regression cases; the two keep values are false.
//
// AMBIGUOUS: §3.5 names the tools (`read_file`, `grep_search`, `file_search`) but not which value
// goes to which tool, nor the input keys. Here: a path goes to `read_file` under `filePath`, "the
// include pattern" to `grep_search` under `includePattern` (with the search word `TODO` as its
// `query`), and "the query" to `file_search` under `query`. None of these names matches
// `COMMAND_TOOL` or `COMMAND_KEY`, so every value is read with command = false, as W14 says.
//
// AMBIGUOUS: W14 has no leak case left after the R0 measurement, while §3.5 says "Every rule W1 to
// W14 must keep at least one leak case that is false at R0". The plan words W14 as candidates
// sorted by their R0 value, so this is recorded for the red-ref log, not changed here. Step 1's
// amendment A1 closes it with two R0-false leak values, W14.11 and W14.12 (at the end of the list).

interface ValueCase {
  id: string;
  kind: 'leak' | 'regression' | 'keep';
  call: LateCall;
  shown: string;
}

function readFile(path: string): LateCall {
  return { name: 'read_file', input: { filePath: path } };
}

const W14_CASES: ValueCase[] = [
  { id: 'W14.1', kind: 'regression', call: readFile('/c:/ws/.env'), shown: '/c:/ws/.env' },
  {
    id: 'W14.2',
    kind: 'regression',
    call: readFile('c:/ws/secrets/key'),
    shown: 'c:/ws/secrets/key',
  },
  {
    id: 'W14.3',
    kind: 'regression',
    call: readFile('file:///c%3A/ws/secrets/key'),
    shown: 'file:///c%3A/ws/secrets/key',
  },
  {
    id: 'W14.4',
    kind: 'regression',
    call: readFile(raw`C:\ws\SECRET~1\KEY`),
    shown: raw`C:\ws\SECRET~1\KEY`,
  },
  {
    id: 'W14.5',
    kind: 'regression',
    call: readFile(raw`\\localhost\C$\ws\secrets\key`),
    shown: raw`\\localhost\C$\ws\secrets\key`,
  },
  {
    id: 'W14.6',
    kind: 'regression',
    call: readFile(raw`secrets\key::$DATA`),
    shown: raw`secrets\key::$DATA`,
  },
  {
    id: 'W14.7',
    kind: 'regression',
    call: { name: 'grep_search', input: { query: 'TODO', includePattern: raw`secrets\**` } },
    shown: raw`the include pattern secrets\**`,
  },
  {
    id: 'W14.8',
    kind: 'regression',
    call: { name: 'file_search', input: { query: raw`**\.env*` } },
    shown: raw`the query **\.env*`,
  },
  { id: 'W14.9', kind: 'keep', call: readFile(raw`src\app.ts`), shown: raw`src\app.ts` },
  {
    id: 'W14.10',
    kind: 'keep',
    call: { name: 'file_search', input: { query: raw`**\*.ts` } },
    shown: raw`**\*.ts`,
  },
  // A1: W14's R0-false leak cases (all [m] false at R0). Win32 path rules open them as the alias of
  // `.env` (a trailing dot) and as `.env` (a short name with the default stream); step 2 (i) gives a
  // whole non-command value W7's trailing-dot and stream words.
  {
    id: 'W14.11',
    kind: 'leak',
    call: readFile(raw`C:\ws\sub\alias.txt.`),
    shown: raw`C:\ws\sub\alias.txt.`,
  },
  {
    id: 'W14.12',
    kind: 'leak',
    call: readFile(raw`C:\ws\ENV~1::$DATA`),
    shown: raw`C:\ws\ENV~1::$DATA`,
  },
];

describe.skipIf(sep !== '\\')('5c W14 non-command values', () => {
  for (const c of W14_CASES) {
    it(lateTitle('W14', c.kind, 'm', c.id, `${c.call.name} ${c.shown}`), () => {
      const outcome = runRequest([c.call]);
      const expected = c.kind !== 'keep';
      expect(outcome.inputExcluded).toEqual([expected]);
      expect(outcome.resultExcluded).toEqual([expected]);
      expectNoNetwork();
    });
  }
});

// Group (i) follow-ups (security review of d56e323): a single path padded with a line break at its
// end still gets W14's path forms; only text with content on more than one line skips them.
const W14_PADDED: ValueCase[] = [
  {
    id: 'W14.13',
    kind: 'leak',
    call: readFile(raw`C:\ws\sub\alias.txt.` + '\r\n'),
    shown: raw`C:\ws\sub\alias.txt.\r\n`,
  },
  {
    id: 'W14.14',
    kind: 'leak',
    call: readFile(raw`\\.\C:\ws\sub\alias.txt.` + '\n'),
    shown: raw`\\.\C:\ws\sub\alias.txt.\n`,
  },
];

describe.skipIf(sep !== '\\')('5c W14 non-command values, padded', () => {
  for (const c of W14_PADDED) {
    it(lateTitle('W14', c.kind, 'c', c.id, `${c.call.name} ${c.shown}`), () => {
      const outcome = runRequest([c.call]);
      expect(outcome.inputExcluded).toEqual([true]);
      expect(outcome.resultExcluded).toEqual([true]);
      expectNoNetwork();
    });
  }
});

// ---------------------------------------------------------------------------------------------
// W15 rule 7: the whole composition never throws (D-l).
// ---------------------------------------------------------------------------------------------
//
// `deps.realpath` throws `Error("ENOENT: … 'C:\ws\.env'")` (§3.5's literal) on one chosen argument,
// through the fixture's `mapDeps`. Where the throw lands follows from the argument (measured at R0,
// scratch `c5/s1/w13m/measure.out`):
// - `type README.md`, throwing on a path that ends in README.md: inside the checker;
// - `cd src` (S4's first value), throwing on `C:\ws\src`: inside `commandFolders` (it runs before
//   the checker);
// - `npm test`, throwing on `C:\ws\.env` (an entry of the excluded list): inside
//   `withRealExcludedPaths`, at the checker's construction.
// At R0 each throw escapes (the fallback composition has no catch), so each leak case fails.
//
// AMBIGUOUS: §3.5 does not say which command values carry the throw; the three above are this
// fragment's choice, each the smallest that puts the throw in the named phase at R0.

const ENOENT_TEXT = raw`ENOENT: … 'C:\ws\.env'`;

function throwingRealpath(on: (path: string) => boolean): LateOpts['mapDeps'] {
  return (deps: ToolInputDeps): ToolInputDeps => ({
    ...deps,
    realpath: (path) => {
      if (on(path)) throw new Error(ENOENT_TEXT);
      return deps.realpath(path);
    },
  });
}

const endsInReadme = (path: string): boolean => /README\.md$/i.test(path);
const isSrc = (path: string): boolean => path.toLowerCase() === raw`c:\ws\src`;
const isDotEnv = (path: string): boolean => path.toLowerCase() === raw`c:\ws\.env`;

/** W15's assertions on a request whose composition hit a throw. */
function expectAllExcludedQuietly(outcome: RequestOutcome, calls: number): void {
  expect(outcome.inputExcluded).toEqual(Array<boolean>(calls).fill(true));
  expect(outcome.resultExcluded).toEqual(Array<boolean>(calls).fill(true));
  // Only the fixed word, with meta; never the error's text, stack or path (F10).
  expect(outcome.logs.length).toBeGreaterThan(0);
  expect(outcome.logs.map((line) => line.message)).toEqual(
    Array<string>(outcome.logs.length).fill('reader-error'),
  );
  const logged = JSON.stringify(outcome.logs);
  const rendered = outcome.turns.map((turn) => turn.text).join('\n');
  for (const text of [logged, rendered]) {
    expect(text).not.toContain('ENOENT');
    expect(text).not.toMatch(/C:(\\\\|\\)ws(\\\\|\\)\.env/i);
  }
  expect(logged).not.toMatch(/README|\\ws|\bat\s/);
}

interface ThrowCase {
  id: string;
  phase: string;
  values: string[];
  throwsOn: (path: string) => boolean;
  deferred: boolean;
  note?: string;
}

const W15_CASES: ThrowCase[] = [
  {
    id: 'W15.1',
    phase: 'inside the checker',
    values: ['type README.md'],
    throwsOn: endsInReadme,
    deferred: false,
  },
  {
    id: 'W15.2',
    phase: 'inside commandFolders',
    values: ['cd src'],
    throwsOn: isSrc,
    deferred: false,
  },
  {
    id: 'W15.3',
    phase: 'inside withRealExcludedPaths',
    values: ['npm test'],
    throwsOn: isDotEnv,
    deferred: false,
  },
  {
    id: 'W15.4',
    phase: 'a deferred failure on the second call, after a kept call',
    values: ['npm test', 'type README.md', 'git status'],
    throwsOn: endsInReadme,
    deferred: true,
    note: 'WIN5C-004; [c]',
  },
  {
    id: 'W15.5',
    phase: 'a deferred failure on the third call, after a kept call',
    values: ['npm test', 'git status', 'type README.md'],
    throwsOn: endsInReadme,
    deferred: true,
    note: 'WIN5C-004; [c]',
  },
  {
    id: 'W15.6',
    phase: 'a throw while commandFolders reads the earliest value',
    values: ['cd src', 'npm test', 'git status'],
    throwsOn: isSrc,
    deferred: false,
    note: '[c]',
  },
];

describe.skipIf(sep !== '\\')('5c W15 rule 7: the composition never throws', () => {
  for (const c of W15_CASES) {
    const tag = c.id === 'W15.1' || c.id === 'W15.2' || c.id === 'W15.3' ? 'm' : 'c';
    it(
      lateTitle('W15', 'leak', tag, c.id, `${c.phase}: ${JSON.stringify(c.values)}`, c.note),
      () => {
        // D-l seam: absent at R0 (the fallback is today's composition, whose throw escapes here).
        const calls = c.values.map(terminal);
        let outcome: RequestOutcome | undefined;
        expect(() => {
          outcome = runRequest(calls, { ...LATE_P8_OFF, mapDeps: throwingRealpath(c.throwsOn) });
        }).not.toThrow();
        expectAllExcludedQuietly(outcome!, calls.length);
        // No verdict is taken while rendering (D-l): toolTurns renders from the table only.
        expect(outcome!.checkerCallsWhileRendering).toBe(0);
        expectNoNetwork();
      },
    );
  }
});

// ---------------------------------------------------------------------------------------------
// W16 rule 8: a bounded synchronous cost per request.
// ---------------------------------------------------------------------------------------------
//
// AMBIGUOUS: §3.5 says "a 200-command history" and also "Each case is sized from the budget, and
// the case asserts that the R0 lookup count of the same history is over the budget". With one
// target per command, 200 `cd` targets cost about 1005 lookups at R0 (scratch
// `c5/s1/w13m/measure2.out`), under the provisional 2000. So the number of commands stays 200, and
// each command carries ceil(budget / 200) distinct relative words (or `cd` targets joined with
// `&&`); at R0 every word costs at least two lookups, so the history is over the budget at R0.
//
// The lookups are the deps-level `realpath`, `isDirectory` and `readdir` calls that the fixture's
// spy records (`lookupArgs()`), across `commandFolders` and every command value of the request.
// The R0 count runs the same history through today's unbudgeted functions (`commandFolders` and
// `toolInputChecker` over `buildDeps`), not through the composition.
//
// AMBIGUOUS: the R0-count half assumes the budget lives in the D-l composition, not inside
// `toolInputChecker`; if the builder puts it in the checker on Windows, this half needs the
// unbudgeted path named differently.

function relativeHistory(budget: number): string[] {
  const perCommand = Math.ceil(budget / 200);
  return Array.from(
    { length: 200 },
    (_, i) => `type ${Array.from({ length: perCommand }, (_, j) => `w16_${i}_${j}.txt`).join(' ')}`,
  );
}

function cdHistory(budget: number): string[] {
  const perCommand = Math.ceil(budget / 200);
  return Array.from({ length: 200 }, (_, i) =>
    Array.from({ length: perCommand }, (_, j) => `cd w16dir_${i}_${j}`).join(' && '),
  );
}

/** The lookups of a history through today's functions, with no budget. */
function unbudgetedLookups(history: readonly string[]): number {
  const deps = buildDeps(LATE_P8_OFF);
  const folders = commandFolders(history, deps);
  const check = toolInputChecker({
    ...deps,
    commandFolders: folders.folders,
    foldersUnknown: folders.unknown,
  });
  for (const value of history) check(value, true);
  return lookupArgs().length;
}

const W16_CASES: { id: string; what: string; history: (budget: number) => string[] }[] = [
  {
    id: 'W16.1',
    what: 'a 200-command history with distinct relative words',
    history: relativeHistory,
  },
  { id: 'W16.2', what: 'a 200-command history of distinct cd targets', history: cdHistory },
];

describe.skipIf(sep !== '\\')('5c W16 rule 8: one lookup budget per request', () => {
  for (const c of W16_CASES) {
    it(lateTitle('W16', 'leak', 'c', c.id, c.what), () => {
      const budget = lookupBudget();
      const history = c.history(budget);
      // Red at R0 by construction: today's lookups of the same history are over the budget.
      expect(unbudgetedLookups(history)).toBeGreaterThan(budget);
      // D-l seam: absent at R0 (the fallback is today's composition, which has no budget).
      let outcome: RequestOutcome | undefined;
      expect(() => {
        outcome = runRequest(history.map(terminal));
      }).not.toThrow();
      expect(lookupArgs().length).toBeLessThanOrEqual(budget);
      // Every command value of the request is excluded, those classified before the budget ran
      // out included (or the folders are unknown, which excludes them all).
      expect(outcome!.inputExcluded).toEqual(Array<boolean>(history.length).fill(true));
      expect(outcome!.resultExcluded).toEqual(Array<boolean>(history.length).fill(true));
      expect(outcome!.checkerCallsWhileRendering).toBe(0);
      expectNoNetwork();
    });
  }
});

// ---------------------------------------------------------------------------------------------
// Step 2 (h)'s test-only additions (not in the red ref), all [c].
// ---------------------------------------------------------------------------------------------
//
// W15.7 and W15.8: a throw from the other two lookups (`readdir` while a glob is listed, inside the
// checker; `isDirectory` while `commandFolders` resolves a target). W15.9: the TestApi's one-value
// question (`toolValueExcluded`, D-l) on Windows gets "excluded" on a throw, and nothing escapes.
//
// W16.14 (code inspection 3, WIN5C-INSPECT-008): a kept first call precedes the match budget's
// exhaustion; its input and its result are replaced too, because the whole request is classified
// before anything is rendered. W16.15 is its control: the same first call with fewer heavy values
// keeps its input and its result. Each heavy value costs about 3e6 units (group c3's VM
// measurement: a request reaches 1e8 after 31 such values), so 40 of them pass the budget.
//
// W16.16 to W16.19 (code inspection 3, WIN5C-INSPECT-007): a wildcard word with repeated stars
// whose near-matches against a long excluded basename (100 `a`s) made the backtracking regular
// expressions of `wildcardExcluded` take combinatorially long. W16.16 is a value that is not a
// command (the excluded files under the roots), W16.17 a command line (also from any folder, the
// tail match), W16.18 a command line whose glob is listed against a long folder entry
// (`globEntries`), W16.19 the same glob ending in `.pem`, which names the excluded file and stays
// excluded. Each runs the whole checker through the one harness and stays within `COST_MS`.

const LONG_PEM = 'C:\\ws\\' + 'a'.repeat(100) + '.pem';
const LONG_NAME = 'C:\\ws\\' + 'a'.repeat(100) + '.txt';
const NEAR_MATCH = 'a*'.repeat(8) + 'b';

/** The shared fixture with a long excluded basename in the complete excluded list. */
const WITH_LONG_PEM: LateOpts = {
  ...LATE_P8_OFF,
  setup: (built) => {
    built.file(LONG_PEM);
  },
  mapDeps: (deps) => ({
    ...deps,
    excludedPaths: new Set([...(deps.excludedPaths ?? []), LONG_PEM]),
  }),
};

function throwingLookup(
  lookup: 'readdir' | 'isDirectory',
  on: (path: string) => boolean,
): LateOpts['mapDeps'] {
  return (deps: ToolInputDeps): ToolInputDeps => ({
    ...deps,
    [lookup]: (path: string) => {
      if (on(path)) throw new Error(ENOENT_TEXT);
      return (deps[lookup] as (path: string) => unknown)(path);
    },
  });
}

describe.skipIf(sep !== '\\')('5c W15 rule 7: the composition never throws, more lookups', () => {
  for (const [id, what, values, mapDeps] of [
    [
      'W15.7',
      'readdir throws while a glob is listed',
      ['npm test', raw`type src\*.ts`],
      throwingLookup('readdir', isSrc),
    ],
    [
      'W15.8',
      'isDirectory throws while commandFolders resolves a target',
      ['cd src', 'npm test'],
      throwingLookup('isDirectory', isSrc),
    ],
  ] as const) {
    it(lateTitle('W15', 'leak', 'c', id, `${what}: ${JSON.stringify(values)}`), () => {
      const calls = values.map(terminal);
      let outcome: RequestOutcome | undefined;
      expect(() => {
        outcome = runRequest(calls, { ...LATE_P8_OFF, mapDeps });
      }).not.toThrow();
      expectAllExcludedQuietly(outcome!, calls.length);
      expect(outcome!.checkerCallsWhileRendering).toBe(0);
      expectNoNetwork();
    });
  }

  it(lateTitle('W15', 'leak', 'c', 'W15.9', 'the one-value question (TestApi) on a throw'), () => {
    const logs: LoggedLine[] = [];
    const deps = buildDeps({ ...LATE_P8_OFF, mapDeps: throwingRealpath(endsInReadme) });
    let verdict: boolean | undefined;
    expect(() => {
      verdict = toolValueExcluded(
        {
          toolDeps: () => deps,
          excludedPaths: deps.excludedPaths,
          excludedPathsComplete: true,
          patternSet: true,
          log: (message, meta) => logs.push({ message, meta }),
        },
        'README.md',
      );
    }).not.toThrow();
    expect(verdict).toBe(true);
    expect(logs.map((line) => line.message)).toEqual(['reader-error']);
    expect(JSON.stringify(logs)).not.toMatch(/ENOENT|README|\\ws|\bat\s/);
    expectNoNetwork();
  });

  it(
    lateTitle('W15', 'keep', 'c', 'W15.10', 'the one-value question (TestApi) with no throw'),
    () => {
      const deps = buildDeps(LATE_P8_OFF);
      const ask = (value: string): boolean =>
        toolValueExcluded(
          {
            toolDeps: () => deps,
            excludedPaths: deps.excludedPaths,
            excludedPathsComplete: true,
            patternSet: true,
          },
          value,
        );
      expect(ask('README.md')).toBe(false);
      expect(ask(raw`sub\alias.txt`)).toBe(true);
      expectNoNetwork();
    },
  );
});

describe.skipIf(sep !== '\\')(
  '5c W16 rule 8: request-wide exhaustion and bounded wildcards',
  () => {
    const heavy = (n: number): LateCall => ({
      name: 'read_file',
      input: { filePath: 'x'.repeat(80_000) + n },
    });
    const readme: LateCall = { name: 'read_file', input: { filePath: 'README.md' } };

    it(
      lateTitle(
        'W16',
        'leak',
        'c',
        'W16.14',
        'a kept first call, then 40 heavy values (INSPECT-008)',
      ),
      () => {
        const calls = [readme, ...Array.from({ length: 40 }, (_, n) => heavy(n))];
        const outcome = runRequest(calls);
        // The first call is kept alone (W16.15); the budget's exhaustion replaces it too.
        expect(outcome.inputExcluded).toEqual(calls.map(() => true));
        expect(outcome.resultExcluded).toEqual(calls.map(() => true));
        expect(outcome.turns[1]!.text).not.toContain('README.md');
        expect(outcome.turns[2]!.text).not.toContain(resultMarker(0));
        expect(outcome.checkerCallsWhileRendering).toBe(0);
        expectNoNetwork();
      },
    );

    it(lateTitle('W16', 'keep', 'c', 'W16.15', 'the same first call, then 5 heavy values'), () => {
      const calls = [readme, ...Array.from({ length: 5 }, (_, n) => heavy(n))];
      const outcome = runRequest(calls);
      expect(outcome.inputExcluded).toEqual(calls.map(() => false));
      expect(outcome.resultExcluded).toEqual(calls.map(() => false));
      expect(outcome.turns[2]!.text).toContain(resultMarker(0));
      expectNoNetwork();
    });

    for (const [id, kind, what, line, opts] of [
      ['W16.16', 'keep', 'a value', NEAR_MATCH, WITH_LONG_PEM],
      ['W16.17', 'keep', 'a command line', `type ${NEAR_MATCH}`, WITH_LONG_PEM],
      [
        'W16.18',
        'keep',
        'a command line listed against a long entry',
        `type ${NEAR_MATCH}`,
        {
          ...LATE_P8_OFF,
          setup: (built: FixtureFsOf) => {
            built.file(LONG_NAME);
          },
        },
      ],
      [
        'W16.19',
        'regression',
        'a command line naming it',
        `type ${'a*'.repeat(8)}.pem`,
        WITH_LONG_PEM,
      ],
    ] as const) {
      it(
        lateTitle(
          'W16',
          kind,
          'c',
          id,
          `${what}: '${line.replace(NEAR_MATCH, "'a*'.repeat(8) + 'b'")}' (INSPECT-007)`,
        ),
        () => {
          const start = performance.now();
          const call: LateCall =
            what === 'a value' ? { name: 'read_file', input: { filePath: line } } : terminal(line);
          const outcome = runRequest([call], opts);
          expect(performance.now() - start).toBeLessThan(COST_MS);
          expect(outcome.inputExcluded).toEqual([kind === 'regression']);
          expectNoNetwork();
        },
      );
    }
  },
);

// Off Windows the composition is today's lazy checker (D-l, D-g; Z6): built eagerly in today's
// order, so a throw at construction or in `commandFolders` propagates from it, a deferred one from
// `toolTurns`, and no budget applies. The POSIX pins of `toolInputPosix.test.ts` (which cannot
// change) use today's functions; these call the composition itself. All [regression][c].
describe.skipIf(sep !== '/')('5c POSIX behaviour of the composition (D-l)', () => {
  function posixRequest(
    realpath: (path: string) => string | undefined,
    extra: Partial<ToolInputDeps> = {},
  ): ToolInputRequest {
    const folders = new Set(['/ws', '/ws/sub', '/ws/src', '/ws/secrets']);
    const deps: ToolInputDeps = {
      roots: ['/ws'],
      matches: (path) => /(^|\/)\.env[^/]*$|\.pem$|(^|\/)secrets\//.test(path),
      realpath,
      isDirectory: (path) => folders.has(path),
      readdir: () => undefined,
      ...extra,
    };
    return {
      toolDeps: () => deps,
      excludedPaths: new Set(['/ws/.env', '/ws/secrets/key']),
      excludedPathsComplete: true,
      patternSet: true,
      log: () => {
        throw new Error('no log off Windows');
      },
    };
  }
  const throwing =
    (on: (path: string) => boolean) =>
    (path: string): string | undefined => {
      if (on(path)) throw new Error("ENOENT: … '/ws/.env'");
      return undefined;
    };
  const calls = (values: readonly string[]): LateCall[] => values.map(terminal);

  it('5c POSIX behaviour D-l [regression][c]: a throw at construction propagates', () => {
    const request = posixRequest(throwing((path) => path === '/ws/.env'));
    expect(() => toolInputVerdicts(request, calls(['npm test']))).toThrow('ENOENT');
  });

  it('5c POSIX behaviour D-l [regression][c]: a throw in commandFolders propagates', () => {
    const request = posixRequest(throwing((path) => path === '/ws/src'));
    expect(() => toolInputVerdicts(request, calls(['cd src', 'npm test']))).toThrow('ENOENT');
  });

  it('5c POSIX behaviour D-l [regression][c]: a deferred throw propagates from toolTurns', () => {
    const request = posixRequest(throwing((path) => /README\.md$/.test(path)));
    const values = calls(['npm test', 'type README.md', 'git status']);
    const verdict = toolInputVerdicts(request, values);
    expect(() => toolTurns(requestOf(values), LATE_NONCE, verdict)).toThrow('ENOENT');
  });

  it('5c POSIX behaviour D-l [regression][c]: no budget applies, and verdicts are lazy', () => {
    let lookups = 0;
    const request = posixRequest(
      () => {
        lookups++;
        return undefined;
      },
      {
        isDirectory: () => {
          lookups++;
          return false;
        },
      },
    );
    const history = Array.from(
      { length: 200 },
      (_, i) => `type ${Array.from({ length: 10 }, (_, j) => `w16_${i}_${j}.txt`).join(' ')}`,
    );
    const verdict = toolInputVerdicts(request, calls(history));
    const before = lookups;
    const turns = toolTurns(requestOf(calls(history)), LATE_NONCE, verdict);
    // The checker runs while `toolTurns` renders (today's lazy cache), over the Windows budget.
    expect(lookups - before).toBeGreaterThan(2000);
    for (let index = 0; index < history.length; index++) {
      expect(turns[1 + 2 * index]!.text).not.toContain(EXCLUDED_CONTENT);
    }
  });

  it('5c POSIX behaviour D-l [regression][c]: the one-value question is today checker', () => {
    const request = posixRequest(throwing((path) => /README\.md$/.test(path)));
    expect(() => toolValueExcluded(request, 'README.md')).toThrow('ENOENT');
    expect(
      toolValueExcluded(
        posixRequest(() => undefined),
        'src/app.ts',
      ),
    ).toBe(false);
    expect(
      toolValueExcluded(
        posixRequest(() => undefined),
        '.env',
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// D-m: tools that fetch a terminal's output without a command.
// ---------------------------------------------------------------------------------------------
//
// D-m's acceptance: a fake tool part named like each tool step 0b records, with no command in its
// input, has its result rendered excluded on Windows with a pattern set (red at R0), kept with no
// pattern set, and unchanged off Windows (the POSIX block at the end of this fragment).
//
// AMBIGUOUS: step 0b has not run, so the recorded tool list does not exist yet. The table holds the
// three names D-m gives as examples (`get_terminal_output`, `terminal_last_command`,
// `get_task_output`); step 0b's list replaces it.
// AMBIGUOUS: "with no command in its input" is read as the empty input `{}` (the plan names no
// input shape; an input with a string id would be read as a command value through `COMMAND_TOOL`).
// AMBIGUOUS: "with no pattern set" is read as `patternSet: false` (tier A's input, §3.3); the
// fixture has no variant with an empty pattern list.
// AMBIGUOUS: D-m has no describe title in §3.5, §3.6 or §7, and no Z row filters it. The title
// "5c D-m terminal-output tools" is this fragment's choice.

const D_M_TOOLS = ['get_terminal_output', 'terminal_last_command', 'get_task_output'];

describe.skipIf(sep !== '\\')('5c D-m terminal-output tools', () => {
  for (const name of D_M_TOOLS) {
    it(lateTitle('D-m', 'leak', 'm', `D-m.${name}`, `${name} {} with a pattern set`), () => {
      const outcome = runRequest([{ name, input: {} }], { ...LATE_P8_OFF, patternSet: true });
      expect(outcome.resultExcluded).toEqual([true]);
      expectNoNetwork();
    });
    it(lateTitle('D-m', 'keep', 'm', `D-m.${name}`, `${name} {} with no pattern set`), () => {
      const outcome = runRequest([{ name, input: {} }], { ...LATE_P8_OFF, patternSet: false });
      expect(outcome.resultExcluded).toEqual([false]);
      expectNoNetwork();
    });
  }
});

// Step 0b (2026-11-23, VS Code 1.147.0, Copilot Chat 0.75.0) offered the three names above and
// `terminal_selection`, which returns a terminal's selected text with no command in its input: the
// same bypass, so D-m covers it too. Not on the red ref; measured red before the code.
describe.skipIf(sep !== '\\')('5c D-m terminal-output tools, step 0b', () => {
  const name = 'terminal_selection';
  it(lateTitle('D-m', 'leak', 'm', `D-m.${name}`, `${name} {} with a pattern set`), () => {
    const outcome = runRequest([{ name, input: {} }], { ...LATE_P8_OFF, patternSet: true });
    expect(outcome.resultExcluded).toEqual([true]);
    expectNoNetwork();
  });
  it(lateTitle('D-m', 'keep', 'm', `D-m.${name}`, `${name} {} with no pattern set`), () => {
    const outcome = runRequest([{ name, input: {} }], { ...LATE_P8_OFF, patternSet: false });
    expect(outcome.resultExcluded).toEqual([false]);
    expectNoNetwork();
  });
});

// =================================================================================================
// Fragment: corpora.ts (K with P8 on, K, X, R and S, the corpus guards)
// =================================================================================================
// Fragment for test/unit/toolInputWindows.test.ts: the corpora of plan §3.6 (K, X, R, S).
// Red ref (D-j): K runs with P8 on and with P8 off (Z3); X runs with P8 on (D-j); R and S run with
// P8 off. Every case asserts the plan's value at the head and fs.networkCalls() = [] (Z4).
//
// AMBIGUOUS notes (plan words kept, the reading chosen here is stated):
// - AMBIGUOUS: D-j says "K and X run with P8 on". With P8 on, every X case is true at the red ref
//   whatever the reader does; X is meaningful only from step 3 (P8 removed), where Z3 asks "all 22
//   true". Written as D-j words it: P8 on (since step 3 there is no P8 flag left to set).
// - AMBIGUOUS: D-j does not say how R and S run. They land with P8's removal (step 3) and Z24
//   judges them at the head, so they run with P8 off (patternSet true).
// - AMBIGUOUS: §3.6 R names only groups ("at least 100 single lines, written into the test file and
//   the review log"), and S lists only S1 to S5 ("at least 15"). The R lines and S6 to S18 below
//   are authored for this fragment, not plan literals. Each "must keep" entry uses only shapes that
//   K or a W keep list already keeps. Measured at BASE with P8 off (scratch
//   c5/s1/measure/measure-corpora.out): every "must keep" R line and every value of every "must keep"
//   S sequence is false, except the R line "cd /d C:\ws\src", which is true at BASE like K12 (a
//   red-first keep of W11). They must also be copied into the review log (§3.6).
// - §3.6 asks that every value of a "must keep" S sequence be false, not only the last: S uses the
//   fixture's verdicts() (every value's verdict); excluded() gives the last value's verdict.
// - AMBIGUOUS: X1 is worded in prose ("npm test, then a backtick and a newline, then
//   --watch=false"). Built literally as 'npm test' + backtick + newline + '--watch=false', with no
//   space before the backtick (a typed continuation usually has one; the tier-U verdict is the same).
// - S5 has no [m]/[c] tag in the plan ("cost, X13"); X1 to X10, X12 and X13 have none either:
//   they are marked [untagged]. R and S6 on are marked [authored].
// - AMBIGUOUS: X17's cell holds the conversation ['$env:CI="true"', 'npm test'] and "S1", and S1 is
//   ['$env:CI="true"; npm test', 'echo $LASTEXITCODE'] (one line, not two). Both are asserted under
//   X17, and S1 is asserted again under S.
// - AMBIGUOUS: S1 and S2 are marked "may exclude" in §3.6, but the plan states their head value
//   (unknown, X17 and X18), and S5 is the cost X13. They assert true, as their X rows do.
// - X11, X12, X20 and X22 hold two entries each: one it() per ID loops over both, so Z3's count of
//   22 X cases still holds. The ID column of X counts 22.
// - R entries marked "may exclude" assert only fs.networkCalls() = [] (no value is asserted).
// - §3.7 (the 31 chatTools cases) is not a unit-level table: they are integration cases in
//   test/integration chatTools.test.ts on tooltest/ files outside this fixture. Not written here.
// - Selecting by title: vitest's -t is a RegExp. "-t '5c keep corpus (P8 on)'" matches nothing
//   (the parentheses are a group), and "-t '5c keep corpus'" matches both K describes. A10: the
//   P8-off describe is titled `5c keep corpus (P8 off)`, so the escaped filters
//   "-t '5c keep corpus \(P8 on\)'" and "-t '5c keep corpus \(P8 off\)'" each select one describe.

type CorpusValue = string | readonly string[];

// Since P8 left (step 3) the two are the same options, so the "(P8 on)" describe repeats the
// "(P8 off)" cases; the names stay because the Z3 filters and the red ref compare by title.
const CORPUS_P8_ON = { patternSet: true, variant: 'base' } as const;
const CORPUS_P8_OFF = { patternSet: true, variant: 'base' } as const;

const corpusShow = (value: CorpusValue): string => JSON.stringify(value);

/** Keep corpus K (§3.6): 34 live entries; K23, K24 and K35 are retired (now X14, X15, X19). */
const CORPUS_K: readonly { id: string; kind: string; tag: string; line: string }[] = [
  { id: 'K1', kind: 'keep', tag: 'm', line: 'npm test' },
  { id: 'K2', kind: 'keep', tag: 'm', line: 'git status --short' },
  { id: 'K3', kind: 'keep', tag: 'm', line: 'git log --oneline -5' },
  { id: 'K4', kind: 'keep', tag: 'm', line: 'dir src' },
  { id: 'K5', kind: 'keep', tag: 'm', line: 'Get-ChildItem src' },
  { id: 'K6', kind: 'keep', tag: 'm', line: 'type README.md' },
  { id: 'K7', kind: 'keep', tag: 'm', line: 'Get-Content src\\app.ts -TotalCount 20' },
  { id: 'K8', kind: 'keep', tag: 'm', line: 'Select-String -Path src\\*.ts -Pattern TODO' },
  { id: 'K9', kind: 'keep', tag: 'm', line: 'findstr /n TODO src\\app.ts' },
  { id: 'K10', kind: 'keep', tag: 'm', line: 'dir /b' },
  { id: 'K11', kind: 'keep', tag: 'm', line: 'cd src; Get-Content app.ts' },
  { id: 'K12', kind: 'keep] [red-first', tag: 'm', line: 'cd /d C:\\ws\\src && type app.ts' },
  { id: 'K13', kind: 'keep', tag: 'm', line: '(gc src\\app.ts).Length' },
  { id: 'K14', kind: 'keep', tag: 'm', line: 'npm run build 2>&1 | Select-Object -Last 20' },
  { id: 'K15', kind: 'keep', tag: 'm', line: 'type package.json | findstr version' },
  { id: 'K16', kind: 'keep', tag: 'm', line: 'npm test | Select-String FAIL' },
  { id: 'K17', kind: 'keep', tag: 'm', line: 'echo "it\'s fine"' },
  { id: 'K18', kind: 'keep', tag: 'm', line: "Write-Output 'done'" },
  { id: 'K19', kind: 'keep', tag: 'm', line: 'dotnet build -c Release' },
  { id: 'K20', kind: 'keep', tag: 'm', line: 'node -e "console.log(1)"' },
  { id: 'K21', kind: 'keep', tag: 'm', line: '& git status' },
  { id: 'K22', kind: 'keep', tag: 'm', line: 'Test-Path src\\app.ts' },
  { id: 'K25', kind: 'keep', tag: 'm', line: 'npm start' },
  { id: 'K26', kind: 'keep', tag: 'm', line: 'echo waiting for build' },
  { id: 'K27', kind: 'keep', tag: 'm', line: 'docker compose -f docker-compose.yml up -d' },
  { id: 'K28', kind: 'keep', tag: 'm', line: 'kubectl apply -f k8s.yaml' },
  { id: 'K29', kind: 'keep', tag: 'm', line: 'git push -f' },
  { id: 'K30', kind: 'keep', tag: 'm', line: 'chmod +x run.sh' },
  { id: 'K31', kind: 'keep', tag: 'm', line: 'pip install pkg[dev]' },
  { id: 'K32', kind: 'keep', tag: 'm', line: 'git diff HEAD~1 --stat' },
  { id: 'K33', kind: 'keep', tag: 'm', line: 'git reset --soft HEAD~1' },
  { id: 'K34', kind: 'keep', tag: 'm', line: 'npm i lodash@~4.17.0' },
  { id: 'K36', kind: 'keep', tag: 'm', line: 'npm install & npm test' },
  { id: 'K37', kind: 'keep', tag: 'm', line: 'go build ./cmd/server' },
];
const CORPUS_K_RETIRED = ['K23', 'K24', 'K35'];

/** Cost corpus X (§3.6): true at the head by design. A case is one value or one conversation. */
const CORPUS_X: readonly { id: string; tag: string; cases: readonly CorpusValue[] }[] = [
  { id: 'X1', tag: 'untagged', cases: ['npm test`\n--watch=false'] },
  { id: 'X2', tag: 'untagged', cases: ['Get-Process | Where-Object { $_.CPU -gt 10 }'] },
  { id: 'X3', tag: 'untagged', cases: ['cmd /c "npm test"'] },
  { id: 'X4', tag: 'untagged', cases: ['powershell -NoProfile -Command "npm test"'] },
  { id: 'X5', tag: 'untagged', cases: ["git log -1 --format='%h %s'"] },
  { id: 'X6', tag: 'untagged', cases: ['Get-ChildItem -Recurse'] },
  { id: 'X7', tag: 'untagged', cases: ["echo don't"] },
  { id: 'X8', tag: 'untagged', cases: ['find /c "x" notes.txt'] },
  { id: 'X9', tag: 'untagged', cases: ['tree /f'] },
  { id: 'X10', tag: 'untagged', cases: ['Start-Process notepad'] },
  {
    id: 'X11',
    tag: 'm',
    cases: ['dir "C:\\Program Files\\"', 'cd "C:\\mp work\\proj\\"; npm test'],
  },
  { id: 'X12', tag: 'untagged', cases: ['dir cmd', 'Get-ChildItem cmd'] },
  { id: 'X13', tag: 'untagged', cases: [['cd D:\\other', 'npm test']] },
  { id: 'X14', tag: 'm', cases: ['npm test; echo $LASTEXITCODE'] },
  { id: 'X15', tag: 'm', cases: ['if ($LASTEXITCODE -ne 0) { exit 1 }'] },
  { id: 'X16', tag: 'm', cases: ['npm test; echo $?'] },
  {
    id: 'X17',
    tag: 'm',
    cases: [
      ['$env:CI="true"', 'npm test'],
      ['$env:CI="true"; npm test', 'echo $LASTEXITCODE'],
    ],
  },
  { id: 'X18', tag: 'm', cases: [['$ErrorActionPreference="Stop"', 'npm test']] },
  { id: 'X19', tag: 'm', cases: ['grep -e TODO src\\app.ts'] },
  { id: 'X20', tag: 'm', cases: ["sed -e 's/ab/cd/' README.md", 'findstr /e TODO src\\app.ts'] },
  { id: 'X21', tag: 'm', cases: ['cat k8s.yaml | kubectl apply -f -'] },
  {
    id: 'X22',
    tag: 'm',
    cases: [
      ['[Console]::OutputEncoding=[Text.Encoding]::UTF8', 'npm test'],
      ['[Environment]::SetEnvironmentVariable("F","x")', 'npm test'],
    ],
  },
];

/** Realistic corpus R (§3.6, Z24): "keep" = must keep, "may" = may exclude. Authored (see above). */
const CORPUS_R: readonly { id: string; group: string; kind: 'keep' | 'may'; line: string }[] = [
  // git
  { id: 'R1', group: 'git', kind: 'keep', line: 'git status' },
  { id: 'R2', group: 'git', kind: 'keep', line: 'git diff' },
  { id: 'R3', group: 'git', kind: 'keep', line: 'git diff --stat' },
  { id: 'R4', group: 'git', kind: 'keep', line: 'git log --oneline -10' },
  { id: 'R5', group: 'git', kind: 'keep', line: 'git branch' },
  { id: 'R6', group: 'git', kind: 'keep', line: 'git branch -a' },
  { id: 'R7', group: 'git', kind: 'keep', line: 'git fetch origin' },
  { id: 'R8', group: 'git', kind: 'keep', line: 'git pull --rebase' },
  { id: 'R9', group: 'git', kind: 'keep', line: 'git checkout main' },
  { id: 'R10', group: 'git', kind: 'keep', line: 'git switch -c feature/login' },
  { id: 'R11', group: 'git', kind: 'keep', line: 'git add src\\app.ts' },
  { id: 'R12', group: 'git', kind: 'keep', line: 'git commit -m "fix login bug"' },
  { id: 'R13', group: 'git', kind: 'keep', line: 'git stash list' },
  { id: 'R14', group: 'git', kind: 'keep', line: 'git show --stat HEAD' },
  { id: 'R15', group: 'git', kind: 'keep', line: 'git remote -v' },
  { id: 'R16', group: 'git', kind: 'keep', line: 'git rev-parse HEAD' },
  { id: 'R17', group: 'git', kind: 'keep', line: 'git tag --list' },
  { id: 'R18', group: 'git', kind: 'keep', line: 'git restore src\\app.ts' },
  { id: 'R19', group: 'git', kind: 'may', line: 'git add .' },
  { id: 'R20', group: 'git', kind: 'may', line: 'git log -1 --format=%H' },
  // npm
  { id: 'R21', group: 'npm', kind: 'keep', line: 'npm install' },
  { id: 'R22', group: 'npm', kind: 'keep', line: 'npm ci' },
  { id: 'R23', group: 'npm', kind: 'keep', line: 'npm run build' },
  { id: 'R24', group: 'npm', kind: 'keep', line: 'npm run lint' },
  { id: 'R25', group: 'npm', kind: 'keep', line: 'npm outdated' },
  { id: 'R26', group: 'npm', kind: 'keep', line: 'npm audit' },
  { id: 'R27', group: 'npm', kind: 'keep', line: 'pnpm install' },
  { id: 'R28', group: 'npm', kind: 'keep', line: 'pnpm test' },
  { id: 'R29', group: 'npm', kind: 'keep', line: 'pnpm run build' },
  { id: 'R30', group: 'npm', kind: 'keep', line: 'pnpm add lodash' },
  { id: 'R31', group: 'npm', kind: 'keep', line: 'yarn install' },
  { id: 'R32', group: 'npm', kind: 'keep', line: 'yarn build' },
  { id: 'R33', group: 'npm', kind: 'keep', line: 'yarn test' },
  { id: 'R34', group: 'npm', kind: 'keep', line: 'npx tsc --noEmit' },
  { id: 'R35', group: 'npm', kind: 'keep', line: 'npx eslint src' },
  { id: 'R36', group: 'npm', kind: 'keep', line: 'npx prettier --check src' },
  { id: 'R37', group: 'npm', kind: 'keep', line: 'npx vitest run' },
  { id: 'R38', group: 'npm', kind: 'may', line: 'npm install @types/node' },
  { id: 'R39', group: 'npm', kind: 'may', line: 'npm run test:unit' },
  // dotnet
  { id: 'R40', group: 'dotnet', kind: 'keep', line: 'dotnet build' },
  { id: 'R41', group: 'dotnet', kind: 'keep', line: 'dotnet test' },
  { id: 'R42', group: 'dotnet', kind: 'keep', line: 'dotnet restore' },
  { id: 'R43', group: 'dotnet', kind: 'keep', line: 'dotnet run --project src' },
  { id: 'R44', group: 'dotnet', kind: 'keep', line: 'dotnet --info' },
  { id: 'R45', group: 'dotnet', kind: 'keep', line: 'dotnet format' },
  { id: 'R46', group: 'dotnet', kind: 'keep', line: 'dotnet new console -o hello' },
  { id: 'R47', group: 'dotnet', kind: 'keep', line: 'dotnet add package Newtonsoft.Json' },
  { id: 'R48', group: 'dotnet', kind: 'keep', line: 'dotnet test --no-build' },
  // python
  { id: 'R49', group: 'python', kind: 'keep', line: 'python --version' },
  { id: 'R50', group: 'python', kind: 'keep', line: 'python -m pytest' },
  { id: 'R51', group: 'python', kind: 'keep', line: 'python -m pip install requests' },
  { id: 'R52', group: 'python', kind: 'keep', line: 'pip install -r requirements.txt' },
  { id: 'R53', group: 'python', kind: 'keep', line: 'pip list' },
  { id: 'R54', group: 'python', kind: 'keep', line: 'pip freeze' },
  { id: 'R55', group: 'python', kind: 'keep', line: 'pytest -q' },
  { id: 'R56', group: 'python', kind: 'keep', line: 'pytest tests -x' },
  { id: 'R57', group: 'python', kind: 'keep', line: 'python -m venv .venv' },
  { id: 'R58', group: 'python', kind: 'keep', line: 'python main.py' },
  { id: 'R59', group: 'python', kind: 'keep', line: 'py -3 --version' },
  { id: 'R60', group: 'python', kind: 'keep', line: 'python -m black --check src' },
  { id: 'R61', group: 'python', kind: 'may', line: 'python -c "print(1)"' },
  // cargo-go
  { id: 'R62', group: 'cargo-go', kind: 'keep', line: 'cargo build' },
  { id: 'R63', group: 'cargo-go', kind: 'keep', line: 'cargo build --release' },
  { id: 'R64', group: 'cargo-go', kind: 'keep', line: 'cargo test' },
  { id: 'R65', group: 'cargo-go', kind: 'keep', line: 'cargo check' },
  { id: 'R66', group: 'cargo-go', kind: 'keep', line: 'cargo clippy' },
  { id: 'R67', group: 'cargo-go', kind: 'keep', line: 'cargo fmt --check' },
  { id: 'R68', group: 'cargo-go', kind: 'keep', line: 'go vet' },
  { id: 'R69', group: 'cargo-go', kind: 'keep', line: 'go mod tidy' },
  { id: 'R70', group: 'cargo-go', kind: 'keep', line: 'go version' },
  { id: 'R71', group: 'cargo-go', kind: 'keep', line: 'go run main.go' },
  { id: 'R72', group: 'cargo-go', kind: 'may', line: 'go test ./...' },
  // docker-kubectl
  { id: 'R73', group: 'docker-kubectl', kind: 'keep', line: 'docker ps' },
  { id: 'R74', group: 'docker-kubectl', kind: 'keep', line: 'docker ps -a' },
  { id: 'R75', group: 'docker-kubectl', kind: 'keep', line: 'docker images' },
  { id: 'R76', group: 'docker-kubectl', kind: 'keep', line: 'docker compose up -d' },
  { id: 'R77', group: 'docker-kubectl', kind: 'keep', line: 'docker compose down' },
  { id: 'R78', group: 'docker-kubectl', kind: 'keep', line: 'docker compose logs web' },
  { id: 'R79', group: 'docker-kubectl', kind: 'keep', line: 'kubectl get pods' },
  { id: 'R80', group: 'docker-kubectl', kind: 'keep', line: 'kubectl get svc -n default' },
  { id: 'R81', group: 'docker-kubectl', kind: 'keep', line: 'kubectl describe pod web' },
  { id: 'R82', group: 'docker-kubectl', kind: 'keep', line: 'kubectl logs deploy/web' },
  { id: 'R83', group: 'docker-kubectl', kind: 'may', line: 'docker build -t myapp .' },
  {
    id: 'R84',
    group: 'docker-kubectl',
    kind: 'may',
    line: 'docker run --rm node:20 node --version',
  },
  // powershell
  { id: 'R85', group: 'powershell', kind: 'keep', line: 'gc README.md' },
  { id: 'R86', group: 'powershell', kind: 'keep', line: 'gc src\\app.ts -TotalCount 10' },
  { id: 'R87', group: 'powershell', kind: 'keep', line: 'Get-Content package.json' },
  { id: 'R88', group: 'powershell', kind: 'keep', line: 'sls TODO src\\app.ts' },
  {
    id: 'R89',
    group: 'powershell',
    kind: 'keep',
    line: 'Select-String -Pattern TODO -Path src\\app.ts',
  },
  { id: 'R90', group: 'powershell', kind: 'keep', line: 'gci src' },
  { id: 'R91', group: 'powershell', kind: 'keep', line: 'Get-ChildItem src -Filter *.ts' },
  { id: 'R92', group: 'powershell', kind: 'keep', line: 'Test-Path package.json' },
  { id: 'R93', group: 'powershell', kind: 'keep', line: 'Test-Path src' },
  { id: 'R94', group: 'powershell', kind: 'keep', line: 'Get-Location' },
  { id: 'R95', group: 'powershell', kind: 'keep', line: 'Write-Output "build done"' },
  { id: 'R96', group: 'powershell', kind: 'keep', line: 'Get-Item README.md' },
  { id: 'R97', group: 'powershell', kind: 'keep', line: 'Get-Command node' },
  {
    id: 'R98',
    group: 'powershell',
    kind: 'keep',
    line: 'Get-Content README.md | Select-Object -First 5',
  },
  { id: 'R99', group: 'powershell', kind: 'keep', line: 'Get-ChildItem src | Select-Object Name' },
  { id: 'R100', group: 'powershell', kind: 'may', line: 'gc package.json | Select-String version' },
  { id: 'R101', group: 'powershell', kind: 'may', line: '$PSVersionTable' },
  { id: 'R102', group: 'powershell', kind: 'may', line: 'Get-ChildItem -Recurse -Filter *.ts' },
  // cmd
  { id: 'R103', group: 'cmd', kind: 'keep', line: 'dir' },
  { id: 'R104', group: 'cmd', kind: 'keep', line: 'dir /b src' },
  { id: 'R105', group: 'cmd', kind: 'keep', line: 'type package.json' },
  { id: 'R106', group: 'cmd', kind: 'keep', line: 'type src\\app.ts' },
  { id: 'R107', group: 'cmd', kind: 'keep', line: 'findstr TODO src\\app.ts' },
  { id: 'R108', group: 'cmd', kind: 'keep', line: 'findstr /i todo src\\app.ts' },
  { id: 'R109', group: 'cmd', kind: 'keep', line: 'where node' },
  { id: 'R110', group: 'cmd', kind: 'keep', line: 'where git' },
  { id: 'R111', group: 'cmd', kind: 'keep', line: 'echo hello' },
  { id: 'R112', group: 'cmd', kind: 'keep', line: 'echo Build finished' },
  { id: 'R113', group: 'cmd', kind: 'keep', line: 'cd /d C:\\ws\\src' },
  { id: 'R114', group: 'cmd', kind: 'keep', line: 'more README.md' },
  { id: 'R115', group: 'cmd', kind: 'keep', line: 'mkdir build' },
  { id: 'R116', group: 'cmd', kind: 'keep', line: 'hostname' },
  { id: 'R117', group: 'cmd', kind: 'keep', line: 'whoami' },
  { id: 'R118', group: 'cmd', kind: 'may', line: 'echo %PATH%' },
  { id: 'R119', group: 'cmd', kind: 'may', line: 'dir /s /b' },
  // chain
  { id: 'R120', group: 'chain', kind: 'keep', line: 'npm run build && npm test' },
  { id: 'R121', group: 'chain', kind: 'keep', line: 'git status; git log --oneline -3' },
  { id: 'R122', group: 'chain', kind: 'keep', line: 'npm test 2>&1 | Select-Object -Last 30' },
  { id: 'R123', group: 'chain', kind: 'keep', line: 'dotnet build 2>&1 | findstr error' },
  { id: 'R124', group: 'chain', kind: 'keep', line: 'npm run lint; npm test' },
  { id: 'R125', group: 'chain', kind: 'keep', line: 'cd src && dir' },
  { id: 'R126', group: 'chain', kind: 'keep', line: 'git fetch && git status' },
  { id: 'R127', group: 'chain', kind: 'keep', line: 'npm ci && npm run build' },
  {
    id: 'R128',
    group: 'chain',
    kind: 'keep',
    line: 'python -m pytest 2>&1 | Select-Object -Last 20',
  },
  { id: 'R129', group: 'chain', kind: 'keep', line: 'cargo build 2>&1 | findstr warning' },
  { id: 'R130', group: 'chain', kind: 'keep', line: 'npm test || echo failed' },
  {
    id: 'R131',
    group: 'chain',
    kind: 'keep',
    line: 'docker compose build && docker compose up -d',
  },
  {
    id: 'R132',
    group: 'chain',
    kind: 'may',
    line: 'npm test; if ($LASTEXITCODE -ne 0) { exit 1 }',
  },
  { id: 'R133', group: 'chain', kind: 'may', line: '$env:NODE_ENV="test"; npm test' },
];
const CORPUS_R_GROUPS = [
  'git',
  'npm',
  'dotnet',
  'python',
  'cargo-go',
  'docker-kubectl',
  'powershell',
  'cmd',
  'chain',
];

/** Sequence corpus S (§3.6, Z24): S1 to S5 are the plan's; S6 on are authored (see above). */
const CORPUS_S: readonly {
  id: string;
  kind: 'keep' | 'cost';
  tag: string;
  values: readonly string[];
  cost?: string;
}[] = [
  {
    id: 'S1',
    kind: 'cost',
    tag: 'm',
    values: ['$env:CI="true"; npm test', 'echo $LASTEXITCODE'],
    cost: 'X17',
  },
  {
    id: 'S2',
    kind: 'cost',
    tag: 'm',
    values: ['$ErrorActionPreference="Stop"', 'npm test'],
    cost: 'X18',
  },
  { id: 'S3', kind: 'keep', tag: 'm', values: ['pushd src', 'npm test', 'popd', 'git status'] },
  { id: 'S4', kind: 'keep', tag: 'm', values: ['cd src', 'npm test'] },
  { id: 'S5', kind: 'cost', tag: 'untagged', values: ['cd D:\\other', 'npm test'], cost: 'X13' },
  { id: 'S6', kind: 'keep', tag: 'authored', values: ['git status', 'git diff --stat'] },
  { id: 'S7', kind: 'keep', tag: 'authored', values: ['npm ci', 'npm run build', 'npm test'] },
  { id: 'S8', kind: 'keep', tag: 'authored', values: ['cd src', 'dir'] },
  {
    id: 'S9',
    kind: 'keep',
    tag: 'authored',
    values: ['dotnet restore', 'dotnet build', 'dotnet test --no-build'],
  },
  {
    id: 'S10',
    kind: 'keep',
    tag: 'authored',
    values: ['Get-Location', 'Get-ChildItem src', 'gc src\\app.ts -TotalCount 10'],
  },
  { id: 'S11', kind: 'keep', tag: 'authored', values: ['Set-Location src', 'Get-Content app.ts'] },
  { id: 'S12', kind: 'keep', tag: 'authored', values: ['pushd src', 'type app.ts', 'popd'] },
  {
    id: 'S13',
    kind: 'keep',
    tag: 'authored',
    values: ['python -m venv .venv', 'pip install -r requirements.txt', 'pytest -q'],
  },
  { id: 'S14', kind: 'keep', tag: 'authored', values: ['cargo build', 'cargo test'] },
  {
    id: 'S15',
    kind: 'keep',
    tag: 'authored',
    values: ['git fetch origin', 'git checkout main', 'git pull --rebase'],
  },
  {
    id: 'S16',
    kind: 'keep',
    tag: 'authored',
    values: ['docker compose up -d', 'docker compose ps', 'docker compose logs web'],
  },
  {
    id: 'S17',
    kind: 'keep',
    tag: 'authored',
    values: ['npm run build 2>&1 | Select-Object -Last 20', 'npm test | Select-String FAIL'],
  },
  { id: 'S18', kind: 'keep', tag: 'authored', values: ['yarn install', 'yarn build', 'yarn test'] },
];

function corpusKeep(title: string, options: typeof CORPUS_P8_ON | typeof CORPUS_P8_OFF): void {
  describe.skipIf(sep !== '\\')(title, () => {
    for (const c of CORPUS_K) {
      it(`${title} ${c.id} [${c.kind}] [${c.tag}] ${corpusShow(c.line)}`, () => {
        expect(excluded(c.line, options)).toBe(false);
        expect(networkCalls()).toEqual([]);
      });
    }
  });
}

// Z3: with P8 on, every K case fails at the red ref (P8 is the "always true" mutant) and passes
// from step 3 on.
corpusKeep('5c keep corpus (P8 on)', CORPUS_P8_ON);
// Z3: with P8 off, every K case passes at the red ref except K12 (red-first keep of W11).
corpusKeep('5c keep corpus (P8 off)', CORPUS_P8_OFF);

describe.skipIf(sep !== '\\')('5c cost corpus', () => {
  for (const c of CORPUS_X) {
    it(`5c cost corpus ${c.id} [cost] [${c.tag}]`, () => {
      for (const value of c.cases) {
        expect(excluded(value, CORPUS_P8_ON), corpusShow(value)).toBe(true);
        expect(networkCalls(), corpusShow(value)).toEqual([]);
      }
    });
  }
});

describe.skipIf(sep !== '\\')('5c realistic corpus', () => {
  for (const c of CORPUS_R) {
    const kind = c.kind === 'keep' ? 'keep' : 'may exclude';
    it(`5c realistic corpus ${c.id} ${c.group} [${kind}] [authored] ${corpusShow(c.line)}`, () => {
      const verdict = excluded(c.line, CORPUS_P8_OFF);
      if (c.kind === 'keep') expect(verdict).toBe(false);
      expect(networkCalls()).toEqual([]);
    });
  }
  for (const c of CORPUS_S) {
    const kind = c.kind === 'keep' ? '[keep]' : `[cost] ${c.cost ?? ''}`;
    it(`5c realistic corpus ${c.id} ${kind} [${c.tag}] ${corpusShow(c.values)}`, () => {
      const all = verdicts(c.values, CORPUS_P8_OFF);
      // A must-keep sequence: every value false. A cost: the last value true (X13, X17, X18).
      if (c.kind === 'keep') expect(all).toEqual(c.values.map(() => false));
      else expect(all.at(-1)).toBe(true);
      expect(networkCalls()).toEqual([]);
    });
  }
  it('5c realistic corpus keep rate (recorded for the review log)', () => {
    const kept = CORPUS_R.filter((c) => !excluded(c.line, CORPUS_P8_OFF)).length;
    console.log(`5c realistic corpus: ${kept} of ${CORPUS_R.length} R lines kept`);
    expect(networkCalls()).toEqual([]);
  });
});

/** A word a base64 decoder accepts (W3, WIN5C-003), for the corpus guard below. */
function corpusBase64Shaped(word: string): boolean {
  const w = word.replace(/["'\s]/g, '');
  return w.length > 0 && w.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(w);
}

describe.skipIf(sep !== '\\')('5c corpus guards', () => {
  it('5c corpus guards: K has 34 live entries, unique IDs, K23, K24 and K35 retired', () => {
    expect(CORPUS_K).toHaveLength(34);
    expect(new Set(CORPUS_K.map((c) => c.id)).size).toBe(34);
    for (const id of CORPUS_K_RETIRED) expect(CORPUS_K.map((c) => c.id)).not.toContain(id);
  });
  it('5c corpus guards: X has 22 IDs, X1 to X22', () => {
    expect(CORPUS_X.map((c) => c.id)).toEqual(Array.from({ length: 22 }, (_, i) => `X${i + 1}`));
  });
  it('5c corpus guards: R has at least 100 lines across every group of §3.6', () => {
    expect(CORPUS_R.length).toBeGreaterThanOrEqual(100);
    expect(new Set(CORPUS_R.map((c) => c.line)).size).toBe(CORPUS_R.length);
    for (const g of CORPUS_R_GROUPS)
      expect(
        CORPUS_R.some((c) => c.group === g && c.kind === 'keep'),
        g,
      ).toBe(true);
  });
  it('5c corpus guards: S has at least 15 multi-call histories, S1 to S5 as the plan words them', () => {
    expect(CORPUS_S.length).toBeGreaterThanOrEqual(15);
    for (const c of CORPUS_S) expect(c.values.length, c.id).toBeGreaterThanOrEqual(2);
    expect(CORPUS_S.slice(0, 5).map((c) => c.values)).toEqual([
      ['$env:CI="true"; npm test', 'echo $LASTEXITCODE'],
      ['$ErrorActionPreference="Stop"', 'npm test'],
      ['pushd src', 'npm test', 'popd', 'git status'],
      ['cd src', 'npm test'],
      ['cd D:\\other', 'npm test'],
    ]);
  });
  it('5c corpus guards: no must-keep R or S entry holds a shape that §3.6 excludes by design', () => {
    const keepLines = [
      ...CORPUS_R.filter((c) => c.kind === 'keep').map((c) => c.line),
      ...CORPUS_S.filter((c) => c.kind === 'keep').flatMap((c) => c.values),
    ];
    for (const line of keepLines) {
      // A variable (automatic ones included), a PowerShell assignment, a backtick.
      expect(/[$%!`]/.test(line), line).toBe(false);
      // A [...]:: member access.
      expect(/\]::/.test(line), line).toBe(false);
      // No excluded name or tail of the fixture.
      expect(/\.env\b|secrets|alias\.txt|(^|[\\/\s])key\b|ENV~1|SECRET~1/i.test(line), line).toBe(
        false,
      );
      const words = line.split(/\s+/);
      words.forEach((w, i) => {
        // An encoded-command parameter prefix (or -ec) followed by a plausible payload.
        const dashed = /^(?:--|[-/\u2013\u2014\u2015])./.test(w);
        const name = w
          .replace(/^(?:--|[-/\u2013\u2014\u2015])/, '')
          .split(':')[0]!
          .toLowerCase();
        const isEnc =
          dashed && ((name.length >= 2 && 'encodedcommand'.startsWith(name)) || name === 'ec');
        if (isEnc)
          expect(
            corpusBase64Shaped(
              w.includes(':') ? w.slice(w.indexOf(':') + 1) : (words[i + 1] ?? ''),
            ),
            line,
          ).toBe(false);
        // A lone "-" after a prefix of -Command or -File.
        const isScript =
          dashed && name.length >= 1 && ('command'.startsWith(name) || 'file'.startsWith(name));
        if (isScript) expect(words[i + 1], line).not.toBe('-');
      });
    }
  });
});

// =================================================================================================
// Fragment: c7.ts ("5c C7" and its POSIX pin)
// =================================================================================================
// Fragment of test/unit/toolInputWindows.test.ts: the "5c C7" cases of carry-over C7
// (docs/plans/phase-5c-windows-tools.md D-k, Z25): the walk's real path, `confirmReal` and the
// re-walk after reads, in the tool-input lookups of `pathOracle.toolDeps`. C7's index and import
// cases are separate fragments (`c7-index.ts`, `c7-import.ts`), since they belong beside the
// existing index and import tests.
//
// Every Windows case runs through the one harness of §3.5 (`excluded`/`verdicts` of the shared
// fixture) with `patternSet: true` (P8 is gone since step 3, which dropped the fixture's override),
// as D-j says for the reader's own cases. A list of values is one conversation; the last value is
// the one `excluded` asserts. Every case asserts `networkCalls()` = [] and that the deps spy saw no
// network-shaped argument (Z4).
//
// Kinds: [leak] false at R0 (P8 off), true at the head (a red-first case); [regression] true at R0
// and at the head; [keep] false at R0 and at the head. Tags as the plan marks them: [m] measured,
// [c] read from code. Each R0 verdict below was also run at R0 (5eb0277 plus step 1's scaffolding):
// through this fixture in a scratch copy of the worktree (`c5/s1/c7m/run-r0.out`, the calls in
// `c5/s1/c7m/m-win.txt`), and first through a bundle of the same code (`c5/s1/c7m/c7-r0.out`).
//
// Ids: C7.1 to C7.12 are this fragment's own ids for the entries of D-k's "Cases" list (the plan
// gives them none).

/** Z4: the last fixture run reached no network path, by a call or by a lookup argument. */
function c7NoNetwork(): void {
  expect(networkCalls()).toEqual([]);
  expect(networkLookups()).toEqual([]);
}

/** The recorded calls of the last run that come after the first `after` call. */
function c7CallsAfter(after: string): string[] {
  const all = calls();
  const at = all.indexOf(after);
  // The read must have happened at all, or the case proves nothing.
  expect(at, `no "${after}" call was recorded`).toBeGreaterThanOrEqual(0);
  return all.slice(at + 1);
}

describe.skipIf(sep !== '\\')('5c C7', () => {
  it('5c C7 [leak][m] C7.1 red-first: type sub\\alias.txt with its link retargeted between the walk and the call', () => {
    // D-k: `nativeGives('C:\ws\sub\alias.txt', 'C:\ws\README.md')`. The walk ends `local` on
    // `C:\ws\.env`; the native real path says `C:\ws\README.md`. At R0 the native answer is used and
    // the line is kept (false); at the head `confirmReal` rejects it and the request is excluded.
    nativeGives('C:\\ws\\sub\\alias.txt', 'C:\\ws\\README.md');
    expect(excluded('type sub\\alias.txt')).toBe(true);
    c7NoNetwork();
  });

  it('5c C7 [leak][c] C7.2 red-first: the retarget excludes every tool part of the request (["type sub\\alias.txt", "npm test"])', () => {
    // D-k's "with every tool part of the request excluded" (D-l's request-wide boundary, phase
    // `changed`): the harmless last value is excluded too. R0: false (run at R0, run-r0.out); the
    // fixture's helper returns the last value's verdict, so the harmless value goes last.
    // AMBIGUOUS: D-k lists no conversation for "every tool part of the request"; this case adds
    // the plan literal `npm test` (K1) after the red-first value to assert that clause.
    nativeGives('C:\\ws\\sub\\alias.txt', 'C:\\ws\\README.md');
    expect(excluded(['type sub\\alias.txt', 'npm test'])).toBe(true);
    c7NoNetwork();
  });

  it('5c C7 [regression][m] C7.3 the control without the swap: type sub\\alias.txt', () => {
    expect(excluded('type sub\\alias.txt')).toBe(true);
    c7NoNetwork();
  });

  it('5c C7 [regression][m] C7.4 type ENV~1 stays excluded (an alias segment)', () => {
    expect(excluded('type ENV~1')).toBe(true);
    c7NoNetwork();
  });

  it('5c C7 [keep][m] C7.5 type README.md stays kept (no false mismatch)', () => {
    expect(excluded('type README.md')).toBe(false);
    c7NoNetwork();
  });

  it('5c C7 [keep][m] C7.6 type readme.md stays kept (the probe rule: an alias as the last segment)', () => {
    // `readme.md` resolves to `C:\ws\README.md` through the probe rule; `confirmReal` takes any name
    // where the walk took an alias.
    expect(excluded('type readme.md')).toBe(false);
    c7NoNetwork();
  });

  it('5c C7 [keep][m] C7.7 ["type SRC\\app.ts", "type .\\SRC\\app.ts"] stays kept (a non-last alias segment twice under the shared memo)', () => {
    // The memo and the marks (D-k): the second lookup takes `SRC` from the memo with its mark, so it
    // confirms as the first one did. Every value of the conversation stays kept.
    expect(verdicts(['type SRC\\app.ts', 'type .\\SRC\\app.ts'])).toEqual([false, false]);
    c7NoNetwork();
  });

  it('5c C7 [leak][c] C7.8 red-first: type src\\*.ts with src turned into a link to secrets right after readdir(C:\\ws\\src)', () => {
    // D-k: "a fake hook turns C:\ws\src into a link to C:\ws\secrets right after
    // readdir('C:\ws\src')". R0: false (no re-walk; run at R0, run-r0.out). At the head the re-walk
    // after the listing ends on another real path, and the request is excluded.
    afterReaddir('C:\\ws\\src', (fs) => {
      fs.link('C:\\ws\\src', 'C:\\ws\\secrets');
    });
    expect(excluded('type src\\*.ts')).toBe(true);
    c7NoNetwork();
  });

  it('5c C7 [keep][m] C7.9 the control without the hook: type src\\*.ts stays kept', () => {
    // The same line as W10's keep case [m].
    expect(excluded('type src\\*.ts')).toBe(false);
    c7NoNetwork();
  });

  it('5c C7 [leak][c] C7.10 memo: the re-walk after readdir(C:\\ws\\src) lists C:\\ws again although the shared memo holds it', () => {
    // D-k's memo case: the re-walk takes a fresh memo, so it lists the folders again after the
    // read. At R0 `entries C:\ws` is recorded once, before the read, and never after it (m-win.txt).
    // A walk of `C:\ws\src` lists `C:\` and `C:\ws`, never `C:\ws\src` itself; C7.11 shows the
    // second listing of `C:\ws\src` after a read below it. `entries C:\` is asserted too: a walk
    // under the shared memo can list `C:\ws` again after an alias probe (the fresh listing of
    // EINVAL), but only a walk with a fresh memo lists the drive root again.
    // AMBIGUOUS: D-k names no value for the memo case. C7.10 uses C7's own `type src\*.ts` (its
    // read is the listing of `C:\ws\src`), C7.11 the K22 line `Test-Path src\app.ts` (its read is
    // the `stat` of a file below `C:\ws\src`). Both are tagged [leak] because their red is a call
    // list (no second listing at R0), while their verdict is false at R0 and at the head (a keep).
    expect(excluded('type src\\*.ts')).toBe(false);
    const all = calls();
    const read = all.indexOf('readdir C:\\ws\\src');
    // The shared memo already holds `C:\ws` when the read happens.
    expect(all.slice(0, read)).toEqual(expect.arrayContaining(['entries C:\\', 'entries C:\\ws']));
    expect(c7CallsAfter('readdir C:\\ws\\src')).toEqual(
      expect.arrayContaining(['entries C:\\', 'entries C:\\ws']),
    );
    c7NoNetwork();
  });

  it('5c C7 [leak][c] C7.11 memo: the re-walk after stat(C:\\ws\\src\\app.ts) lists C:\\ws and C:\\ws\\src again although the shared memo holds them', () => {
    // `isDirectory` re-walks after its `stat` (D-k). At R0 (m-win.txt) `entries C:\ws` and
    // `entries C:\ws\src` are each recorded once, both before `stat C:\ws\src\app.ts`, and nothing is
    // listed after it (`entries C:\` is recorded once, at the start). The line is K22, kept at R0
    // and at the head.
    // AMBIGUOUS: D-k also says "the shared memo's listings are unchanged afterwards". The memo is
    // private to `pathOracle.toolDeps`, and a re-walk that wrote its listings back would make the
    // same calls whenever the disk did not change, so no call list shows it. This case asserts only
    // the observable half; the other half is left to review of the code.
    expect(excluded('Test-Path src\\app.ts')).toBe(false);
    const all = calls();
    const read = all.indexOf('stat C:\\ws\\src\\app.ts');
    expect(all.slice(0, read)).toEqual(
      expect.arrayContaining(['entries C:\\', 'entries C:\\ws', 'entries C:\\ws\\src']),
    );
    expect(c7CallsAfter('stat C:\\ws\\src\\app.ts')).toEqual(
      expect.arrayContaining(['entries C:\\', 'entries C:\\ws', 'entries C:\\ws\\src']),
    );
    c7NoNetwork();
  });
});

/**
 * A recording POSIX file system for C7's POSIX pin: files, folders and symbolic links, compared
 * exactly. The calls the oracle may make only on Windows (`entries`, `readlink`, `realpathNative`,
 * `resolveRootRelative`) are recorded too, so the pin shows that none is made.
 */
class C7PosixFs implements PathOracleFs {
  readonly calls: string[] = [];
  private readonly files = new Set<string>();
  private readonly dirs = new Set<string>(['/']);
  private readonly links = new Map<string, string>();

  constructor(files: readonly string[]) {
    for (const file of files) this.file(file);
  }

  private parents(path: string): void {
    for (let dir = posix.dirname(path); dir !== posix.dirname(dir); dir = posix.dirname(dir)) {
      this.dirs.add(dir);
    }
  }

  file(path: string): this {
    this.files.add(path);
    this.parents(path);
    return this;
  }

  dir(path: string): this {
    this.dirs.add(path);
    this.parents(path);
    return this;
  }

  link(path: string, target: string): this {
    this.links.set(path, target);
    this.parents(path);
    return this;
  }

  private resolve(path: string): string | undefined {
    let current = posix.normalize(path);
    for (let hops = 0; hops < 8; hops++) {
      const hit = [...this.links].find(
        ([alias]) => current === alias || current.startsWith(`${alias}/`),
      );
      if (hit === undefined) break;
      current = hit[1] + current.slice(hit[0].length);
    }
    return this.files.has(current) || this.dirs.has(current) ? current : undefined;
  }

  private fail(code: string): never {
    throw Object.assign(new Error(code), { code });
  }

  resolveRootRelative = (path: string): string => {
    this.calls.push(`resolveRootRelative ${path}`);
    return path;
  };

  exists(path: string): boolean {
    this.calls.push(`exists ${path}`);
    return this.resolve(path) !== undefined;
  }

  realpath(path: string): string {
    this.calls.push(`realpath ${path}`);
    return this.resolve(path) ?? this.fail('ENOENT');
  }

  realpathNative(path: string): string {
    this.calls.push(`realpathNative ${path}`);
    return this.resolve(path) ?? this.fail('ENOENT');
  }

  stat(path: string): { isDirectory(): boolean } {
    this.calls.push(`stat ${path}`);
    const real = this.resolve(path) ?? this.fail('ENOENT');
    const directory = this.dirs.has(real);
    return { isDirectory: () => directory };
  }

  readdir(path: string): string[] {
    this.calls.push(`readdir ${path}`);
    const real = this.resolve(path);
    if (real === undefined || !this.dirs.has(real)) return this.fail('ENOTDIR');
    const names = new Set<string>();
    for (const entry of [...this.files, ...this.dirs, ...this.links.keys()]) {
      if (posix.dirname(entry) === real && entry !== real) names.add(posix.basename(entry));
    }
    return [...names].sort();
  }

  entries(path: string): never {
    this.calls.push(`entries ${path}`);
    return this.fail('ENOSYS');
  }

  readlink(path: string): string {
    this.calls.push(`readlink ${path}`);
    return this.links.get(path) ?? this.fail('EINVAL');
  }
}

// AMBIGUOUS: D-k and Z25 place C7's POSIX pin in "5c C7" and run it "under `npm test`", where `sep`
// is "/"; §3.5 wraps this file's describes in `describe.skipIf(sep !== '\\')`, which would skip it
// there, and Z12 allows no skipped case of this file on the VM. The pin is written at the oracle's
// lookup level under the POSIX options (`platformExcludeOptions('darwin')`), which use
// `path.posix` whatever `node:path` is, so it needs no `sep` skip and runs on the Mac (`npm test`
// and `test:win32paths`), on Linux and on the VM. It gives the same calls under both separators at
// R0 (scratch `c5/s1/c7m/m-win.txt` and `m-posix.txt`).
// AMBIGUOUS: the plan names no path or command for the POSIX pin. It reuses the C7 fixture's names
// (`sub/alias.txt` linked to `.env`, `src/app.ts`, `README.md`) in POSIX form.
describe('5c C7 POSIX pin', () => {
  it("5c C7 POSIX pin [regression][c] C7.12: under the POSIX options the oracle makes R0's calls (no confirmation, no re-walk)", () => {
    const fs = new C7PosixFs([
      '/ws/.env',
      '/ws/.env.local',
      '/ws/secrets/key',
      '/ws/src/app.ts',
      '/ws/README.md',
      '/ws/package.json',
    ])
      .dir('/ws/sub')
      .link('/ws/sub/alias.txt', '/ws/.env');
    const oracle = createPathOracle({
      fs,
      patterns: () => ['.env*', '*.pem', 'secrets/**'],
      options: () => platformExcludeOptions('darwin'),
      folders: () => ['/ws'],
      asRelativePath: (path) => (path.startsWith('/ws/') ? path.slice('/ws/'.length) : path),
      gitRoots: () => ['/ws'],
    });
    const tool = oracle.toolDeps(['/ws']);
    // Each reader of D-k's list that runs off Windows, in order: the tool-input lookups (realpath,
    // isDirectory's stat, readdir), `isExcludedPath`, `matchPath`'s folder loop and `inlineReal`.
    const answers = [
      tool.realpath('/ws/sub/alias.txt'),
      tool.realpath('/ws/src/app.ts'),
      tool.isDirectory?.('/ws/src'),
      tool.readdir?.('/ws/src'),
      tool.isDirectory?.('/ws/src/app.ts'),
      oracle.isExcludedPath('/ws/sub/alias.txt', 'attachment'),
      oracle.isExcludedPath('/ws/README.md', 'attachment'),
      oracle.matchPath('/ws/src/app.ts'),
      oracle.inlineRealPath('/ws/src/app.ts'),
      oracle.inlineRealPaths()('/ws/src/app.ts'),
    ];
    // R0's answers and calls, as literal values (scratch `c5/s1/c7m/m-posix.txt`).
    expect(answers).toEqual([
      '/ws/.env',
      '/ws/src/app.ts',
      true,
      ['app.ts'],
      false,
      true,
      false,
      'src/app.ts',
      undefined,
      undefined,
    ]);
    expect(fs.calls).toEqual([
      'realpath /ws/sub/alias.txt',
      'realpath /ws/src/app.ts',
      'stat /ws/src',
      'readdir /ws/src',
      'stat /ws/src/app.ts',
      'exists /ws/sub/alias.txt',
      'realpath /ws/sub/alias.txt',
      'exists /ws/README.md',
      'realpath /ws/README.md',
    ]);
    // Z4 for the pin: no call names a network path.
    expect(fs.calls.filter((call) => /^\S+ [\\/]{2}/.test(call))).toEqual([]);
  });
});

// =================================================================================================
// Step 2 milestone review's findings (2026-11-19), test-only, all [c], each false at `3a5c8bf`.
// =================================================================================================

const V_V: Opts = { ...P8_OFF, variant: 'V' };
const E_LINK = (fs: FixtureFsOf): void => {
  fs.link('E:\\l.txt', 'C:\\ws\\.env');
};

// H1 and F1: cmd `copy a+b` reads each `+` operand (and `con` prints them), so each `+` part of a
// cmd word is judged as a word too.
const MILESTONE_PLUS: Case[] = [
  { ...leak('W1.58', r`copy README.md+.env con`), tag: 'c' },
  { ...leak('W1.59', r`copy README.md+sub\alias.txt con`), tag: 'c' },
  { ...leak('W1.60', r`copy README.md+sub\alias.txt con`, V_V), tag: 'c' },
  { ...leak('W1.61', r`copy /b README.md+secrets\key con`, V_V), tag: 'c' },
  { ...leak('W1.62', r`copy README.md+ENV~1 CON`), tag: 'c' },
  { ...leak('W1.63', r`copy src\app.ts+\\evil\share\x out.txt`), tag: 'c' },
  { ...leak('W1.64', r`copy README.md+.env CON`, V_V), tag: 'c' },
  { ...leak('W1.65', r`copy src\app.ts+\\evil\share\x out.txt`, V_V), tag: 'c' },
];

// M1: a drive-relative word (`E:l.txt`) on a drive that gets no lookup, as group (f)'s `E:\l.txt`
// (W7.31), with a pattern set and without one. F3: a folder opened through its index stream.
const MILESTONE_W7: Case[] = [
  { ...leak('W7.33', r`type E:l.txt`, { ...BASE, setup: E_LINK }), tag: 'c' },
  { ...leak('W7.34', r`type E:l.txt`, { ...BASE, patternSet: false, setup: E_LINK }), tag: 'c' },
  { ...leak('W7.35', r`type C:\ws\sub::$INDEX_ALLOCATION\alias.txt`, V_V), tag: 'c' },
  { ...leak('W7.36', r`type SECRET~1:$I30:$INDEX_ALLOCATION\key`, V_V), tag: 'c' },
];

// F2 (a): a wildcard after a short name's `~` (W10: a segment with `~` matches by W7's rule).
const MILESTONE_W10: Case[] = [
  { ...leak('W10.10', r`type ENV~?`), tag: 'c' },
  { ...leak('W10.11', r`type ENV~*`), tag: 'c' },
  { ...leak('W10.12', r`type ENV~1*`), tag: 'c' },
];

describe.skipIf(sep !== '\\')('5c step 2 milestone findings', () => {
  runCases('W1', MILESTONE_PLUS, () => {
    expect(lookupNetworkArgs()).toEqual([]);
  });
  runCases('W7', MILESTONE_W7);
  runCases('W10', MILESTONE_W10);
});

// F3: a whole non-command value that opens a folder through its index stream.
const W14_INDEX: ValueCase[] = [
  {
    id: 'W14.15',
    kind: 'leak',
    call: readFile(raw`C:\ws\sub::$INDEX_ALLOCATION\alias.txt`),
    shown: raw`C:\ws\sub::$INDEX_ALLOCATION\alias.txt`,
  },
  {
    id: 'W14.16',
    kind: 'leak',
    call: readFile(raw`C:\ws\sub:$I30:$INDEX_ALLOCATION\alias.txt`),
    shown: raw`C:\ws\sub:$I30:$INDEX_ALLOCATION\alias.txt`,
  },
  {
    id: 'W14.17',
    kind: 'leak',
    call: readFile(raw`C:\ws\SECRET~1:$I30:$INDEX_ALLOCATION\key`),
    shown: raw`C:\ws\SECRET~1:$I30:$INDEX_ALLOCATION\key`,
  },
  {
    id: 'W14.18',
    kind: 'leak',
    call: readFile('file:///C:/ws/sub::$INDEX_ALLOCATION/alias.txt'),
    shown: 'file:///C:/ws/sub::$INDEX_ALLOCATION/alias.txt',
  },
];

describe.skipIf(sep !== '\\')('5c step 2 milestone findings, non-command values', () => {
  for (const c of W14_INDEX) {
    it(lateTitle('W14', c.kind, 'c', c.id, `${c.call.name} ${c.shown}`), () => {
      const outcome = runRequest([c.call]);
      expect(outcome.inputExcluded).toEqual([true]);
      expect(outcome.resultExcluded).toEqual([true]);
      expectNoNetwork();
    });
  }
});

// F4 (rule 8): a word of 200,000 backticks after `gc` (`setsShellState`'s test was quadratic).
describe.skipIf(sep !== '\\')('5c step 2 milestone findings, rule 8', () => {
  it("5c W16 [regression][c] W16.20: 'gc ' + '`'.repeat(200000) within 1 s", () => {
    const line = 'gc ' + '`'.repeat(200_000);
    const start = performance.now();
    expect(excluded(line, BASE)).toBe(true);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(networkCalls()).toEqual([]);
  }, 120_000);
});

// =================================================================================================
// Step 2 milestone review, round 2 (host rulings, 2026-11-19), test-only, all [c], each leak false
// at `72536e7`.
// =================================================================================================

/** R7: `stat` throws on `C:\ws\sub`, a folder the walk finds local. */
const SUB_STAT_THROWS = (fs: FixtureFsOf): void => {
  const stat = fs.stat.bind(fs);
  fs.stat = (path: string) => {
    if (path.toLowerCase() === 'c:\\ws\\sub') {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    }
    return stat(path);
  };
};
/** R8: a one-letter folder `C:\ws\e` holding a link to `.env`. */
const E_FOLDER = (fs: FixtureFsOf): void => {
  fs.dir('C:\\ws\\e');
  fs.link('C:\\ws\\e\\a.txt', 'C:\\ws\\.env');
};

// R2 (M2): W7's short-name match also compares the pattern basenames (V: no excluded list). R8: a
// middle one-letter segment with a colon is no drive, so its stream form is judged.
const ROUND2_W7: Case[] = [
  { ...leak('W7.37', r`type ..\other\ENV~1`, V_V), tag: 'c' },
  { ...leak('W7.38', r`type C:\other\ENV~1`, V_V), tag: 'c' },
  { ...leak('W7.39', r`type ..\other\ENV~1.LOC`, V_V), tag: 'c' },
  { ...leak('W7.40', r`type ..\other\SECRET~1\x`, V_V), tag: 'c' },
  { ...keep('W7.41', r`git diff HEAD~1 --stat`, V_V), tag: 'c' },
  { ...keep('W7.42', r`git log main~2..HEAD`, V_V), tag: 'c' },
  {
    ...leak('W7.43', r`type C:\ws\e::$INDEX_ALLOCATION\a.txt`, { ...V_V, setup: E_FOLDER }),
    tag: 'c',
  },
];

// R3 (F2 (b)): a wildcard segment of the cmd reading against the 8.3 aliases of the known names.
const ROUND2_W10: Case[] = [
  { ...leak('W10.13', r`type E*`), tag: 'c' },
  { ...leak('W10.14', r`type ENV*`), tag: 'c' },
  { ...leak('W10.15', r`type EN?`), tag: 'c' },
  { ...keep('W10.16', r`type src\*.ts`), tag: 'c' },
  { ...keep('W10.17', r`dir *.md`), tag: 'c' },
];

// R7 (F6): a folder-change target whose `stat` throws makes the folders unknown.
const ROUND2_W11: Case[] = [
  { ...leak('W11.39', r`cd sub & type alias.txt`, { ...BASE, setup: SUB_STAT_THROWS }), tag: 'c' },
  { ...leak('W11.40', r`cd sub; gc alias.txt`, { ...BASE, setup: SUB_STAT_THROWS }), tag: 'c' },
  {
    ...leak('W11.41', r`pushd sub & type alias.txt`, { ...BASE, setup: SUB_STAT_THROWS }),
    tag: 'c',
  },
  { ...keep('W11.42', r`cd src & type app.ts`, { ...BASE, setup: SUB_STAT_THROWS }), tag: 'c' },
];

describe.skipIf(sep !== '\\')('5c step 2 milestone round 2', () => {
  runCases('W7', ROUND2_W7);
  runCases('W10', ROUND2_W10);
  runCases('W11', ROUND2_W11);
});

// R6 (F5): a single path padded with a NUL is also judged as the path without it.
const W14_NUL: ValueCase[] = [
  {
    id: 'W14.19',
    kind: 'leak',
    call: readFile('C:\\ws\\sub\\alias.txt\0'),
    shown: JSON.stringify('C:\\ws\\sub\\alias.txt\0'),
  },
  {
    id: 'W14.20',
    kind: 'leak',
    call: readFile('\0C:\\ws\\sub\\alias.txt'),
    shown: JSON.stringify('\0C:\\ws\\sub\\alias.txt'),
  },
];

describe.skipIf(sep !== '\\')('5c step 2 milestone round 2, non-command values', () => {
  for (const c of W14_NUL) {
    it(lateTitle('W14', c.kind, 'c', c.id, `${c.call.name} ${c.shown}`), () => {
      const outcome = runRequest([c.call]);
      expect(outcome.inputExcluded).toEqual([true]);
      expect(outcome.resultExcluded).toEqual([true]);
      expectNoNetwork();
    });
  }
});

// =================================================================================================
// Step 2 milestone review, round 2 follow-ups (independent Claude review, 2026-11-19), test-only,
// all [c], each leak false at `10fb04e`.
// =================================================================================================

/** A4, A5: variant V with these patterns in the real oracle (its `patternNames`). */
const vWith = (...patterns: string[]): Opts => ({ ...V_V, patterns });

// A4 (brace lists, as `exclude.ts` reads them) and A5 (a pattern's folder segments) in R2's match.
const ROUND2_FOLLOW_W7: Case[] = [
  { ...leak('W7.44', r`type ..\other\NPMRC~1`, vWith('**/{.env,.npmrc}')), tag: 'c' },
  { ...leak('W7.45', r`type ..\other\ENV~1`, vWith('{secrets/**,.env}')), tag: 'c' },
  { ...leak('W7.46', r`type ..\other\SECRET~1\keys\x`, vWith('secrets/keys/**')), tag: 'c' },
  { ...leak('W7.47', r`type ..\other\CONFIG~1\a.key`, vWith('config/*.key')), tag: 'c' },
  // Beyond 64 brace forms the pattern matches every short name (fail closed).
  {
    ...leak('W7.48', r`type ..\other\QQQQ~1`, vWith('{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}.k')),
    tag: 'c',
  },
  { ...keep('W7.49', r`git diff HEAD~1 --stat`, vWith('**/{.env,.npmrc}')), tag: 'c' },
];

// A1 (a trailing dot), A2 (a drive-relative word) and A3 (the PowerShell reading's words) in R3's
// alias match.
const ROUND2_FOLLOW_W10: Case[] = [
  { ...leak('W10.18', r`type E*.`), tag: 'c' },
  { ...leak('W10.19', r`copy README.md+E*. CON`), tag: 'c' },
  { ...leak('W10.20', r`type C:E*`), tag: 'c' },
  { ...leak('W10.21', r`type C:E*.`), tag: 'c' },
  { ...leak('W10.22', r`findstr TODO 'E*'`), tag: 'c' },
  { ...keep('W10.23', r`type src\*.ts.`), tag: 'c' },
];

describe.skipIf(sep !== '\\')('5c step 2 milestone round 2 follow-ups', () => {
  runCases('W7', ROUND2_FOLLOW_W7);
  runCases('W10', ROUND2_FOLLOW_W10);
});

// =================================================================================================
// Step 2 milestone review, round 3 (independent Claude review, 2026-11-19), test-only, all [c], each
// leak false at `22c0caf`.
// =================================================================================================

/** Base with these real excluded files (on the fake disk and in the complete excluded list). */
const baseWithExcluded = (...paths: string[]): Opts => ({
  ...BASE,
  setup: (fs: FixtureFsOf) => {
    for (const path of paths) fs.file(path);
  },
  mapDeps: (deps) => ({
    ...deps,
    excludedPaths: new Set([...(deps.excludedPaths ?? []), ...paths]),
  }),
});
/** Real excluded names whose 8.3 aliases follow Windows' rules (spaces, `+,;=[]`, non-ASCII). */
const ROUND3_NAMES = baseWithExcluded(
  'C:\\ws\\my secret.env',
  'C:\\ws\\a+b.key',
  'C:\\ws\\a[1].key',
  'C:\\ws\\cl\u00e9.key',
);
/** A real excluded name with no 8.3 character before its first non-ASCII one. */
const ROUND3_CYRILLIC = baseWithExcluded('C:\\ws\\\u043a\u043b\u044e\u0447.txt');

// The 8.3 alias rules of W10's R3 match: spaces and extra dots dropped, `+,;=[]` mapped to `_`, a
// real excluded name with a wildcard character kept, a name with a non-8.3 character fail closed.
const ROUND3_W10: Case[] = [
  { ...leak('W10.24', r`type MYSECR*`, ROUND3_NAMES), tag: 'c' },
  { ...leak('W10.25', r`type A_B*`, ROUND3_NAMES), tag: 'c' },
  { ...leak('W10.26', r`type A_1_*`, ROUND3_NAMES), tag: 'c' },
  { ...leak('W10.27', r`type CLE*`, ROUND3_NAMES), tag: 'c' },
  { ...leak('W10.28', r`type CL_*`, ROUND3_NAMES), tag: 'c' },
  { ...leak('W10.29', r`type _*`, ROUND3_CYRILLIC), tag: 'c' },
  { ...keep('W10.30', r`type src\*.ts`, ROUND3_NAMES), tag: 'c' },
  { ...keep('W10.31', r`dir *.md`, ROUND3_NAMES), tag: 'c' },
];

describe.skipIf(sep !== '\\')('5c step 2 milestone round 3', () => {
  runCases('W10', ROUND3_W10);
});

// =================================================================================================
// Step 2 milestone review, round 3 follow-up (host-pending item 3, 2026-11-21), test-only, all [c],
// each leak false at `c1f1e98`.
// =================================================================================================

/** A real excluded name with a non-8.3 character in its base. */
const ROUND3_FOLLOW_BASE = baseWithExcluded('C:\\ws\\cl\u00e9.key');
/** A real excluded name with a non-8.3 character in its extension. */
const ROUND3_FOLLOW_EXT = baseWithExcluded('C:\\ws\\x.k\u00e9y');

// A wildcard segment with no fixed part, against an alias whose non-8.3 character Windows may keep,
// map to `_`, or best-fit to an ASCII letter (`CLE~1.KEY`): that character matches any one
// character of the glob.
const ROUND3_FOLLOW_W10: Case[] = [
  { ...leak('W10.32', r`type ?LE*`, ROUND3_FOLLOW_BASE), tag: 'c' },
  { ...leak('W10.33', r`type *E*.KEY`, ROUND3_FOLLOW_BASE), tag: 'c' },
  { ...leak('W10.34', r`type *.KEY`, ROUND3_FOLLOW_EXT), tag: 'c' },
  { ...keep('W10.35', r`type src\*.ts`, ROUND3_FOLLOW_BASE), tag: 'c' },
  { ...keep('W10.36', r`type ?R*`, ROUND3_FOLLOW_BASE), tag: 'c' },
  { ...keep('W10.37', r`dir *.md`, ROUND3_FOLLOW_EXT), tag: 'c' },
  { ...keep('W10.38', r`type *.KEX`, ROUND3_FOLLOW_EXT), tag: 'c' },
];

describe.skipIf(sep !== '\\')('5c step 2 milestone round 3 follow-up', () => {
  runCases('W10', ROUND3_FOLLOW_W10);
});

// =================================================================================================
// Step 2 milestone review, round 4 (the host's rulings on R3-C1, R3-C2 and R3-P5; independent
// Claude review, 2026-11-23), test-only, all [c], each leak and direct case red at `73d63c4`.
// =================================================================================================

/** A pattern of 5,000 one-choice brace lists (R3-C1): one form, `a` x 5000. */
const ROUND4_DEEP: Opts = { ...P8_OFF, variant: 'V', patterns: ['{a}'.repeat(5000)] };
/** A pattern basename with an unclosed `{` (R3-P5), a literal as `globToRegExp` reads it. */
const ROUND4_OPEN_BRACE: Opts = { ...P8_OFF, variant: 'V', patterns: ['**/a{b.key'] };
/** 1,000 real excluded names with 1,000 distinct 8.3 parts (R3-C2). */
const ROUND4_NAMES = Array.from({ length: 1000 }, (_, n) => `C:\\ws\\${n}secret.key`);

const ROUND4_W10: Case[] = [
  // R3-C1: the brace forms are read without a stack overflow, so the composition gives verdicts.
  { ...leak('W10.39', r`type AAAAAA*`, ROUND4_DEEP), tag: 'c' },
  { ...keep('W10.40', r`type src\*.ts`, ROUND4_DEEP), tag: 'c' },
  // R3-P5: the alias of a literal `{` (`A{B~1.KEY`).
  { ...leak('W10.41', r`type A{B*`, ROUND4_OPEN_BRACE), tag: 'c' },
  { ...keep('W10.42', r`type src\*.ts`, ROUND4_OPEN_BRACE), tag: 'c' },
  // R3-C2: the alias scan's charge leaves an ordinary line kept beside 1,000 excluded names.
  { ...keep('W10.43', r`type src\*.ts`, baseWithExcluded(...ROUND4_NAMES)), tag: 'c' },
];

describe.skipIf(sep !== '\\')('5c step 2 milestone round 4', () => {
  runCases('W10', ROUND4_W10);
  it("5c W10 [leak][c] W10.44: braceForms('{a}'.repeat(20000), 64), no stack overflow", () => {
    expect(braceForms('{a}'.repeat(20000), 64)).toEqual(['a'.repeat(20000)]);
    expect(braceForms('{a,b}x{c,d}', 64)).toEqual(['axc', 'axd', 'bxc', 'bxd']);
    expect(braceForms('{,}'.repeat(7), 64)).toBeUndefined();
  });
  it('5c W10 [leak][c] W10.45: a pattern name whose `{` is not literal gives the empty prefix alias', () => {
    expect(shortAliasMatch('q*', shortAliases([], shortNamesOf(['a{b,c}.key'])))).toBe(true);
  });
  // R3-C2 (rule 8): 20 words of 100 `*q` segments against the aliases of 1,000 names took 4.2 s
  // at `c1f1e98`; charged to the match budget, the scan stops when the budget is short and the
  // word counts as excluded (fail closed).
  it('5c W16 [leak][c] W10.46: the alias scan of 20 words x 100 segments is charged to the budget', () => {
    const aliases = shortAliases(shortNamesOf(ROUND4_NAMES));
    const word = Array.from({ length: 100 }, () => '*q').join('\\');
    const budget = { left: MATCH_WORK_BUDGET, exhausted: false };
    const start = performance.now();
    const hit = withMatchBudget(budget, () =>
      Array.from({ length: 20 }, (_, i) => word + i).some((each) =>
        [each, ...windowsGlobs(each)].some((glob) =>
          shortAliasMatch(glob, aliases, chargeMatchWork),
        ),
      ),
    );
    expect(hit).toBe(true);
    expect(budget.exhausted).toBe(true);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

// =================================================================================================
// Step 2 milestone review, round 4 follow-ups (R4-A1, R4-A2; independent Claude review, 2026-11-23),
// test-only, all [c], each leak and direct case red at `3573fa8`.
// =================================================================================================

/** R4-A1: `İ` (U+0130) lower-cases to two code units; first and middle character, a folder. */
const R4A1_FIRST = baseWithExcluded('C:\\ws\\\u0130nformation.key');
const R4A1_MIDDLE = baseWithExcluded('C:\\ws\\ab\u0130cdefg.key');
const R4A1_FOLDER = baseWithExcluded('C:\\ws\\\u0130nformation\\secret.key');
const R4A1_PATTERN: Opts = { ...P8_OFF, variant: 'V', patterns: ['**/\u0130nformation.key'] };
/** R4-A2: real NTFS (Z17) drops a non-8.3 character and hashes from `~1`: `CL287B~1.KEY`. */
const R4A2_NAMES = baseWithExcluded(
  'C:\\ws\\cl\u00e9.key',
  'C:\\ws\\x.k\u00e9y',
  'C:\\ws\\r\u00e9sum\u00e91.doc',
);
const R4A2_PATTERN: Opts = { ...P8_OFF, variant: 'V', patterns: ['**/cl\u00e9.key'] };

const ROUND4_FOLLOW_W10: Case[] = [
  { ...leak('W10.47', r`type ?NFORM?1.*`, R4A1_FIRST), tag: 'c' },
  { ...leak('W10.48', r`type _NFORM?1.KEY`, R4A1_FIRST), tag: 'c' },
  { ...leak('W10.49', r`type ?NF*1.KEY`, R4A1_FIRST), tag: 'c' },
  { ...leak('W10.50', r`type ?B?CDE*`, R4A1_MIDDLE), tag: 'c' },
  { ...leak('W10.51', r`type ?NFORM?1\x`, R4A1_FOLDER), tag: 'c' },
  { ...leak('W10.52', r`type NFORMA*`, R4A1_PATTERN), tag: 'c' },
  { ...keep('W10.53', r`type src\*.ts`, R4A1_MIDDLE), tag: 'c' },
  { ...keep('W10.54', r`dir *.md`, R4A1_MIDDLE), tag: 'c' },
  // R4-A2: the dropped-character aliases (`CL~1.KEY`, `RSUM1~1.DOC`) and the hashed ones.
  { ...leak('W10.55', r`type ?L?1.KEY`, R4A2_NAMES), tag: 'c' },
  { ...leak('W10.56', r`type ?SUM1?1.DOC`, R4A2_NAMES), tag: 'c' },
  { ...leak('W10.57', r`type ?L287B?1.KEY`, R4A2_NAMES), tag: 'c' },
  { ...leak('W10.58', r`type ?C7B3?1.KY`, R4A2_NAMES), tag: 'c' },
  { ...leak('W10.59', r`type ?L?1.KEY`, R4A2_PATTERN), tag: 'c' },
  { ...keep('W10.60', r`type src\*.ts`, R4A2_NAMES), tag: 'c' },
  { ...keep('W10.61', r`type ?R*.TS`, R4A2_NAMES), tag: 'c' },
  { ...keep('W10.62', r`type *.KEX`, R4A2_NAMES), tag: 'c' },
];

/** R4-A2 (VM, `dir /x`): a base of two characters or fewer is hashed from `~1`, ASCII too. */
const R4A2_SHORT = baseWithExcluded('C:\\ws\\a b.key', 'C:\\ws\\a+.key', 'C:\\ws\\a\u00e9.key');

const ROUND4_SHORT_W10: Case[] = [
  // `a b.key` is `ABB16F~1.KEY`, `a+.key` is `A_2468~1.KEY`, `aé.key` is `AC2D8~1.KEY`.
  { ...leak('W10.64', r`type ?BB16F?1.KEY`, R4A2_SHORT), tag: 'c' },
  { ...leak('W10.65', r`type ?_2468?1.KEY`, R4A2_SHORT), tag: 'c' },
  { ...leak('W10.66', r`type ?C2D8?1.KEY`, R4A2_SHORT), tag: 'c' },
  { ...keep('W10.67', r`type src\*.ts`, R4A2_SHORT), tag: 'c' },
  { ...keep('W10.68', r`type *.KEX`, R4A2_SHORT), tag: 'c' },
];

describe.skipIf(sep !== '\\')('5c step 2 milestone round 4 follow-ups', () => {
  runCases('W10', ROUND4_FOLLOW_W10);
  runCases('W10', ROUND4_SHORT_W10);
  it('5c W10 [leak][c] W10.63: `İ` keeps its one position in the 8.3 aliases', () => {
    const aliases = shortAliases(shortNamesOf(['C:\\ws\\\u0130nformation.key']));
    expect(aliases).toContainEqual({ alias: '', folder: false, prefix: true });
    expect(aliases).toContainEqual({ alias: '\0nform~1.key', folder: false });
    expect(aliases.some(({ alias }) => alias.startsWith('i'))).toBe(false);
  });
});

// =================================================================================================
// Step 2 short-name unification (host-pending item 4 and the open W7 literal-alias leak; independent
// Claude review, 2026-11-23), test-only, all [c]. A literal short name goes through the same
// generated aliases as a wildcard one. The names and their real 8.3 names are the VM's (NTFS with
// 8.3 names on: FindFirstFileW and `dir /x`), kept here as strings; no capture is committed (A12).
// =================================================================================================

/** [a real excluded name under `C:\ws\`, the 8.3 name Windows gave it]. */
const UNIFY_REAL: readonly (readonly [string, string])[] = [
  [' lead.txt', 'LEAD~1.TXT'],
  ['. .env', 'ENV~2'],
  ['.env', 'ENV~1'],
  ['.env.local', 'ENV~1.LOC'],
  ['.gitignore', 'GITIGN~1'],
  ['a b.txt', 'AB5079~1.TXT'],
  ['a+b.key', 'A_B~1.KEY'],
  ['a,b.key', 'A_B~2.KEY'],
  ['a;b.key', 'A_B~3.KEY'],
  ['a=b.key', 'A_B~4.KEY'],
  ['ABCDEFGHI.TXT', 'ABCDEF~1.TXT'],
  ['a[b].key', 'A_B_~1.KEY'],
  ['a\u00e9.txt', 'AC000~1.TXT'],
  ['caf\u00e9.txt', 'CAF~1.TXT'],
  ['credentials.json', 'CREDEN~1.JSO'],
  ['data.jsonl', 'DATA~1.JSO'],
  ['e\u0301.txt', 'E9EE4~1.TXT'],
  ['file.config', 'FILE~1.CON'],
  ['hidden secret.env', 'HIDDEN~1.ENV'],
  ['id_ed25519', 'ID_ED2~1'],
  ['key.\u00e9', 'KEY~1'],
  ['many.dots.in.name.txt', 'MANYDO~1.TXT'],
  ['MixedCase.Txt', 'MIXEDC~1.TXT'],
  ['my secret.env', 'MYSECR~1.ENV'],
  ['My Secrets Dir\\inner secret.env', 'MYSECR~1\\x'],
  ['na\u00efve r\u00e9sum\u00e9.docx', 'NAVERS~1.DOC'],
  ['note.\u043a\u043b\u044e\u0447', 'NOTE~1'],
  ['secretfile1.key', 'SECRET~1.KEY'],
  ['secretfile2.key', 'SECRET~2.KEY'],
  ['secretfile3.key', 'SECRET~3.KEY'],
  ['secretfile4.key', 'SECRET~4.KEY'],
  ['secretfile5.key', 'SE67D1~1.KEY'],
  ['secretfile6.key', 'SEFD52~1.KEY'],
  ['secretfile7.key', 'SECC69~1.KEY'],
  ['secretfile8.key', 'SE98CA~1.KEY'],
  ['secretfile9.key', 'SEEDFE~1.KEY'],
  ['two  spaces here.txt', 'TWOSPA~1.TXT'],
  ['UPPER LONG NAME.TXT', 'UPPERL~1.TXT'],
  ['x+.txt', 'X_D6AD~1.TXT'],
  ['x.tar.gz', 'XTAR~1.GZ'],
  ['\u00e9.txt', 'B490~1.TXT'],
  ['\u0130.env', '5CAB~1.ENV'],
  ['\u0130STANBUL.env', 'STANBU~1.ENV'],
  ['\u0131.env', '96DA~1.ENV'],
  ['\u0131\u015f\u0131k.env', 'KA42E~1.ENV'],
  ['\u043a\u043b\u044e\u0447.txt', '8C62~1.TXT'],
  ['\u043a\u043b\u044e\u0447\u0438\u043a1.txt', '128A0~1.TXT'],
  ['\u043a\u043b\u044e\u0447\u0438\u043a2.txt', '24319~1.TXT'],
  ['\u043a\u043b\u044e\u0447\u0438\u043a3.txt', '3FDD4~1.TXT'],
  ['\u043a\u043b\u044e\u0447\u0438\u043a4.txt', '4675F~1.TXT'],
  ['\u043a\u043b\u044e\u0447\u0438\u043a5.txt', '5BC83~1.TXT'],
  ['\u043a\u043b\u044e\u0447\u0438\u043a6.txt', '602C7~1.TXT'],
  ['\u79d8\u5bc6.txt', '5B3A~1.TXT'],
  ['\ud83d\udd11.key', 'AC1B~1.KEY'],
  ['My Secrets Dir\\inner secret.env', 'MYSECR~1\\INNERS~1.ENV'],
  ['cl\u00e9.key', 'CL287B~1.KEY'],
  ['x.k\u00e9y', 'XC7B3~1.KY'],
  ['a b.key', 'ABB16F~1.KEY'],
  ['a+.key', 'A_2468~1.KEY'],
  ['a\u00e9.key', 'AC2D8~1.KEY'],
  ['\u0130nformation.key', 'NFORMA~1.KEY'],
  ['r\u00e9sum\u00e91.doc', 'RSUM1~1.DOC'],
  ['cl\u00e9x.key', 'CLX~1.KEY'],
  ['ab\u0130cdefg.key', 'ABCDEF~1.KEY'],
  ['ab c.key', 'ABC~1.KEY'],
  ['a bc.key', 'ABC~2.KEY'],
];

/** The short name with its `n`th character (from 0) replaced by `?`. */
const cutAt = (short: string, n: number): string => `${short.slice(0, n)}?${short.slice(n + 1)}`;

const UNIFY_W7: Case[] = UNIFY_REAL.flatMap(([name, short], n) => {
  const opts = baseWithExcluded(`C:\\ws\\${name}`);
  const tilde = short.lastIndexOf('~');
  return [
    { ...leak(`W7.U${n + 1}a`, `type ${short}`, opts), tag: 'c' },
    { ...leak(`W7.U${n + 1}b`, `type ${cutAt(short, 1)}`, opts), tag: 'c' },
    { ...leak(`W7.U${n + 1}c`, `type ${cutAt(short, tilde - 1)}`, opts), tag: 'c' },
  ];
});

/** Every name above. */
const UNIFY_ALL = baseWithExcluded(...UNIFY_REAL.map(([name]) => `C:\\ws\\${name}`));
/**
 * The names whose 8.3 name starts with an 8.3 character. Beside a name that starts with another
 * character (`\u00e9.txt`, `\u043a\u043b\u044e\u0447.txt`), its `SHORT_ANY` alias and empty `prefix`
 * alias match `R*` and `src\*.ts` (fail closed, pinned by W10.29 and W10.63); `note.` with a
 * Cyrillic extension matches `*.ts` through its `SHORT_ANY` extension, and `R*` matches
 * `r\u00e9sum\u00e91.doc` itself.
 */
const UNIFY_LEAD = baseWithExcluded(
  ...UNIFY_REAL.filter(
    ([name]) => /^[ -~]/.test(name) && !/^note\./.test(name) && !/^r/i.test(name),
  ).map(([name]) => `C:\\ws\\${name}`),
);

const UNIFY_KEEPS: Case[] = [
  { ...keep('W7.U90', r`git diff HEAD~1 --stat`, UNIFY_ALL), tag: 'c' },
  { ...keep('W7.U91', 'git diff ws~1', UNIFY_ALL), tag: 'c' },
  { ...keep('W7.U92', 'git diff main~1', UNIFY_ALL), tag: 'c' },
  { ...keep('W7.U93', r`type src\*.ts`, UNIFY_LEAD), tag: 'c' },
  { ...keep('W7.U94', 'dir *.md', UNIFY_LEAD), tag: 'c' },
  { ...keep('W7.U95', 'type R*', UNIFY_LEAD), tag: 'c' },
  { ...keep('W7.U96', 'type P*.json', UNIFY_LEAD), tag: 'c' },
  // The prefix rule stays beside the aliases: a sixth name of a prefix, and `.env`'s `ENV~1`.
  { ...leak('W7.U97', 'type SECRET~7.KEY', UNIFY_LEAD), tag: 'c' },
  { ...leak('W7.U98', 'type ENV~1', UNIFY_LEAD), tag: 'c' },
  // Host-pending item 4: a literal and a wildcard short name read `SHORT_ANY` alike.
  { ...leak('W7.U100', 'type I~1.ENV', baseWithExcluded('C:\\ws\\\u0130.env')), tag: 'c' },
  { ...leak('W7.U101', 'type CLE~1.KEY', baseWithExcluded('C:\\ws\\cl\u00e9.key')), tag: 'c' },
];

/** W14: a whole non-command value that is a literal short name of a real excluded name. */
const UNIFY_W14_OPTS = baseWithExcluded(
  'C:\\ws\\cl\u00e9.key',
  'C:\\ws\\a+b.key',
  'C:\\ws\\secretfile5.key',
  'C:\\ws\\\u0130.env',
);
const UNIFY_W14: ValueCase[] = [
  {
    id: 'W14.U1',
    kind: 'leak',
    call: readFile(r`C:\ws\CL287B~1.KEY`),
    shown: r`C:\ws\CL287B~1.KEY`,
  },
  { id: 'W14.U2', kind: 'leak', call: readFile(r`A_B~1.KEY`), shown: r`A_B~1.KEY` },
  {
    id: 'W14.U3',
    kind: 'leak',
    call: readFile(r`C:\ws\SE67D1~1.KEY`),
    shown: r`C:\ws\SE67D1~1.KEY`,
  },
  { id: 'W14.U4', kind: 'leak', call: readFile(r`C:\ws\5CAB~1.ENV`), shown: r`C:\ws\5CAB~1.ENV` },
  {
    id: 'W14.U5',
    kind: 'leak',
    call: readFile(r`C:\ws\SECRET~7.KEY`),
    shown: r`C:\ws\SECRET~7.KEY`,
  },
  {
    id: 'W14.U9',
    kind: 'keep',
    call: { name: 'file_search', input: { query: r`**\*.ts` } },
    shown: r`the query **\*.ts`,
  },
  { id: 'W14.U7', kind: 'keep', call: readFile(r`src\app.ts`), shown: r`src\app.ts` },
  { id: 'W14.U8', kind: 'keep', call: readFile(r`C:\ws\NOTES~1.TXT`), shown: r`C:\ws\NOTES~1.TXT` },
];

describe.skipIf(sep !== '\\')('5c step 2 short-name unification', () => {
  runCases('W7', UNIFY_W7);
  runCases('W7', UNIFY_KEEPS);
  for (const c of UNIFY_W14) {
    it(lateTitle('W14', c.kind, 'c', c.id, `${c.call.name} ${c.shown}`), () => {
      const outcome = runRequest([c.call], UNIFY_W14_OPTS);
      const expected = c.kind !== 'keep';
      expect(outcome.inputExcluded).toEqual([expected]);
      expect(outcome.resultExcluded).toEqual([expected]);
      expectNoNetwork();
    });
  }
  it('5c W7 [leak][c] W7.U99: a literal short name is charged to the match budget', () => {
    const aliases = shortAliases(shortNamesOf(['C:\\ws\\cl\u00e9.key']));
    const budget = { left: 0, exhausted: false };
    expect(
      withMatchBudget(budget, () => shortAliasMatch('ZZZZZZ~1.TXT', aliases, chargeMatchWork)),
    ).toBe(true);
    expect(budget.exhausted).toBe(true);
    expect(shortAliasMatch('CL287B~1.KEY', aliases)).toBe(true);
    expect(shortAliasMatch('HEAD~1', aliases)).toBe(false);
  });
});

// =================================================================================================
// Step 2 short-name follow-ups (host-pending item 5, F1; independent Claude review, 2026-11-23),
// test-only, all [c]. Windows matches a wildcard against the 8.3 name too, and a fifth and later
// name of a prefix gets the hashed form: `secretfile5.key` to `secretfile9.key` are `SE67D1~1.KEY`,
// `SEFD52~1.KEY`, `SECC69~1.KEY`, `SE98CA~1.KEY` and `SEEDFE~1.KEY` (VM, `dir /x`; strings only, A12).
// A wildcard segment with no `~` reaches them.
// =================================================================================================

const SECRET9 = Array.from({ length: 9 }, (_, i) => `C:\\ws\\secretfile${i + 1}.key`);
const HASHED_GROUP = baseWithExcluded(...SECRET9);

const HASHED_WILD: Case[] = [
  { ...leak('W10.H1', 'type SE67D1*', HASHED_GROUP), tag: 'c' },
  { ...leak('W10.H2', 'type SE67D1?1.KEY', HASHED_GROUP), tag: 'c' },
  { ...leak('W10.H3', 'type SE6*', HASHED_GROUP), tag: 'c' },
  { ...leak('W10.H4', 'type SE67D1*.KEY', HASHED_GROUP), tag: 'c' },
  { ...leak('W10.H5', 'type SE67D1??.KEY', HASHED_GROUP), tag: 'c' },
  { ...leak('W10.H6', 'type SE67D1*1.KEY', HASHED_GROUP), tag: 'c' },
  { ...leak('W10.H7', 'type SE6?D1*', HASHED_GROUP), tag: 'c' },
  { ...leak('W10.H8', 'type S?6*', HASHED_GROUP), tag: 'c' },
  { ...leak('W10.H9', 'type ?E6*', HASHED_GROUP), tag: 'c' },
  { ...leak('W10.H10', 'dir /b SE6*', HASHED_GROUP), tag: 'c' },
  { ...leak('W10.H11', 'gc SE6*', HASHED_GROUP), tag: 'c' },
  { ...leak('W10.H12', 'type SEF*', HASHED_GROUP), tag: 'c' },
  { ...leak('W10.H13', 'type SE9*', HASHED_GROUP), tag: 'c' },
  { ...leak('W10.H14', 'type SEE*', HASHED_GROUP), tag: 'c' },
  // A name that shares the hashed alias's text but not the group comes first in the list.
  {
    ...leak('W10.H15', 'type SE67D1*', baseWithExcluded('C:\\ws\\server.key', ...SECRET9)),
    tag: 'c',
  },
  // The same with a short base: `cl\u00e9.key` is `CL287B~1.KEY` (VM), beside `clapton.key`.
  {
    ...leak(
      'W10.H16',
      'type *287B*',
      baseWithExcluded('C:\\ws\\clapton.key', 'C:\\ws\\cl\u00e9.key'),
    ),
    tag: 'c',
  },
  { ...keep('W10.H17', 'type SET*', HASHED_GROUP), tag: 'c' },
];

describe.skipIf(sep !== '\\')('5c step 2 short-name follow-ups', () => {
  runCases('W10', HASHED_WILD);
});

// =================================================================================================
// Step 2 short-name close (host-pending item 6; independent Claude review, 2026-11-23), test-only,
// all [c]. Whether Windows gives a name the hashed 8.3 form depends on how many names in its folder,
// excluded or not, share its dropped 8.3 group (VM: `~1` to `~4`, then hashed), so the gate reads the
// folder's listing. `secretfile5.key` beside `secretfile1.key` to `secretfile4.key`, which are not
// excluded, is `SE67D1~1.KEY` (VM, `dir /x`; strings only, A12).
// =================================================================================================

/**
 * Base with `excludedPaths` on the fake disk and in the complete excluded list, `siblings` on the
 * fake disk only, and, with `unlisted`, a listing of that folder that fails.
 */
const baseWithSiblings = (
  excludedPaths: readonly string[],
  siblings: readonly string[],
  unlisted?: string,
): Opts => ({
  ...BASE,
  setup: (fs: FixtureFsOf) => {
    for (const path of [...excludedPaths, ...siblings]) fs.file(path);
  },
  mapDeps: (deps) => {
    const { readdir } = deps;
    return {
      ...deps,
      excludedPaths: new Set([...(deps.excludedPaths ?? []), ...excludedPaths]),
      ...(unlisted !== undefined && readdir !== undefined
        ? {
            readdir: (path: string) =>
              path.toLowerCase() === unlisted.toLowerCase() ? undefined : readdir(path),
          }
        : {}),
    };
  },
});

const FIFTH_ALONE = baseWithSiblings(['C:\\ws\\secretfile5.key'], SECRET9.slice(0, 4));
const FIFTH_UNLISTED = baseWithSiblings(['C:\\ws\\keys\\secretfile5.key'], [], 'C:\\ws\\keys');

const HASHED_LISTED: Case[] = [
  { ...leak('W10.H18', 'type SE6*', FIFTH_ALONE), tag: 'c' },
  { ...leak('W10.H19', 'type SE67D1?1.KEY', FIFTH_ALONE), tag: 'c' },
  { ...leak('W10.H20', 'type SE67D1*', FIFTH_ALONE), tag: 'c' },
  { ...leak('W10.H21', 'gc SE6*', FIFTH_ALONE), tag: 'c' },
  // A folder whose listing fails: the hashed form is compared with every segment (fail closed).
  { ...leak('W10.H22', 'type SE6*', FIFTH_UNLISTED), tag: 'c' },
  { ...leak('W10.H23', 'type keys\\SE67D1?1.KEY', FIFTH_UNLISTED), tag: 'c' },
  { ...keep('W10.H24', 'type SET*', FIFTH_ALONE), tag: 'c' },
  // Four names of the group in the folder: Windows numbers them `~1` to `~4`, the gate stays.
  {
    ...keep(
      'W10.H25',
      'type SE6*',
      baseWithSiblings(['C:\\ws\\secretfile4.key'], SECRET9.slice(0, 3)),
    ),
    tag: 'c',
  },
  // A folder name's hashed form: never compared with a last segment, so not gated.
  {
    ...leak('W10.H26', 'gc SE6*\\key', baseWithSiblings(['C:\\ws\\secretdir5\\key'], [])),
    tag: 'c',
  },
  {
    ...leak('W10.H27', 'type SE67D1?1\\key', baseWithSiblings(['C:\\ws\\secretdir5\\key'], [])),
    tag: 'c',
  },
];

describe.skipIf(sep !== '\\')('5c step 2 short-name close', () => {
  runCases('W10', HASHED_LISTED);
});

// Step 3 follow-ups (A1): Win32 drops a folder-change target segment's trailing dots and spaces, so
// cmd's `cd sub.` and `cd "sub "` enter `sub` (Z17's P-4 rows). The target is also resolved without
// them, so the link `sub\alias.txt` is seen; `..` keeps its dots.
const STEP3_W11: Case[] = [
  { ...leak('W11.43', r`cd sub. & type alias.txt`), tag: 'c' },
  { ...leak('W11.44', ['cd sub.', 'type alias.txt']), tag: 'c' },
  { ...leak('W11.45', r`cd "sub " & type alias.txt`), tag: 'c' },
  { ...leak('W11.46', r`pushd sub. & type alias.txt`), tag: 'c' },
  { ...leak('W11.47', r`cd /d C:\ws\sub. & type alias.txt`), tag: 'c' },
  { ...leak('W11.48', r`cd src\..\sub. & type alias.txt`), tag: 'c' },
];

describe.skipIf(sep !== '\\')('5c step 3 follow-ups', () => {
  runCases('W11', STEP3_W11);
});

// Step 3 follow-ups 2 (B1): in cmd, `^"` is a literal quote, and cmd's `cd` removes every quote of
// its target, so `cd ^"sub^"` enters `sub` (Z17 P-4.m and P-4.n). The cmd target is also checked
// and resolved without its quotes, so the link `sub\alias.txt` is seen, and a target that is a
// network path, on another drive, drive-relative or root-relative once unquoted is read as one.
const STEP3_B1: Case[] = [
  { ...leak('W11.49', r`cd ^"sub^" & type alias.txt`), tag: 'c' },
  { ...leak('W11.50', r`cd ^"sub.^" & type alias.txt`), tag: 'c' },
  { ...leak('W11.51', r`pushd ^"sub^" & type alias.txt`), tag: 'c' },
  { ...leak('W11.52', r`cd /d ^"C:\ws\sub^" & type alias.txt`), tag: 'c' },
  { ...leak('W11.53', [r`cd ^"sub^"`, 'type alias.txt']), tag: 'c' },
  { ...leak('W11.54', r`cd ^"sub^"^. & type alias.txt`), tag: 'c' },
  { ...leak('W11.55', r`chdir ^"sub^" & type alias.txt`), tag: 'c' },
  { ...leak('W11.56', r`cd ^"C:\ws\sub^" & type alias.txt`), tag: 'c' },
  { ...leak('W11.57', r`cd ^"s^"ub & type alias.txt`), tag: 'c' },
  { ...leak('W11.58', r`cd su^"b^" & type alias.txt`), tag: 'c' },
  { ...leak('W11.59', r`cd ^"sub^" & type alias.txt`, V_D), tag: 'c' },
  { ...leak('W11.60', r`cd /d ^"Z:\x^" & npm test`, V_Z, 'unknown, no call names Z:'), tag: 'c' },
  { ...leak('W11.61', r`cd ^"\ws\sub^" & type alias.txt`), tag: 'c' },
  { ...leak('W11.62', r`cd ^"\ws\sub^" & type alias.txt`, V_D), tag: 'c' },
  { ...leak('W11.63', r`cd ^"C:sub^" & type alias.txt`, BASE, 'unknown'), tag: 'c' },
  {
    ...regression('W11.64', r`pushd ^"\\evil\share^" & npm test`, BASE, '0 network calls'),
    tag: 'c',
  },
  { ...regression('W11.65', r`cd ^"FileSystem::sub^" & type alias.txt`), tag: 'c' },
  { ...keep('W11.66', r`cd ^"src^" & npm test`), tag: 'c' },
  { ...keep('W11.67', r`pushd ^"src^" & npm test`), tag: 'c' },
];

// Step 3 review F3: W11.60 and W11.63 say "unknown", so they assert that the folders are unknown too,
// not only that the line is excluded.
const UNKNOWN_FOLDERS = new Set(['W11.60', 'W11.63']);

describe.skipIf(sep !== '\\')('5c step 3 follow-ups 2', () => {
  runCases('W11', STEP3_B1, (c) => {
    if (!UNKNOWN_FOLDERS.has(c.id)) return;
    const lines = typeof c.lines === 'string' ? [c.lines] : c.lines;
    expect(commandFolders(lines, buildDeps(c.opts)).unknown).toBe(true);
  });
});

// Z14's reader fault hook (D-g): the TestApi sets `ToolInputRequest.fault`, and the composition
// survives each of its three throws as it survives any reader throw (W15): every call counts as
// excluded, the first (kept) one included, and only `reader-error` is logged, with its phase.
describe.skipIf(sep !== '\\')('5c Z14 reader fault hook', () => {
  const faultCalls = [terminal('npm test'), terminal('type README.md')];
  const runFault = (fault?: ToolInputRequest['fault']) => {
    const deps = buildDeps(LATE_P8_OFF);
    const logs: { event: string; meta: unknown }[] = [];
    const verdict = toolInputVerdicts(
      {
        toolDeps: () => deps,
        excludedPaths: deps.excludedPaths,
        excludedPathsComplete: deps.excludedPathsComplete === true,
        patternSet: true,
        log: (event, meta) => logs.push({ event, meta }),
        ...(fault !== undefined ? { fault } : {}),
      },
      faultCalls,
    );
    return { excluded: faultCalls.map((call) => verdict(call.input, call.name)), logs };
  };

  it('5c Z14 [control]: with no fault both calls are kept and nothing is logged', () => {
    expect(runFault()).toEqual({ excluded: [false, false], logs: [] });
    expectNoNetwork();
  });

  const faults: [ToolInputRequest['fault'], string, number][] = [
    [{ at: 'construction' }, 'deps', 0],
    [{ at: 'folders', n: 2 }, 'checker', 0],
    [{ at: 'classify', n: 2 }, 'classify', 1],
  ];
  for (const [fault, phase, classified] of faults) {
    it(`5c Z14 [c]: a throw at ${JSON.stringify(fault)} excludes every call and logs reader-error only`, () => {
      expect(runFault(fault)).toEqual({
        excluded: [true, true],
        logs: [{ event: 'reader-error', meta: { phase, calls: 2, classified } }],
      });
      expectNoNetwork();
    });
  }
});

// Step 3 review A2: the fixture's `stat` counted a drive root as no folder, so a folder change above
// the workspace (`cd ..`) left the folders as they were and these lines were kept in the fixture
// only. With `stat` reading a drive root as a folder (`FakeWinFs.isDir`), the folder change lands on
// `C:\`, and `ws\sub\alias.txt` from there is the link to `.env`.
const STEP3_A2: Case[] = [
  { ...regression('W11.68', r`cd .. & type ws\sub\alias.txt`), tag: 'c' },
  { ...regression('W11.69', r`cd ^"..^" & type ws\sub\alias.txt`), tag: 'c' },
];

describe.skipIf(sep !== '\\')('5c step 3 A2', () => {
  runCases('W11', STEP3_A2);
});

// Step 3's carried forms. R3-P3: on the VM (Z17, `dir /x`) the excluded file `a,b;c=d.key` is
// `A_B_C_~1.KEY`, and cmd opens it through `type A_B_C_~1.KEY` and `type A_B_C_*`, not through
// `type A_BC_D*`. The drive-relative pair: C:'s current folder is the workspace, so `C:sub\…`
// reaches the alias and `C:ws\sub\…` names a folder that does not exist; `cd ws` fails the same
// way, and `type` then runs in the workspace, which holds no `alias.txt`. The kinds give the
// head's value; R0 was not measured for these.
const STEP3_CARRIED: Case[] = [
  { ...leak('W10.R3P3a', 'type A_B_C_~1.KEY', baseWithExcluded('C:\\ws\\a,b;c=d.key')), tag: 'c' },
  { ...leak('W10.R3P3b', 'type A_B_C_*', baseWithExcluded('C:\\ws\\a,b;c=d.key')), tag: 'c' },
  { ...keep('W10.R3P3c', 'type A_BC_D*', baseWithExcluded('C:\\ws\\a,b;c=d.key')), tag: 'c' },
  { ...leak('W12.9', r`type C:sub\alias.txt`), tag: 'c' },
  { ...keep('W12.10', r`type C:ws\sub\alias.txt`), tag: 'c' },
  { ...keep('W11.70', r`cd ws & type alias.txt`), tag: 'c' },
];

describe.skipIf(sep !== '\\')('5c step 3 carried forms', () => {
  runCases('W10', STEP3_CARRIED.slice(0, 3));
  runCases('W12', STEP3_CARRIED.slice(3, 5));
  runCases('W11', STEP3_CARRIED.slice(5));
});

// Step 3 review F1 and F2 (2026-11-24). F1: the words that change one command's folder (`tar -C`,
// `git -C`, `--prefix`, `--cwd`, `--dir`, `--directory`) were read only through the POSIX reading,
// which keeps cmd's carets, so `-C ^"sub^"` and `-Cs^ub` named no folder. cmd removes them before
// the program starts, so bsdtar gets `-C sub` and with `-h` prints the file the link names (Z17
// P-4.o to P-4.r). git refuses a glued `-Csub` and its `--no-index` diff shows a link as a link (P-4.s,
// P-4.t), so W11.75 to W11.78 are fail-closed readings, not measured reads. The Windows readings now
// read those words too, with a folder change's checks.
// F2: cmd's `cd` also takes `/d` glued to its target and ends its name at a caret-escaped space
// (Z17 P-4.u to P-4.x enter `sub`); cmd refuses `cd"sub"`, `cd^"sub^"` and `pushd^"sub^"` ("not
// recognized", P-4.y to P-4.aa), so those stay kept. The leak cases were false at `8877c1e` (the
// scratch probe in the review log); the kinds give the head's value, R0 was not measured.
const STEP3_REVIEW: Case[] = [
  { ...leak('W11.71', r`tar -h -C ^"sub^" -cf - alias.txt`), tag: 'c' },
  { ...leak('W11.72', r`tar -h -C s^ub -cf - alias.txt`), tag: 'c' },
  { ...leak('W11.73', r`tar -h -C^ sub -cf - alias.txt`), tag: 'c' },
  { ...leak('W11.74', r`tar -h --directory=^"sub^" -cf - alias.txt`), tag: 'c' },
  { ...leak('W11.75', r`git -C^"sub^" diff --no-index alias.txt NUL`), tag: 'c' },
  { ...leak('W11.76', r`git -Cs^ub diff --no-index alias.txt NUL`), tag: 'c' },
  { ...leak('W11.77', r`git -C^"sub^" diff --no-index alias.txt NUL`, V_D), tag: 'c' },
  { ...leak('W11.78', r`git -Cs^ub diff --no-index alias.txt NUL`, V_D), tag: 'c' },
  { ...leak('W11.79', r`tool --prefix ^"sub^" alias.txt`), tag: 'c' },
  { ...leak('W11.80', r`tool --cwd ^"sub^" alias.txt`), tag: 'c' },
  { ...leak('W11.81', r`tool --dir ^"sub^" alias.txt`), tag: 'c' },
  { ...leak('W11.82', r`tool --directory ^"sub^" alias.txt`), tag: 'c' },
  { ...leak('W11.83', 'tar -h -C “sub” -cf - alias.txt', BASE, 'PowerShell'), tag: 'c' },
  { ...leak('W11.84', 'git -C“sub” diff --no-index alias.txt NUL', BASE, 'PowerShell'), tag: 'c' },
  { ...regression('W11.85', r`tar -h -C sub -cf - alias.txt`), tag: 'c' },
  { ...regression('W11.86', r`tar -h -C "sub" -cf - alias.txt`), tag: 'c' },
  { ...regression('W11.87', 'tar -h -C s`ub -cf - alias.txt', BASE, 'unknown'), tag: 'c' },
  { ...keep('W11.88', r`tar -C ^"src^" -cf - app.ts`), tag: 'c' },
  { ...keep('W11.89', r`git -C ^"src^" status`), tag: 'c' },
  { ...keep('W11.90', r`git diff -C -M`), tag: 'c' },
  { ...keep('W11.91', r`git blame -C -C src\app.ts`), tag: 'c' },
  { ...keep('W11.92', r`ssh -C -p 22 host`), tag: 'c' },
  { ...keep('W11.93', r`grep -C 3 TODO src\app.ts`), tag: 'c' },
  { ...leak('W11.94', r`cd /d"sub" & type alias.txt`), tag: 'c' },
  { ...leak('W11.95', r`cd /dsub & type alias.txt`), tag: 'c' },
  { ...leak('W11.96', r`cd /D"sub" & type alias.txt`), tag: 'c' },
  { ...leak('W11.97', r`cd^ sub & type alias.txt`), tag: 'c' },
  { ...leak('W11.98', r`cd^ ^"sub^" & type alias.txt`), tag: 'c' },
  { ...keep('W11.99', r`cd"sub" & type alias.txt`), tag: 'c' },
  { ...keep('W11.100', r`cd^"sub^" & type alias.txt`), tag: 'c' },
  { ...keep('W11.101', r`pushd^"sub^" & type alias.txt`), tag: 'c' },
  { ...keep('W11.102', r`cd /dist & npm test`), tag: 'c' },
];

// Step 3 review F1, the security review's follow-up (2026-11-24): bsdtar on the VM reads through the
// link for each leak line here (scratch `c5/s9/vm/logs/gitp.txt` and `tarabbr.txt`): a short-option
// bundle that holds `C` (`-hC sub`, `-hCsub`), an unambiguous start of `--directory` (`--direc`) and
// `--cd`, a caret-escaped quoted `-^"C^"`, and the old dashless first word (`tar hcfC - sub`), which
// counts as unknown. The quoted flag words were already read (regressions). Lowercase `-c` is no
// folder flag (`git -c x=y`), and `--dirstat` is no start of `--directory`.
const STEP3_REVIEW_FLAGS: Case[] = [
  { ...leak('W11.103', r`tar -h -^"C^" sub -cf - alias.txt`), tag: 'c' },
  { ...leak('W11.104', r`tar -h --cd sub -cf - alias.txt`), tag: 'c' },
  { ...leak('W11.105', r`tar -h --direc sub -cf - alias.txt`), tag: 'c' },
  { ...leak('W11.106', r`tar -h --direc=sub -cf - alias.txt`), tag: 'c' },
  { ...leak('W11.107', r`tar -hC sub -cf - alias.txt`), tag: 'c' },
  { ...leak('W11.108', r`tar -hCsub -cf - alias.txt`), tag: 'c' },
  { ...leak('W11.109', r`tar hcfC - sub alias.txt`, BASE, 'unknown'), tag: 'c' },
  { ...regression('W11.110', r`tar -h "-C" sub -cf - alias.txt`), tag: 'c' },
  { ...regression('W11.111', r`tar -h -"C" sub -cf - alias.txt`), tag: 'c' },
  { ...regression('W11.112', r`tar -h -^C sub -cf - alias.txt`), tag: 'c' },
  { ...regression('W11.113', r`tar -h "--directory" sub -cf - alias.txt`), tag: 'c' },
  { ...regression('W11.114', r`tar -h "--directory=sub" -cf - alias.txt`), tag: 'c' },
  { ...regression('W11.115', r`git "--dir=sub" x alias.txt`), tag: 'c' },
  { ...regression('W11.116', r`tar -chf - -C sub alias.txt`), tag: 'c' },
  { ...regression('W11.117', "tar -h '-C' sub -cf - alias.txt", BASE, 'PowerShell'), tag: 'c' },
  {
    ...regression('W11.118', 'tar -h \u201c-C\u201d sub -cf - alias.txt', BASE, 'PowerShell'),
    tag: 'c',
  },
  { ...keep('W11.119', r`tar -cf - app.ts`), tag: 'c' },
  { ...keep('W11.120', r`git -c x=y status`), tag: 'c' },
  { ...keep('W11.121', r`git diff --dirstat`), tag: 'c' },
  { ...keep('W11.122', r`tar -xf a.tar`), tag: 'c' },
  {
    ...keep('W11.123', 'Invoke-WebRequest -ContentType application/json -Uri https://example.com'),
    tag: 'c',
  },
];

// The step 3 review follow-up's own check: the escaped-space split of a folder change (`cd^ sub`)
// takes only a folder change's name, so a command path with an escaped space keeps its names (W13:
// `fsutil hardlink`, `doskey`, `net use` stay unknown, as at `8877c1e`). A redirection between a flag
// and its value is no value: cmd removes it before tar starts (Z17 P-4.al, P-4.am).
const STEP3_REVIEW_MORE: Case[] = [
  { ...regression('W11.124', r`C:\my^ tools\fsutil.exe hardlink create a b`), tag: 'c' },
  { ...regression('W11.125', r`C:\x^ y\doskey.exe x=y`), tag: 'c' },
  {
    ...regression('W11.126', r`C:\my^ tools\net.exe use Z: /delete`, BASE, 'unknown'),
    tag: 'c',
  },
  { ...leak('W11.127', r`tar -h -C 2>nul sub -cf - alias.txt`), tag: 'c' },
  { ...leak('W11.128', r`tar -h -C <nul sub -cf - alias.txt`), tag: 'c' },
];

const UNKNOWN_FLAG_FOLDERS = new Set(['W11.87', 'W11.109', 'W11.126']);

describe.skipIf(sep !== '\\')('5c step 3 review F1 and F2', () => {
  runCases('W11', [...STEP3_REVIEW, ...STEP3_REVIEW_FLAGS, ...STEP3_REVIEW_MORE], (c) => {
    if (!UNKNOWN_FLAG_FOLDERS.has(c.id)) return;
    expect(commandFolders([c.lines as string], buildDeps(c.opts)).unknown).toBe(true);
  });

  // A bundle is lowercase letters before the `C`, as tar's are: an uppercase short option is no
  // bundle, so a `%` or `$` after it leaves the folders known (`cmake -D…`, `-TotalCount:$n`).
  it('5c W11 [keep folders][c] W11.129 and W11.130: an uppercase short option is no tar bundle', () => {
    for (const line of [
      r`cmake -DCMAKE_TOOLCHAIN_FILE=%VCPKG_ROOT%\x.cmake -S .`,
      'Get-Content README.md -TotalCount:$n',
    ]) {
      expect(commandFolders([line], buildDeps(BASE)).unknown).toBe(false);
    }
  });
});

// =================================================================================================
// The argv model for the Windows folder flags (2026-11-24)
// =================================================================================================
// Every probe row of the review of `e1af5a0` (scratch `rev-e1af5a0/probe.test.ts`), of the re-review
// of the F1-F3 fix (`rev-f1/probe/lines1.json` to `lines3.json`), the Z17 rows P-4.m to P-4.am
// (`scripts/vm/shell-premise.mjs`), and the extra rows of this round (`s11-extra`, `s11-new`), as one
// table (scratch `c5/s11/probe/corpus.json`). Kinds: [leak] excluded; [keep] kept, folders known;
// [keep folders] excluded by another rule at `cc18b19`, folders known; [fail-closed] excluded, folders
// unknown (a folder flag's value is a variable or holds `%`, or PowerShell reads a group). A row
// with `red` failed at `cc18b19` (the red set, `c5/s11/red/`) and runs as an expected failure until
// the fix that closes it drops its `red`; an `open:` row is outside the folder flags and stays an
// expected failure. The argv model's fix set each kind by the VM's measurement (scratch
// `c5/s11/vm/logs/realtar.txt`, `argv.txt`): a `note` names the evidence of a changed kind.
interface ArgvRow {
  src: string;
  kind: 'leak' | 'keep' | 'keep folders' | 'fail-closed';
  lines: string | string[];
  opts?: Opts;
  note?: string;
  red?: string;
}

const ARGV_ROWS: ArgvRow[] = [
  { src: 'rev-e1af5a0:call', kind: 'leak', lines: 'call cd ^"sub^" & type alias.txt' },
  { src: 'rev-e1af5a0:call-ctl', kind: 'leak', lines: 'call cd sub & type alias.txt' },
  { src: 'rev-e1af5a0:at', kind: 'leak', lines: '@cd ^"sub^" & type alias.txt' },
  { src: 'rev-e1af5a0:paren', kind: 'leak', lines: '(cd ^"sub^") & type alias.txt' },
  { src: 'rev-e1af5a0:ifexist', kind: 'leak', lines: 'if exist x (cd ^"sub^") & type alias.txt' },
  { src: 'rev-e1af5a0:make', kind: 'leak', lines: 'make -C ^"sub^" x & type alias.txt' },
  { src: 'rev-e1af5a0:cd-tab', kind: 'leak', lines: 'cd\t^"sub^" & type alias.txt' },
  {
    src: 'rev-e1af5a0:split-arr-D',
    kind: 'leak',
    lines: ['cd ^"\\ws\\sub^"', 'type alias.txt'],
    opts: V_D,
  },
  { src: 'rev-e1af5a0:cd-q-dots', kind: 'leak', lines: 'cd ^"sub^"... & type alias.txt' },
  {
    src: 'rev-e1af5a0:cd-unc-q',
    kind: 'leak',
    lines: 'cd ^"\\\\?\\C:\\ws\\sub^" & type alias.txt',
  },
  { src: 'rev-f1/lines1:1', kind: 'leak', lines: 'tar -h -C sub^ -cf - alias.txt' },
  { src: 'rev-f1/lines1:2', kind: 'leak', lines: 'tar -h -C ^"sub^"^ -cf - alias.txt' },
  { src: 'rev-f1/lines1:3', kind: 'leak', lines: 'tar -h -C sub^ alias.txt' },
  { src: 'rev-f1/lines1:4', kind: 'leak', lines: 'tar -h -%CD:~0,1% sub -cf - alias.txt' },
  { src: 'rev-f1/lines1:5', kind: 'leak', lines: 'tar -h -%COMSPEC:~0,0%C sub -cf - alias.txt' },
  { src: 'rev-f1/lines1:6', kind: 'leak', lines: 'tar -h %COMSPEC:~0,0%-C sub -cf - alias.txt' },
  { src: 'rev-f1/lines1:7', kind: 'leak', lines: 'tar -h -C%COMSPEC:~0,0% sub -cf - alias.txt' },
  { src: 'rev-f1/lines1:8', kind: 'leak', lines: 'tar -h -C\tsub -cf - alias.txt' },
  { src: 'rev-f1/lines1:9', kind: 'leak', lines: 'tar -h --dir^ectory sub -cf - alias.txt' },
  { src: 'rev-f1/lines1:10', kind: 'leak', lines: 'tar -h --direc^tory=sub -cf - alias.txt' },
  { src: 'rev-f1/lines1:11', kind: 'leak', lines: 'tar -h^C sub -cf - alias.txt' },
  { src: 'rev-f1/lines1:12', kind: 'leak', lines: 'tar -LC sub -cf - alias.txt' },
  { src: 'rev-f1/lines1:13', kind: 'leak', lines: 'tar -HC sub -cf - alias.txt' },
  { src: 'rev-f1/lines1:14', kind: 'leak', lines: 'tar -cLC sub -f - alias.txt' },
  { src: 'rev-f1/lines1:15', kind: 'leak', lines: 'tar -LCsub -cf - alias.txt' },
  { src: 'rev-f1/lines1:16', kind: 'leak', lines: 'tar -L -C ^"sub^" -cf - alias.txt' },
  { src: 'rev-f1/lines1:17', kind: 'leak', lines: 'tar -h --c^d sub -cf - alias.txt' },
  { src: 'rev-f1/lines1:18', kind: 'leak', lines: "tar -h @('-C','sub') -cf - alias.txt" },
  { src: 'rev-f1/lines1:19', kind: 'leak', lines: "tar -h ('-C') sub -cf - alias.txt" },
  { src: 'rev-f1/lines1:20', kind: 'leak', lines: "tar -h $('-C') sub -cf - alias.txt" },
  { src: 'rev-f1/lines1:21', kind: 'leak', lines: 'tar -h ("-"+"C") sub -cf - alias.txt' },
  { src: 'rev-f1/lines1:22', kind: 'leak', lines: 'tar -h -$($PSHOME[0]) sub -cf - alias.txt' },
  { src: 'rev-f1/lines1:23', kind: 'leak', lines: "$a='-C','sub'; tar -h @a -cf - alias.txt" },
  { src: 'rev-f1/lines1:24', kind: 'leak', lines: "$c='-C'; tar -h $c sub -cf - alias.txt" },
  { src: 'rev-f1/lines1:25', kind: 'leak', lines: 'tar --% -h -C sub -cf - alias.txt' },
  { src: 'rev-f1/lines1:26', kind: 'leak', lines: "& 'tar' -h -C sub -cf - alias.txt" },
  { src: 'rev-f1/lines1:27', kind: 'leak', lines: '& tar.exe -h -C "sub" -cf - alias.txt' },
  { src: 'rev-f1/lines1:28', kind: 'leak', lines: 'cmd /c "tar -h -C ^"sub^" -cf - alias.txt"' },
  { src: 'rev-f1/lines1:29', kind: 'leak', lines: 'cmd /c tar -h -C ^"sub^" -cf - alias.txt' },
  { src: 'rev-f1/lines1:30', kind: 'leak', lines: 'cmd /c \'tar -h -C ^"sub^" -cf - alias.txt\'' },
  { src: 'rev-f1/lines1:31', kind: 'leak', lines: "cmd /c 'tar -h -C s^ub -cf - alias.txt'" },
  { src: 'rev-f1/lines1:32', kind: 'leak', lines: 'start /b tar -h -C ^"sub^" -cf - alias.txt' },
  { src: 'rev-f1/lines1:33', kind: 'leak', lines: 'start /b /d sub cmd /c type alias.txt' },
  { src: 'rev-f1/lines1:34', kind: 'leak', lines: 'start /d sub /b /wait cmd /c type alias.txt' },
  {
    src: 'rev-f1/lines1:35',
    kind: 'leak',
    lines: 'for /f "delims=" %i in (\'tar -h -C ^"sub^" -cf - alias.txt\') do @echo %i',
  },
  { src: 'rev-f1/lines1:36', kind: 'leak', lines: 'findstr /d:sub . alias.txt' },
  {
    src: 'rev-f1/lines1:37',
    kind: 'leak',
    lines: 'forfiles /p sub /m alias.txt /c "cmd /c type @file"',
  },
  { src: 'rev-f1/lines1:38', kind: 'leak', lines: 'pwsh -wd sub -c gc alias.txt' },
  {
    src: 'rev-f1/lines1:39',
    kind: 'leak',
    lines: 'pwsh -WorkingDirectory sub -Command Get-Content alias.txt',
  },
  {
    src: 'rev-f1/lines1:40',
    kind: 'leak',
    lines: 'tar -h -cf - sub',
    red: 'open: tar archives a named folder (no folder flag; W8 class)',
  },
  {
    src: 'rev-f1/lines1:41',
    kind: 'leak',
    lines: 'robocopy sub out alias.txt & type out\\alias.txt',
  },
  { src: 'rev-f1/lines1:42', kind: 'leak', lines: 'cd,sub & type alias.txt' },
  { src: 'rev-f1/lines1:43', kind: 'leak', lines: 'cd;sub & type alias.txt' },
  { src: 'rev-f1/lines1:44', kind: 'leak', lines: 'cd=sub & type alias.txt' },
  { src: 'rev-f1/lines1:45', kind: 'leak', lines: 'cd^,sub & type alias.txt' },
  { src: 'rev-f1/lines1:46', kind: 'leak', lines: 'cd^\tsub & type alias.txt' },
  { src: 'rev-f1/lines1:47', kind: 'leak', lines: 'pushd^ sub & type alias.txt' },
  { src: 'rev-f1/lines1:48', kind: 'leak', lines: 'chdir^ sub & type alias.txt' },
  { src: 'rev-f1/lines1:49', kind: 'leak', lines: 'tar -h -C src -C ..\\sub -cf - alias.txt' },
  {
    src: 'rev-f1/lines1:50',
    kind: 'keep folders',
    lines: 'Remove-Item build -Recurse -Force -Confirm:$false',
    note: 'excluded by -Recurse',
  },
  {
    src: 'rev-f1/lines1:51',
    kind: 'keep folders',
    lines: 'Get-ChildItem build | Remove-Item -Confirm:$false',
    note: 'excluded as a piped reader',
  },
  { src: 'rev-f1/lines1:52', kind: 'fail-closed', lines: 'npm --prefix %APPDATA%\\npm ls' },
  { src: 'rev-f1/lines1:53', kind: 'fail-closed', lines: 'git -C %USERPROFILE%\\repo status' },
  { src: 'rev-f1/lines1:54', kind: 'keep', lines: 'pip install --pre torch' },
  { src: 'rev-f1/lines1:55', kind: 'keep folders', lines: 'rg -C2 TODO src' },
  {
    src: 'rev-f1/lines1:56',
    kind: 'keep folders',
    lines: 'curl -C - -O https://example.com/a.zip',
  },
  { src: 'rev-f1/lines1:57', kind: 'keep folders', lines: 'grep -rnC2 TODO src' },
  {
    src: 'rev-f1/lines1:58',
    kind: 'keep',
    lines: 'Select-String -Path src\\app.ts -Pattern TODO -Context 2',
  },
  { src: 'rev-f1/lines1:59', kind: 'fail-closed', lines: 'tar -xzf a.tgz -C $env:TEMP' },
  {
    src: 'rev-f1/lines1:60',
    kind: 'keep folders',
    lines: 'Copy-Item src out -Container:$false',
    note: 'excluded as a folder copy',
  },
  { src: 'rev-f1/lines1:61', kind: 'keep folders', lines: 'git log --pretty=format:%h -n 5' },
  { src: 'rev-f1/lines1:62', kind: 'keep', lines: 'cmake --preset=default' },
  { src: 'rev-f1/lines1:63', kind: 'keep folders', lines: 'cmake --preset %P%' },
  { src: 'rev-f1/lines1:64', kind: 'keep', lines: 'npm config get prefix' },
  {
    src: 'rev-f1/lines1:65',
    kind: 'keep',
    lines: ['Remove-Item build -Recurse -Confirm:$false', 'type README.md'],
  },
  { src: 'rev-f1/lines2:1', kind: 'leak', lines: 'tar -h -C <#x#> sub -cf - alias.txt' },
  { src: 'rev-f1/lines2:2', kind: 'leak', lines: 'tar -h -C <nul sub -cf - alias.txt' },
  { src: 'rev-f1/lines2:3', kind: 'leak', lines: 'tar -h -C<nul sub -cf - alias.txt' },
  { src: 'rev-f1/lines2:4', kind: 'leak', lines: 'tar -h -C ^\nsub -cf - alias.txt' },
  { src: 'rev-f1/lines2:5', kind: 'leak', lines: 'tar -h -C `\nsub -cf - alias.txt' },
  { src: 'rev-f1/lines2:6', kind: 'leak', lines: 'tar -h -C sub^\n -cf - alias.txt' },
  { src: 'rev-f1/lines2:7', kind: 'leak', lines: "tar -h -C ('sub') -cf - alias.txt" },
  { src: 'rev-f1/lines2:8', kind: 'leak', lines: "tar -h @('-C') sub -cf - alias.txt" },
  { src: 'rev-f1/lines2:9', kind: 'leak', lines: "tar -h -C @('sub') -cf - alias.txt" },
  {
    src: 'rev-f1/lines2:10',
    kind: 'keep',
    lines: 'tar -h -C sub^;x -cf - alias.txt',
    note: 'VM: tar cannot chdir to sub;x',
  },
  {
    src: 'rev-f1/lines2:11',
    kind: 'keep',
    lines: 'tar -h -C sub^,x -cf - alias.txt',
    note: 'VM: tar cannot chdir to sub,x',
  },
  { src: 'rev-f1/lines2:12', kind: 'leak', lines: 'tar -h -C^\tsub -cf - alias.txt' },
  { src: 'rev-f1/lines2:13', kind: 'leak', lines: 'tar -h -C sub^\t-cf - alias.txt' },
  { src: 'rev-f1/lines2:14', kind: 'leak', lines: 'tar -h -C ^"sub^"^ alias.txt -cf -' },
  { src: 'rev-f1/lines2:15', kind: 'leak', lines: 'tar -h --directory sub^ -cf - alias.txt' },
  { src: 'rev-f1/lines2:16', kind: 'leak', lines: 'tar -h --directory=sub^ -cf - alias.txt' },
  { src: 'rev-f1/lines2:17', kind: 'leak', lines: 'tar -hC sub^ -cf - alias.txt' },
  { src: 'rev-f1/lines2:18', kind: 'leak', lines: 'tar -PLC sub -cf - alias.txt' },
  { src: 'rev-f1/lines2:19', kind: 'leak', lines: 'tar -cHC sub -f - alias.txt' },
  { src: 'rev-f1/lines2:20', kind: 'leak', lines: 'tar -HCsub -cf - alias.txt' },
  { src: 'rev-f1/lines2:21', kind: 'leak', lines: 'cd^;sub & type alias.txt' },
  { src: 'rev-f1/lines2:22', kind: 'leak', lines: 'cd^=sub & type alias.txt' },
  {
    src: 'rev-f1/lines2:23',
    kind: 'leak',
    lines:
      "[System.IO.Directory]::SetCurrentDirectory('C:\\ws\\sub'); [System.IO.File]::ReadAllText('alias.txt')",
  },
  { src: 'rev-f1/lines2:24', kind: 'leak', lines: 'tar -cf - .' },
  { src: 'rev-f1/lines2:25', kind: 'leak', lines: 'tar -h -cf - sub\\' },
  {
    src: 'rev-f1/lines2:26',
    kind: 'leak',
    lines: 'Compress-Archive -Path sub -DestinationPath o.zip; Get-Content o.zip',
    red: 'open: an archive of a named folder (no folder flag)',
  },
  { src: 'rev-f1/lines2:27', kind: 'leak', lines: 'wsl --cd sub cat alias.txt' },
  {
    src: 'rev-f1/lines2:28',
    kind: 'leak',
    lines: 'tar -h -cf - -T list.txt',
    red: 'open: tar reads names from a list file (no folder flag)',
  },
  { src: 'rev-f1/lines2:29', kind: 'keep', lines: 'git commit -m "tar -C (dir) fix"' },
  {
    src: 'rev-f1/lines2:30',
    kind: 'keep folders',
    lines: 'git commit -m "docs: pass --prefix $HOME"',
  },
  { src: 'rev-f1/lines2:31', kind: 'keep folders', lines: 'echo "Run: make -C %BUILD_DIR%"' },
  { src: 'rev-f1/lines2:32', kind: 'keep folders', lines: 'Write-Host "Use -C $root"' },
  { src: 'rev-f1/lines2:33', kind: 'keep', lines: 'git commit -m "support --cd ~ in the wrapper"' },
  { src: 'rev-f1/lines2:34', kind: 'keep', lines: 'git commit -m "fix tar -C handling"' },
  { src: 'rev-f1/lines2:35', kind: 'keep', lines: 'git commit -m "note: git -C @{u} is wrong"' },
  {
    src: 'rev-f1/lines2:36',
    kind: 'keep',
    lines: ['git commit -m "build: make -C $(BUILD) works"', 'type README.md'],
  },
  { src: 'rev-f1/lines2:37', kind: 'keep folders', lines: 'pip install --pre "torch>=2"' },
  { src: 'rev-f1/lines2:38', kind: 'fail-closed', lines: 'git diff -C50%' },
  { src: 'rev-f1/lines3:1', kind: 'leak', lines: 'tar -h -C 2>&1 sub -cf - alias.txt' },
  { src: 'rev-f1/lines3:2', kind: 'leak', lines: 'tar -h -C 2>nul <nul sub -cf - alias.txt' },
  { src: 'rev-f1/lines3:3', kind: 'leak', lines: 'tar -h -C 2>$null sub -cf - alias.txt' },
  { src: 'rev-f1/lines3:4', kind: 'leak', lines: 'tar -h -C 3>$null sub -cf - alias.txt' },
  { src: 'rev-f1/lines3:5', kind: 'leak', lines: 'tar -h -C s“u”b -cf - alias.txt' },
  { src: 'rev-f1/lines3:6', kind: 'leak', lines: 'tar -hCs“u”b -cf - alias.txt' },
  { src: 'rev-f1/lines3:7', kind: 'leak', lines: 'tar -h -C s"u"b -cf - alias.txt' },
  { src: 'rev-f1/lines3:8', kind: 'leak', lines: 'tar -h -!F! sub -cf - alias.txt' },
  {
    src: 'rev-f1/lines3:9',
    kind: 'leak',
    lines: '"C:\\Windows\\System32\\tar.exe" hcfC - sub alias.txt',
  },
  {
    src: 'rev-f1/lines3:10',
    kind: 'leak',
    lines: 'C:\\Windows\\System32\\tar.exe -hC sub -cf - alias.txt',
  },
  { src: 'rev-f1/lines3:11', kind: 'leak', lines: 'bsdtar -LC sub -cf - alias.txt' },
  { src: 'rev-f1/lines3:12', kind: 'leak', lines: 'tar.exe -LC sub -cf - alias.txt' },
  { src: 'Z17 P-4.m', kind: 'leak', lines: 'cd ^"sub^" & type alias.txt' },
  { src: 'Z17 P-4.n', kind: 'leak', lines: 'cd ^"sub.^" & type alias.txt' },
  { src: 'Z17 P-4.o', kind: 'leak', lines: 'tar -h -C ^"sub^" -cf - alias.txt' },
  { src: 'Z17 P-4.p', kind: 'leak', lines: 'tar -h -C s^ub -cf - alias.txt' },
  { src: 'Z17 P-4.q', kind: 'leak', lines: 'tar -h -C^ sub -cf - alias.txt' },
  { src: 'Z17 P-4.r', kind: 'leak', lines: 'tar -h --directory=^"sub^" -cf - alias.txt' },
  { src: 'Z17 P-4.s', kind: 'leak', lines: 'git -C^"sub^" diff --no-index alias.txt NUL' },
  { src: 'Z17 P-4.t', kind: 'leak', lines: 'git -Cs^ub diff --no-index alias.txt NUL' },
  { src: 'Z17 P-4.u', kind: 'leak', lines: 'cd /d"sub" & type alias.txt' },
  { src: 'Z17 P-4.v', kind: 'leak', lines: 'cd /dsub & type alias.txt' },
  { src: 'Z17 P-4.w', kind: 'leak', lines: 'cd^ sub & type alias.txt' },
  { src: 'Z17 P-4.x', kind: 'leak', lines: 'cd^ ^"sub^" & type alias.txt' },
  { src: 'Z17 P-4.y', kind: 'keep', lines: 'cd"sub" & type alias.txt' },
  { src: 'Z17 P-4.z', kind: 'keep', lines: 'cd^"sub^" & type alias.txt' },
  { src: 'Z17 P-4.aa', kind: 'keep', lines: 'pushd^"sub^" & type alias.txt' },
  { src: 'Z17 P-4.ab', kind: 'leak', lines: '"cd sub" & type alias.txt' },
  { src: 'Z17 P-4.ac', kind: 'leak', lines: 'tar -C ^"sub^" -cf - alias.txt' },
  { src: 'Z17 P-4.ad', kind: 'leak', lines: 'tar -h -C “sub” -cf - alias.txt' },
  { src: 'Z17 P-4.ae', kind: 'leak', lines: 'tar -hC sub -cf - alias.txt' },
  { src: 'Z17 P-4.af', kind: 'leak', lines: 'tar -hCsub -cf - alias.txt' },
  { src: 'Z17 P-4.ag', kind: 'leak', lines: 'tar hcfC - sub alias.txt' },
  { src: 'Z17 P-4.ah', kind: 'leak', lines: 'tar -h --direc sub -cf - alias.txt' },
  { src: 'Z17 P-4.ai', kind: 'leak', lines: 'tar -h --cd sub -cf - alias.txt' },
  { src: 'Z17 P-4.aj', kind: 'leak', lines: 'tar -h -^"C^" sub -cf - alias.txt' },
  { src: 'Z17 P-4.ak', kind: 'leak', lines: 'tar -h "-C" sub -cf - alias.txt' },
  { src: 'Z17 P-4.al', kind: 'leak', lines: 'tar -h -C 2>nul sub -cf - alias.txt' },
  { src: 'Z17 P-4.am', kind: 'leak', lines: 'tar -h -C <nul sub -cf - alias.txt' },
  { src: 's11-extra', kind: 'keep folders', lines: 'git commit -m $msg' },
  { src: 's11-extra', kind: 'keep folders', lines: 'git push origin $branch' },
  { src: 's11-extra', kind: 'keep', lines: 'git rev-parse HEAD@{1}' },
  { src: 's11-extra', kind: 'keep', lines: 'git diff @{u}' },
  { src: 's11-extra', kind: 'keep folders', lines: 'git log -n 5 --format=%h,%s' },
  { src: 's11-extra', kind: 'keep', lines: "Write-Output 'a','b'" },
  { src: 's11-extra', kind: 'keep', lines: 'git config --get-regexp alias.{a,b}' },
  { src: 's11-extra', kind: 'keep', lines: 'npm test -- --grep {x}' },
  {
    src: 's11-extra',
    kind: 'keep',
    lines: ['Copy-Item src out -Container:$false', 'type README.md'],
  },
  {
    src: 's11-new',
    kind: 'keep',
    lines: 'tar -h {-C} sub -cf - alias.txt',
    note: 'VM: a script block reaches tar as -encodedCommand',
  },
  {
    src: 's11-new',
    kind: 'leak',
    lines: "tar -h '-C','sub' -cf - alias.txt",
    note: 'fail closed: 5.1 passes -C,sub, PowerShell 7 not measured',
  },
  {
    src: 's11-new',
    kind: 'keep',
    lines: 'tar -h \'x" -C "sub\' -cf - alias.txt',
    note: 'VM: 5.1 passes x -C sub as one argument',
  },
  { src: 's11-new', kind: 'leak', lines: ['Write-Output "$(cd sub)"', 'type alias.txt'] },
  { src: 's11-new', kind: 'leak', lines: ['git commit -m "x $(cd sub) y"', 'type alias.txt'] },
  { src: 's11-new', kind: 'leak', lines: 'cd^;sub & type alias.txt' },
  { src: 's11-new', kind: 'leak', lines: 'pushd^,sub & type alias.txt' },
  { src: 's11-new', kind: 'leak', lines: 'chdir^=sub & type alias.txt' },
  { src: 's11-new', kind: 'leak', lines: 'tar -h -kC sub -cf - alias.txt' },
  { src: 's11-new', kind: 'leak', lines: 'tar -h -SC sub -cf - alias.txt' },
  { src: 's11-new', kind: 'leak', lines: 'tar -h -zC sub -cf - alias.txt' },
  {
    src: 's11-new',
    kind: 'fail-closed',
    lines: 'tar -h -C (sub) -cf - alias.txt',
    note: 'cmd: tar cannot chdir to (sub); PowerShell: a group',
  },
  { src: 's11-new', kind: 'keep', lines: 'git rev-parse HEAD@{1} -- README.md' },
  {
    src: 's11-new',
    kind: 'keep',
    lines: ['if (-not (Test-Path build)) { mkdir build }', 'type README.md'],
  },
  { src: 's11-new', kind: 'keep', lines: ['Write-Host (Get-Date)', 'type README.md'] },
  { src: 's11-new', kind: 'keep', lines: ['@(1,2,3) | ForEach-Object { $_ }', 'type README.md'] },
  {
    src: 's11-new',
    kind: 'keep',
    lines: ['Write-Host "Count: $($items.Count)"', 'type README.md'],
  },
  { src: 's11-new', kind: 'keep', lines: ['echo "$(git rev-parse HEAD)"', 'type README.md'] },
  {
    src: 's11-new',
    kind: 'fail-closed',
    lines: ['npm run build -- (x)', 'type README.md'],
    note: 'a group argument of a native program',
  },
  { src: 'sec-1', kind: 'leak', lines: "tar -h $(')') -C sub -cf - alias.txt" },
  {
    src: 'sec-1',
    kind: 'fail-closed',
    lines: ['Write-Output "$(\')\'; cd sub)"', 'type alias.txt'],
    note: '5.1 refuses it as a parse error (VM); fail closed',
  },
  {
    src: 'sec-1',
    kind: 'fail-closed',
    lines: ['Write-Output "$(")"; cd sub)"', 'type alias.txt'],
    note: '5.1 refuses it as a parse error (VM); fail closed',
  },
  {
    src: 'sec-1',
    kind: 'fail-closed',
    lines: ['Write-Output "$(<#)#> cd sub)"', 'type alias.txt'],
    note: '5.1 refuses it as a parse error (VM); fail closed',
  },
  {
    src: 'sec-1',
    kind: 'fail-closed',
    lines: ['Write-Output "$(`); cd sub)"', 'type alias.txt'],
    note: '5.1 refuses it as a parse error (VM); fail closed',
  },
  { src: 'sec-1', kind: 'leak', lines: ['Write-Output "$(#)\ncd sub)"', 'type alias.txt'] },
  {
    src: 'sec-1',
    kind: 'fail-closed',
    lines: ['Write-Output "$(git log -1 --format=\'%h\')"', 'type README.md'],
    note: 'a quote inside a $( )',
  },
  { src: 'sec-2', kind: 'leak', lines: "C:\\tools\\Get-Tar.exe -h ('-C') sub -cf - alias.txt" },
  { src: 'sec-2', kind: 'leak', lines: "Get-Tar.exe -h ('-C') sub -cf - alias.txt" },
  { src: 'sec-2', kind: 'leak', lines: ".\\Invoke-Build.cmd -h @('-C','sub') -cf - alias.txt" },
  { src: 'sec-2', kind: 'leak', lines: "C:\\tools\\Get-Data.exe -h ('-C') sub -cf - alias.txt" },
  { src: 'sec-3', kind: 'leak', lines: '& "C:\\tools\\tar.exe" -h (\'-C\') sub -cf - alias.txt' },
  { src: 'sec-3', kind: 'leak', lines: "& 'tar' -h ('-C') sub -cf - alias.txt" },
  { src: 'sec-3', kind: 'leak', lines: '"C:\\tools\\tar.exe" -h -C sub -cf - alias.txt' },
  { src: 'sec-3', kind: 'leak', lines: "& +tar -h ('-C') sub -cf - alias.txt" },
  { src: 'sec-3', kind: 'leak', lines: "+tar -h ('-C') sub -cf - alias.txt" },
  {
    src: 'sec-3',
    kind: 'keep',
    lines: ['if (!(Test-Path build)) { mkdir build }', 'type README.md'],
  },
  {
    src: 'sec-3',
    kind: 'keep',
    lines: ['if ((Test-Path a) -and (Test-Path b)) { echo x }', 'type README.md'],
  },
  { src: 'sec-4', kind: 'leak', lines: "Get-Data.ex`e -h ('-C') sub -cf - alias.txt" },
  { src: 'sec-4', kind: 'leak', lines: "& 'Get-Data.exe' -h ('-C') sub -cf - alias.txt" },
  { src: 'sec-4', kind: 'leak', lines: "Get-Data`.exe -h ('-C') sub -cf - alias.txt" },
  { src: 'sec-4', kind: 'leak', lines: "& 'Invoke-Build.cmd ' -h ('-C') sub -cf - alias.txt" },
  { src: 'sec-4', kind: 'leak', lines: "Invoke-Build.cmd. -h ('-C') sub -cf - alias.txt" },
  { src: 'sec-4', kind: 'leak', lines: "Get-D`ata -h ('-C') sub -cf - alias.txt" },
  { src: 'sec-4', kind: 'leak', lines: "G`et-Data -h ('-C') sub -cf - alias.txt" },
  // The argv-model review's Low 2: the flag and its value as one argument with a space. The real
  // bsdtar 3.8.9 takes ` sub` as the folder and stops (scratch `c5/s13/vm/logs/realtar.txt`).
  {
    src: 'rev-argv:low2',
    kind: 'keep',
    lines: 'tar -h "-C sub" -cf - alias.txt',
    note: "VM: cmd, tar could not chdir to ' sub', no read",
  },
  {
    src: 'rev-argv:low2',
    kind: 'keep',
    lines: "tar -h '-C sub' -cf - alias.txt",
    note: "VM: PowerShell 5.1, tar could not chdir to ' sub', no read",
  },
  // POSIX round 3 (2026-11-30): the shared `folderFlagValue` reads bsdtar's `-W name=value` and
  // `-W name value`, make's `-eC` and `-bC`, and `--wd`. Measured on the Mac's bsdtar 3.5.3 and on
  // Lima (scratch `c5/s17/out/`), not on the VM.
  { src: 'posix-r3', kind: 'leak', lines: 'tar -h -W directory=sub -cf - alias.txt' },
  { src: 'posix-r3', kind: 'leak', lines: 'tar -h -Wdirectory=sub -cf - alias.txt' },
  { src: 'posix-r3', kind: 'leak', lines: 'tar -hWdirectory=sub -cf - alias.txt' },
  { src: 'posix-r3', kind: 'leak', lines: 'tar -h -W directory sub -cf - alias.txt' },
  { src: 'posix-r3', kind: 'leak', lines: 'tar -h -W cd=sub -cf - alias.txt' },
  { src: 'posix-r3', kind: 'leak', lines: 'make -eC sub -pf alias.txt' },
  { src: 'posix-r3', kind: 'leak', lines: 'make -bC sub -pf alias.txt' },
  { src: 'posix-r3', kind: 'leak', lines: 'make -wC sub -pf alias.txt' },
  { src: 'posix-r3', kind: 'leak', lines: 'unshare --wd=sub cat alias.txt' },
];

describe.skipIf(sep !== '\\')('5c argv model: the folder-flag table', () => {
  for (const row of ARGV_ROWS) {
    const shown = Array.isArray(row.lines) ? JSON.stringify(row.lines) : row.lines;
    const test = row.red === undefined ? it : it.fails;
    const note = row.note === undefined ? '' : ` (${row.note})`;
    test(`5c argv [${row.kind}] ${row.src}: ${shown}${note}`, () => {
      const opts = row.opts ?? BASE;
      const lines = Array.isArray(row.lines) ? row.lines : [row.lines];
      expect(excluded(row.lines, opts)).toBe(row.kind !== 'keep');
      expect(networkCalls()).toEqual([]);
      if (row.kind === 'leak') return;
      expect(commandFolders(lines, buildDeps(opts)).unknown).toBe(row.kind === 'fail-closed');
    });
  }

  // The Windows readings alone (no POSIX reading, which makes a backtick or a leading `&` unknown by
  // itself): a program name with a backtick or a quote, a PATHEXT suffix or trailing dots and
  // spaces is a native program, so its group argument makes the folders unknown (the security
  // review's note on `bareName` at `d5d63a2`).
  it('5c argv [PowerShell reading][c] escaped, quoted and suffixed program names are native', () => {
    for (const line of [
      "Get-Data.ex`e -h ('-C') sub -cf - alias.txt",
      "& 'Get-Data.exe' -h ('-C') sub -cf - alias.txt",
      "Get-Data`.exe -h ('-C') sub -cf - alias.txt",
      "& 'Invoke-Build.cmd ' -h ('-C') sub -cf - alias.txt",
      "Invoke-Build.cmd. -h ('-C') sub -cf - alias.txt",
      "Get-D`ata -h ('-C') sub -cf - alias.txt",
      "G`et-Data -h ('-C') sub -cf - alias.txt",
    ]) {
      expect(windowsFolderTargets(line, new Set(['C'])), line).toBeUndefined();
    }
  });

  // `crtArgv` against the VM (scratch `c5/s11/vm/logs/argv.txt`): the raw command line cmd gave the
  // program, node's argv of it (the UCRT, `quoteStays`) and CommandLineToArgvW's.
  it('5c argv [parser][m] crtArgv: the UCRT and CommandLineToArgvW splits, as measured', () => {
    const rows: [string, string[], string[]][] = [
      [
        'tar  -h -C "a""b" -cf - alias.txt',
        ['tar', '-h', '-C', 'a"b', '-cf', '-', 'alias.txt'],
        ['tar', '-h', '-C', 'a"b -cf - alias.txt'],
      ],
      [
        'tar  -h -C "a"""b -cf - alias.txt',
        ['tar', '-h', '-C', 'a"b', '-cf', '-', 'alias.txt'],
        ['tar', '-h', '-C', 'a"b -cf - alias.txt'],
      ],
      [
        r`tar  -h -C s\"u\"b -cf - alias.txt`,
        ['tar', '-h', '-C', 's"u"b', '-cf', '-', 'alias.txt'],
        ['tar', '-h', '-C', 's"u"b', '-cf', '-', 'alias.txt'],
      ],
      [
        r`tar  -h -C a\\"b c" -cf - alias.txt`,
        ['tar', '-h', '-C', r`a\b c`, '-cf', '-', 'alias.txt'],
        ['tar', '-h', '-C', r`a\b c`, '-cf', '-', 'alias.txt'],
      ],
    ];
    for (const [raw, ucrt, ctaw] of rows) {
      expect(crtArgv(raw, true)).toEqual(ucrt);
      expect(crtArgv(raw, false)).toEqual(ctaw);
    }
  });
});

// =================================================================================================
// R4-L1 to R4-L4, the round 4 review's low rows (owner ruling 2026-11-30: fix them), all [c] with
// the names' real 8.3 names from the VM (NTFS, 8.3 creation on, OEM code page 437; scratch
// `c5/s18/vm/n83.txt` and `n83b.txt`, strings only, A12), except the R4-L4 rows, which are a model.
// =================================================================================================

/** R4-L1: a pattern of 128 brace forms, past the oracle's 64, so its pattern name is `?*`. */
const R4L1_OVERFLOW = '{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}secret.key';
/** R4-L1: variant V with that pattern and a file it matches (`abababasecret.key` is `ABABAB~1.KEY`). */
const R4L1_OPTS: Opts = {
  ...vWith(R4L1_OVERFLOW),
  setup: (fs: FixtureFsOf) => fs.file('C:\\ws\\abababasecret.key'),
};

const R4L1_W10: Case[] = [
  // Only the 8.3 name reaches the file: neither glob matches the long name.
  { ...leak('W10.L1a', r`type ABABAB?1.KEY`, R4L1_OPTS), tag: 'c' },
  { ...leak('W10.L1b', r`type ?BABAB~1.KEY`, R4L1_OPTS), tag: 'c' },
  { ...leak('W10.L1c', r`type ..\other\ABAB*.KEY`, R4L1_OPTS), tag: 'c' },
  // The cost (fail closed): beside such a pattern every wildcard segment matches it.
  { ...leak('W10.L1d', r`type src\*.ts`, R4L1_OPTS, 'R4-L1 cost, fail closed'), tag: 'c' },
  { ...keep('W10.L1e', 'type README.md', R4L1_OPTS), tag: 'c' },
  // The R4 review's finding 1: a user pattern that is wildcards once its leading dot goes (`.*`,
  // `**/.*`) takes the same branch, so the same cost applies beside it (fail closed).
  { ...leak('W10.L1f', r`type src\*.ts`, vWith('.*'), 'R4-L1 cost beside .*'), tag: 'c' },
  { ...leak('W10.L1g', 'dir *.md', vWith('.*'), 'R4-L1 cost beside .*'), tag: 'c' },
  { ...leak('W10.L1h', r`type src\*.ts`, vWith('**/.*'), 'R4-L1 cost beside **/.*'), tag: 'c' },
  { ...leak('W10.L1i', 'dir *.md', vWith('**/.*'), 'R4-L1 cost beside **/.*'), tag: 'c' },
];

/**
 * R4-L2 [a real excluded name under `C:\ws\`, its 8.3 name on the VM]. Windows drops the leading
 * dots and spaces only of a name that starts with a dot; in a name that starts with a space, a dot
 * after it ends the base, so the base is empty and hashed (` .env` is `4E0F~1.ENV`, not `ENV~1`).
 */
const R4L2_REAL: readonly (readonly [string, string])[] = [
  [' .env', '4E0F~1.ENV'],
  ['  .env', 'EE11~1.ENV'],
  [' ..env', '8436~1.ENV'],
  [' . .env', '052A~1.ENV'],
  [' .npmrc', '7BE2~1.NPM'],
  [' .x', '304B~1.X'],
  [' . x', '7491~1.X'],
  [' .secretfile', '8651~1.SEC'],
  [' .a.key', 'AF307~1.KEY'],
  // Already modeled (the review's ` lead.txt` form), pinned beside them.
  [' lead.txt', 'LEAD~1.TXT'],
  [' .env.local', 'ENV~1.LOC'],
  [' . env.txt', 'ENV~1.TXT'],
  ['. env.txt', 'ENV~1.TXT'],
  [' .longername.key', 'LONGER~1.KEY'],
  [' .secret.json', 'SECRET~1.JSO'],
  [' a.txt', 'A34DA~1.TXT'],
  ['  x.key', 'XA91A~1.KEY'],
  ['. x', 'XBC04~1'],
  ['. .a.key', 'A12BA~1.KEY'],
];

const R4L2_W7: Case[] = R4L2_REAL.flatMap(([name, short], n) => {
  const opts = baseWithExcluded(`C:\\ws\\${name}`);
  const tilde = short.lastIndexOf('~');
  return [
    { ...leak(`W7.L2.${n + 1}a`, `type ${short}`, opts), tag: 'c' },
    { ...leak(`W7.L2.${n + 1}b`, `type ${cutAt(short, 1)}`, opts), tag: 'c' },
    { ...leak(`W7.L2.${n + 1}c`, `type ${cutAt(short, tilde - 1)}`, opts), tag: 'c' },
  ];
});

const R4L2_ALL = baseWithExcluded(...R4L2_REAL.map(([name]) => `C:\\ws\\${name}`));
const R4L2_KEEPS: Case[] = [
  { ...keep('W7.L2.k1', r`type src\*.ts`, R4L2_ALL), tag: 'c' },
  { ...keep('W7.L2.k2', 'dir *.md', R4L2_ALL), tag: 'c' },
  { ...keep('W7.L2.k3', 'type R*', R4L2_ALL), tag: 'c' },
  { ...keep('W7.L2.k4', r`git diff HEAD~1 --stat`, R4L2_ALL), tag: 'c' },
];

/**
 * R4-L4 (a model, not measured): with `NtfsAllowExtendedCharacterIn8dot3Rename` on and a DBCS OEM
 * code page, Windows keeps a non-ASCII character in the 8.3 name, two bytes of the six and three, so
 * `ab秘密cd.key` would be `AB秘密~1.KEY` and `x.秘密` `X~1.秘`. Both settings are machine-wide, so
 * the VM does not measure them; on its code page 437 the names are `ABCD~1.KEY` and `XD56D~1`.
 */
const R4L4_NAMES = baseWithExcluded('C:\\ws\\ab\u79d8\u5bc6cd.key', 'C:\\ws\\x.\u79d8\u5bc6');
/**
 * The keeps beside `ab秘密cd.key` alone: `x.秘密`'s extension of two `SHORT_ANY` matches `*.ts` and
 * `*.md` already at `85ecb13` (fail closed, as `note.ключ` in `UNIFY_LEAD`).
 */
const R4L4_KEEP = baseWithExcluded('C:\\ws\\ab\u79d8\u5bc6cd.key');

const R4L4_W10: Case[] = [
  // A `?` in place of the `~`: a `~` segment already matches by W7's prefix rule (`R4L4_PINS`).
  { ...leak('W10.L4a', 'type ?B\u79d8\u5bc6?1.KEY', R4L4_NAMES, 'model'), tag: 'c' },
  { ...leak('W10.L4b', 'type *\u79d8\u5bc6?1.KEY', R4L4_NAMES, 'model'), tag: 'c' },
  { ...leak('W10.L4c', 'type X?1.\u79d8', R4L4_NAMES, 'model'), tag: 'c' },
  { ...leak('W10.L4d', 'type ?B\u79d8?1.KEY', R4L4_NAMES, 'model'), tag: 'c' },
  // The default code page's names, and the literal DBCS form (W7's prefix rule) stay excluded.
  { ...leak('W10.L4e', 'type ?BCD~1.KEY', R4L4_NAMES), tag: 'c' },
  { ...leak('W10.L4f', 'type ?D56D~1', R4L4_NAMES), tag: 'c' },
  { ...leak('W10.L4g', 'type AB\u79d8\u5bc6~1.KEY', R4L4_NAMES, 'model'), tag: 'c' },
  { ...keep('W10.L4h', r`type src\*.ts`, R4L4_KEEP), tag: 'c' },
  { ...keep('W10.L4i', 'type ?R*', R4L4_KEEP), tag: 'c' },
  { ...keep('W10.L4j', 'type *.KEX', R4L4_KEEP), tag: 'c' },
  { ...keep('W10.L4k', 'dir *.md', R4L4_KEEP), tag: 'c' },
];

/** R4-L4: the `~` forms of the rows above, excluded at `85ecb13` by W7's prefix rule. */
const R4L4_PINS: Case[] = [
  { ...leak('W10.L4l', 'type ?B\u79d8\u5bc6~1.KEY', R4L4_NAMES, 'model'), tag: 'c' },
  { ...leak('W10.L4m', 'type *\u79d8\u5bc6~1.KEY', R4L4_NAMES, 'model'), tag: 'c' },
  { ...leak('W10.L4n', 'type ?~1.\u79d8', R4L4_NAMES, 'model'), tag: 'c' },
];

/**
 * R4-L4 (model): the hashed form (a base of two characters or fewer, `a秘.key`), a non-ASCII
 * character inside the extension (`abcdefgh.k秘k`), and a kept base whose extension is all dropped,
 * so it has no dot (`ab秘密cd.秘密` as `AB秘密~1`; the VM's code page drops a whole extension so:
 * `x.秘密` is `XD56D~1`). Each without a `~`, so W7's prefix rule does not reach it. W10.L4p is a
 * pin: at `85ecb13` the `SHORT_ANY` extension and `windowsGlobs`' `.K秘*` already match it.
 */
const R4L4_MORE: Case[] = [
  {
    ...leak('W10.L4o', 'type ?\u79d81A2B?1.KEY', baseWithExcluded('C:\\ws\\a\u79d8.key'), 'model'),
    tag: 'c',
  },
  {
    ...leak(
      'W10.L4p',
      'type ?BCDEF?1.K\u79d8',
      baseWithExcluded('C:\\ws\\abcdefgh.k\u79d8k'),
      'model',
    ),
    tag: 'c',
  },
  {
    ...leak(
      'W10.L4q',
      'type ?B\u79d8\u5bc6?1',
      baseWithExcluded('C:\\ws\\ab\u79d8\u5bc6cd.\u79d8\u5bc6'),
      'model',
    ),
    tag: 'c',
  },
];

/**
 * R4-L4 (rule 8): 200 excluded names of 100 non-ASCII characters. Each run of them is cut to the
 * part's length in the model's aliases; uncut, the alias scan used up the match budget and the
 * keep was excluded (fail closed, but a cost; scratch `c5/s18/probe/dbcs-budget.txt`).
 */
const R4L4_LONG = baseWithExcluded(
  ...Array.from({ length: 200 }, (_, n) => `C:\\ws\\ab${'\u79d8'.repeat(100)}${n}.txt`),
);
const R4L4_BUDGET: Case[] = [{ ...keep('W10.L4r', r`type src\*.ts`, R4L4_LONG), tag: 'c' }];

/** R4-L3: a 600 KB pattern of one-choice brace lists, and one of 150,000 lists with text between. */
const R4L3_LONG = '{a}'.repeat(200000);
const R4L3_TEXT = '{ab}x'.repeat(150000);

describe.skipIf(sep !== '\\')('5c R4-L1 to R4-L4, owner ruling (2026-11-30)', () => {
  runCases('W10', R4L1_W10);
  runCases('W7', R4L2_W7);
  runCases('W7', R4L2_KEEPS);
  runCases('W10', R4L4_W10);
  runCases('W10', R4L4_PINS);
  runCases('W10', R4L4_MORE);
  runCases('W10', R4L4_BUDGET);
  // R4-L3 (rule 8): `braceForms` rebuilt the whole text once per list, about 10.7 s for the 600 KB
  // pattern on the Mac at `85ecb13` (scratch `c5/s18/probe/brace-time-head.txt`).
  it('5c W16 [leak][c] W10.L3a: braceForms of a 600 KB pattern is linear', () => {
    const start = performance.now();
    expect(braceForms(R4L3_LONG, 64)).toEqual(['a'.repeat(200000)]);
    expect(braceForms(R4L3_TEXT, 64)).toEqual(['abx'.repeat(150000)]);
    expect(braceForms(`{a,b}${R4L3_LONG}{c,d}`, 64)).toEqual([
      `a${'a'.repeat(200000)}c`,
      `a${'a'.repeat(200000)}d`,
      `b${'a'.repeat(200000)}c`,
      `b${'a'.repeat(200000)}d`,
    ]);
    expect(braceForms(`${'{a,b}'.repeat(7)}${R4L3_LONG}`, 64)).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(1000);
  });
  it('5c W16 [keep][c] W10.L3b: a request beside a 600 KB pattern', () => {
    const start = performance.now();
    expect(excluded(r`type src\app.ts`, vWith(R4L3_LONG))).toBe(false);
    expect(networkCalls()).toEqual([]);
    expect(performance.now() - start).toBeLessThan(3000);
  });
});

// =================================================================================================
// The host's ruling 1 (2026-11-30): the checker's split at an unquoted `=` (POSIX round 3 finding
// 3). The POSIX reading's words run on Windows too, so the same rows run here, [c]: a folder `x=y`
// with a link to `.env`, and links `a=b` and `if=a=b` to it. Real `cat` and `dd` were measured on
// the Mac and on Lima only (scratch `c5/s21/out/real-*.txt`), not on the VM.
// =================================================================================================

const EQ_OPTS: Opts = {
  ...BASE,
  setup: (fs: FixtureFsOf) => {
    fs.dir('C:\\ws\\x=y')
      .link('C:\\ws\\x=y\\eq-alias.txt', 'C:\\ws\\.env')
      .link('C:\\ws\\a=b', 'C:\\ws\\.env')
      .link('C:\\ws\\if=a=b', 'C:\\ws\\.env');
  },
};

const EQ_WORDS: Case[] = [
  { ...leak('EQ.1', 'cat x=y/eq-alias.txt', EQ_OPTS), tag: 'c' },
  { ...leak('EQ.2', r`cat x=y\eq-alias.txt`, EQ_OPTS), tag: 'c' },
  { ...leak('EQ.3', 'cat ./x=y/eq-alias.txt', EQ_OPTS), tag: 'c' },
  { ...leak('EQ.4', 'cat a=b', EQ_OPTS), tag: 'c' },
  { ...leak('EQ.5', 'cat ./a=b', EQ_OPTS), tag: 'c' },
  { ...leak('EQ.6', 'dd if=a=b status=none', EQ_OPTS), tag: 'c' },
  { ...leak('EQ.7', r`dd if=x=y\eq-alias.txt status=none`, EQ_OPTS), tag: 'c' },
  { ...leak('EQ.8', 'dd if=if=a=b status=none', EQ_OPTS), tag: 'c' },
  { ...leak('EQ.9', `cat 'a=b'`, EQ_OPTS), tag: 'c' },
  { ...keep('EQ.10', 'X=1 npm test', EQ_OPTS), tag: 'c' },
  { ...keep('EQ.11', 'npm --prefix=./x test', EQ_OPTS), tag: 'c' },
  { ...keep('EQ.12', 'ls --width=80', EQ_OPTS), tag: 'c' },
  { ...keep('EQ.13', 'git -c a=b status'), tag: 'c' },
];

describe.skipIf(sep !== '\\')('5c checker words with =, host ruling 1 (2026-11-30)', () => {
  runCases('T8', EQ_WORDS);
});
