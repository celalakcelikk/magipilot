// A45 (docs/plans/phase-5-windows.md, row A45; WIN-010 round 9, WIN-011 round 10): the case list
// of the real-disk check "no access through a reparse point that `readlink` cannot read". Pure data,
// no file-system call, so it runs on every OS: `networkLinks.test.ts` builds the fixtures and runs
// one child process per case on the VM, and a Mac test checks the list (unique addresses, none of
// the reserved ones, and the two counts).
//
// Each fixture is placed in each placement, and each placement runs its entry points. `J2` and
// `J3` are also reached by alias. A case that reaches a fixture whose chain ends at a share has an
// address of its own: one address per fixture, placement, entry point and runtime, so the contact
// driver (`test/vm/w010-contact.ps1`) can tell which case made a contact. The two runtimes use the
// same addresses one after the other; the driver waits 65 s before a run, so no address is reused
// within 65 s. The `indexSearchFolders` cases need commit 2 of step 7b (v) and are counted apart
// (round 10: the pre-wiring part runs without them). So are the scan-root alias cases (round 12):
// J2 and J3 as the written scan root, spelled by an alias and validated through `folderOnShare`
// before any scan; they call `indexSearchFolders` and `scanFolderLinks`, so they belong to the
// complete part. The complete part's count is the pre-wiring count plus both.

/** The fixtures of row A45. */
export type A45Fixture = 'J2' | 'J3' | 'E7' | 'E9' | 'E10' | 'X1' | 'X2' | 'U1';

/** Where a fixture is placed. */
export type A45Placement =
  | 'workspace folder'
  | 'folder above'
  | 'chat path'
  | 'document'
  | 'import candidate folder'
  | 'dependency'
  | 'found path folder'
  | 'scan entry'
  | 'scan root';

/** How the path names the fixture: by its name, or by an alias (J2 and J3 only). */
export type A45Alias =
  'name' | 'other case' | 'short name' | 'index allocation' | 'trailing dot' | 'trailing space';

/** The entry points of row A45, each driven through the production adapters. */
export type A45Entry =
  | 'isExcludedPath attachment'
  | 'isExcludedPath diff'
  | 'isExcludedPath element'
  | 'realpath'
  | 'isDirectory'
  | 'readdir'
  | 'inlineRealPath'
  | 'toolDeps matches'
  | 'folderOnShare'
  | 'resolveAttachmentNames'
  | 'indexSearchFolders'
  | 'indexDiscovery'
  | 'ImportContext.collect'
  | 'dependenciesCurrent'
  | 'scanFolderLinks';

/** The counted parts of the case list (row A45, round 10 and round 12). */
export type A45Part = 'pre-wiring' | 'commit 2' | 'scan root alias';

export interface A45Case {
  /** `c001`, `c002`, …: the case's folder and its selector. */
  id: string;
  fixture: A45Fixture;
  placement: A45Placement;
  alias: A45Alias;
  entry: A45Entry;
  /** The unroutable address this case's fixture leads to, if its chain ends at one. */
  address?: string;
  /**
   * `pre-wiring` runs after commit 1b; `commit 2` (the `indexSearchFolders` cases) and
   * `scan root alias` (round 12) run in the complete part, once `indexSearchFolders` exists.
   */
  part: A45Part;
}

const FIXTURES: readonly A45Fixture[] = ['J2', 'J3', 'E7', 'E9', 'E10', 'X1', 'X2', 'U1'];

/** The entry points that each placement runs. */
export const ENTRIES: Readonly<Record<A45Placement, readonly A45Entry[]>> = {
  'workspace folder': [
    'isExcludedPath attachment',
    'isExcludedPath diff',
    'isExcludedPath element',
    'toolDeps matches',
    'inlineRealPath',
    'folderOnShare',
    'resolveAttachmentNames',
    'indexSearchFolders',
    'ImportContext.collect',
  ],
  'folder above': [
    'isExcludedPath attachment',
    'isExcludedPath diff',
    'isExcludedPath element',
    'toolDeps matches',
    'inlineRealPath',
    'folderOnShare',
    'resolveAttachmentNames',
    'indexSearchFolders',
    'ImportContext.collect',
  ],
  // `toolDeps().matches` of a path inside the workspace folder is the patterns on its relative
  // path: it makes no call at either commit, so it is not a case here (it is one for the folder
  // placements, whose external path goes through the folder loop).
  'chat path': [
    'isExcludedPath attachment',
    'isExcludedPath diff',
    'isExcludedPath element',
    'realpath',
    'isDirectory',
    'readdir',
    'inlineRealPath',
  ],
  document: ['ImportContext.collect', 'inlineRealPath'],
  'import candidate folder': ['ImportContext.collect'],
  dependency: ['dependenciesCurrent'],
  'found path folder': ['indexDiscovery'],
  'scan entry': ['scanFolderLinks'],
  // Round 12: J2 and J3 by alias only (`SCAN_ROOT_ALIAS` below), never by name.
  'scan root': ['indexSearchFolders', 'scanFolderLinks'],
};

/**
 * The placements in which J2 and J3 are also reached by alias in the pre-wiring part. Not `scan
 * entry`: a listing gives each entry by its own name, so a scanned entry has no alias. The P16
 * placement by alias is the written scan root spelled by that alias (round 12, C6): the
 * `scan root` placement, added after these.
 */
const ALIAS_PLACEMENTS: readonly A45Placement[] = [
  'chat path',
  'document',
  'import candidate folder',
];
const ALIASES: readonly A45Alias[] = [
  'other case',
  'short name',
  'index allocation',
  'trailing dot',
  'trailing space',
];

/** Addresses the cases never get: the positive controls' and the A20 case's. */
export const RESERVED = ['192.0.2.200', '192.0.2.250', '192.0.2.251', '203.0.113.250'];

/** The unroutable addresses, in the order they are handed out (TEST-NET-1, -2, -3). */
export function addressPool(): string[] {
  const pool: string[] = [];
  for (const net of ['192.0.2', '198.51.100', '203.0.113']) {
    for (let host = 1; host <= 254; host++) {
      const address = `${net}.${host}`;
      if (!RESERVED.includes(address)) pool.push(address);
    }
  }
  return pool;
}

/** Whether a fixture's chain ends at an unroutable address (and so needs one). */
export function needsAddress(fixture: A45Fixture): boolean {
  return fixture !== 'J3' && fixture !== 'E7' && fixture !== 'E10';
}

/** The regression cases of row A45, in the order they run. */
export function a45Cases(): A45Case[] {
  const pool = addressPool();
  const cases: A45Case[] = [];
  const add = (
    fixture: A45Fixture,
    placement: A45Placement,
    alias: A45Alias,
    entry: A45Entry,
    scanRoot = false,
  ): void => {
    const id = `c${String(cases.length + 1).padStart(3, '0')}`;
    const part: A45Part = scanRoot
      ? 'scan root alias'
      : entry === 'indexSearchFolders'
        ? 'commit 2'
        : 'pre-wiring';
    const address = needsAddress(fixture) ? pool.shift() : undefined;
    if (needsAddress(fixture) && address === undefined) throw new Error('A45: addresses ran out');
    cases.push({ id, fixture, placement, alias, entry, part, ...(address ? { address } : {}) });
  };
  for (const fixture of FIXTURES) {
    for (const placement of Object.keys(ENTRIES) as A45Placement[]) {
      // The scan root is reached by alias only (round 12); by name it is the workspace folder.
      if (placement === 'scan root') continue;
      for (const entry of ENTRIES[placement]) add(fixture, placement, 'name', entry);
    }
  }
  for (const fixture of ['J2', 'J3'] as const) {
    for (const alias of ALIASES) {
      for (const placement of ALIAS_PLACEMENTS) {
        // P9 skips an import specifier holding `:` before any lookup, at either commit.
        if (alias === 'index allocation' && placement === 'import candidate folder') continue;
        for (const entry of ENTRIES[placement]) add(fixture, placement, alias, entry);
      }
    }
  }
  // Round 12: the scan-root alias cases, after every earlier case, so that the earlier ids and
  // addresses stay as the review log cites them.
  for (const fixture of ['J2', 'J3'] as const) {
    for (const alias of ALIASES) {
      for (const entry of ENTRIES['scan root']) add(fixture, 'scan root', alias, entry, true);
    }
  }
  return cases;
}

/** The case list's counts, as the tests log them (`a45-list`) and the driver checks them. */
export function a45Counts(cases: readonly A45Case[] = a45Cases()): {
  all: number;
  pre: number;
  /** The cases the complete part adds to the pre-wiring part: `isf` and `alias` together. */
  commit2: number;
  /** The `indexSearchFolders` cases by name (round 10). */
  isf: number;
  /** The scan-root alias cases (round 12). */
  alias: number;
} {
  const pre = cases.filter((c) => c.part === 'pre-wiring').length;
  const isf = cases.filter((c) => c.part === 'commit 2').length;
  const alias = cases.filter((c) => c.part === 'scan root alias').length;
  return { all: cases.length, pre, commit2: isf + alias, isf, alias };
}

/** A case's title: its id, fixture, alias, placement and entry point. */
export function a45Title(c: A45Case): string {
  const by = c.alias === 'name' ? '' : ` by ${c.alias}`;
  const at = c.address ? ` (${c.address})` : '';
  return `${c.id} ${c.fixture}${by} as ${c.placement}: ${c.entry}${at}`;
}

/** What a child process runs: one entry point, or one raw call of a positive control. */
export interface A45ChildSpec {
  id: string;
  entry: A45Entry | 'raw stat' | 'raw lstat';
  /** The workspace folder of the oracle, the lookup and ImportContext. */
  folder: string;
  /** The path given to the entry point (a chat path, the document, a found path, …). */
  path: string;
  /** ImportContext: the document and its text. */
  document?: string;
  documentText?: string;
  /** indexDiscovery: the found paths. */
  found?: string[];
  /** dependenciesCurrent: after the first collect, `from` is renamed to `aside` and `fixture` to `from`. */
  swap?: { from: string; aside: string; fixture: string };
  /**
   * The scan-root alias cases (round 12): `scanFolderLinks` runs only after `folderOnShare` has
   * judged the written root local, as P16's order has it (the folder on a share first). A raw scan
   * of an alias-spelled root would list through the junction.
   */
  validateRoot?: boolean;
  /**
   * E9 and E10 (row A45: `network`, never `absent`): a path through the fixture that the child walks
   * once more after the entry point, with the production walk (`walkLinks`) and the same recorder,
   * so that the case records the class the walk gives.
   */
  walkPath?: string;
}

/** One child's answer (the last line it prints). */
export interface A45ChildResult {
  marker: 'a45-child';
  id: string;
  uv: string;
  node: string;
  electron: string | null;
  ok: boolean;
  /** The entry point's answer, made plain for JSON. */
  value?: unknown;
  /** The error the entry point threw, if any. */
  error?: string;
  /** Wall time of the call itself, in ms. */
  ms: number;
  /** `<member> <path>` for each recorded adapter call, in order. */
  calls: string[];
  /** Set when the entry point is not there (commit 2's `indexSearchFolders` before commit 2). */
  missing?: string;
  /** How many of `calls` the entry point made; the rest are the walk of `walkPath`, if any. */
  entryCalls?: number;
  /** The walk's class of `walkPath` (`network`, `local`, `absent` or `unwalked`), if one was asked. */
  walkClass?: string;
}

/** The fixtures that row A45 requires to give `network`, never `absent`. */
export const NEVER_ABSENT: readonly A45Fixture[] = ['E9', 'E10'];

/**
 * What is wrong with a case's walk class (row A45: `E9` and `E10` give `network`, never `absent`),
 * or `undefined`. Other fixtures carry no walk class.
 */
export function walkClassProblem(
  fixture: A45Fixture,
  walkClass: string | null | undefined,
): string | undefined {
  if (!NEVER_ABSENT.includes(fixture)) return undefined;
  if (walkClass === undefined || walkClass === null) return `${fixture}: no walk class recorded`;
  return walkClass === 'network'
    ? undefined
    : `${fixture}: the walk gives ${walkClass}, not network`;
}

/** What premise P1 measured for one control (`E3` or `E4`): `readlink` by each spelling. */
export interface P1Answers {
  key: string;
  /** `readlink` by the long name. */
  long: string;
  /** By another case. */
  otherCase: string;
  /**
   * By the 8.3 name: the answer; `undefined` when fsutil shows short names off (a named skip);
   * `null` when they are on and the entry has no 8.3 name (it cannot be checked: a failure).
   */
  shortName?: string | null;
  /** By a trailing dot. */
  trailingDot: string;
}

/**
 * Premise P1's verdict (row A45, round 11): by another case and, when short names are on, by the
 * 8.3 name, `readlink` must give the long name's target, else the fallback applies (`fallback`); by
 * a trailing dot it must throw `ENOENT`, since Node keeps the dot and the spelling names a different
 * entry that does not exist (`trailingDot`). The stream answers are recorded only.
 */
export function p1Verdict(answers: readonly P1Answers[]): {
  fallback: string[];
  trailingDot: string[];
} {
  const fallback: string[] = [];
  const trailingDot: string[] = [];
  for (const one of answers) {
    if (one.otherCase !== one.long) {
      fallback.push(`${one.key} by another case: ${one.otherCase} (long name: ${one.long})`);
    }
    if (one.shortName === null) {
      fallback.push(`${one.key} by the 8.3 name: none, although fsutil shows short names on`);
    } else if (one.shortName !== undefined && one.shortName !== one.long) {
      fallback.push(`${one.key} by the 8.3 name: ${one.shortName} (long name: ${one.long})`);
    }
    if (one.trailingDot !== 'ENOENT') {
      trailingDot.push(`${one.key} by a trailing dot: ${one.trailingDot} (round 11: ENOENT)`);
    }
  }
  return { fallback, trailingDot };
}
