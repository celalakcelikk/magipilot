// Policy Y (docs/plans/phase-5-windows.md P16, "Content coverage under Y", round 14, LINKOUT-1) and
// the index age at dispatch (round 15, LINKOUT-3). vscode-free, so the Mac runs the reason words,
// the decision, the error texts and the dispatch sequence under unit tests with
// `coverageEnforced()` true. The provider holds no platform condition (A3): `extension.ts` passes
// it `coverageEnforced()`, true on win32.
import { SCAN_MAX_DIRS, SCAN_MAX_ENTRIES } from '../../core/context/networkLinks';
import type { ContentCoverage, ExcludedContent } from './contentGuard';

/**
 * Without a watcher event the content index is built again after this long (moved here from
 * `excludedIndex.ts`, P16 round 15); the dispatch-time age check reads it too.
 */
export const TTL_MS = 60_000;

/**
 * The fixed reason words, in the order every list of them keeps (rule 7: words only). P16's scan
 * refusals (`link`, `kind`, `error`, `cap`, `folder`), a folder left out as on a share or a found
 * path the walk dropped (`share`), `INDEX_CAPS` truncation (`truncated`), the search's own cut
 * (`cut`), an unreadable candidate (`read`), a build that failed or threw (`failed`), settings or
 * folders that kept changing while the request was read (`unstable`), and an index out of date
 * (`stale`: the cache's last build after `MAX_REBUILDS_AFTER_CHANGE`, or the dispatch-time age).
 */
export const COVERAGE_REASONS = [
  'link',
  'kind',
  'error',
  'cap',
  'folder',
  'share',
  'truncated',
  'cut',
  'read',
  'failed',
  'unstable',
  'stale',
] as const;

export type CoverageReason = (typeof COVERAGE_REASONS)[number];

/** The known words among `words`, each once, in `COVERAGE_REASONS` order. */
function ordered(words: Iterable<string>): CoverageReason[] {
  const set = new Set(words);
  return COVERAGE_REASONS.filter((word) => set.has(word));
}

/** Whether any of `words` is outside the fixed list (fail closed: such a word is never dropped). */
function unknownWord(words: Iterable<string>): boolean {
  const known: ReadonlySet<string> = new Set(COVERAGE_REASONS);
  return [...words].some((word) => !known.has(word));
}

/** What the content index's build knows of its own causes; each cause gives only its own word. */
export interface CoverageCauses {
  /** The words of `indexSearchFolders`: P16's refusal words and `share`. */
  folders: readonly string[];
  /** The search's own cut (`findFiles` reached its cap): `cut`. */
  searchCut: boolean;
  /** Found paths that the walk of `indexDiscovery` dropped: `share`. */
  droppedPaths: number;
  /** `INDEX_CAPS` cut the matched files (never an index emptied by left-out folders). */
  truncated: boolean;
  /** Candidates whose `stat` or head read failed: `read`. */
  unreadable: number;
  /**
   * LINKOUT-6 (round 19): folders whose `search.followSymlinks` value is not a boolean; their word
   * `failed` comes with `folders`, and the count rides on the coverage for the error text.
   */
  settingInvalid?: number;
}

/** The content index's `coverage` (P16, "Representation"). */
export function contentCoverage(causes: CoverageCauses): ContentCoverage {
  const words = new Set<string>(causes.folders);
  if (causes.searchCut) words.add('cut');
  if (causes.droppedPaths > 0) words.add('share');
  if (causes.truncated) words.add('truncated');
  if (causes.unreadable > 0) words.add('read');
  // A word outside the fixed list keeps the coverage incomplete, as a build that failed.
  if (unknownWord(words)) words.add('failed');
  const reasons = ordered(words);
  const settingInvalid = causes.settingInvalid ?? 0;
  return {
    complete: reasons.length === 0,
    reasons,
    ...(settingInvalid > 0 ? { settingInvalid } : {}),
  };
}

/** `36000` as `36 000`, as the error text writes the committed caps. */
function grouped(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

const FOLDER_UNLISTED: readonly [string, string] = [
  'Magipilot could not list a folder of the workspace',
  "Check that folder's permissions.",
];
const TOO_MANY_FILES: readonly [string, string] = [
  'magipilot.exclude matches more files than the chat filter can read',
  'Narrow the patterns.',
];

/** Each reason's cause and advice (P16, "Error text"); the numbers follow the code's constants. */
const TEXTS: Record<CoverageReason, readonly [string, string]> = {
  link: [
    'a workspace folder holds a link that leads out of it, or one Magipilot does not follow (while search.followSymlinks is off for that folder, any link)',
    'Move the link out of the workspace folder.',
  ],
  kind: [
    'a workspace folder holds an entry Magipilot does not list (a device, a reparse point it cannot read, or a name with .asar or an invalid character)',
    'Move that entry out of the workspace folder.',
  ],
  cap: [
    `a workspace folder holds more than ${grouped(SCAN_MAX_DIRS)} folders or ${grouped(SCAN_MAX_ENTRIES)} entries`,
    'Open a smaller folder.',
  ],
  error: FOLDER_UNLISTED,
  folder: FOLDER_UNLISTED,
  share: [
    'a workspace folder is on a network share, or Magipilot cannot read its real path (or it no longer exists)',
    'Open the folder from a local disk, or check that it still exists.',
  ],
  truncated: TOO_MANY_FILES,
  cut: TOO_MANY_FILES,
  read: [
    'Magipilot could not read a file that magipilot.exclude matches',
    'Close the program holding the file, or check its permissions.',
  ],
  failed: ["the chat filter's index could not be built", 'Try again.'],
  unstable: [
    'the exclusion settings or the workspace folders kept changing while this request was read',
    'Send the message again.',
  ],
  stale: [
    `the chat filter's index is out of date (a file that magipilot.exclude matches kept changing while it was read, or the index was ${TTL_MS / 1000} seconds old when the request was ready and could not be built again in time)`,
    'Send the message again; if this repeats, wait until the files stop changing.',
  ],
};

/**
 * `failed`'s text when a folder's `search.followSymlinks` value is not a boolean (LINKOUT-6, round
 * 19): "Try again." does not help there, so this cause has its own cause and advice under the same
 * word, an exception to one cause and one advice per reason (a choice for the plan reviewer).
 */
const SETTING_INVALID: readonly [string, string] = [
  "a workspace folder's search.followSymlinks is set to a value other than true or false",
  'Set search.followSymlinks to true or false.',
];

/**
 * The error thrown into the chat (an error, not a notice): one cause and one advice per reason;
 * with several reasons the causes are joined by "; " and each advice is given once, in reason
 * order. `settingInvalid` (from the guard's coverage, LINKOUT-6) gives `failed` its own text.
 * Fixed text: never a path or a line.
 */
export function refusalText(
  reasons: readonly string[],
  causes: { settingInvalid?: boolean } = {},
): string {
  const words = ordered(reasons);
  const text = (word: CoverageReason): readonly [string, string] =>
    word === 'failed' && causes.settingInvalid === true ? SETTING_INVALID : TEXTS[word];
  const causeTexts = words.map((word) => text(word)[0]);
  const advice = [...new Set(words.map((word) => text(word)[1]))];
  return (
    'Magipilot did not send this request: the chat filter does not know every line of the files ' +
    `magipilot.exclude matches in this workspace (${causeTexts.join('; ')}). ${advice.join(' ')}`
  );
}

/** The guard a request read: the content index with its coverage and its build's start. */
export type CoverageGuard = ExcludedContent;

/**
 * Whether a pattern is set: policy Y's own test, the raw list length (a blank pattern counts).
 * Tier A of the Windows command reader (`ToolInputDeps.patternSet`, phase 5c §3.3) uses this same
 * helper, so the two cannot disagree. `!== 0`, not `> 0`, so that `!patternsSet(p)` is exactly
 * Y's `p.length === 0`.
 */
export function patternsSet(patterns: readonly string[]): boolean {
  return patterns.length !== 0;
}

/**
 * Whether a request must be refused (policy Y). Nothing is refused unless `enforced` (the
 * provider's `coverageEnforced()`) and a pattern is set. No guard is a build that failed or threw
 * (`failed`); the guard's coverage gives its words, `stale` gives `stale`, and a read whose settings
 * kept changing gives `unstable`. Fail closed (P16, "Representation": the index states its
 * completeness): a guard with no coverage, one marked incomplete with no known word, or one with a
 * word outside the fixed list also gives `failed`.
 */
export function coverageDecision(input: {
  enforced: boolean;
  patterns: readonly string[];
  guard: CoverageGuard | undefined;
  stable: boolean;
}): { refuse: false } | { refuse: true; reasons: readonly CoverageReason[] } {
  if (!input.enforced || !patternsSet(input.patterns)) return { refuse: false };
  const words = new Set<string>();
  if (input.guard === undefined) words.add('failed');
  else {
    const coverage = input.guard.coverage;
    const known = ordered(coverage?.reasons ?? []);
    for (const word of known) words.add(word);
    if (
      coverage === undefined ||
      (coverage.complete !== true && known.length === 0) ||
      unknownWord(coverage.reasons)
    ) {
      words.add('failed');
    }
    if (input.guard.stale === true) words.add('stale');
  }
  if (!input.stable) words.add('unstable');
  const reasons = ordered(words);
  return reasons.length > 0 ? { refuse: true, reasons } : { refuse: false };
}

/** One read of a request: the guard, the id-only names resolved under it, and `readStable`'s flag. */
export interface DispatchRead<N> {
  guard: CoverageGuard | undefined;
  names: N;
  stable: boolean;
}

/**
 * The read, the coverage decision, the age check and at most one redo (P16, "Index age at
 * dispatch"). The age is `now() - guard.startedAt` on the cache's own clock; the index is used only
 * while `age >= 0 && age < ttlMs`, the cache's reuse condition, so a negative or NaN age (a clock
 * stepped back, a guard without `startedAt`) counts as too old. Too old: the whole read runs once
 * more (a new guard and the names resolved again, under one generation), the decision runs again on
 * the new guard, and the age is checked again; still too old refuses with `stale`. The result is
 * the final `{ guard, names, stable }`, taken from the redo when there was one, `reads`, and
 * `refuse` (the reasons) when the request must not be sent; a redo whose guard is refused for its
 * own reasons and is still too old also gives `stale`. Only where `enforced` and a pattern is set;
 * otherwise one read, nothing refused. `patterns` may be a getter: it is then read after each read,
 * so a pattern set while the request was read is judged (the read itself is redone by `readStable`
 * on the generation bump). The caller has no `await` between this and the start of the request's
 * CLI process.
 */
export async function readForDispatch<N>(input: {
  read(): Promise<DispatchRead<N>>;
  now(): number;
  ttlMs: number;
  enforced: boolean;
  patterns: readonly string[] | (() => readonly string[]);
}): Promise<DispatchRead<N> & { refuse?: readonly CoverageReason[]; reads: number }> {
  const given = input.patterns;
  const patterns = (): readonly string[] => (typeof given === 'function' ? given() : given);
  const first = await input.read();
  if (!input.enforced || !patternsSet(patterns())) return { ...first, reads: 1 };
  const judge = (read: DispatchRead<N>): readonly CoverageReason[] | 'old' | undefined => {
    const decision = coverageDecision({
      enforced: true,
      patterns: patterns(),
      guard: read.guard,
      stable: read.stable,
    });
    if (decision.refuse) return decision.reasons;
    if (!patternsSet(patterns())) return undefined;
    const age = input.now() - (read.guard?.startedAt ?? Number.NaN);
    return age >= 0 && age < input.ttlMs ? undefined : 'old';
  };
  const once = judge(first);
  if (once === undefined) return { ...first, reads: 1 };
  if (once !== 'old') return { ...first, refuse: once, reads: 1 };
  const second = await input.read();
  const again = judge(second);
  if (again === undefined) return { ...second, reads: 2 };
  if (again === 'old') return { ...second, refuse: ['stale'], reads: 2 };
  // Refused for its own reasons: `stale` joins them when the redo's guard is still too old (P16
  // (b)); a redo with no guard (a build that threw) has no age.
  const age = input.now() - (second.guard?.startedAt ?? Number.NaN);
  const old = second.guard !== undefined && !(age >= 0 && age < input.ttlMs);
  return { ...second, refuse: old ? ordered([...again, 'stale']) : again, reads: 2 };
}

/**
 * Whether a configuration change invalidates the content index: `search.followSymlinks` (new in
 * round 14: it decides which folders are scanned for coverage and searched) and `magipilot.exclude`
 * (existing). `affects` is the event's `affectsConfiguration`.
 */
export function invalidatesIndex(affects: (section: string) => boolean): boolean {
  return affects('search.followSymlinks') || affects('magipilot.exclude');
}
