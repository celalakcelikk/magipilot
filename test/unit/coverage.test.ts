// Policy Y (docs/plans/phase-5-windows.md P16, "Content coverage under Y", round 14; owner
// delegation 2026-11-15; LINKOUT-1) and the index age at dispatch (round 15, LINKOUT-3): the reason
// words, the decision, the error texts and the dispatch sequence live in the vscode-free module
// `src/features/chat/coverage.ts`, so that the Mac runs them with `coverageEnforced()` true and kills
// A43's mutants.
//
// `coverage.ts` does not exist at the red ref (ce596f5), so this file looks the module up at run
// time and each case fails there on an asserted value (`coverage.ts exports …`), not on an import
// error. The shape these cases fix for the build (commit 2b):
// - `COVERAGE_REASONS`: the fixed reason words, in this order: link, kind, error, cap, folder,
//   share, truncated, cut, read, failed, unstable, stale;
// - `contentCoverage({ folders, searchCut, droppedPaths, truncated, unreadable })` gives the
//   content index's `coverage`, `{ complete, reasons }`: each cause gives only its own word
//   (`folders`: the words of `indexSearchFolders`, P16's refusal words and `share`; `searchCut`:
//   `cut`; a dropped found path: `share`; `truncated`, from `INDEX_CAPS` only: `truncated`;
//   `unreadable` above 0: `read`), unique, in the order above;
// - `refusalText(reasons)`: the error text thrown into the chat;
// - `coverageDecision({ enforced, patterns, guard, stable })`: `{ refuse: false }` or
//   `{ refuse: true, reasons }`; `guard` undefined is a build that failed or threw (`failed`), a
//   guard's `coverage` gives its words, `stable` false gives `unstable`, `guard.stale` gives `stale`;
//   nothing is refused unless `enforced` (the provider's `coverageEnforced()`, true on win32) and a
//   pattern is set;
// - `readForDispatch({ read, now, ttlMs, enforced, patterns })`: the read, the decision, the age
//   check with the cache's clock (`!(age >= 0 && age < ttlMs)`, `age = now() - guard.startedAt`) and
//   at most one redo of the whole read; it gives the final `{ guard, names, stable }`, from the redo
//   when there was one, `reads`, and `refuse` (the reasons) when the request must not be sent;
// - `invalidatesIndex(affects)`: whether a configuration change invalidates the content index
//   (`search.followSymlinks`, new; `magipilot.exclude`, existing);
// - `TTL_MS`: 60 000, moved from `excludedIndex.ts`.
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { platformExcludeOptions } from '../../src/core/context/exclude';
import { indexDiscovery } from '../../src/core/context/networkLinks';
import { indexSearchFolders } from '../../src/core/context/pathOracle';
import { buildExcludedContent, type ExcludedContent } from '../../src/features/chat/contentGuard';
import { IndexCache, MAX_REBUILDS_AFTER_CHANGE } from '../../src/features/chat/indexCache';
import { filterTurns } from '../../src/features/chat/messages';
import { SEAM } from './helpers/fsWitness';
import { ScanTree } from './helpers/scanTree';

const W = platformExcludeOptions('win32');
const WS = 'C:\\ws';
const DEFAULT_PATTERNS = ['.env*', '*.pem', 'secrets/**'];

interface Coverage {
  complete: boolean;
  reasons: readonly string[];
  /** LINKOUT-6 (round 19): folders whose search.followSymlinks value is not a boolean. */
  settingInvalid?: number;
}

/** A content-index guard as the provider reads it after commit 2b. */
type Guard = ExcludedContent & { coverage?: Coverage; startedAt?: number; stale?: boolean };

interface DispatchRead<N> {
  guard: Guard | undefined;
  names: N;
  stable: boolean;
}

/** What coverage.ts exports (the build of commit 2b). */
interface CoverageModule {
  COVERAGE_REASONS: readonly string[];
  TTL_MS: number;
  contentCoverage(causes: {
    folders: readonly string[];
    searchCut: boolean;
    droppedPaths: number;
    truncated: boolean;
    unreadable: number;
    settingInvalid?: number;
  }): Coverage;
  refusalText(reasons: readonly string[], causes?: { settingInvalid?: boolean }): string;
  coverageDecision(input: {
    enforced: boolean;
    patterns: readonly string[];
    guard: Guard | undefined;
    stable: boolean;
  }): { refuse: false } | { refuse: true; reasons: readonly string[] };
  readForDispatch<N>(input: {
    read(): Promise<DispatchRead<N>>;
    now(): number;
    ttlMs: number;
    enforced: boolean;
    patterns: readonly string[] | (() => readonly string[]);
  }): Promise<DispatchRead<N> & { refuse?: readonly string[]; reads: number }>;
  invalidatesIndex(affects: (section: string) => boolean): boolean;
  patternsSet(patterns: readonly string[]): boolean;
}

const COVERAGE_PATH = fileURLToPath(
  new URL('../../src/features/chat/coverage.ts', import.meta.url),
);

/** coverage.ts, looked up at run time: an empty object while it does not exist (the red ref). */
async function load(): Promise<Partial<CoverageModule>> {
  try {
    return (await import(/* @vite-ignore */ COVERAGE_PATH)) as Partial<CoverageModule>;
  } catch {
    return {};
  }
}

/** The named export, after asserting that it exists: at the red ref the case fails here, on a value. */
async function need<K extends keyof CoverageModule>(name: K): Promise<CoverageModule[K]> {
  const mod = await load();
  expect(typeof mod[name], `coverage.ts exports ${name}`).not.toBe('undefined');
  return mod[name] as CoverageModule[K];
}

const PREFIX =
  'Magipilot did not send this request: the chat filter does not know every line of the files magipilot.exclude matches in this workspace';

/** Each reason's cause and advice, as P16's "Error text" gives them. */
const TEXTS: Record<string, readonly [string, string]> = {
  link: [
    'a workspace folder holds a link that leads out of it, or one Magipilot does not follow (while search.followSymlinks is off for that folder, any link)',
    'Move the link out of the workspace folder.',
  ],
  kind: [
    'a workspace folder holds an entry Magipilot does not list (a device, a reparse point it cannot read, or a name with .asar or an invalid character)',
    'Move that entry out of the workspace folder.',
  ],
  cap: [
    'a workspace folder holds more than 36 000 folders or 320 000 entries',
    'Open a smaller folder.',
  ],
  error: ['Magipilot could not list a folder of the workspace', "Check that folder's permissions."],
  folder: [
    'Magipilot could not list a folder of the workspace',
    "Check that folder's permissions.",
  ],
  share: [
    'a workspace folder is on a network share, or Magipilot cannot read its real path (or it no longer exists)',
    'Open the folder from a local disk, or check that it still exists.',
  ],
  truncated: [
    'magipilot.exclude matches more files than the chat filter can read',
    'Narrow the patterns.',
  ],
  cut: [
    'magipilot.exclude matches more files than the chat filter can read',
    'Narrow the patterns.',
  ],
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
    "the chat filter's index is out of date (a file that magipilot.exclude matches kept changing while it was read, or the index was 60 seconds old when the request was ready and could not be built again in time)",
    'Send the message again; if this repeats, wait until the files stop changing.',
  ],
};

const REASONS = [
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
];

/** No cause: a complete index. */
const NONE = { folders: [], searchCut: false, droppedPaths: 0, truncated: false, unreadable: 0 };

/** A guard built from excluded files, with its coverage and start (`null`: no `startedAt`). */
function guardOf(
  lines: readonly string[],
  coverage: Coverage = { complete: true, reasons: [] },
  startedAt: number | null = 0,
  stale = false,
): Guard {
  const content = buildExcludedContent(
    [{ path: `${WS}\\.env`, text: lines.join('\n') }],
    W,
  ) as Guard;
  return {
    ...content,
    coverage,
    ...(startedAt !== null ? { startedAt } : {}),
    ...(stale ? { stale } : {}),
  };
}

const INCOMPLETE_LINK: Coverage = { complete: false, reasons: ['link'] };

/** C:\\ws (a secret, a source file, folders three deep) and folders beside it, as pathOracle's. */
function scanWorkspace(): ScanTree {
  return new ScanTree([
    'C:\\ws\\.env',
    'C:\\ws\\src\\a.ts',
    'C:\\ws\\secrets\\key',
    'C:\\ws\\a\\b\\c.ts',
    'C:\\other\\src\\o.ts',
  ]);
}

/** The content index's folder choice and discovery on a fake, as `excludedIndex.ts` makes them. */
async function causesOf(
  tree: ScanTree,
  folders: readonly string[],
  found: readonly string[] = [],
  searchCut = false,
): Promise<{ folders: readonly string[]; searchCut: boolean; droppedPaths: number }> {
  const fs = tree.guard(SEAM.folderScan);
  const choice = await indexSearchFolders({
    folders,
    fsPath: (folder: string) => folder,
    followsSymlinks: () => true,
    fs,
    options: W,
  });
  const discovery = await indexDiscovery(
    found,
    { cut: searchCut, workspaceFolders: folders.length, searchedFolders: choice.folders.length },
    fs,
    W,
  );
  return {
    folders: choice.reasons,
    searchCut: discovery.searchCut,
    droppedPaths: discovery.dropped,
  };
}

describe('chat: content coverage under Y (round 14)', () => {
  it('the reason words are fixed, in order', async () => {
    expect(await need('COVERAGE_REASONS')).toEqual(REASONS);
  });

  it('each cause gives only its own word: a P16 reason, share, truncated, cut, read', async () => {
    const contentCoverage = await need('contentCoverage');
    for (const word of ['link', 'kind', 'error', 'cap', 'folder', 'share']) {
      expect(contentCoverage({ ...NONE, folders: [word] }), word).toEqual({
        complete: false,
        reasons: [word],
      });
    }
    expect(contentCoverage({ ...NONE, searchCut: true })).toEqual({
      complete: false,
      reasons: ['cut'],
    });
    expect(contentCoverage({ ...NONE, droppedPaths: 2 })).toEqual({
      complete: false,
      reasons: ['share'],
    });
    expect(contentCoverage({ ...NONE, truncated: true })).toEqual({
      complete: false,
      reasons: ['truncated'],
    });
    expect(contentCoverage({ ...NONE, unreadable: 1 })).toEqual({
      complete: false,
      reasons: ['read'],
    });
    expect(contentCoverage(NONE)).toEqual({ complete: true, reasons: [] });
    // Several causes: each word once, in the fixed order.
    expect(
      contentCoverage({
        folders: ['share', 'link', 'link'],
        searchCut: true,
        droppedPaths: 1,
        truncated: true,
        unreadable: 3,
      }),
    ).toEqual({ complete: false, reasons: ['link', 'share', 'truncated', 'cut', 'read'] });
  });

  // The exact lists through the content index's own steps on fakes (`indexSearchFolders` gives
  // `reasons`, `indexDiscovery` gives `searchCut` and `dropped` apart from `cut`, whose meaning stays).
  it('exact lists per cause through the index steps: a P16 link refusal alone gives only link', async () => {
    const contentCoverage = await need('contentCoverage');
    const tree = scanWorkspace().link('C:\\ws\\link', '\\\\host\\share\\x');
    const causes = await causesOf(tree, [WS]);
    expect(causes).toEqual({ folders: ['link'], searchCut: false, droppedPaths: 0 });
    expect(contentCoverage({ ...NONE, ...causes })).toEqual({
      complete: false,
      reasons: ['link'],
    });
  });

  it('exact lists per cause through the index steps: a share folder gives only share', async () => {
    const contentCoverage = await need('contentCoverage');
    const tree = scanWorkspace()
      .file('Z:\\proj\\a.ts')
      .nativeGives('Z:\\proj', '\\\\srv\\share\\proj');
    const causes = await causesOf(tree, [WS, 'Z:\\proj']);
    expect(causes).toEqual({ folders: ['share'], searchCut: false, droppedPaths: 0 });
    expect(contentCoverage({ ...NONE, ...causes }).reasons).toEqual(['share']);
    // Every folder left out: only share, not truncated and not cut (an emptied index is not
    // truncated by INDEX_CAPS).
    const all = await causesOf(
      scanWorkspace().file('Z:\\proj\\a.ts').nativeGives('Z:\\proj', '\\\\srv\\share\\proj'),
      ['Z:\\proj'],
    );
    expect(contentCoverage({ ...NONE, ...all }).reasons).toEqual(['share']);
  });

  it("exact lists per cause through the index steps: the search's cap gives only cut", async () => {
    const contentCoverage = await need('contentCoverage');
    const causes = await causesOf(scanWorkspace(), [WS], ['C:\\ws\\.env'], true);
    expect(causes).toEqual({ folders: [], searchCut: true, droppedPaths: 0 });
    expect(contentCoverage({ ...NONE, ...causes }).reasons).toEqual(['cut']);
  });

  it('exact lists per cause through the index steps: a dropped found path gives only share', async () => {
    const contentCoverage = await need('contentCoverage');
    // A found path below a link of the folder to a share (findFiles followed it): the walk of
    // `indexDiscovery` drops it before any stat. Only the discovery is asked here, not the scan.
    const tree = scanWorkspace().link('C:\\ws\\out', '\\\\host\\share\\x');
    const fs = tree.guard(SEAM.folderScan);
    const discovery = await indexDiscovery(
      ['C:\\ws\\out\\.env'],
      { cut: false, workspaceFolders: 1, searchedFolders: 1 },
      fs,
      W,
    );
    expect(discovery.cut).toBe(true);
    expect({ searchCut: discovery.searchCut, dropped: discovery.dropped }).toEqual({
      searchCut: false,
      dropped: 1,
    });
    expect(
      contentCoverage({
        ...NONE,
        searchCut: discovery.searchCut,
        droppedPaths: discovery.dropped,
      }).reasons,
    ).toEqual(['share']);
  });

  it('the error text: one cause and one advice per reason', async () => {
    const refusalText = await need('refusalText');
    for (const word of REASONS) {
      const [cause, advice] = TEXTS[word]!;
      expect(refusalText([word]), word).toBe(`${PREFIX} (${cause}). ${advice}`);
    }
  });

  it('the error text: several causes joined by "; ", each advice given once', async () => {
    const refusalText = await need('refusalText');
    expect(refusalText(['link', 'share'])).toBe(
      `${PREFIX} (${TEXTS.link![0]}; ${TEXTS.share![0]}). ${TEXTS.link![1]} ${TEXTS.share![1]}`,
    );
    const capped = refusalText(['truncated', 'cut']);
    expect(capped.split(TEXTS.cut![1]).length - 1).toBe(1);
    const again = refusalText(['unstable', 'stale']);
    expect(again.endsWith(`. ${TEXTS.unstable![1]} ${TEXTS.stale![1]}`)).toBe(true);
    // (stage 6 fixer) In reason order whatever the order given.
    expect(refusalText(['share', 'link'])).toBe(refusalText(['link', 'share']));
    // No text advises turning search.followSymlinks off (or on).
    for (const word of REASONS) {
      expect(refusalText([word]), word).not.toMatch(/\bturn(ing)?\b/i);
    }
  });

  it('the decision with coverageEnforced() true: an incomplete index refuses with its words, a complete one sends', async () => {
    const decide = await need('coverageDecision');
    const base = { enforced: true, patterns: ['secrets/**'], stable: true };
    expect(decide({ ...base, guard: guardOf(['SECRET_LINE=1'], INCOMPLETE_LINK) })).toEqual({
      refuse: true,
      reasons: ['link'],
    });
    expect(
      decide({
        ...base,
        guard: guardOf(['SECRET_LINE=1'], { complete: false, reasons: ['share', 'read'] }),
      }),
    ).toEqual({ refuse: true, reasons: ['share', 'read'] });
    expect(decide({ ...base, guard: guardOf(['SECRET_LINE=1']) })).toEqual({ refuse: false });
    // The default list counts: Y reaches every Windows user who has not emptied the setting.
    expect(
      decide({ ...base, patterns: DEFAULT_PATTERNS, guard: guardOf([], INCOMPLETE_LINK) }),
    ).toEqual({ refuse: true, reasons: ['link'] });
  });

  it('the decision: a thrown build refuses with failed (no guard), unstable with unstable, a stale build with stale', async () => {
    const decide = await need('coverageDecision');
    const base = { enforced: true, patterns: ['secrets/**'] };
    expect(decide({ ...base, guard: undefined, stable: true })).toEqual({
      refuse: true,
      reasons: ['failed'],
    });
    expect(decide({ ...base, guard: guardOf(['SECRET_LINE=1']), stable: false })).toEqual({
      refuse: true,
      reasons: ['unstable'],
    });
    expect(
      decide({ ...base, guard: guardOf(['SECRET_LINE=1'], undefined, 0, true), stable: true }),
    ).toEqual({ refuse: true, reasons: ['stale'] });
    // Each cause gives only its own word, and several are all given, in the fixed order.
    expect(
      decide({ ...base, guard: guardOf([], INCOMPLETE_LINK, 0, true), stable: false }),
    ).toEqual({ refuse: true, reasons: ['link', 'unstable', 'stale'] });
  });

  // (stage 6 fixer) Fail closed (P16, "Representation": the index states its completeness): a
  // guard with no coverage, one marked incomplete with no known word, or one with a word outside
  // the fixed list refuses with `failed`; a known word keeps its own word beside it.
  it('the decision fails closed: no coverage, incomplete with no known word, or an unknown word refuses with failed', async () => {
    const decide = await need('coverageDecision');
    const base = { enforced: true, patterns: ['secrets/**'], stable: true };
    const { coverage: _dropped, ...noCoverage } = guardOf(['SECRET_LINE=1']);
    expect(decide({ ...base, guard: noCoverage })).toEqual({ refuse: true, reasons: ['failed'] });
    for (const coverage of [
      { complete: false, reasons: [] },
      { complete: true, reasons: ['bogus'] },
      { complete: false, reasons: ['bogus'] },
    ]) {
      expect(
        decide({ ...base, guard: guardOf(['SECRET_LINE=1'], coverage) }),
        JSON.stringify(coverage),
      ).toEqual({ refuse: true, reasons: ['failed'] });
    }
    expect(
      decide({
        ...base,
        guard: guardOf(['SECRET_LINE=1'], { complete: false, reasons: ['bogus', 'link'] }),
      }),
    ).toEqual({ refuse: true, reasons: ['link', 'failed'] });
    // The control: a complete coverage with no word sends.
    expect(decide({ ...base, guard: guardOf(['SECRET_LINE=1']) })).toEqual({ refuse: false });
  });

  it('contentCoverage fails closed on a word outside the fixed list: incomplete, with failed', async () => {
    const contentCoverage = await need('contentCoverage');
    expect(contentCoverage({ ...NONE, folders: ['bogus'] })).toEqual({
      complete: false,
      reasons: ['failed'],
    });
    expect(contentCoverage({ ...NONE, folders: ['link', 'bogus'] })).toEqual({
      complete: false,
      reasons: ['link', 'failed'],
    });
  });

  it('the decision with coverageEnforced() false, or with no pattern set, sends whatever the coverage (the exclude: [] control)', async () => {
    const decide = await need('coverageDecision');
    for (const guard of [guardOf([], INCOMPLETE_LINK), undefined]) {
      expect(decide({ enforced: false, patterns: ['secrets/**'], guard, stable: false })).toEqual({
        refuse: false,
      });
      expect(decide({ enforced: true, patterns: [], guard, stable: false })).toEqual({
        refuse: false,
      });
    }
  });

  it("a blank pattern counts as set, for Y and for the Windows reader's tier A alike (5c §4.2)", async () => {
    // Tier A's `patternSet` is `patternsSet(excludePatterns())` (extension.ts): Y's raw list length.
    const patternsSet = await need('patternsSet');
    const decide = await need('coverageDecision');
    expect(patternsSet(['  '])).toBe(true);
    expect(patternsSet([])).toBe(false);
    const guard = guardOf([], INCOMPLETE_LINK);
    expect(decide({ enforced: true, patterns: ['  '], guard, stable: false }).refuse).toBe(true);
  });

  it('stale: an IndexCache whose file keeps changing past MAX_REBUILDS_AFTER_CHANGE reports it, and the request is refused', async () => {
    const decide = await need('coverageDecision');
    const pending: ((value: Guard) => void)[] = [];
    let now = 0;
    const cache = new IndexCache<Guard>(
      () => new Promise<Guard>((resolve) => pending.push(resolve)),
      60_000,
      () => now,
    );
    const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    const dated = cache.getDated();
    for (let n = 0; n <= MAX_REBUILDS_AFTER_CHANGE; n++) {
      await flush();
      now += 1;
      cache.drop();
      pending[n]!(guardOf(['KEEPS_CHANGING_LINE=1']));
    }
    const { value, startedAt, stale } = await dated;
    expect(stale).toBe(true);
    // The guard the provider reads carries startedAt and stale.
    const guard: Guard = { ...value, startedAt, stale };
    expect(decide({ enforced: true, patterns: ['secrets/**'], guard, stable: true })).toEqual({
      refuse: true,
      reasons: ['stale'],
    });
  });

  // P16, "The followSymlinks-off gap": a change to `search.followSymlinks` invalidates the index
  // (new, seen red first); a change to `magipilot.exclude` does too (a control: it exists at
  // extension.ts:696-698). The configuration listener returns early for any key outside
  // `magipilot`, so the new invalidation sits before that return.
  it('a change to search.followSymlinks invalidates the index; magipilot.exclude does too (control); others do not', async () => {
    const invalidates = await need('invalidatesIndex');
    const changed =
      (...sections: string[]) =>
      (section: string): boolean =>
        sections.some((one) => one === section || one.startsWith(`${section}.`));
    expect(invalidates(changed('search.followSymlinks'))).toBe(true);
    expect(invalidates(changed('magipilot.exclude'))).toBe(true);
    expect(invalidates(changed('magipilot.chat.enabled'))).toBe(false);
    expect(invalidates(changed('search.exclude'))).toBe(false);
    expect(invalidates(changed('editor.fontSize'))).toBe(false);
  });

  it('TTL_MS is 60 000 (the 60 seconds of the stale text), in a vscode-free module', async () => {
    expect(await need('TTL_MS')).toBe(60_000);
  });
});

// Round 15 (LINKOUT-3): the dispatch sequence, with a fake clock and TTL. Cases (2), (3), (4)'s
// check half, (6)'s check half and (7) of A43; the cache's cases are in indexCache.test.ts.
describe('chat: index age at dispatch (round 15)', () => {
  const TTL = 60_000;
  const ON = { enforced: true, patterns: ['secrets/**'] };

  /** Reads that answer in turn; an answer may move the clock, as a build or a name lookup would. */
  function reads(answers: readonly (() => DispatchRead<string>)[]): {
    read: () => Promise<DispatchRead<string>>;
    count: () => number;
  } {
    let count = 0;
    return {
      read: () => Promise.resolve(answers[count++]!()),
      count: () => count,
    };
  }

  it('(2) the clock passes TTL during name resolution: the read runs once more and the request uses the new build, never the old one', async () => {
    const readForDispatch = await need('readForDispatch');
    const clock = { now: 0 };
    const oldGuard = guardOf(['OLD_BUILD_ONLY_LINE=111111'], undefined, 0);
    const newGuard = guardOf(['NEW_BUILD_ONLY_LINE=222222'], undefined, TTL + 5);
    const source = reads([
      () => {
        // The guard was fresh when read; resolving the names took past the TTL.
        clock.now = TTL + 5;
        return { guard: oldGuard, names: 'old names', stable: true };
      },
      () => ({ guard: newGuard, names: 'new names', stable: false }),
    ]);
    const result = await readForDispatch({
      ...ON,
      read: source.read,
      now: () => clock.now,
      ttlMs: TTL,
    });
    expect(source.count()).toBe(2);
    expect(result.reads).toBe(2);
    // The new build was complete, but its read was not stable: the unstable rule applies again.
    expect(result.refuse).toEqual(['unstable']);
    // The final values come from the redo: its guard, its names and its `stable`.
    expect(result.guard).toBe(newGuard);
    expect(result.names).toBe('new names');
    expect(result.stable).toBe(false);
  });

  it('(2) a complete new build sends with its guard, names and stable; filterTurns with it removes a line only the new build indexed', async () => {
    const readForDispatch = await need('readForDispatch');
    const clock = { now: 0 };
    const oldGuard = guardOf(['OLD_BUILD_ONLY_LINE=111111'], undefined, 0);
    const newGuard = guardOf(['NEW_BUILD_ONLY_LINE=222222'], undefined, TTL + 5);
    const source = reads([
      () => {
        clock.now = TTL + 5;
        return { guard: oldGuard, names: 'old names', stable: true };
      },
      () => ({ guard: newGuard, names: 'new names', stable: true }),
    ]);
    const result = await readForDispatch({
      ...ON,
      read: source.read,
      now: () => clock.now,
      ttlMs: TTL,
    });
    expect(result.refuse).toBeUndefined();
    expect(result.reads).toBe(2);
    expect(result.guard).toBe(newGuard);
    expect(result.names).toBe('new names');
    expect(result.stable).toBe(true);
    const turns = [{ role: 'user' as const, text: 'NEW_BUILD_ONLY_LINE=222222' }];
    const filtered = filterTurns(turns, () => false, result.guard, {});
    expect(filtered.turns[0]!.text).not.toContain('NEW_BUILD_ONLY_LINE=222222');
    // Filtering with the first read's guard would have kept it.
    expect(filterTurns(turns, () => false, oldGuard, {}).turns[0]!.text).toContain(
      'NEW_BUILD_ONLY_LINE=222222',
    );
  });

  it('(2) a link out appeared in between: the new build is incomplete and the request is refused with its reasons, never sent on the old build', async () => {
    const readForDispatch = await need('readForDispatch');
    const clock = { now: 0 };
    const source = reads([
      () => {
        clock.now = TTL + 5;
        return { guard: guardOf(['OLD_LINE=11111111'], undefined, 0), names: 'old', stable: true };
      },
      () => ({
        guard: guardOf(['NEW_LINE=22222222'], INCOMPLETE_LINK, TTL + 5),
        names: 'new',
        stable: true,
      }),
    ]);
    const result = await readForDispatch({
      ...ON,
      read: source.read,
      now: () => clock.now,
      ttlMs: TTL,
    });
    expect(result.refuse).toEqual(['link']);
    expect(result.names).toBe('new');
  });

  it('(3) a rebuild that also ends TTL or more after its own start is refused with stale; a rebuild that throws with failed', async () => {
    const readForDispatch = await need('readForDispatch');
    const clock = { now: 0 };
    const slow = reads([
      () => {
        clock.now = TTL;
        return { guard: guardOf(['A_LINE=1111111'], undefined, 0), names: 'a', stable: true };
      },
      () => {
        // The rebuild started at TTL and the request is ready at 2 TTL.
        clock.now = 2 * TTL;
        return { guard: guardOf(['B_LINE=2222222'], undefined, TTL), names: 'b', stable: true };
      },
    ]);
    const stale = await readForDispatch({
      ...ON,
      read: slow.read,
      now: () => clock.now,
      ttlMs: TTL,
    });
    expect(stale.refuse).toEqual(['stale']);
    expect(stale.reads).toBe(2);
    const clock2 = { now: 0 };
    const thrown = reads([
      () => {
        clock2.now = TTL;
        return { guard: guardOf(['A_LINE=1111111'], undefined, 0), names: 'a', stable: true };
      },
      // The rebuild threw: the read has no guard.
      () => ({ guard: undefined, names: 'b', stable: true }),
    ]);
    const failed = await readForDispatch({
      ...ON,
      read: thrown.read,
      now: () => clock2.now,
      ttlMs: TTL,
    });
    expect(failed.refuse).toEqual(['failed']);
    expect(failed.reads).toBe(2);
  });

  it("(4) the check's boundary: an age of exactly TTL at the check reads again, TTL - 1 does not", async () => {
    const readForDispatch = await need('readForDispatch');
    for (const [age, expected] of [
      [TTL, 2],
      [TTL - 1, 1],
    ] as const) {
      const clock = { now: 0 };
      const source = reads([
        () => {
          clock.now = age;
          return { guard: guardOf(['A_LINE=1111111'], undefined, 0), names: 'a', stable: true };
        },
        () => ({ guard: guardOf(['B_LINE=2222222'], undefined, age), names: 'b', stable: true }),
      ]);
      const result = await readForDispatch({
        ...ON,
        read: source.read,
        now: () => clock.now,
        ttlMs: TTL,
      });
      expect(result.reads, `age ${age}`).toBe(expected);
      expect(result.refuse, `age ${age}`).toBeUndefined();
      expect(result.names, `age ${age}`).toBe(expected === 2 ? 'b' : 'a');
    }
  });

  it("(6) the clock steps back below the guard's startedAt: the read runs once more, then stale if the age is still negative", async () => {
    const readForDispatch = await need('readForDispatch');
    const clock = { now: 1_000 };
    const source = reads([
      () => ({ guard: guardOf(['A_LINE=1111111'], undefined, 2_000), names: 'a', stable: true }),
      () => ({ guard: guardOf(['B_LINE=2222222'], undefined, 3_000), names: 'b', stable: true }),
    ]);
    const result = await readForDispatch({
      ...ON,
      read: source.read,
      now: () => clock.now,
      ttlMs: TTL,
    });
    expect(result.reads).toBe(2);
    expect(result.refuse).toEqual(['stale']);
  });

  it('(7) a guard that reaches the check without startedAt (a NaN age): the read runs once more, then stale, never sent', async () => {
    const readForDispatch = await need('readForDispatch');
    const clock = { now: 5 };
    const source = reads([
      () => ({ guard: guardOf(['A_LINE=1111111'], undefined, null), names: 'a', stable: true }),
      () => ({ guard: guardOf(['B_LINE=2222222'], undefined, null), names: 'b', stable: true }),
    ]);
    const result = await readForDispatch({
      ...ON,
      read: source.read,
      now: () => clock.now,
      ttlMs: TTL,
    });
    expect(result.reads).toBe(2);
    expect(result.refuse).toEqual(['stale']);
  });

  it('the age check runs only where coverageEnforced() is true and a pattern is set: otherwise one read, nothing refused', async () => {
    const readForDispatch = await need('readForDispatch');
    for (const options of [
      { enforced: false, patterns: ['secrets/**'] },
      { enforced: true, patterns: [] },
    ]) {
      const clock = { now: 10 * TTL };
      const source = reads([
        () => ({
          guard: guardOf(['A_LINE=1111111'], INCOMPLETE_LINK, 0),
          names: 'a',
          stable: false,
        }),
      ]);
      const result = await readForDispatch({
        ...options,
        read: source.read,
        now: () => clock.now,
        ttlMs: TTL,
      });
      expect(result.reads).toBe(1);
      expect(result.refuse).toBeUndefined();
    }
  });

  // (stage 6 fixer) At most one redo, and only for a guard that is too old: a first read refused
  // for its own reason is not read again, even when a second read would send.
  it('a first read refused for its own reason (unstable, or coverage) is not read again', async () => {
    const readForDispatch = await need('readForDispatch');
    for (const [label, first, expected] of [
      [
        'unstable',
        { guard: guardOf(['A_LINE=1111111'], undefined, 0), names: 'a', stable: false },
        ['unstable'],
      ],
      [
        'coverage',
        { guard: guardOf(['A_LINE=1111111'], INCOMPLETE_LINK, 0), names: 'a', stable: true },
        ['link'],
      ],
    ] as const) {
      const source = reads([
        () => first,
        () => ({ guard: guardOf(['B_LINE=2222222'], undefined, 0), names: 'b', stable: true }),
      ]);
      const result = await readForDispatch({ ...ON, read: source.read, now: () => 1, ttlMs: TTL });
      expect(source.count(), label).toBe(1);
      expect(result.reads, label).toBe(1);
      expect(result.refuse, label).toEqual(expected);
      expect(result.names, label).toBe('a');
    }
  });

  // (stage 6 fixer) P16 (b): "If the new index is still TTL_MS or more old, the request is refused
  // with stale", also when the redo's own guard refuses for another reason.
  it('(3) a redo whose guard is incomplete and still TTL or more old gives its own words and stale', async () => {
    const readForDispatch = await need('readForDispatch');
    const clock = { now: 0 };
    const source = reads([
      () => {
        clock.now = TTL;
        return { guard: guardOf(['A_LINE=1111111'], undefined, 0), names: 'a', stable: true };
      },
      () => {
        clock.now = 2 * TTL;
        return {
          guard: guardOf(['B_LINE=2222222'], INCOMPLETE_LINK, TTL),
          names: 'b',
          stable: true,
        };
      },
    ]);
    const result = await readForDispatch({
      ...ON,
      read: source.read,
      now: () => clock.now,
      ttlMs: TTL,
    });
    expect(result.reads).toBe(2);
    expect(result.refuse).toEqual(['link', 'stale']);
  });

  // (stage 6 fixer) The patterns are read after the read, not before it: a pattern set while the
  // guard is read (the redo inside readStable gives a stable read) is judged, never the old empty
  // list; and a getter that stays empty refuses nothing.
  it('the patterns are read after the read: magipilot.exclude set while the request is read is judged', async () => {
    const readForDispatch = await need('readForDispatch');
    let patterns: readonly string[] = [];
    const source = reads([
      () => {
        patterns = ['secrets/**'];
        return { guard: guardOf(['A_LINE=1111111'], INCOMPLETE_LINK, 0), names: 'a', stable: true };
      },
    ]);
    const result = await readForDispatch({
      enforced: true,
      patterns: () => patterns,
      read: source.read,
      now: () => 1,
      ttlMs: TTL,
    });
    expect(result.refuse).toEqual(['link']);
    // The control: the getter stays empty, so nothing is refused.
    const empty = reads([
      () => ({ guard: guardOf(['A_LINE=1111111'], INCOMPLETE_LINK, 0), names: 'a', stable: true }),
    ]);
    const sent = await readForDispatch({
      enforced: true,
      patterns: () => [],
      read: empty.read,
      now: () => 1,
      ttlMs: TTL,
    });
    expect(sent.refuse).toBeUndefined();
    expect(sent.reads).toBe(1);
    // A pattern removed while the request is read: nothing left to protect, so no age check (no
    // redo, no stale), also when it goes during the redo of a guard that was too old.
    for (const during of ['first', 'redo'] as const) {
      let shrinking: readonly string[] = ['secrets/**'];
      const cleared = reads([
        () => {
          if (during === 'first') shrinking = [];
          return { guard: guardOf(['A_LINE=1111111'], undefined, 0), names: 'a', stable: true };
        },
        () => {
          shrinking = [];
          return { guard: guardOf(['B_LINE=2222222'], undefined, 0), names: 'b', stable: true };
        },
      ]);
      const kept = await readForDispatch({
        enforced: true,
        patterns: () => shrinking,
        read: cleared.read,
        now: () => 10 * TTL,
        ttlMs: TTL,
      });
      expect(cleared.count(), during).toBe(during === 'first' ? 1 : 2);
      expect(kept.refuse, during).toBeUndefined();
      expect(kept.names, during).toBe(during === 'first' ? 'a' : 'b');
    }
  });
});

// LINKOUT-6 (round 19; P16, "Error text"): `failed` for a search.followSymlinks value that is not a
// boolean. "Try again." does not fit that cause, so it has its own cause and advice under the same
// word (an exception to "one cause and one advice per reason", a choice for the plan reviewer to
// confirm). The reason list carries words only, so the coverage carries the count `settingInvalid`
// (meta only, rule 7), and the text is chosen by it. Red at the head before the fix.
describe('chat: a search.followSymlinks value that is not a boolean (LINKOUT-6, round 19)', () => {
  const SETTING_CAUSE =
    "a workspace folder's search.followSymlinks is set to a value other than true or false";
  const SETTING_ADVICE = 'Set search.followSymlinks to true or false.';

  it('the coverage of a build with such a folder: incomplete with exactly failed, and settingInvalid', async () => {
    const contentCoverage = await need('contentCoverage');
    expect(contentCoverage({ ...NONE, folders: ['failed'], settingInvalid: 1 })).toEqual({
      complete: false,
      reasons: ['failed'],
      settingInvalid: 1,
    });
    // Control: no such folder, no count.
    expect(contentCoverage({ ...NONE, folders: ['failed'], settingInvalid: 0 })).toEqual({
      complete: false,
      reasons: ['failed'],
    });
  });

  it("the error text for that cause: its own cause and advice under failed, never 'Try again.'", async () => {
    const refusalText = await need('refusalText');
    expect(refusalText(['failed'], { settingInvalid: true })).toBe(
      `${PREFIX} (${SETTING_CAUSE}). ${SETTING_ADVICE}`,
    );
    expect(refusalText(['failed'], { settingInvalid: true })).not.toContain('Try again.');
    // With other words, the cause joins them in reason order.
    expect(refusalText(['link', 'failed'], { settingInvalid: true })).toBe(
      `${PREFIX} (${TEXTS.link![0]}; ${SETTING_CAUSE}). ${TEXTS.link![1]} ${SETTING_ADVICE}`,
    );
    // Controls: without the signal, failed keeps its text; the signal changes no other word.
    expect(refusalText(['failed'])).toBe(`${PREFIX} (${TEXTS.failed![0]}). ${TEXTS.failed![1]}`);
    expect(refusalText(['failed'], { settingInvalid: false })).toBe(refusalText(['failed']));
    expect(refusalText(['link'], { settingInvalid: true })).toBe(refusalText(['link']));
  });
});
