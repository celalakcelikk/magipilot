// `magipilot.exclude` glob matching (docs/plans/phase-1.md D10, AGENTS.md rule 6).
// - A pattern without "/" matches the file name at any depth (".env*", "*.pem").
// - A pattern with "/" matches the workspace-relative path ("secrets/**"); it also matches any
//   segment-aligned trailing part of the path, so files outside a workspace folder (absolute
//   paths) are excluded rather than leaked when in doubt.
// - A pattern that ends with "/" names a directory and means "<dir>/**", as in gitignore
//   (docs/plans/phase-2-hardening.md H8c).
// - Supported syntax: "*" (no "/"), "**" (any number of path segments), "?", "{a,b}".
// - Unicode (H8a, H8b): paths and patterns are also compared in NFC and, with `caseInsensitive`
//   (darwin, win32), in their `matchKey` form. Each extra form only adds matches: a path is
//   excluded when any form matches, so stricter options never exclude less.

export interface ExcludeOptions {
  /** Compare NFC → `toLowerCase()` → NFC forms as well (case-insensitive file systems). */
  caseInsensitive?: boolean;
  /**
   * Read "\" as "/" in paths and patterns (the default). On POSIX a "\" is part of a file name,
   * and the content net's discovery cannot read it as "/" (inspection HARD-I002).
   */
  backslashIsSeparator?: boolean;
  /**
   * Also match the name Windows opens for a path (docs/plans/phase-5-windows.md P5): without a
   * drive (`C:.env`, `C:rel`), without the text from the first `:` of a segment (an alternate data
   * stream, `name::$DATA`), and without trailing dots and spaces (`cert.pem.`). win32 only. It only
   * adds matches.
   */
  windowsNames?: boolean;
}

/**
 * The matching options of a platform: case-insensitive on darwin and win32, "\" a separator and
 * Windows alias names on win32 only.
 */
export function platformExcludeOptions(
  platform: NodeJS.Platform = process.platform,
): ExcludeOptions {
  return {
    caseInsensitive: platform === 'darwin' || platform === 'win32',
    backslashIsSeparator: platform === 'win32',
    ...(platform === 'win32' ? { windowsNames: true } : {}),
  };
}

/**
 * Whether a path names a network location (docs/plans/phase-5-windows.md O4, P1): with
 * `backslashIsSeparator` (win32), a path that starts with two separators: `\\host\share`,
 * `//host/share`, and the `\\?\` and `\\.\` forms (`\\?\UNC\host\…`), which count as network
 * paths too. Always false otherwise: on POSIX `//x` is a local path.
 */
export function isNetworkPath(path: string, options: ExcludeOptions = {}): boolean {
  return options.backslashIsSeparator === true && /^[\\/]{2}/.test(path);
}

/**
 * The local path `C:\x` that a local device path `\\?\C:\x` or `\\.\C:\x` names (a drive letter
 * right after the prefix, "/" read as "\" too), or undefined for any other path. With
 * `backslashIsSeparator` (win32) only. `isNetworkPath` still counts these forms as network paths,
 * so a caller that wants the local rules for them asks for this first (review of step 3: Node opens
 * an 8.3 name, a junction or a `.` segment through these prefixes as it does without them).
 */
export function localDevicePath(path: string, options: ExcludeOptions = {}): string | undefined {
  if (options.backslashIsSeparator !== true) return undefined;
  return /^[\\/]{2}[?.][\\/][A-Za-z]:[\\/]/.test(path) ? path.slice(4) : undefined;
}

/**
 * Whether a path is drive-relative on Windows (`C:x`, `C:`): Node opens it in that drive's current
 * folder, so it names no definite file. A decoded `file:` URI is never one on POSIX, where it
 * always starts with "/" (review of step 3).
 */
export function isDriveRelative(path: string): boolean {
  return /^[A-Za-z]:(?![\\/])/.test(path);
}

/**
 * The form `T` in which paths and patterns are compared (H8a): NFC, and NFC → `toLowerCase()` →
 * NFC when case-insensitive. Lowercasing can change the length (U+0130 becomes `i` + U+0307).
 */
export function matchKey(text: string, options: ExcludeOptions = {}): string {
  const nfc = text.normalize('NFC');
  return options.caseInsensitive ? nfc.toLowerCase().normalize('NFC') : nfc;
}

export function globToRegExp(glob: string): RegExp {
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
          .map((part) => globToRegExp(part).source.slice(1, -1));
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
function normalize(path: string, options: ExcludeOptions): string {
  const slashed = options.backslashIsSeparator === false ? path : path.replace(/\\/g, '/');
  return slashed.replace(/^\.\//, '');
}

/**
 * A pattern as the matcher reads it: trimmed, `\` as `/` (see `backslashIsSeparator`), without a
 * leading `./`, and a trailing `/` expanded to `/**` (H8c). A pattern of slashes only names no
 * directory and stays empty.
 */
export function expandPattern(raw: string, options: ExcludeOptions = {}): string {
  const pattern = normalize(raw.trim(), options);
  if (!pattern.endsWith('/')) return pattern;
  const directory = pattern.replace(/\/+$/, '');
  return directory === '' ? '' : `${directory}/**`;
}

/** The forms compared: as written, NFC, and the case-insensitive key when asked for. */
function forms(text: string, options: ExcludeOptions): string[] {
  const all = [text, text.normalize('NFC')];
  if (options.caseInsensitive) all.push(matchKey(text, options));
  return all;
}

function matches(path: string, pattern: string): boolean {
  const segments = path
    .replace(/^\/+/, '')
    .split('/')
    .filter((segment) => segment !== '');
  if (!pattern.includes('/')) return globToRegExp(pattern).test(segments.at(-1) ?? '');
  const regex = globToRegExp(pattern.replace(/^\/+/, ''));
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
function collapseDots(path: string): string {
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
function windowsNames(path: string): string[] {
  const strip = (text: string): string =>
    text
      .split('/')
      .map((segment) => {
        if (segment === '.' || segment === '..') return segment;
        const colon = segment.indexOf(':');
        return trimDotsAndSpaces(colon < 0 ? segment : segment.slice(0, colon));
      })
      .join('/');
  const drive = /^[A-Za-z]:/.test(path);
  const names = drive ? [strip(path.slice(2)), strip(path)] : [strip(path)];
  return [...new Set([...names, ...names.map(collapseDots)])];
}

/**
 * The text without its trailing dots and spaces (`cert.pem. ` gives `cert.pem`). A loop, not
 * `/[. ]+$/`: that pattern retries at every dot of a long run that does not end the text, which is
 * quadratic (docs/plans/phase-5c-windows-tools.md W16, Codex WIN5C-008).
 */
function trimDotsAndSpaces(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '.' || text[end - 1] === ' ')) end--;
  return text.slice(0, end);
}

export function isExcluded(
  path: string,
  patterns: readonly string[],
  options: ExcludeOptions = {},
): boolean {
  // Windows names (win32): the linear matcher below, with the same verdicts.
  if (options.windowsNames) return isExcludedWindows(path, patterns, options);
  return matchesAny(normalize(path, options), patterns, options);
}

// -------------------------------------------------------------------------------------------------
// Windows: linear matching with a work budget (docs/plans/phase-5c-windows-tools.md W16, Codex
// WIN5C-008). With `windowsNames` (win32 only), `isExcluded` gives the verdicts of the matcher
// above in time linear in the path: the trailing dots and spaces are trimmed by a loop, and each
// pattern is a small automaton (`GlobNfa`, the language of `globToRegExp`'s regular expression) run
// once over the path, which tries every segment-aligned suffix in the same pass instead of joining
// and testing each one. Each run's work is bounded before it starts: at most (characters + 1) x
// states steps. While a `MatchBudget` is active (`withMatchBudget`, the tool-input checker of one
// request on Windows), that bound is charged before the work, and a call that the budget cannot
// pay is not matched: it counts as excluded and the budget as exhausted. Without `windowsNames`
// (macOS, Linux) nothing here runs, and the matcher above is unchanged.
// -------------------------------------------------------------------------------------------------

/** The work units left for one request's matches, and whether a call found it short. */
export interface MatchBudget {
  left: number;
  exhausted: boolean;
}

/** The budget charged by Windows matches while `withMatchBudget` runs (synchronous, one at a time). */
let activeBudget: MatchBudget | undefined;

/**
 * Runs `run` with `budget` charged by every Windows match it makes (`isExcluded` with
 * `windowsNames`), then restores the budget that was active before, also when `run` throws.
 */
export function withMatchBudget<T>(budget: MatchBudget, run: () => T): T {
  const before = activeBudget;
  activeBudget = budget;
  try {
    return run();
  } finally {
    activeBudget = before;
  }
}

/**
 * Charges `units` to the active budget before the work they pay for; false when the budget cannot
 * pay them (it is then exhausted and stays so). Always true without an active budget.
 */
function charge(units: number): boolean {
  const budget = activeBudget;
  if (budget === undefined) return true;
  if (budget.exhausted || units > budget.left) {
    budget.left = 0;
    budget.exhausted = true;
    return false;
  }
  budget.left -= units;
  return true;
}

/** `charge`, for W10's 8.3 alias scan (`shortAliasMatch`, R3-C2), whose module imports nothing. */
export const chargeMatchWork = charge;

/**
 * The units charged per character for the linear work around the automata of one `isExcluded`
 * call (normalizing, the Windows names, the compared forms), per name compared.
 */
const PREPARATION_UNITS = 8;

/** `isExcluded` with `windowsNames`: the same verdicts, linear, charged to the active budget. */
function isExcludedWindows(
  path: string,
  patterns: readonly string[],
  options: ExcludeOptions,
): boolean {
  if (!charge((path.length + 1) * PREPARATION_UNITS)) return true;
  const written = normalize(path, options);
  const verdict = matchesAnyLinear(written, patterns, options);
  if (verdict !== false) return true;
  for (const stripped of windowsNames(written)) {
    if (stripped !== written && matchesAnyLinear(stripped, patterns, options) !== false) {
      return true;
    }
  }
  return false;
}

/** `matchesAny` by the automata; `'unpaid'` (an exclusion) when the budget cannot pay a run. */
function matchesAnyLinear(
  path: string,
  patterns: readonly string[],
  options: ExcludeOptions,
): boolean | 'unpaid' {
  if (!charge((path.length + 1) * PREPARATION_UNITS)) return 'unpaid';
  const paths = forms(path, options);
  for (const raw of patterns) {
    const expanded = expandPattern(raw, options);
    if (expanded === '') continue;
    const keys = forms(expanded, options);
    for (let form = 0; form < keys.length; form++) {
      // Skip a form identical to the previous one (ASCII text, already-NFC text).
      if (form > 0 && keys[form] === keys[form - 1] && paths[form] === paths[form - 1]) continue;
      const verdict = matchesLinear(paths[form]!, keys[form]!);
      if (verdict !== false) return verdict;
    }
  }
  return false;
}

/**
 * `matches` by an automaton: a pattern without "/" against the last segment, one with "/" against
 * every segment-aligned suffix of the path at once. `'unpaid'` when the budget cannot pay the run.
 */
function matchesLinear(path: string, pattern: string): boolean | 'unpaid' {
  const segments = path
    .replace(/^\/+/, '')
    .split('/')
    .filter((segment) => segment !== '');
  if (!pattern.includes('/')) {
    const nfa = nfaOf(pattern);
    const text = segments.at(-1) ?? '';
    if (!charge((text.length + 1) * nfa.size)) return 'unpaid';
    return runNfa(nfa, text, undefined);
  }
  const nfa = nfaOf(pattern.replace(/^\/+/, ''));
  if (segments.length === 0) return false;
  const text = segments.join('/');
  if (!charge((text.length + 1) * nfa.size)) return 'unpaid';
  const starts: number[] = [];
  let at = 0;
  for (const segment of segments) {
    starts.push(at);
    at += segment.length + 1;
  }
  return runNfa(nfa, text, starts);
}

/**
 * Windows (code inspection 3, WIN5C-INSPECT-007): whether `glob`, as `globToRegExp` reads it,
 * matches all of `text`, or with `starts` the rest of `text` from any of those positions
 * (ascending), as `^…$` tried at each of them. The automaton below gives the regular expression's
 * verdict in at most (length + 1) x states steps, where a backtracking regular expression can take
 * combinatorially long on near-matches (`a*a*a*a*b` against a long run of `a`). The run is charged
 * to the active budget before it starts (and the glob's own length, for its automaton); `'unpaid'`
 * (an exclusion) when the budget cannot pay it. Only the tool-input checker calls it, on Windows.
 */
export function globMatches(
  glob: string,
  text: string,
  starts?: readonly number[],
): boolean | 'unpaid' {
  if (!charge((glob.length + 1) * PREPARATION_UNITS)) return 'unpaid';
  const nfa = nfaOf(glob);
  if (!charge((text.length + 1) * nfa.size)) return 'unpaid';
  return runNfa(nfa, text, starts);
}

/** A part of a glob as `globToRegExp` reads it. */
type GlobToken =
  /** A literal UTF-16 code unit. */
  | { readonly kind: 'char'; readonly code: number }
  /** `?`: one code unit other than "/" (`[^/]`). */
  | { readonly kind: 'one' }
  /** `*`: any run of code units other than "/" (`[^/]*`). */
  | { readonly kind: 'segment' }
  /** `**` not followed by "/": any run of code units (`.*`, with the `s` flag). */
  | { readonly kind: 'all' }
  /** `**` followed by "/": zero or more folders (`(?:.*\/)?`). */
  | { readonly kind: 'folders' }
  /** `{a,b}`: one of the parts (`(?:a|b)`). */
  | { readonly kind: 'either'; readonly options: readonly GlobToken[][] };

/**
 * The brace-free forms of `glob` as `globToRegExp` reads its lists: a list runs from `{` to the
 * next `}` (no nesting; an unclosed `{` is literal), split at every `,`, empty choices kept. A
 * choice is not read again, as the matcher does not. Undefined beyond `max` forms. One pass over
 * the lists, no recursion (R3-C1): the text of one-choice lists is collected and joined only when a
 * list of several choices multiplies the forms, which happens at most log2(`max`) times, so the cost
 * is linear in the glob's length (R4-L3: `{a}` x 200000 rebuilt the whole text once per list).
 */
export function braceForms(glob: string, max: number): string[] | undefined {
  let forms = [''];
  const pending: string[] = [];
  let from = 0;
  for (;;) {
    const open = glob.indexOf('{', from);
    const close = open < 0 ? -1 : glob.indexOf('}', open);
    if (close < 0) break;
    const choices = glob.slice(open + 1, close).split(',');
    pending.push(glob.slice(from, open));
    from = close + 1;
    if (choices.length === 1) {
      pending.push(choices[0]!);
      continue;
    }
    if (forms.length * choices.length > max) return undefined;
    const text = pending.join('');
    pending.length = 0;
    // The matcher's order: each form so far with the first choice, then with the next.
    forms = forms.flatMap((form) => choices.map((choice) => form + text + choice));
  }
  pending.push(glob.slice(from));
  const text = pending.join('');
  return forms.map((form) => form + text);
}

/** A glob's tokens, read exactly as `globToRegExp` reads it (the same steps, in the same order). */
function globTokens(glob: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  let i = 0;
  while (i < glob.length) {
    const char = glob[i]!;
    if (char === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          tokens.push({ kind: 'folders' });
          i += 3;
        } else {
          tokens.push({ kind: 'all' });
          i += 2;
        }
      } else {
        tokens.push({ kind: 'segment' });
        i += 1;
      }
    } else if (char === '?') {
      tokens.push({ kind: 'one' });
      i += 1;
    } else if (char === '{') {
      const close = glob.indexOf('}', i);
      if (close < 0) {
        tokens.push({ kind: 'char', code: 0x7b });
        i += 1;
      } else {
        const options = glob
          .slice(i + 1, close)
          .split(',')
          .map((part) => globTokens(part));
        tokens.push({ kind: 'either', options });
        i = close + 1;
      }
    } else {
      tokens.push({ kind: 'char', code: glob.charCodeAt(i) });
      i += 1;
    }
  }
  return tokens;
}

/** A state of `GlobNfa`: a literal code unit, any unit but "/", any unit, a fork, or the end. */
const CHAR = 0;
const NOT_SLASH = 1;
const ANY = 2;
const FORK = 3;
const END = 4;
const SLASH = 0x2f;

/**
 * A glob as a Thompson automaton over UTF-16 code units: `kind` of each state, the code unit of a
 * `CHAR` state, `next` (the state after a unit, or a fork's first way) and `other` (a fork's second
 * way). Its language is that of `globToRegExp(glob)`, which has no back-references or look-arounds,
 * so a pass over a text gives the regular expression's verdict in at most (length + 1) x `size`
 * steps.
 */
interface GlobNfa {
  readonly kind: Uint8Array;
  readonly code: Int32Array;
  readonly next: Int32Array;
  readonly other: Int32Array;
  readonly start: number;
  readonly size: number;
}

/** The automata already built, by glob (patterns repeat across calls); cleared when it grows. */
const nfaCache = new Map<string, GlobNfa>();
const NFA_CACHE_LIMIT = 256;

function nfaOf(glob: string): GlobNfa {
  let nfa = nfaCache.get(glob);
  if (nfa === undefined) {
    nfa = buildNfa(globTokens(glob));
    if (nfaCache.size >= NFA_CACHE_LIMIT) nfaCache.clear();
    nfaCache.set(glob, nfa);
  }
  return nfa;
}

function buildNfa(tokens: readonly GlobToken[]): GlobNfa {
  const kind: number[] = [];
  const code: number[] = [];
  const next: number[] = [];
  const other: number[] = [];
  const add = (k: number, c: number, n: number, o: number): number => {
    kind.push(k);
    code.push(c);
    next.push(n);
    other.push(o);
    return kind.length - 1;
  };
  /** The states of a run of code units that `unit` matches, then `after`: a fork back to itself. */
  const loop = (unit: number, after: number): number => {
    const fork = add(FORK, 0, -1, after);
    next[fork] = add(unit, 0, fork, -1);
    return fork;
  };
  /** The start of `sequence` followed by `after`, built from its end. */
  const sequenceTo = (sequence: readonly GlobToken[], after: number): number => {
    let at = after;
    for (let k = sequence.length - 1; k >= 0; k--) {
      const token = sequence[k]!;
      switch (token.kind) {
        case 'char':
          at = add(CHAR, token.code, at, -1);
          break;
        case 'one':
          at = add(NOT_SLASH, 0, at, -1);
          break;
        case 'segment':
          at = loop(NOT_SLASH, at);
          break;
        case 'all':
          at = loop(ANY, at);
          break;
        case 'folders': {
          const slash = add(CHAR, SLASH, at, -1);
          at = add(FORK, 0, loop(ANY, slash), at);
          break;
        }
        case 'either': {
          const starts = token.options.map((option) => sequenceTo(option, at));
          at = starts.at(-1)!;
          for (let j = starts.length - 2; j >= 0; j--) at = add(FORK, 0, starts[j]!, at);
          break;
        }
      }
    }
    return at;
  };
  const start = sequenceTo(tokens, add(END, 0, -1, -1));
  return {
    kind: Uint8Array.from(kind),
    code: Int32Array.from(code),
    next: Int32Array.from(next),
    other: Int32Array.from(other),
    start,
    size: kind.length,
  };
}

/**
 * Whether the automaton accepts all of `text` from position 0 (`starts` undefined), or from any
 * of the positions in `starts` (ascending), as `^…$` tried at each of them. One pass: the start's
 * closure joins the live states at each start, so every state is visited at most once per
 * position, (length + 1) x `size` steps at most.
 */
function runNfa(nfa: GlobNfa, text: string, starts: readonly number[] | undefined): boolean {
  const { kind, code, next, other, start, size } = nfa;
  const seen = new Int32Array(size).fill(-1);
  let live = new Int32Array(size);
  let liveCount = 0;
  let following = new Int32Array(size);
  let followingCount = 0;
  const stack = new Int32Array(size * 2 + 2);
  /** Adds the closure of `state` to `following` (or to `live`, `intoLive`) at `position`. */
  const close = (state: number, position: number, intoLive: boolean): void => {
    let top = 0;
    stack[top++] = state;
    while (top > 0) {
      const at = stack[--top]!;
      if (seen[at] === position) continue;
      seen[at] = position;
      if (kind[at] === FORK) {
        stack[top++] = other[at]!;
        stack[top++] = next[at]!;
      } else if (intoLive) live[liveCount++] = at;
      else following[followingCount++] = at;
    }
  };
  let nextStart = 0;
  for (let position = 0; ; position++) {
    if (starts === undefined ? position === 0 : starts[nextStart] === position) {
      nextStart++;
      close(start, position, true);
    }
    if (position === text.length) {
      for (let i = 0; i < liveCount; i++) if (kind[live[i]!] === END) return true;
      return false;
    }
    if (liveCount === 0 && (starts === undefined || nextStart >= starts.length)) return false;
    const unit = text.charCodeAt(position);
    followingCount = 0;
    for (let i = 0; i < liveCount; i++) {
      const at = live[i]!;
      const k = kind[at];
      if (k === ANY || (k === NOT_SLASH && unit !== SLASH) || (k === CHAR && code[at] === unit)) {
        close(next[at]!, position + 1, false);
      }
    }
    [live, following] = [following, live];
    liveCount = followingCount;
  }
}

function matchesAny(path: string, patterns: readonly string[], options: ExcludeOptions): boolean {
  const paths = forms(path, options);
  for (const raw of patterns) {
    const expanded = expandPattern(raw, options);
    if (expanded === '') continue;
    const keys = forms(expanded, options);
    for (let form = 0; form < keys.length; form++) {
      // Skip a form identical to the previous one (ASCII text, already-NFC text).
      if (form > 0 && keys[form] === keys[form - 1] && paths[form] === paths[form - 1]) continue;
      if (matches(paths[form]!, keys[form]!)) return true;
    }
  }
  return false;
}
