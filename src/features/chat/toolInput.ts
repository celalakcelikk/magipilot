// Whether a tool call's input names an excluded file (docs/plans/phase-4-tools.md T8, plan reviews
// P4T-R001, P4T-R003). vscode-free: the extension supplies the workspace roots, the pattern matcher
// and the file-system lookups, so the classification is tested with real files in vitest.
//
// This is the secondary check: the primary one is on the result side (the content net, also over
// search tools' prefixed lines). Shell syntax is open-ended, so where a command cannot be read with
// finite rules, the result counts as excluded (inspection round 1 and the automated security
// reviews of `085704d`, `c58d56c` and `ef80659`).
//
// A terminal's working folder is unknown to the provider (the user or an earlier chat may have
// changed it), so a command line's relative words are also checked from any folder, against the
// end of every excluded file's path, and under the folders that the conversation's own `cd`,
// `pushd`, `-C`, … name (docs/plans/phase-4-hardening.md AC6, plan reviews P4H-002 and P4H-003).
//
// Windows (`sep` is "\", docs/plans/phase-5-windows.md P3, P7; P8 is gone): a whole value that is a
// network path, and a `file:` URI with a host, count as excluded; paths, globs, roots and excluded
// files are compared with "\" read as "/"; an absolute glob is based on its root; a drive-relative
// value (`C:x`) is relative; a further reading of the words keeps "\" literal, so a quoted Windows
// path keeps its separators. A command line is read by the Windows readings too (phase 5c,
// `winCommands.ts`). POSIX runs the same code as before: every Windows step is gated on `WINDOWS`.
import { isAbsolute, join, parse, posix, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  globMatches,
  globToRegExp,
  isDriveRelative,
  isNetworkPath,
  withMatchBudget,
  chargeMatchWork,
  type MatchBudget,
} from '../../core/context/exclude';
import { DISK_CHANGED, STAT_FAILED } from '../../core/context/networkLinks';
import {
  assignsVariable,
  cmdDosWildcard,
  cmdEncodedOrStdinScript,
  cmdUnclosed,
  cmdVariable,
  cmdWords,
  commandNamesOf,
  encodedOrStdinScript,
  interpreterCommand,
  interpreterLine,
  networkShaped,
  pathForms,
  pipedReader,
  providerPath,
  psStringBuilding,
  psUnclosed,
  psVariable,
  psWords,
  segmentsTrimmed,
  shortAliases,
  shortAliasMatch,
  shortGroupOf,
  shortNameCommand,
  shortNameMatch,
  shortNamesOf,
  folderFlagValue,
  psCmdletWord,
  windowsCommands,
  windowsFolderTargets,
  windowsGlobs,
  windowsRecursive,
  type ShortAlias,
} from './winCommands';

export interface ToolInputDeps {
  /** Workspace folder paths (absolute). */
  roots: readonly string[];
  /** `magipilot.exclude` against a path, patterns only (no file-system lookup). */
  matches(path: string): boolean;
  /** The realpath of an existing entry; undefined when the path does not exist. */
  realpath(path: string): string | undefined;
  /** Whether an existing entry is a directory (false when it does not exist). */
  isDirectory?: (path: string) => boolean;
  /**
   * Every excluded file's path that the content net found, for wildcards and directory
   * arguments; `excludedPathsComplete` says whether it holds them all. Without both, a wildcard
   * or a directory argument counts as excluded.
   */
  excludedPaths?: ReadonlySet<string>;
  excludedPathsComplete?: boolean;
  /** The matcher's comparison form (case folding on darwin and win32). */
  key?: (text: string) => string;
  /**
   * Folders a command line may run in besides the roots: the ones that the conversation's command
   * calls change to (`commandFolders`). `foldersUnknown`: a change of folder could not be
   * resolved, so every command line counts as excluded (AC6 b).
   */
  commandFolders?: readonly string[];
  foldersUnknown?: boolean;
  /**
   * The names in an existing folder (undefined for anything else), so that a glob's matches are
   * checked by their realpath (inspection P4H-I003). Without it, globs are matched against the
   * excluded files only.
   */
  readdir?: (path: string) => string[] | undefined;
  /**
   * Whether a pattern is set, by policy Y's own test (`patternsSet` in `coverage.ts`: the raw list
   * length), for the Windows reader's tier A (docs/plans/phase-5c-windows-tools.md §3.3). On
   * Windows a missing value counts as `true` (fail closed); off Windows it is never read. Read by
   * W5 since phase 5c step 2 (d). Set by the composition of a request (`requestChecker`), from
   * `extension.ts`'s `toolInputRequestFor`.
   */
  patternSet?: boolean;
  /**
   * Windows (W7, phase-5c §3.3, step 2 milestone round 2): each `magipilot.exclude` pattern's last
   * segment that is not `**` (`.env*`, `*.pem`, `secrets`), compared by W7's short-name match and
   * W10's aliases beside the excluded names. Filled by `PathOracle.toolDeps`; off Windows it is
   * never read.
   */
  patternNames?: readonly string[];
  /**
   * Windows (W4 (b), docs/plans/phase-5c-windows-tools.md §3.5): a command line of the conversation
   * assigns a variable (W4 (c)'s forms, `assignsVariable`), so the variable words of every command
   * line are tier A. Set by the composition of a request (`requestChecker`); without it only the
   * checked line's own assignments count. Off Windows it is never read.
   */
  variablesAssigned?: boolean;
}

const MALFORMED = /[\n\r\0]/;

/**
 * W14: the `pathForms` of a whole non-command value without the whitespace, CR, LF and NUL at its
 * ends. None for text with content on more than one line. A loop, not `/\s+$/`, which is
 * quadratic on a long inner run.
 */
function windowsNameForms(value: string): string[] {
  const pad = (at: number): boolean => /[\s\0]/.test(value[at]!);
  let start = 0;
  let end = value.length;
  while (start < end && pad(start)) start++;
  while (end > start && pad(end - 1)) end--;
  const name = value.slice(start, end);
  if (/[\r\n]/.test(name)) return [];
  // The name itself too (R6): `pathForms` gives only the other forms. When it is the value, its
  // `check` is the caller's memoized one; the short-name match has not seen it yet.
  return [name, ...pathForms(name)];
}

/** "\\" is a separator (win32, or `npm run test:win32paths`). */
const WINDOWS = sep === '\\';
/** The options that make `isNetworkPath` read Windows paths. */
const NETWORK_OPTIONS = { backslashIsSeparator: WINDOWS };

/** On Windows, a path or glob with "\\" read as "/" (P7); elsewhere as given. */
function forwardSlashes(text: string): string {
  return WINDOWS ? text.replace(/\\/g, '/') : text;
}

/** On Windows, a drive-relative value (`C:x`) without its drive (P7); elsewhere as given. */
function relativePart(word: string): string {
  return WINDOWS ? word.replace(/^[A-Za-z]:(?![\\/])/, '') : word;
}

/** The comparison form: "\\" as "/" on Windows, then the matcher's case folding. */
function keyOf(deps: ToolInputDeps): (text: string) => string {
  const key = deps.key ?? ((text: string): string => text);
  return (text) => key(forwardSlashes(text));
}

/** The comparison separator: "/" on Windows, where `keyOf` reads "\\" as "/". */
const SEP = WINDOWS ? '/' : sep;

function explicitPathExcluded(path: string, deps: ToolInputDeps): boolean {
  if (deps.matches(path)) return true;
  // An absent path is judged by the patterns alone: a tool cannot read it.
  const real = deps.realpath(path);
  return real !== undefined && real !== path && deps.matches(real);
}

/** The folders a relative word is resolved under: the roots, and for a command line also the
 * folders its conversation changes to (AC6 b). */
function basesOf(deps: ToolInputDeps, command: boolean): readonly string[] {
  return command && deps.commandFolders?.length
    ? [...deps.roots, ...deps.commandFolders]
    : deps.roots;
}

/**
 * One value, classified first (T8):
 * 1. every value, as given, against the patterns only;
 * 2. a `file:` URI or an absolute path is explicit metadata: patterns, then the realpath of an
 *    existing entry; a malformed URI (unreadable, or a line break or NUL in its path) counts as
 *    excluded, while any other value with a line break or NUL is text (its words are checked);
 * 3. any other value may be relative: each candidate under a workspace root (for a command line,
 *    also under its conversation's folders) that exists is checked by its path and its realpath;
 *    absent candidates are ignored, so a search query excludes nothing by itself.
 */
function classifyValue(
  value: string,
  deps: ToolInputDeps,
  command: boolean,
  whole: boolean,
): boolean {
  if (deps.matches(value)) return true;
  if (/^file:/i.test(value)) {
    let path: string;
    try {
      path = fileURLToPath(value);
    } catch {
      return true;
    }
    // A URI with a host names a network path on Windows (P3); POSIX throws for it above. A
    // drive-relative path (`file:///C:x` on Windows) names no definite file (review of step 3).
    if (isNetworkPath(path, NETWORK_OPTIONS) || isDriveRelative(path)) return true;
    // A URI is explicit metadata: one with a line break or NUL in its path is malformed.
    return MALFORMED.test(path) || explicitPathExcluded(path, deps);
  }
  // A value with a line break or NUL is text, not a path (code that starts with `//`, say): a
  // tool cannot read such a path, and the paths inside the text are checked word by word.
  if (value === '' || MALFORMED.test(value)) return false;
  // A whole value that is a network path names a file on another machine (P3, O4). A word inside
  // a text (`//TODO`) is not judged so: its lookups are skipped and the patterns decide.
  if (whole && isNetworkPath(value, NETWORK_OPTIONS)) return true;
  if (isAbsolute(value)) return explicitPathExcluded(value, deps);
  const relative = relativePart(value);
  for (const root of basesOf(deps, command)) {
    const candidate = join(root, relative);
    const real = deps.realpath(candidate);
    if (real === undefined) continue;
    if (deps.matches(candidate) || deps.matches(real)) return true;
  }
  return false;
}

/** Separators of a plain split (quotes separate too). */
const PLAIN_SEPARATORS = /[\s;|&<>()`'"=]+/;
/** Operators and separators outside quotes in the shell-like split. */
const SHELL_SEPARATOR = /[\s;|&<>()=]/;
/** Command substitution: what it reads cannot be known, so the value counts as excluded. */
const SUBSTITUTION = /\$\(|`/;
/** ANSI-C and locale quoting (`$'\x2e'`, `$"…"`): escapes this parser does not decode. */
const ANSI_QUOTE = /\$['"]/;
/**
 * Commands that search a folder recursively. Each counts as a search of the current folder, which
 * may be any folder of the workspace, whatever folders it names (decision D6 of the hardening
 * loop: path operands cannot be told from option values, patterns and redirections with finite
 * rules; inspections P4H-I001, P4H-RI001, P4H-RI002).
 */
const RECURSIVE_TOOLS = new Set([
  'rg',
  'ag',
  'ack',
  'ack-grep',
  'pt',
  'sift',
  'ugrep',
  'ug',
  'rgrep',
  'find',
  'gfind',
  'bfs',
  'fd',
  'fdfind',
  'tree',
]);
/**
 * grep and its variants (`egrep`, `ggrep`, `pcre2grep`, `zstdgrep`, …: any name that ends in
 * `grep`) and `ls`/`gls` are recursive with an option that may mean it (`mayRecurse`).
 */
function optionFamily(name: string): 'grep' | 'ls' | undefined {
  if (name.endsWith('grep')) return 'grep';
  return name === 'ls' || name === 'gls' ? 'ls' : undefined;
}

/**
 * Whether an option of grep or `ls` may make it recursive, read conservatively (automated security
 * review of `6c473a5`): a short cluster with `r`, `R` or grep's `d` (`-d recurse`, `-drecurse`),
 * and any long option that GNU getopt may expand to `--recursive`, `--dereference-recursive` or
 * `--directories` (`--rec`, `--dir=recurse`, `--directories recurse`). An option value that looks
 * like one only adds a match.
 */
function mayRecurse(tool: 'grep' | 'ls', word: string): boolean {
  if (word.startsWith('--')) {
    const name = word.split('=')[0]!;
    if (name.length < 3) return false;
    const longs =
      tool === 'grep'
        ? ['--recursive', '--dereference-recursive', '--directories']
        : ['--recursive'];
    return longs.some((long) => long.startsWith(name));
  }
  // Any short cluster, digits included (`grep -5r`, `ls -1R`).
  if (!/^-[^-]/.test(word)) return false;
  return (tool === 'grep' ? /[rRd]/ : /R/).test(word.slice(1));
}
/** Words that run other input as commands or file lists: they count as excluded. */
const INTERPRETERS = new Set([
  'xargs',
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'eval',
  'source',
  'exec',
  '{}',
]);
/** A shell variable (`$X`, `${X}`); not global, so `test` keeps no state between calls. */
const VARIABLE = /\$\{[^}]*\}|\$\w+/;
const WILDCARD = /[*?[{]/;
/** Wildcard tokens per word, and word length, beyond which a word counts as excluded. */
const MAX_WILDCARDS = 8;
const MAX_WILDCARD_WORD = 512;
/** More distinct words than this (a huge input) count as excluded rather than as unchecked. */
const MAX_WORDS = 20_000;
/**
 * Windows (docs/plans/phase-5c-windows-tools.md W16, Codex WIN5C-008): the work units of pattern
 * matching for all values of one request together, command or not. The Windows matcher
 * (`isExcluded` with `windowsNames`) and the wildcard checks (`globMatches`, WIN5C-INSPECT-007)
 * charge each match's bound before they run it; when the budget cannot pay one, every value of the
 * request counts as excluded (`toolInputVerdicts`, D-l). The VM's measurement of the W16 scaling
 * cases (group c3, 2026-11-18): the matcher takes at most about 4.5 ns per unit there, and the
 * whole checker 3.6 ns per unit on long values that are not command lines and 13.5 ns on long
 * command lines, so a request reaches the budget in about 0.4 s and 1.4 s; a 5,000-line edit costs
 * 1.6e6 units, 200 command lines of 8,000 characters 8.6e7. Fixed under Z15's rule (step 2 (h),
 * 2026-11-18, VM): at least twice the largest A20 request, which costs 2.0e5 units (the chatTools
 * conversations in one request; the largest one alone, a 30-line code edit, 1.7e5); a harmless
 * agent session of 200 values costs 1.3e6 (80 times under it), one of 500 values 3.2e6.
 */
export const MATCH_WORK_BUDGET = 100_000_000;
/**
 * Windows (W16): the lookups (`realpath`, `isDirectory`, `readdir` of the deps) of one request
 * across `commandFolders`, the excluded list's real paths and every tool input of the request
 * (`toolInputVerdicts`, D-l). When a lookup would pass it, every tool input of the request counts
 * as excluded. Fixed under Z15's rule (step 2 (h), re-measured after step 2 (j), 2026-11-19, VM;
 * `isDirectory` and `readdir` are charged 2 for C7's re-walk): at least twice the largest A20
 * request, which is charged 214 (200 lookups; the chatTools conversations in one request; the
 * largest one alone, a 30-line code edit, 139); a harmless agent session of 200 values is charged
 * 868 (2.3 times under it), one of 500 values 1,808. W16's 200-command histories are charged 6,206
 * and 12,206.
 */
export const LOOKUP_BUDGET = 2_000;

/** Unquoted characters that end a simple command (`cd src && cat x` is two). */
const COMMAND_END = /[;&|()\n]/;

/**
 * A POSIX-like split that keeps quoted and escaped whitespace inside a word (`"sp ace/x"`,
 * `sp\ ace/x`) and drops the quotes. Undefined when a quote is not closed.
 */
function shellWords(value: string, literal = false): string[] | undefined {
  return shellCommands(value, true, literal)?.flat();
}

/**
 * `shellWords`, grouped by simple command (split at unquoted `;`, `&`, `|`, `(`, `)`, newline).
 * With `splitEquals` off, `=` stays inside a word (`--include=src` is one option). With `literal`
 * (a further reading on Windows, P7) a backslash is a character, not an escape.
 */
function shellCommands(value: string, splitEquals = true, literal = false): string[][] | undefined {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else word += char;
    } else if (quote === '"') {
      if (char === '"') quote = undefined;
      else if (char === '\\' && !literal && i + 1 < value.length) {
        // A backslash-newline is a line continuation: both go (`GREP_OPT\⏎IONS`).
        const next = value[++i]!;
        if (next !== '\n') word += next;
      } else word += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
    } else if (char === '\\' && !literal && i + 1 < value.length) {
      const next = value[++i]!;
      if (next !== '\n') {
        word += next;
        inWord = true;
      }
    } else if (SHELL_SEPARATOR.test(char) && (splitEquals || char !== '=')) {
      if (inWord) words.push(word);
      word = '';
      inWord = false;
      if (COMMAND_END.test(char) && words.length > 0) {
        commands.push(words);
        words = [];
      }
    } else {
      word += char;
      inWord = true;
    }
  }
  if (quote !== undefined) return undefined;
  if (inWord) words.push(word);
  if (words.length > 0) commands.push(words);
  return commands;
}

/**
 * The words of a value, in three readings: a plain split (quotes separate), the same with quotes
 * and escapes removed (`'.e'nv` joined), and the shell-like split (quoted spaces kept). Lists
 * (`a,b`) are split too. Undefined for a command line whose quote is not closed.
 */
function wordsOf(value: string, command: boolean): Set<string> | undefined {
  const shell = shellWords(value);
  // An unclosed quote: a command line cannot be read safely; a query (`don't`) can.
  if (shell === undefined && command) return undefined;
  const unquoted = value.replace(/\\\n/g, '').replace(/\\(.)/gs, '$1').replace(/['"]/g, '');
  const words = new Set<string>();
  const add = (token: string): void => {
    if (token === '') return;
    words.add(token);
    if (token.includes(',')) for (const part of token.split(',')) if (part !== '') words.add(part);
  };
  for (const form of [value, unquoted])
    for (const token of form.split(PLAIN_SEPARATORS)) add(token);
  for (const token of shell ?? []) add(token);
  // The host's ruling 1 (2026-11-30): a word that holds an unquoted `=` is also read whole, and
  // from after its first `=` (`cat a=b`, `cat x=y/key`, `dd if=a=b` read those files). The split
  // reading stays, so this only adds words. Shortcut: only the part after the first `=`; upgrade if
  // a program reads a path that starts after a later `=`.
  if (command) {
    for (const literal of WINDOWS ? [false, true] : [false])
      for (const token of shellCommands(value, false, literal)?.flat() ?? []) {
        const at = token.indexOf('=');
        if (at < 0) continue;
        add(token);
        add(token.slice(at + 1));
      }
  }
  if (WINDOWS) {
    // A further reading that keeps "\\" literal (P7): `type "C:\\ws\\sp ace\\a.txt"` is one word.
    for (const token of value.replace(/['"]/g, '').split(PLAIN_SEPARATORS)) add(token);
    for (const token of shellWords(value, true) ?? []) add(token);
    // The cmd reading's words (phase 5c §3.2 rule 1, §3.4.2): its caret decoded, its glued rests,
    // its switch values and its variables' literal tails.
    if (command) for (const token of cmdWords(value)) add(token);
    // The words of the other Windows reading (§3.4.1, `psWords`): its quotes (curly ones too) and
    // here-strings removed, its `-Name:value` values, its variables' literal tails and its
    // comments' words.
    if (command) for (const token of psWords(value)) add(token);
  }
  words.delete(value);
  return words;
}

function under(path: string, directory: string, key: (text: string) => string): boolean {
  const folder = forwardSlashes(directory);
  const dir = key(folder.endsWith(SEP) ? folder : folder + SEP);
  return key(path).startsWith(dir);
}

/**
 * The places a word of a command line may name: as given when absolute, else under every workspace
 * root and every folder its conversation changes to.
 */
function candidatesOf(word: string, deps: ToolInputDeps): string[] {
  if (isAbsolute(word)) return [word];
  const relative = relativePart(word);
  return basesOf(deps, true).map((root) => join(root, relative));
}

/**
 * A relative word made independent of the folder it runs in (AC6 a): normalized lexically, with
 * its leading `./` and `../` segments and a trailing slash removed. Undefined when nothing is left
 * (`.`, `..`): the folder itself, which `directoryExcluded` covers.
 */
function tailOf(word: string): string | undefined {
  let tail = posix.normalize(forwardSlashes(relativePart(word)));
  while (tail.startsWith('../')) tail = tail.slice(3);
  if (tail.endsWith('/')) tail = tail.slice(0, -1);
  return tail === '' || tail === '.' || tail === '..' ? undefined : tail;
}

/**
 * Whether a relative word of a command line can name an excluded file from any folder (AC6 a): an
 * excluded file's path (lexical or realpath) ends with it. The caller makes sure that the list is
 * complete.
 */
function tailExcluded(word: string, deps: ToolInputDeps): boolean {
  if (isAbsolute(word) || !deps.excludedPaths) return false;
  const tail = tailOf(word);
  if (tail === undefined) return false;
  const key = keyOf(deps);
  const end = key(SEP + tail);
  for (const path of deps.excludedPaths) if (key(path).endsWith(end)) return true;
  return false;
}

/**
 * A word of a command line that names an existing directory with an excluded file beneath it
 * (`grep -r KEY .`, `cat secrets/`): a recursive command reaches that file.
 */
function directoryExcluded(word: string, deps: ToolInputDeps): boolean {
  if (!deps.isDirectory) return false;
  const key = keyOf(deps);
  for (const candidate of candidatesOf(word, deps)) {
    if (!deps.isDirectory(candidate)) continue;
    if (!deps.excludedPaths || !deps.excludedPathsComplete) return true;
    const real = deps.realpath(candidate) ?? candidate;
    for (const path of deps.excludedPaths) {
      if (under(path, candidate, key) || under(path, real, key)) return true;
    }
  }
  return false;
}

const MAX_EXPANSIONS = 64;

/**
 * The words a shell's brace expansion makes of `word` (`a{b,c}d` → `abd`, `acd`; nested lists
 * too). A group without a top-level comma stays literal, as in a shell. Undefined (counted as
 * excluded) beyond `MAX_EXPANSIONS` words, for a range (`{a..z}`, `s{e..e}crets`; re-inspection
 * PUB-RI001), and for a word longer than `MAX_WILDCARD_WORD`, which bounds the scan
 * (re-inspection PUB-RI002).
 */
function expandBraces(word: string): string[] | undefined {
  if (word.length > MAX_WILDCARD_WORD) return undefined;
  if (/\{[^{}]*\.\.[^{}]*\}/.test(word)) return undefined;
  const done: string[] = [];
  const pending = [word];
  while (pending.length > 0) {
    const current = pending.pop()!;
    const group = firstBraceList(current);
    if (!group) {
      done.push(current);
    } else {
      for (const alternative of group.alternatives) {
        pending.push(current.slice(0, group.start) + alternative + current.slice(group.end + 1));
      }
    }
    if (done.length + pending.length > MAX_EXPANSIONS) return undefined;
  }
  return done;
}

/** The first `{…,…}` group of `word` with its top-level alternatives. */
function firstBraceList(
  word: string,
): { start: number; end: number; alternatives: string[] } | undefined {
  for (let start = word.indexOf('{'); start >= 0; start = word.indexOf('{', start + 1)) {
    let depth = 0;
    const commas: number[] = [];
    for (let i = start; i < word.length; i++) {
      const char = word[i];
      if (char === '{') depth++;
      else if (char === ',' && depth === 1) commas.push(i);
      else if (char === '}' && --depth === 0) {
        if (commas.length === 0) break;
        const alternatives: string[] = [];
        let from = start + 1;
        for (const comma of commas) {
          alternatives.push(word.slice(from, comma));
          from = comma + 1;
        }
        alternatives.push(word.slice(from, i));
        return { start, end: i, alternatives };
      }
    }
  }
  return undefined;
}

/** Whether a glob segment is, or can match, `.` or `..` (a shell matches a leading dot only literally). */
function mayBeDotSegment(segment: string): boolean {
  if (segment === '.' || segment === '..') return true;
  if (!/^[.[{]/.test(segment)) return false;
  const regex = globToRegExp(segment);
  return regex.test('.') || regex.test('..');
}

/** Entries listed per glob before it counts as excluded (inspection P4H-I003). */
const MAX_GLOB_ENTRIES = 4096;

/**
 * A glob's test of a whole text, as `globToRegExp(glob).test(text)`; with `starts`, of the rest of
 * the text from any of those positions. On Windows (code inspection 3, WIN5C-INSPECT-007) it is the
 * bounded automaton of `globMatches`, charged to the request's match budget before each run (W16),
 * where a backtracking regular expression can take combinatorially long on near-matches
 * (`a*a*a*a*b` against a long run of `a`); a run that the budget cannot pay counts as a match, so
 * the word is excluded (and the request with it, D-l). Off Windows the regular expression, as before.
 */
function globTester(glob: string): (text: string, starts?: readonly number[]) => boolean {
  if (WINDOWS) return (text, starts) => globMatches(glob, text, starts) !== false;
  const regex = globToRegExp(glob);
  return (text, starts) =>
    starts === undefined ? regex.test(text) : starts.some((at) => regex.test(text.slice(at)));
}

/**
 * The existing entries that a glob without `**` matches under `base`, listed folder by folder as a
 * shell expands it (dot files match too, which only adds entries). Undefined once `budget` runs
 * out, and for a folder that is not listed because its real path is unknown (it holds a NUL, as
 * the oracle's marker does: on Windows a folder through a link to a share or on a mapped drive,
 * round 6): what the glob matches there cannot be known.
 */
function globEntries(
  base: string,
  glob: string,
  deps: ToolInputDeps,
  budget: { left: number },
): string[] | undefined {
  const key = keyOf(deps);
  let frontier = [base];
  for (const segment of glob.split('/')) {
    if (segment === '') continue;
    if (!WILDCARD.test(segment)) {
      frontier = frontier.map((folder) => join(folder, segment));
      continue;
    }
    const keyed = key(segment);
    const regex = WINDOWS ? undefined : globToRegExp(keyed);
    const next: string[] = [];
    for (const folder of frontier) {
      const names = deps.readdir!(folder);
      if (names === undefined) {
        if (deps.realpath(folder)?.includes('\u0000') === true) return undefined;
        continue;
      }
      budget.left -= names.length;
      if (budget.left < 0) return undefined;
      if (regex === undefined) {
        // Windows: the bounded automaton (WIN5C-INSPECT-007); a run the budget cannot pay ends the
        // listing as a cut one (the word is excluded).
        for (const name of names) {
          const matched = globMatches(keyed, key(name));
          if (matched === 'unpaid') return undefined;
          if (matched) next.push(join(folder, name));
        }
        continue;
      }
      for (const name of names) if (regex.test(key(name))) next.push(join(folder, name));
    }
    frontier = next;
  }
  return frontier;
}

/**
 * A word with wildcards or variables (`*`, `?`, `[…]`, `{a,b}`, `$X`) against the excluded files
 * the content net found, resolved as a shell would: absolute, or under each root, with the realpath of its fixed
 * directory part too; for a command line also from any folder (AC6 a). A glob without `**` is
 * also expanded from the folder listings, and each match is checked by its realpath, so a symlink
 * with another name is caught (inspection P4H-I003). Without a complete list, or with too many
 * wildcards or matches for a bounded check, it counts as excluded.
 */
function wildcardExcluded(word: string, deps: ToolInputDeps, command: boolean): boolean {
  // In a command line a variable stands for anything; in a query `$` is just a character.
  if (!WILDCARD.test(word) && !(command && word.includes('$'))) return false;
  // Outside a command line a multi-line value is text, such as code in an edit's input, not a
  // pattern (re-inspection fix: a code block must not count as a wildcard that fails closed). A
  // single-line value is matched as one glob (security review of 3d35f7f).
  if (!command && MALFORMED.test(word)) return false;
  if (!deps.excludedPaths || !deps.excludedPathsComplete) return true;
  if (deps.excludedPaths.size === 0) return false;
  if (word.length > MAX_WILDCARD_WORD) return true;
  // An unquoted variable in a command line can hold anything, slashes and spaces included
  // (`$D/secrets/key`, `src/x$F.ts` with F="/../../.env "), so a word with one counts as
  // excluded whenever the workspace has an excluded file (security review of f310246).
  if (command && VARIABLE.test(word)) return true;
  const glob = forwardSlashes(relativePart(word))
    .replace(/\[[^\]]*\]/g, '?')
    .replace(/(?:\*\*\/)+/g, '**/');
  if ((glob.match(/[*?{]/g) ?? []).length > MAX_WILDCARDS) return true;
  const key = keyOf(deps);
  // An absolute glob is based on its root (`C:/` on Windows, P7).
  const root = isAbsolute(glob) ? (WINDOWS ? parse(glob).root : sep) : undefined;
  // The glob splits into its fixed folder part (no wildcards) and the pattern after it. The
  // folder is resolved as a path (lexically and by realpath: a symlinked folder, or a root
  // reached through a symlink such as /tmp on macOS; re-inspection P4T-RI002); only the pattern
  // becomes a regular expression, so wildcard characters in a root's own name stay literal.
  const slash = glob.lastIndexOf('/', glob.search(/[*?{]/));
  const fixed = slash >= 0 ? glob.slice(0, slash) : '';
  const pattern = slash >= 0 ? glob.slice(slash + 1) : glob;
  // A segment of the pattern that is or can match `.` or `..` moves out of the fixed folder
  // (`src/*/../.env`, `src/*/.*/x`, `src/*/{..,a}/x`): the pattern alone cannot say where it
  // lands, so the word counts as excluded (security reviews of 2466635 and 0bd9302). As in a
  // shell, only a segment that can start with a dot can match one. The fixed part is normalized
  // by `join`.
  if (pattern.split(/[/\\]/).some(mayBeDotSegment)) return true;
  const regex = globTester(key(pattern));
  const excluded = deps.excludedPaths;
  const folders =
    root !== undefined
      ? [WINDOWS ? (fixed.length > root.length ? fixed : root) : fixed === '' ? sep : fixed]
      : basesOf(deps, command).map((base) => (fixed === '' ? base : join(base, fixed)));
  for (const folder of folders) {
    const forms = new Set([folder]);
    const real = deps.realpath(folder);
    if (real !== undefined) forms.add(real);
    for (const form of forms) {
      const slashed = forwardSlashes(form);
      const prefix = key(slashed.endsWith(SEP) ? slashed : slashed + SEP);
      for (const path of excluded) {
        const candidate = key(path);
        if (candidate.startsWith(prefix) && regex(candidate.slice(prefix.length))) return true;
      }
    }
  }
  // From any folder (AC6 a): the whole relative glob against the end of each excluded path, at a
  // folder boundary (`cat *` inside `secrets/`). Its fixed part goes through `tailOf`; a `..` that
  // `tailOf` cannot remove (`a/*/../x`) was refused above.
  const tail = command && !isAbsolute(glob) ? tailOf(glob) : undefined;
  if (tail !== undefined) {
    if (WINDOWS) {
      // Windows (WIN5C-INSPECT-007): one bounded run per excluded path, from every folder boundary.
      const whole = globTester(key(tail));
      for (const path of excluded) {
        const candidate = key(path);
        const starts: number[] = [];
        for (let at = candidate.indexOf(SEP); at >= 0; at = candidate.indexOf(SEP, at + 1)) {
          starts.push(at + 1);
        }
        if (starts.length > 0 && whole(candidate, starts)) return true;
      }
    } else {
      const whole = globToRegExp(key(tail));
      for (const path of excluded) {
        const candidate = key(path);
        for (let at = candidate.indexOf(SEP); at >= 0; at = candidate.indexOf(SEP, at + 1)) {
          if (whole.test(candidate.slice(at + 1))) return true;
        }
      }
    }
  }
  // The glob's matches, by their realpath (P4H-I003). A `**` glob is not listed: it would read the
  // whole workspace for every search pattern (a documented residual).
  if (deps.readdir && !glob.includes('**')) {
    const expanded = expandBraces(glob);
    if (expanded === undefined) return true;
    const budget = { left: MAX_GLOB_ENTRIES };
    const bases = root !== undefined ? [root] : basesOf(deps, command);
    for (const each of expanded) {
      // On Windows an absolute glob is listed from its root, without the root's own segments.
      const rest = WINDOWS && root !== undefined ? each.slice(parse(each).root.length) : each;
      for (const base of bases) {
        const entries = globEntries(base, rest, deps, budget);
        if (entries === undefined) return true;
        for (const entry of entries) {
          const real = deps.realpath(entry);
          if (real === undefined) continue;
          if (explicitPathExcluded(entry, deps) || excluded.has(real) || excluded.has(entry)) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

/** The recursive search tool of a simple command and its position, if any. */
function recursiveTool(words: readonly string[]): { tool: string; at: number } | undefined {
  for (let i = 0; i < words.length; i++) {
    const name = words[i]!.split('/').at(-1) ?? '';
    if (name === 'git') {
      const at = words.indexOf('grep', i + 1);
      if (at > i) return { tool: 'git grep', at };
      continue;
    }
    if (RECURSIVE_TOOLS.has(name)) return { tool: name, at: i };
    const family = optionFamily(name);
    if (family && words.slice(i + 1).some((word) => mayRecurse(family, word))) {
      return { tool: name, at: i };
    }
  }
  return undefined;
}

/**
 * A checker for the string values of tool inputs (T8), memoized for one request. `command` says
 * whether the value is a command line (the caller decides from the tool's name and the key).
 *
 * Every value is classified as a whole and with each of its words (three readings, `wordsOf`),
 * and words with wildcards are matched against the excluded files. A command line gets finite
 * fail-closed rules on top: command substitution, an unclosed quote, a word that runs other input
 * (`xargs`, `sh`, `eval`, `{}`, …), a variable, and a directory argument with an excluded file
 * beneath it, and any recursive search while a workspace folder holds an excluded file (D6). Its
 * relative words are also checked from any folder (AC6 a) and under the folders
 * its conversation changes to (AC6 b); without a complete list of excluded files, or with a change
 * of folder that could not be resolved, a command line counts as excluded. A value with more than
 * `MAX_WORDS` words counts as excluded.
 */
export function toolInputChecker(
  given: ToolInputDeps,
): (value: string, command: boolean) => boolean {
  // Windows: one match budget for the checker's values (W16, WIN5C-008); the composition of one
  // request gives its own (`toolInputVerdicts`).
  return checkerWith(given, WINDOWS ? { left: MATCH_WORK_BUDGET, exhausted: false } : undefined);
}

/** `toolInputChecker` with the match budget `budget` (Windows only; none off Windows). */
function checkerWith(
  given: ToolInputDeps,
  budget: MatchBudget | undefined,
): (value: string, command: boolean) => boolean {
  // Windows (W12): no lookup of a network-shaped path; for a command line none on a drive that is
  // not a workspace folder's either (D-d).
  const deps = withRealExcludedPaths(WINDOWS ? guardedLookups(given) : given);
  const drives = WINDOWS
    ? driveLetters([...given.roots, ...(given.commandFolders ?? [])])
    : undefined;
  const commandDeps = drives !== undefined ? guardedLookups(deps, drives) : deps;
  const shortNames = WINDOWS
    ? shortNamesOf([...(deps.excludedPaths ?? []), ...(deps.patternNames ?? [])])
    : [];
  // Wildcard bases are skipped for the pattern basenames only (R3).
  const aliases = WINDOWS
    ? shortAliases(
        shortNamesOf(deps.excludedPaths ?? []),
        shortNamesOf(deps.patternNames ?? []),
        crowdedShortGroups(deps),
      )
    : [];
  // W7: a short name that may stand for a known name, by the prefix rule and, for a word with no
  // wildcard, by the generated aliases (charged to the match budget, rule 8). A word with a
  // wildcard is compared with them once, by `windowsCommandExcluded` (W10).
  const shortName = (word: string): boolean =>
    deps.patternSet !== false &&
    (shortNameMatch(word, shortNames) ||
      (!/[*?]/.test(word) && shortAliasMatch(word, aliases, chargeMatchWork)));
  const memo = new Map<string, boolean>();
  const check = (word: string, command: boolean, single: boolean): boolean => {
    const id = `${command ? 'c' : 'v'}${single ? 's' : 'w'}${word}`;
    let excluded = memo.get(id);
    if (excluded === undefined) {
      const lookups = command ? commandDeps : deps;
      // In a command line, brace lists are expanded as a shell does, so `src/{../,x/}secrets/key`
      // is checked as the paths it names (inspection PUB-I001). A value that is not a command is
      // not expanded: code in an edit's input is full of `{a, b}` (re-inspection fix).
      const expansions = command && word.includes('{') ? expandBraces(word) : [word];
      excluded =
        expansions === undefined ||
        (expansions.length > 1 && expansions.some((each) => check(each, command, single))) ||
        classifyValue(word, lookups, command, single) ||
        // From any folder: the working folder of a command line is unknown (AC6 a).
        (command && !WILDCARD.test(word) && tailExcluded(word, lookups)) ||
        // The words of a value that is not a command are text, not globs.
        ((command || single) && wildcardExcluded(word, lookups, command)) ||
        // A directory argument of a command line (not a value that is one path: listing a folder
        // reads no excluded content).
        (command && !single && (INTERPRETERS.has(word) || directoryExcluded(word, lookups))) ||
        (command && drives !== undefined && windowsWordExcluded(word, drives));
      memo.set(id, excluded);
    }
    return excluded;
  };
  /**
   * Windows (phase 5c W7, W10, W12, §3.2 rule 6): the path forms of a word of a command line. A
   * network-shaped word is excluded, with no lookup: the checks before this one asked
   * `guardedLookups`, which makes none for it (W12's guard, Z4). A short name that may stand for an
   * excluded file's name is tier A. The word's other forms (W7's `pathForms`) and W10's globs are
   * judged as words. A root-relative word (`\x`, `/x`) is read on the drive of every workspace
   * folder and command folder, not on the extension host's, and the tail match is applied to its
   * rest; a word on another drive gets no lookup (D-d) and is judged by the patterns and by the tail
   * match of the path after its root, and while any exclusion is active (a pattern set, tier A, or
   * a non-empty excluded list, tier C) it is excluded (stricter than D-d's text): without the
   * lookup R0 makes, a link there to an excluded file (`E:\l.txt` to
   * `C:\ws\.env`) or a folder on a mapped drive (`pathOracle.test.ts`'s `cat Z:\shared\*`, round 6)
   * cannot be told from a harmless path, and R0 excludes both.
   */
  const windowsWordExcluded = (word: string, letters: ReadonlySet<string>): boolean => {
    if (networkShaped(word)) return true;
    if (shortName(word)) return true;
    for (const form of pathForms(word)) if (check(form, true, false)) return true;
    if (word.length <= MAX_WILDCARD_WORD) {
      for (const glob of windowsGlobs(word)) if (check(glob, true, false)) return true;
    }
    if (/^[\\/][^\\/]/.test(word)) {
      for (const letter of letters) if (check(`${letter}:${word}`, true, false)) return true;
      return tailExcluded(word.slice(1), commandDeps);
    }
    // A drive-relative word (`E:l.txt`) too: its folder there is unknown as well.
    const drive = /^([A-Za-z]):(?:[\\/]|(?=.))/s.exec(word);
    return (
      drive !== null &&
      !letters.has(drive[1]!.toUpperCase()) &&
      (deps.patternSet !== false ||
        (deps.excludedPaths?.size ?? 1) > 0 ||
        tailExcluded(word.slice(drive[0].length), commandDeps))
    );
  };
  const classify = (value: string, command: boolean): boolean => {
    // The folder-independent checks need every excluded file (AC6).
    if (command && (deps.foldersUnknown || !deps.excludedPaths || !deps.excludedPathsComplete)) {
      return true;
    }
    if (check(value, command, true)) return true;
    // Windows (W14): a whole non-command value is also judged as the names Win32 opens for it,
    // its trailing dots and its stream part (`::$DATA` included) removed. Shortcut: all of W7's
    // `pathForms` (the prefix, device and MSYS forms too, which only add), upgrade if a kept value
    // is excluded by one of those. The value is taken without the whitespace, CR, LF and NUL at
    // its ends. Text with content on more than one line (code in an edit) is no name Win32 opens,
    // and cutting it at a colon would judge one line as a glob.
    if (!command && WINDOWS)
      for (const form of windowsNameForms(value)) {
        // Win32 expands no wildcard in a name it opens: only a literal short name is one here.
        if ((!/[*?]/.test(form) && shortName(form)) || check(form, false, true)) return true;
      }
    if (command && (SUBSTITUTION.test(value) || ANSI_QUOTE.test(value))) return true;
    const words = wordsOf(value, command);
    if (words === undefined || words.size > MAX_WORDS) return true;
    for (const word of words) if (check(word, command, false)) return true;
    // A recursive search reaches every excluded file below the current folder, and that folder is
    // unknown: whatever folders it names, it counts as excluded whenever a workspace folder holds
    // an excluded file (D6). Simple commands are read without splitting at `=`, so that
    // `--directories=recurse` stays one option.
    if (
      command &&
      (shellCommands(value, false) ?? []).some((words) => recursiveTool(words) !== undefined) &&
      directoryExcluded('.', commandDeps)
    ) {
      return true;
    }
    if (command && WINDOWS) return windowsCommandExcluded(value, commandDeps, aliases);
    return false;
  };
  if (budget === undefined) return classify;
  // Windows: one match budget for the request (W16, WIN5C-008). Once a match finds it short, every
  // later value counts as excluded; the values classified before it are excluded by the
  // request-wide classification of `toolInputVerdicts` (D-l), which ends before anything is
  // rendered.
  return (value, command) => {
    if (budget.exhausted) return true;
    const excluded = withMatchBudget(budget, () => classify(value, command));
    return excluded || budget.exhausted;
  };
}

/**
 * Windows (docs/plans/phase-5c-windows-tools.md §3.2 rule 4): the command-level rules on the
 * simple commands of the Windows readings (`winCommands.ts`), by their W2 command words. A command
 * word with a short-name part (W2) or one of `INTERPRETERS` excludes the line always (tier U). A
 * recursive form (W8, or a POSIX recursive tool looked up by its W2 command word) excludes it when
 * a workspace folder holds an excluded file (D6).
 *
 * Rule 8: the cost is linear in the line. A simple command's starts share its word array, and the
 * argument test of a recursive form depends only on its key (the POSIX option family, `git`, the
 * W8 name), so the words are scanned once per key, from its first start: a later start of the same
 * key has a subset of those arguments, apart from its own glued rest, which is tested alone.
 *
 * A cmd variable (`%F%`, `!F!`, `%~dp0`, W4) stands for anything, as a POSIX variable does in
 * `wildcardExcluded`: tier C, so the line is excluded whenever the complete excluded list is not
 * empty, and tier A once a command line of the conversation assigns a variable (W4 (b)). It is
 * found in the whole line, so a name with a space (`%A B%`) counts too. So does a variable of
 * §3.4.1's reading that the POSIX pattern does not see (`$?`, `$^`, `$$`, a splat `@p`).
 *
 * An unclosed quote or here-string in §3.4.1's reading, and a `"` that its line does not close in
 * §3.4.2's, exclude the line always (tier U, as an unclosed quote does in the POSIX reading).
 *
 * A cmd command word's cut starts (§3.4.2, glued external names) share its arguments, and each
 * later cut rest is a suffix of the earlier ones, so the rests of one word are tested once per key,
 * from its first cut start of that key (rule 8).
 *
 * Interpreters (W3) exclude the line always (tier U): a W3 name as a command word or, for the names
 * that are not English words, as any whole word; dot-sourcing; `findstr /f:`; the call operator
 * before a word that is not a literal name; `[scriptblock]::` and `--%` anywhere; an encoded
 * payload or a script on stdin after a prefix of the parameter's name, whatever the command word,
 * in every reading's simple commands. String building in expression context (W5, §3.4.1) excludes
 * it while a pattern is set (tier A). A reader fed by a pipeline or a group (W9) counts as a
 * recursive form (D6).
 */
function windowsCommandExcluded(
  value: string,
  deps: ToolInputDeps,
  aliases: readonly ShortAlias[],
): boolean {
  if (psUnclosed(value) || cmdUnclosed(value)) return true;
  const variable = cmdVariable(value) || psVariable(value);
  if (variable && (deps.excludedPaths?.size ?? 1) > 0) return true;
  // W4 (b): after an assignment of the conversation (or of this line), every reading's variable
  // word is tier A, the POSIX reading's `$F` too.
  if (
    (variable || VARIABLE.test(value)) &&
    deps.patternSet !== false &&
    (deps.variablesAssigned === true || assignsVariable(value))
  ) {
    return true;
  }
  // W3 anywhere in the line, and an encoded payload or a script on stdin in the POSIX reading's
  // simple commands too (Git Bash removes its escapes before the program sees them): tier U.
  if (interpreterLine(value)) return true;
  for (const literal of [false, true]) {
    if ((shellCommands(value, false, literal) ?? []).some(encodedOrStdinScript)) return true;
  }
  // The same in the cmd reading with the payload's `=` padding kept (cmd splits arguments at `=`).
  if (cmdEncodedOrStdinScript(value)) return true;
  // W5: string building in expression context, tier A (a missing `patternSet` counts as set). W7: a
  // provider path of §3.4.1's reading other than the file system's; W10: a DOS wildcard in a quoted
  // word of the cmd reading (both tier A).
  if (
    deps.patternSet !== false &&
    (psStringBuilding(value) || cmdDosWildcard(value) || psWords(value).some(providerPath))
  ) {
    return true;
  }
  // W10 (R3): a wildcard segment of a word of the cmd reading or of §3.4.1's other reading
  // (`psWords`: a native program there gets the unquoted `E*` and expands it itself, 8.3 names
  // too), or of its W10 globs, against the 8.3 aliases of the known names (tier A).
  if (
    deps.patternSet !== false &&
    aliases.length > 0 &&
    [...cmdWords(value), ...psWords(value)].some(
      (word) =>
        word.length <= MAX_WILDCARD_WORD &&
        /[*?]/.test(word) &&
        [word, ...windowsGlobs(word)].some((each) =>
          shortAliasMatch(each, aliases, chargeMatchWork),
        ),
    )
  ) {
    return true;
  }
  // W9: a reader fed by a pipeline or a group reads what an earlier command names, as a recursive
  // search does (tier D6).
  let recursive = pipedReader(value);
  for (const command of windowsCommands(value)) {
    // W3 on the simple command (tier U): its interpreter words, dot-sourcing, `findstr /f:`, a
    // call operator before a word that is not a literal name, an encoded payload, stdin.
    if (interpreterCommand(command)) return true;
    const { words, starts } = command;
    const scanned = new Set<string>();
    for (const { word: first, glued, from, cut } of starts) {
      if (shortNameCommand(first)) return true;
      // Each W2 name of the command word: a drive-relative word gives two (round 7, B2).
      for (const name of commandNamesOf(first)) {
        if (INTERPRETERS.has(name)) return true;
        if (recursive) continue;
        const windows = windowsRecursive(name);
        if (RECURSIVE_TOOLS.has(name) || windows === true) {
          recursive = true;
          continue;
        }
        const family = optionFamily(name);
        const git = name === 'git';
        if (family === undefined && !git && windows === undefined) continue;
        const test = (word: string): boolean =>
          (family !== undefined && mayRecurse(family, word)) ||
          (git && word === 'grep') ||
          (windows !== undefined && windows(word));
        const key = `${family ?? ''}|${git}|${windows === undefined ? '' : name}`;
        const cutKey = `${key}|cut${from}`;
        if (glued !== undefined && !(cut && scanned.has(cutKey))) {
          if (cut) scanned.add(cutKey);
          if (test(glued)) recursive = true;
        }
        if (recursive || scanned.has(key)) continue;
        scanned.add(key);
        for (let i = from; i < words.length && !recursive; i++) recursive = test(words[i]!);
      }
    }
  }
  return recursive && directoryExcluded('.', deps);
}

/** Commands that change the shell's folder (`chdir` is zsh's). */
const CHANGE_FOLDER = new Set(['cd', 'pushd', 'chdir']);
/** `cd`'s and `pushd`'s own options, skipped before the folder. */
const CD_OPTION = /^-[LPe@]+$/;
/** At most this many folders besides the roots; more count as unknown. */
const MAX_COMMAND_FOLDERS = 32;
/** A function definition outside quotes, whatever its body (`f() { … }`, zsh's `f() cmd`). */
const FUNCTION_DEFINITION = /[^\s;&|()<>]\s*\(\s*\)/;
/** Words that set shell state a later command line may depend on, after quote removal. */
const SHELL_STATE_WORDS = new Set(['alias', 'unalias', 'function', 'eval']);
/**
 * Words that run the next word as the command; the command word is looked for after them and
 * their options (`command -p $c`). The shell's own (`builtin`, `command`, `time`, `noglob`, …)
 * can run a builtin that sets state; an external one (`env`, `nice`, `sudo`) runs a separate
 * program, which cannot, and is listed only to look past it.
 */
const COMMAND_WRAPPERS = new Set([
  'builtin',
  'command',
  'exec',
  'time',
  'noglob',
  'nocorrect',
  '-',
  'env',
  'nohup',
  'nice',
  'sudo',
]);

/**
 * Whether a command line may set shell state that a later one depends on (automated security
 * reviews of `6c473a5`, `a75fdf4` and `84b3ca2`):
 * - `alias`, `unalias`, `function` or `eval` as any word after quote and escape removal and
 *   brace expansion (`\alias`, `"eval"`, `al''ias`, `{alias,}` too; a quoted pattern
 *   `grep 'alias' x` also counts), and a brace list that cannot be expanded;
 * - a function definition outside quotes, whatever its body;
 * - `GREP_OPTIONS` (BSD grep reads it) or `TAR_OPTIONS` (GNU tar reads it: `TAR_OPTIONS='-h -C
 *   src' tar -cf - x` reads through a link in `src`, Lima, c5/s15/r2) in the line with quotes and
 *   escapes removed;
 * - an assignment whose name holds an expansion (`env $V=-r`, `export ${V}=-r`);
 * - an expansion or a brace list as the command word (`$c g=ls`), also after a wrapper such as
 *   `command -p`.
 */
function setsShellState(command: string, simple: readonly (readonly string[])[]): boolean {
  if (FUNCTION_DEFINITION.test(outsideQuotes(command))) return true;
  const dequoted = command.replace(/\\\n/g, '').replace(/\\(.)/gs, '$1').replace(/['"]/g, '');
  if (/GREP_OPTIONS|TAR_OPTIONS/.test(dequoted)) return true;
  for (const words of simple) {
    for (const word of words) {
      // Brace expansion comes before the command is looked up: `{alias,} g=ls` runs `alias`.
      const expansions = word.includes('{') ? expandBraces(word) : [word];
      if (expansions === undefined) return true;
      if (
        expansions.some(
          (each) => SHELL_STATE_WORDS.has(each) || /GREP_OPTIONS|TAR_OPTIONS/.test(each),
        )
      ) {
        return true;
      }
    }
    // Linear (rule 8): a regex over the part before `=` retries along a run of `$` or backticks.
    if (
      words.some((word) => word.indexOf('=') > 0 && /[$`]/.test(word.slice(0, word.indexOf('='))))
    ) {
      return true;
    }
    // Past assignments, wrappers and, after a wrapper, options and further assignments
    // (`time X=1 $c`, `command -p $c`), in any order.
    let at = 0;
    let wrapped = false;
    while (at < words.length) {
      const word = words[at]!;
      if (COMMAND_WRAPPERS.has(word)) wrapped = true;
      else if (!/^\w+=/.test(word) && !(wrapped && word.startsWith('-'))) break;
      at++;
    }
    const commandWord = words[at];
    if (commandWord !== undefined && /[$`]/.test(commandWord)) return true;
    if (commandWord !== undefined && (expandBraces(commandWord)?.length ?? 2) > 1) return true;
  }
  return false;
}

/**
 * A simple command's words as they are and, when one holds a brace list, also brace-expanded in the
 * shell's order (`-{h,C}` → `-h -C`), since the shell expands before the command runs. Both are
 * read, so a folder change that the words as they are make unknown (`cd {a,b}`) stays unknown.
 * Undefined when a list cannot be expanded.
 */
function withBracesExpanded(words: readonly string[]): (readonly string[])[] | undefined {
  if (!words.some((word) => word.includes('{'))) return [words];
  const expanded: string[] = [];
  for (const word of words) {
    // `expandBraces` gives the words last first (it works from a stack).
    const each = word.includes('{') ? expandBraces(word)?.reverse() : [word];
    if (each === undefined) return undefined;
    expanded.push(...each);
  }
  return [words, expanded];
}

/** A command line with the contents of its quotes replaced by `_`, quotes and escapes kept out. */
function outsideQuotes(value: string): string {
  let out = '';
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else if (quote === '"' && char === '\\') i++;
      out += '_';
    } else if (char === "'" || char === '"') {
      quote = char;
      out += '_';
    } else if (char === '\\') {
      i++;
      out += '_';
    } else {
      out += char;
    }
  }
  return out;
}

/**
 * The folders that the conversation's command lines change to (AC6 b): the target of `cd`,
 * `chdir` and `pushd`, a folder given alone as the command (zsh's `auto_cd`), and the folder
 * of a folder flag (`folderFlagValue`: `-C`, a tar bundle such as `-hC src` or `-hCsrc`, and starts
 * of `--directory`, `--cd`, `--chdir`, `--prefix` and `--wd`, also `--dir=src`, `--cwd`, and
 * bsdtar's `-W directory=src`), read over the words split at `=` and whole (`-C x=y`), as they are
 * and, when one holds a brace list, brace-expanded too (`tar -{h,C} src`). Each relative target is
 * resolved under the roots and under the folders found so far, in any order, until nothing new is
 * found; only existing folders count, in their lexical and their realpath form. `unknown` when a
 * target cannot be resolved (a variable, a substitution, a wildcard, `~`, `cd` alone, `cd -`, a
 * stack rotation, zsh's `cd old new`), when a quote is not closed, when an input could not be read
 * to the end (`commands` undefined), beyond `MAX_COMMAND_FOLDERS`, and when a command line defines
 * an alias or a function, runs `eval` or names `GREP_OPTIONS` or `TAR_OPTIONS`. Aliases and
 * functions from files the shell reads (startup files, `source`) are not seen (a documented
 * residual).
 */
export function commandFolders(
  commands: readonly string[] | undefined,
  deps: Pick<ToolInputDeps, 'roots' | 'realpath' | 'isDirectory'>,
): { folders: string[]; unknown: boolean } {
  const unknown = { folders: [], unknown: true };
  if (commands === undefined) return unknown;
  const targets = new Set<string>();
  const drives = WINDOWS ? driveLetters(deps.roots) : undefined;
  for (const command of commands) {
    const simple = shellCommands(command);
    if (simple === undefined) return unknown;
    const whole = shellCommands(command, false) ?? [];
    // Shell state can change what a later command line does, so the conversation's command
    // lines cannot be read (`setsShellState`). Read without splitting at `=`.
    if (setsShellState(command, whole)) return unknown;
    if (drives !== undefined) {
      // Windows (W11, W13; §3.2 rule 5): the folder changes and session state of the Windows
      // readings (`winCommands.ts`), before any lookup.
      const found = windowsFolderTargets(command, drives);
      if (found === undefined) return unknown;
      for (const target of found) targets.add(target);
    }
    // The words split at `=` and, so that a folder value keeps its `=` (`-C x=y`,
    // `--directory=x=y`, `env -C x=y`), whole too; each reading only adds folders.
    const argvs = [...simple, ...whole].map(withBracesExpanded);
    if (argvs.includes(undefined)) return unknown;
    for (const words of (argvs as (readonly string[])[][]).flat()) {
      // Windows (the argv model, 2026-11-24): a known cmdlet (`Remove-Item`, not an alias such as
      // `ls`) is no POSIX program, so its parameters are no folder flags (`-Confirm:$false`); the
      // Windows readings (`winCommands.ts`) read the line as the Windows shells do.
      const cmdlet = WINDOWS && psCmdletWord(words[0] ?? '');
      for (let i = 0; i < words.length; i++) {
        const word = words[i]!;
        let target: string | undefined;
        if (CHANGE_FOLDER.has(word)) {
          // Windows (§3.2 rule 5, narrowing (i)): W11's reading of `cd /d X`, `cd -Path X` and
          // `cd -LiteralPath X` replaces zsh's `cd old new` rule below; another operand after X is
          // unknown (cmd's `cd` takes the rest of the line).
          if (
            WINDOWS &&
            word === 'cd' &&
            /^(?:\/d|-path|-literalpath)$/i.test(words[i + 1] ?? '')
          ) {
            if (words[i + 3] !== undefined) return unknown;
            i += 2;
            continue;
          }
          let next = i + 1;
          while (next < words.length && (CD_OPTION.test(words[next]!) || words[next] === '--')) {
            next++;
          }
          target = words[next];
          if (target === undefined || target === '-' || /^[+-]\d+$/.test(target)) return unknown;
          // zsh's `cd old new` replaces `old` with `new` in the current folder's path.
          if (word !== 'pushd' && words[next + 1] !== undefined) return unknown;
        } else if (i === 0 && words.length === 1) {
          // zsh's `auto_cd`: a folder given alone as the command changes to it. A word that names no
          // existing folder is dropped below; one that cannot be resolved is no folder change
          // Magipilot can see (`$EDITOR x`, `~/bin/tool`: the documented residual).
          if (!/[$`~*?[{]/.test(word)) targets.add(word);
          continue;
        } else if (cmdlet) {
          continue;
        } else {
          // The argv model's folder flags (the owner's Z5 exception, 2026-11-30): `-hC sub`,
          // `-hCsub`, `--direc sub`, `--cd sub`; tar's dashless `hcfC` is unknown.
          const value = folderFlagValue(words, i);
          if (value === null) return unknown;
          target = value;
        }
        if (target === undefined) continue;
        if (/[$`~*?[{]/.test(target)) return unknown;
        targets.add(target);
      }
    }
  }
  // Windows (W11, A1 of the step 3 review): Win32 drops a segment's trailing dots and spaces, so
  // cmd's `cd sub.` and `cd "sub "` enter `sub`. The trimmed target is resolved too (it only adds).
  if (drives !== undefined) for (const target of [...targets]) targets.add(segmentsTrimmed(target));
  const roots = new Set(deps.roots);
  const found = new Set<string>();
  let added = true;
  while (added) {
    added = false;
    for (const target of targets) {
      const bases = isAbsolute(target) ? [''] : [...roots, ...found];
      for (const base of bases) {
        const candidate = base === '' ? target : join(base, target);
        let directory: boolean | undefined;
        try {
          directory = deps.isDirectory?.(candidate);
        } catch (error) {
          // Windows (R7): a `stat` that throws on a local entry: it may be a folder.
          if (error === STAT_FAILED) return unknown;
          throw error;
        }
        if (!directory) {
          // An entry whose real path is unknown (it holds a NUL, as the oracle's marker does: a link
          // to a share on Windows, review of step 3) may be a folder: the change cannot be resolved.
          if (deps.realpath(candidate)?.includes('\u0000') === true) return unknown;
          continue;
        }
        for (const form of [candidate, deps.realpath(candidate) ?? candidate]) {
          if (roots.has(form) || found.has(form)) continue;
          found.add(form);
          added = true;
          if (found.size > MAX_COMMAND_FOLDERS) return unknown;
        }
      }
    }
  }
  return { folders: [...found], unknown: false };
}

/**
 * The command lines among the tool calls' inputs (`isCommandValue`), for `commandFolders`;
 * undefined when an input is nested deeper than `MAX_DEPTH`, so that its changes of folder count
 * as unknown.
 */
export function commandValues(
  calls: Iterable<{ name: string; input: unknown }>,
): string[] | undefined {
  const values: string[] = [];
  for (const call of calls) {
    // `inputExcluded` reports true only for an input deeper than MAX_DEPTH: the callback never does.
    const tooDeep = inputExcluded(call.input, (value, key) => {
      if (isCommandValue(call.name, key)) values.push(value);
      return false;
    });
    if (tooDeep) return undefined;
  }
  return values;
}

/**
 * Windows (phase 5c W12, rule 5, D-d): the deps with a guard before every lookup (`realpath`,
 * `isDirectory`, `readdir`): a network-shaped path (`networkShaped`) gets none, whatever reading,
 * decoding, prefix stripping, parameter split or folder join made it. With `drives`, the lookups of
 * a command line's words, a root-relative path (resolved on the extension host's drive) and a path
 * on a drive not in `drives` get none either. A guarded lookup answers as for an absent entry,
 * as the oracle's own `offLimits` check does.
 */
function guardedLookups(deps: ToolInputDeps, drives?: ReadonlySet<string>): ToolInputDeps {
  const offLimits = (path: string): boolean => {
    if (networkShaped(path)) return true;
    if (drives === undefined) return false;
    if (/^[\\/]/.test(path)) return true;
    const drive = /^([A-Za-z]):/.exec(path);
    return drive !== null && !drives.has(drive[1]!.toUpperCase());
  };
  const { isDirectory, readdir } = deps;
  return {
    ...deps,
    realpath: (path) => (offLimits(path) ? undefined : deps.realpath(path)),
    ...(isDirectory !== undefined
      ? { isDirectory: (path: string) => !offLimits(path) && isDirectory(path) }
      : {}),
    ...(readdir !== undefined
      ? { readdir: (path: string) => (offLimits(path) ? undefined : readdir(path)) }
      : {}),
  };
}

/**
 * Windows (§3.2 rule 6, D-d): the drive letters (upper case) of `folders`: the workspace folders,
 * and for a command line's words also the command folders. W11 makes a folder change to another
 * drive unknown; a folder after `-C` or `--cwd` there still counts, as at R0.
 */
function driveLetters(folders: readonly string[]): ReadonlySet<string> {
  const letters = new Set<string>();
  for (const folder of folders) {
    const drive = /^([A-Za-z]):/.exec(folder);
    if (drive !== null) letters.add(drive[1]!.toUpperCase());
  }
  return letters;
}

/**
 * The deps with every excluded path also in its realpath form, so that a candidate resolved
 * through a symlink compares with a path found lexically, and the other way round (re-inspection
 * P4T-RI002).
 */
function withRealExcludedPaths(deps: ToolInputDeps): ToolInputDeps {
  if (!deps.excludedPaths || deps.excludedPaths.size === 0) return deps;
  const both = new Set(deps.excludedPaths);
  for (const path of deps.excludedPaths) {
    const real = deps.realpath(path);
    if (real !== undefined) both.add(real);
  }
  return { ...deps, excludedPaths: both };
}

/**
 * Windows (host-pending item 6, 5c step 2 short-name close): the 8.3 groups (`shortGroupOf`) of the
 * excluded file names that Windows may have given the hashed 8.3 form: five or more entries of the
 * group in the name's folder (VM: `~1` to `~4`, then hashed), excluded or not, or a folder that
 * cannot be listed (fail closed). Each folder is listed once, through `deps.readdir` (guarded, and
 * in a request charged to `LOOKUP_BUDGET`, whose end excludes the request).
 */
function crowdedShortGroups(deps: ToolInputDeps): Set<string> {
  const crowded = new Set<string>();
  const counts = new Map<string, Map<string, number> | undefined>();
  for (const path of deps.excludedPaths ?? []) {
    const { dir, base } = parse(path);
    const [name] = shortNamesOf([base]);
    if (name === undefined) continue;
    const group = shortGroupOf(name);
    if (crowded.has(group)) continue;
    let groups = counts.get(dir);
    if (!counts.has(dir)) {
      const listing = dir === '' ? undefined : deps.readdir?.(dir);
      if (listing !== undefined) {
        groups = new Map<string, number>();
        // One entry each: `shortNamesOf` of several would merge `a b.key` and `ab.key`.
        for (const entry of listing) {
          for (const each of shortNamesOf([entry])) {
            const key = shortGroupOf(each);
            groups.set(key, (groups.get(key) ?? 0) + 1);
          }
        }
      }
      counts.set(dir, groups);
    }
    if (groups === undefined || (groups.get(group) ?? 0) >= 5) crowded.add(group);
  }
  return crowded;
}

/** One value with a fresh checker (tests). */
export function isExcludedToolValue(value: string, deps: ToolInputDeps, command = false): boolean {
  return toolInputChecker(deps)(value, command);
}

// -------------------------------------------------------------------------------------------------
// The guarded composition of one chat request (docs/plans/phase-5c-windows-tools.md D-l, W15, W16)
// -------------------------------------------------------------------------------------------------

/** What the composition of one request reads: the extension's lookups and its index. */
export interface ToolInputRequest {
  /** The oracle's deps over the workspace folders (`PathOracle.toolDeps`). */
  toolDeps(): ToolInputDeps;
  /** The excluded files the content net found, and whether the list holds them all. */
  excludedPaths: ReadonlySet<string> | undefined;
  excludedPathsComplete: boolean;
  /** Tier A's input (phase-5c §3.3): policy Y's own "a pattern is set" test. */
  patternSet: boolean;
  /** Windows: the one line of a reader failure (W15): the fixed word with meta, never the error. */
  log?: (event: 'reader-error', meta: { phase: string; calls: number; classified: number }) => void;
  /** Windows, set only through the TestApi (Z14, D-g): a throw the reader must survive. */
  fault?: ReaderFault;
}

/**
 * Z14's reader fault: a throw at construction, on the Nth classification (the Nth call), or on the
 * Nth command value that `commandFolders` reads (1-based).
 */
export type ReaderFault = { at: 'construction' } | { at: 'classify' | 'folders'; n: number };

/** The throw of a `ReaderFault`. */
const READER_FAULT = new Error('reader fault (test)');

/** `values` with a throw on any read of the Nth value (a `ReaderFault` at `folders`). */
function faulted(values: string[], n: number): string[] {
  return new Proxy(values, {
    get: (target, key, receiver) => {
      if (key === String(n - 1)) throw READER_FAULT;
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
}

/** A tool call of the request: its tool's name and its input. */
export interface ToolInputCall {
  name: string;
  input: unknown;
}

/**
 * Whether a call's input is excluded, by the call's input and its tool's name (the callback of
 * `toolTurns`).
 */
export type ToolInputVerdicts = (input: unknown, toolName: string) => boolean;

/**
 * Today's body of the extension's checker of one request (phase-4-tools.md T8): the oracle's
 * lookups over the workspace folders, the folders the conversation's command lines change to
 * (phase-4-hardening.md AC6 b), and one checker with the excluded files the content net found.
 */
function requestChecker(
  request: ToolInputRequest,
  commands: readonly string[] | undefined,
  budget?: MatchBudget,
  files: ToolInputDeps = request.toolDeps(),
): (value: string, command: boolean) => boolean {
  // Windows (W12): no lookup of a network-shaped folder-change target.
  const folders = commandFolders(commands, WINDOWS ? guardedLookups(files) : files);
  return checkerWith(
    {
      ...files,
      // A cut discovery: wildcards, directories and every command line fail closed.
      excludedPaths: request.excludedPaths,
      excludedPathsComplete: request.excludedPathsComplete,
      commandFolders: folders.folders,
      foldersUnknown: folders.unknown,
      patternSet: request.patternSet,
      // W4 (b): whether a command line of the conversation assigns a variable.
      ...(WINDOWS
        ? { variablesAssigned: commands === undefined || commands.some(assignsVariable) }
        : {}),
    },
    WINDOWS ? (budget ?? { left: MATCH_WORK_BUDGET, exhausted: false }) : undefined,
  );
}

/**
 * The tool-input verdicts of one chat request (D-l): whether a call's input names an excluded file.
 *
 * Off Windows this is today's composition, unchanged (D-g): the lookups, the folders over the
 * request's command values and one checker are built here, so a throw propagates from here, and
 * each verdict is taken when `toolTurns` asks for it, so a later throw propagates from there (F10
 * is unchanged off Windows; O-6). No budget applies.
 *
 * On Windows every tool input of the request is classified here, before anything is rendered,
 * inside one catch and under one lookup budget and one match budget (W15, W16), and the verdicts
 * are a table: `toolTurns` reads it and takes no verdict of its own, so nothing can throw, and no
 * verdict can be retracted, after the first part is rendered. A call missing from the table counts
 * as excluded. On a throw at any point (the lookups, the folders, the excluded list's real paths,
 * the checker or any value), and when either budget runs out, every call of the request counts as
 * excluded, those classified before included. A throw logs only the fixed word `reader-error` with
 * the phase and counts, never the error's text, stack or path (F10); an exhausted budget logs
 * nothing, and the reader logs nothing per value.
 */
export function toolInputVerdicts(
  request: ToolInputRequest,
  calls: readonly ToolInputCall[],
): ToolInputVerdicts {
  if (!WINDOWS) {
    const checker = requestChecker(request, commandValues(calls));
    return (input, toolName) =>
      inputExcluded(input, (value, key) => checker(value, isCommandValue(toolName, key)));
  }
  return windowsVerdicts(request, calls);
}

/**
 * The TestApi's question (P16, A43): whether `value`, not a command line, is excluded by the
 * checker of a request over the current index. Off Windows today's checker with no conversation;
 * on Windows the composition of a request with one call that holds the value, so a throw gives
 * "excluded" (D-l).
 */
export function toolValueExcluded(request: ToolInputRequest, value: string): boolean {
  if (!WINDOWS) return requestChecker(request, undefined)(value, false);
  return toolInputVerdicts(request, [{ name: VALUE_TOOL, input: value }])(value, VALUE_TOOL);
}

/** The tool name of `toolValueExcluded`'s one call: not a command tool (`isCommandValue`). */
const VALUE_TOOL = 'read_file';

/**
 * D-m (Windows): Copilot Chat's tools that return a terminal's or a task's output with no command in
 * their input (step 0b's list, VS Code 1.147.0 and Copilot Chat 0.75.0). The command behind the
 * output may predate the conversation, so with any pattern set their calls count as excluded.
 */
const TERMINAL_OUTPUT_TOOLS: ReadonlySet<string> = new Set([
  'get_terminal_output',
  'terminal_last_command',
  'get_task_output',
  'terminal_selection',
]);

/** Thrown by a lookup that `LOOKUP_BUDGET` cannot pay; caught by `windowsVerdicts` alone. */
const LOOKUPS_SPENT = new Error('lookups spent');

/**
 * The deps with every lookup charged to `budget` before it runs (W16). `isDirectory` and `readdir`
 * cost two: the lookup and C7's re-walk after it (D-k).
 */
function budgetedLookups(deps: ToolInputDeps, budget: { left: number }): ToolInputDeps {
  const pay = (units = 1): void => {
    budget.left -= units;
    if (budget.left < 0) throw LOOKUPS_SPENT;
  };
  const { isDirectory, readdir } = deps;
  return {
    ...deps,
    realpath: (path) => {
      pay();
      return deps.realpath(path);
    },
    ...(isDirectory !== undefined
      ? {
          isDirectory: (path: string) => {
            pay(2);
            return isDirectory(path);
          },
        }
      : {}),
    ...(readdir !== undefined
      ? {
          readdir: (path: string) => {
            pay(2);
            return readdir(path);
          },
        }
      : {}),
  };
}

/** `toolInputVerdicts` on Windows: the request-wide classification (D-l, W15, W16). */
function windowsVerdicts(
  request: ToolInputRequest,
  calls: readonly ToolInputCall[],
): ToolInputVerdicts {
  const allExcluded: ToolInputVerdicts = () => true;
  const table = new Map<unknown, Map<string, boolean>>();
  const lookups = { left: LOOKUP_BUDGET };
  const matches: MatchBudget = { left: MATCH_WORK_BUDGET, exhausted: false };
  let phase = 'deps';
  let classified = 0;
  const { fault } = request;
  try {
    if (fault?.at === 'construction') throw READER_FAULT;
    const files = budgetedLookups(request.toolDeps(), lookups);
    phase = 'checker';
    const values = commandValues(calls);
    const checker = requestChecker(
      request,
      fault?.at === 'folders' && values !== undefined ? faulted(values, fault.n) : values,
      matches,
      files,
    );
    phase = 'classify';
    for (const call of calls) {
      if (fault?.at === 'classify' && classified + 1 === fault.n) throw READER_FAULT;
      const excluded =
        (request.patternSet && TERMINAL_OUTPUT_TOOLS.has(call.name)) ||
        inputExcluded(call.input, (value, key) => checker(value, isCommandValue(call.name, key)));
      if (matches.exhausted) return allExcluded;
      let byName = table.get(call.input);
      if (byName === undefined) table.set(call.input, (byName = new Map<string, boolean>()));
      byName.set(call.name, excluded || byName.get(call.name) === true);
      classified++;
    }
  } catch (error) {
    if (error !== LOOKUPS_SPENT) {
      // C7 (D-k): a lookup found the disk changed under the request.
      if (error === DISK_CHANGED) phase = 'changed';
      try {
        request.log?.('reader-error', { phase, calls: calls.length, classified });
      } catch {
        // The log line is lost; the request still counts as excluded.
      }
    }
    return allExcluded;
  }
  return (input, toolName) => table.get(input)?.get(toolName) ?? true;
}

/**
 * Tools that run commands or code, by name: Copilot Chat's terminal and task tools, notebooks, MCP
 * shells and interpreters. Tools that read, search or edit files are not commands: their inputs
 * hold code and text, which the command rules would drop for every quote or `$` (a recorded
 * trade-off, docs/plans/phase-4-tools-review.md).
 */
const COMMAND_TOOL =
  /terminal|shell|command|exec|bash|task|notebook|python|interpreter|run_?(?:in|cell|code|script)/i;
/** Input keys that hold a command line or code to run. */
const COMMAND_KEY =
  /^(?:command|commands|cmd|commandLine|script|shellCommand|args|argv|code|cell|program)$/i;

/** Whether a value of tool `toolName` under `key` is read as a command line. */
export function isCommandValue(toolName: string, key: string | undefined): boolean {
  return COMMAND_TOOL.test(toolName) || (key !== undefined && COMMAND_KEY.test(key));
}

const MAX_DEPTH = 32;

/**
 * Whether any string value of an input object (keys are not values) is excluded. An input nested
 * deeper than any tool schema needs is not walked to the end: it counts as excluded.
 */
export function inputExcluded(
  input: unknown,
  isExcludedValue: (value: string, key: string | undefined) => boolean,
  depth = 0,
  key?: string,
): boolean {
  if (depth > MAX_DEPTH) return true;
  if (typeof input === 'string') return isExcludedValue(input, key);
  if (Array.isArray(input)) {
    return input.some((item) => inputExcluded(item, isExcludedValue, depth + 1, key));
  }
  if (typeof input === 'object' && input !== null) {
    return Object.entries(input).some(([k, v]) => inputExcluded(v, isExcludedValue, depth + 1, k));
  }
  return false;
}

/**
 * The input with every string value passed through `redact` (the content net), keys and other
 * values unchanged: for rendering an earlier tool call (inspection P4T-I001).
 */
export function mapInputStrings(
  input: unknown,
  redact: (text: string) => string,
  depth = 0,
): unknown {
  if (depth > MAX_DEPTH) return undefined;
  if (typeof input === 'string') return redact(input);
  if (Array.isArray(input)) return input.map((item) => mapInputStrings(item, redact, depth + 1));
  if (typeof input === 'object' && input !== null) {
    return Object.fromEntries(
      Object.entries(input).map(([k, v]) => [k, mapInputStrings(v, redact, depth + 1)]),
    );
  }
  return input;
}
