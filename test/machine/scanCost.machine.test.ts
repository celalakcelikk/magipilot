// A44a (docs/plans/phase-5-windows.md §8, step 7b (v)): P16's scan cost, before the wiring. Outside `npm test` (test/unit/**): it runs only through vitest.machine.config.mts, on the
// Windows VM, in a fresh clone after `npm ci`, with MAGIPILOT_SCAN_ROOT set to that clone. A plain
// win32 skip elsewhere, as A14. vitest reads `-t` as a regular expression, so the row's filter needs
// its parentheses escaped: `-t "pre-scan cost \(A44\)"`.
//
// Four cases, in order. (1) The Dirent check: in a temp folder, one entry of each link kind of
// A43's real-disk list, and the listing type (`readdir` with file types, NODE_FOLDER_FS.entries) of
// each: the evidence that the listing marks every kind as a link (WIN-010, round 9: there is one
// scan, with no variant and no `lstat`; the round 8 variant decision is withdrawn). (2) The clone:
// one warm-up and 10 scans with NODE_FOLDER_FS (A44a: no cap; A44b: the committed caps). (3) The clone with a directory link to
// \\localhost\C$\… in its deepest folder: the time to the refusal. (4) A larger tree: ten copies of
// the clone's folder and file names, as empty folders and empty files, in a scratch folder (no
// download, no content). Every link this file makes is removed alone (rmdir/unlink on the link),
// never through it.
//
// A44b (step 7b (v), after commit 2): the same command in a fresh clone of the step 7b head after
// `npm ci`, now with the committed caps (`SCAN_MAX_DIRS`, `SCAN_MAX_ENTRIES`; checked first): the
// clone and the larger tree must not be refused. Then, round 9, under Node 22 and under Code.exe
// (ELECTRON_RUN_AS_NODE=1), one warm-up and 10 runs each, median, maximum and p95 logged: the
// listings (`readdirSync` and `promises.readdir` with types) of folders of 5, 50, 200, 2 000 and
// 20 000 entries; a depth-7 walk, cold and warm; and, through the production adapters on the
// clone, an inline request (a document, 10 tabs, a file with 10 imports), a chat request (20
// absolute paths, 3 workspace folders) and a chat request with a long history (200 paths across
// turns, filtered by `filterTurns`). Proposed bounds: inline under 5 ms p95, chat under 25 ms p95;
// the long history has no bound. Red on a bound, or on any logged adapter call that is `lstat`.
// The requests are measured at `7d1c98e` too: that run takes this file into a checkout of
// `7d1c98e` and selects `-t "listings and requests \(A44b"`; it drives only entry points whose
// signatures are the same at both commits (`createPathOracle` with `NODE_ORACLE_FS`,
// `inlineExcluded`, `ImportContext` with `NODE_FOLDER_FS` spread with Node's `realpath`, `stat` and
// `readFile`, `walkLinks` and `filterTurns`), and there its `lstat` check fails by design: the
// times are the record before WIN-010.
//
// Commit 2b (round 14, owner delegation 2026-11-15; D6, D8; rounds 15 and 16). The requests run
// with 5 warm-ups and 60 timed runs, p95 nearest rank over the 60. The bounds are decided on
// `Code.exe` (ELECTRON_RUN_AS_NODE=1; `process.versions.electron` set): inline p95 under 10 ms,
// chat p95 under 25 ms; under Node they are recorded with no bound. The inline request's listings
// are asserted exactly: 71 per request, fixed with the clone at `C:\mp work\p16b2`; the count
// depends on the depth, so the clone must be at that depth, 2 (`./cloneDepth.ts`; step 7b
// close-out: any fresh clone at depth 2, red at another). (Round 19, WIN-PERF-1) The inline
// provider now takes one listing memo per synchronous stretch (`PathOracle.inlineRealPaths()`, a
// fresh memo per stretch, never kept across an await or a request), so the request's synchronous
// part (the document and the 10 tabs) takes one memo, as the provider's stretch after the import
// signatures does, and the count is 14: 7 for that part (the document's walk lists `C:\`,
// `C:\mp work`, the clone and the document's folder; the first tab adds `src`, `core` and
// `context`; the other 9 tabs list nothing new), down from 64 with one memo per call (4 + 10 x 6),
// plus the 7 of `ImportContext.collect` (71 - 64), which keeps its per-call memos. The 64 and the 7
// of the synchronous part are checked on the Mac on a fake of the same shape (pathOracle.test.ts,
// WIN-PERF-1); the 7 of the imports is an inference from 71 until the VM run. Recorded with no bound: the synchronous
// `inlineExcluded` part alone and an inline request in a folder at depth 6. (`7d1c98e` beside the head, alternated in one clone,
// is the run's procedure, not this file's.) The caps half (D8): both clone variants, without and
// with `.vscode-test`, and a larger tree of each (ten copies of its names, empty) are counted by a
// read-only measuring walk: the scan's listing calls, no caps, no refusal stop, and still no
// listing of a link or of anything below one. While the `.asar` substring rule stands (stage 1 of
// commit 2b), the production scan refuses the `.vscode-test` variant at `node_modules.asar.unpacked`
// (`kind`): expected, not red. The scans run in the followSymlinks-on mode with the committed caps
// and link-analysis budget; the clones are judged by the link analysis (accepted links, edges
// visited when the result reports them, time), red when it refuses either clone (`linkGraph`).
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  promises,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { win32 } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { platformExcludeOptions } from '../../src/core/context/exclude';
import {
  DEFAULT_IMPORT_OPTIONS,
  ImportContext,
  type ImportFs,
} from '../../src/core/context/importContext';
import {
  SCAN_MAX_DIRS,
  SCAN_MAX_ENTRIES,
  SCAN_MAX_LINK_CHAIN,
  SCAN_MAX_LINK_EDGES,
  SCAN_MAX_LINK_NODES,
  scanFolderLinks,
  walkLinks,
  type FolderScan,
  type ScanConfig,
  type ScanEntry,
} from '../../src/core/context/networkLinks';
import { NODE_FOLDER_FS, NODE_ORACLE_FS } from '../../src/core/context/nodeLinkFs';
import { createPathOracle, inlineExcluded } from '../../src/core/context/pathOracle';
import { filterTurns, type ChatTurn } from '../../src/features/chat/messages';
import { A44B_CLONE_DEPTH, driveDepth } from './cloneDepth';

const W = platformExcludeOptions('win32');
const RUNS = 10;
const LONG = 60 * 60 * 1000;
/** Every folder and link this file made, removed in afterAll if a case did not get to it. */
const made: { links: string[]; folders: string[] } = { links: [], folders: [] };
/** Whether case (1) saw the listing mark every kind as a link; the later cases need it. */
let listingChecked = false;
/**
 * The counts of the clone without `.vscode-test` (round 14: the variant that must pass), for case
 * (4): from the production scan when the clone holds no `.vscode-test`, else from D8's measuring
 * walk with that folder left out (the production scan refuses that variant, `kind`).
 */
let cloneScan: Pick<FolderScan, 'dirs' | 'entries'> | undefined;
/** Whether the committed caps are the plan's (A44b); the scans below run with them. */
let capsChecked = false;

/** `\\localhost\C$\<path without its drive>`. */
const unc = (path: string): string => `\\\\localhost\\${path[0]}$${path.slice(2)}`;

function flags(entry: { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean }) {
  const set = [
    entry.isSymbolicLink() ? 'link' : '',
    entry.isDirectory() ? 'dir' : '',
    entry.isFile() ? 'file' : '',
  ].filter((flag) => flag !== '');
  return set.length === 0 ? 'unknown' : set.join('+');
}

function stats(times: number[]): { median: number; max: number; min: number } {
  const sorted = [...times].sort((a, b) => a - b);
  const mid = sorted.length / 2;
  const median =
    sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[Math.floor(mid)]!;
  return {
    median: Math.round(median),
    max: Math.round(sorted[sorted.length - 1]!),
    min: Math.round(sorted[0]!),
  };
}

/**
 * One warm-up and RUNS timed scans with the committed caps (A44b; A44a ran with none); every run
 * must give the same answer and counts.
 */
/** The committed caps and link-analysis budget (commit 2b, round 16). */
const COMMITTED: ScanConfig = {
  maxDirs: SCAN_MAX_DIRS,
  maxEntries: SCAN_MAX_ENTRIES,
  maxLinkNodes: SCAN_MAX_LINK_NODES,
  maxLinkEdges: SCAN_MAX_LINK_EDGES,
  maxLinkChain: SCAN_MAX_LINK_CHAIN,
};
/** The scan before `findFiles` in a folder whose `search.followSymlinks` is on (round 15). */
const ON = { acceptInside: true };

async function measure(label: string, folder: string) {
  expect(capsChecked, 'the committed caps were not checked').toBe(true);
  const config = COMMITTED;
  const warm = await scanFolderLinks(folder, NODE_FOLDER_FS, W, config, ON);
  const times: number[] = [];
  let last: FolderScan = warm;
  for (let run = 0; run < RUNS; run++) {
    const started = performance.now();
    last = await scanFolderLinks(folder, NODE_FOLDER_FS, W, config, ON);
    times.push(performance.now() - started);
    expect(last, `${label}: run ${run + 1} differs from the warm-up`).toEqual(warm);
  }
  const summary = stats(times);
  // The link analysis's own counts (A44b, round 16): absent when no link reached it (0 accepted).
  const nodes = last.linkNodes ?? 0;
  const edges = last.linkEdges ?? 0;
  expect(nodes, `${label}: accepted links within the committed budget`).toBeLessThan(
    config.maxLinkNodes,
  );
  expect(edges, `${label}: edges visited within the committed budget`).toBeLessThan(
    config.maxLinkEdges,
  );
  expect(last.linkEdges === undefined, `${label}: both counts or neither`).toBe(
    last.linkNodes === undefined,
  );
  console.log(
    `A44b ${label} (caps ${config.maxDirs}/${config.maxEntries}, budget ${config.maxLinkNodes}/${config.maxLinkEdges}/${config.maxLinkChain}): ` +
      `refused=${last.refused} reason=${last.reason ?? '-'} linkGraph=${last.linkGraph ?? '-'} ` +
      `dirs=${last.dirs} entries=${last.entries} links=${last.links} linkNodes=${nodes} linkEdges=${edges} ` +
      `median=${summary.median}ms max=${summary.max}ms min=${summary.min}ms ` +
      `runs=[${times.map((t) => Math.round(t)).join(',')}]`,
  );
  return { result: last, ...summary };
}

/**
 * D8's measuring walk (round 14): the scan's listing calls through `NODE_FOLDER_FS.entries`, with no
 * caps and no refusal stop. It lists the root and each folder below it that the listing shows as a
 * plain folder, and never lists a link or anything below one; `skip` names root folders left out.
 */
async function measuringWalk(
  root: string,
  skip: readonly string[],
): Promise<{ dirs: number; entries: number; links: number; ms: number }> {
  const started = performance.now();
  let dirs = 0;
  let entries = 0;
  let links = 0;
  const queue = [root];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    dirs++;
    const listing = (await NODE_FOLDER_FS.entries(next)).filter(
      (entry) => next !== root || !skip.includes(entry.name),
    );
    entries += listing.length;
    for (const entry of listing) {
      if (entry.isSymbolicLink() || !(entry.isDirectory() || entry.isFile())) links++;
      else if (entry.isDirectory()) queue.push(win32.join(next, entry.name));
    }
  }
  return { dirs, entries, links, ms: performance.now() - started };
}

/** The clone's folders (relative, the root as '') and files, read as the scan reads them. */
function shape(
  root: string,
  skip: readonly string[] = [],
): {
  dirs: string[];
  files: string[];
  links: string[];
  deepest: string;
} {
  const dirs: string[] = [];
  const files: string[] = [];
  const links: string[] = [];
  let deepest = '';
  let depth = -1;
  const queue = [''];
  for (let rel = queue.shift(); rel !== undefined; rel = queue.shift()) {
    dirs.push(rel);
    const here = rel === '' ? 0 : rel.split('\\').length;
    if (here > depth) {
      depth = here;
      deepest = rel;
    }
    const listing: ScanEntry[] = readdirSync(win32.join(root, rel), { withFileTypes: true }).filter(
      (entry) => rel !== '' || !skip.includes(entry.name),
    );
    for (const entry of listing) {
      const child = rel === '' ? entry.name : `${rel}\\${entry.name}`;
      if (entry.isSymbolicLink()) links.push(child);
      else if (entry.isDirectory()) queue.push(child);
      else files.push(child);
    }
  }
  return { dirs, files, links, deepest };
}

describe.skipIf(process.platform !== 'win32')('pre-scan cost (A44)', () => {
  const root = process.env.MAGIPILOT_SCAN_ROOT ?? '';

  afterAll(() => {
    for (const link of made.links.reverse()) {
      try {
        rmdirSync(link);
      } catch {
        try {
          unlinkSync(link);
        } catch {
          // gone already
        }
      }
    }
    for (const folder of made.folders) {
      rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, LONG);

  it('MAGIPILOT_SCAN_ROOT names the clone, a drive path with no trailing separator', () => {
    expect(root, 'set MAGIPILOT_SCAN_ROOT to the fresh clone').toMatch(/^[A-Za-z]:\\.*[^\\]$/);
    expect(readdirSync(root)).toContain('package.json');
  });

  it("A44b: the committed caps are the plan's (SCAN_MAX_DIRS 36000, SCAN_MAX_ENTRIES 320000)", () => {
    console.log(`A44b caps: SCAN_MAX_DIRS=${SCAN_MAX_DIRS} SCAN_MAX_ENTRIES=${SCAN_MAX_ENTRIES}`);
    expect({ SCAN_MAX_DIRS, SCAN_MAX_ENTRIES }).toEqual({
      SCAN_MAX_DIRS: 36_000,
      SCAN_MAX_ENTRIES: 320_000,
    });
    // Round 16: the link analysis's committed budget.
    console.log(
      `A44b budget: SCAN_MAX_LINK_NODES=${SCAN_MAX_LINK_NODES} SCAN_MAX_LINK_EDGES=${SCAN_MAX_LINK_EDGES} SCAN_MAX_LINK_CHAIN=${SCAN_MAX_LINK_CHAIN}`,
    );
    expect({ SCAN_MAX_LINK_NODES, SCAN_MAX_LINK_EDGES, SCAN_MAX_LINK_CHAIN }).toEqual({
      SCAN_MAX_LINK_NODES: 32_768,
      SCAN_MAX_LINK_EDGES: 1_048_576,
      SCAN_MAX_LINK_CHAIN: 32,
    });
    capsChecked = true;
  });

  it(
    'the Dirent check: what the listing reports for each link kind of A43',
    async () => {
      const base = realpathSync.native(mkdtempSync(win32.join(tmpdir(), 'magipilot-a44-dirent-')));
      made.folders.push(base);
      const target = win32.join(base, 'target');
      mkdirSync(target);
      writeFileSync(win32.join(target, 'notes.txt'), 'x\n');
      const outside = win32.join(base, 'outside');
      mkdirSync(outside);
      const victim = win32.join(base, 'victim');
      mkdirSync(victim);
      const kinds = win32.join(base, 'kinds');
      mkdirSync(kinds);
      const at = (name: string): string => {
        const link = win32.join(kinds, name);
        made.links.push(link);
        return link;
      };
      // Each link with its type given, so Node never stats a target to choose one.
      symlinkSync(unc(target), at('dir-symlink'), 'dir');
      symlinkSync(unc(win32.join(target, 'notes.txt')), at('file-symlink'), 'file');
      symlinkSync(outside, at('junction-local'), 'junction');
      symlinkSync(`\\\\?\\GLOBALROOT\\Device\\Mup${unc(target).slice(1)}`, at('globalroot'), 'dir');
      const planned = ['dir-symlink', 'file-symlink', 'junction-local', 'globalroot'];
      // The volume junction as A43 makes it: mountvol /L (read only) for the volume name, mklink /J
      // as any user can, no system setting changed; its target is this test's own folder.
      const names = spawnSync('mountvol.exe', [`${base.slice(0, 2)}\\`, '/L'], {
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
      });
      const guid = /\\\\\?\\Volume\{[0-9A-Fa-f-]+\}\\/.exec(names.stdout ?? '')?.[0];
      if (guid === undefined) {
        console.log(`A44a dirent: the volume junction was not made: mountvol exit ${names.status}`);
      } else {
        const link = win32.join(kinds, 'volume-junction');
        const created = spawnSync(
          'cmd.exe',
          ['/d', '/c', 'mklink', '/J', link, guid + victim.slice(3)],
          { encoding: 'utf8', timeout: 10_000, windowsHide: true },
        );
        if (created.status === 0) {
          made.links.push(link);
          planned.push('volume-junction');
        } else {
          console.log(
            `A44a dirent: the volume junction was not made: mklink /J exit ${created.status}`,
          );
        }
      }
      // Not in A43's list, recorded too: Node's junction to a UNC target, a reparse point that
      // `readlink` cannot read (WIN-005, WIN-010).
      symlinkSync(unc(target), at('junction-unc'), 'junction');
      // Controls: a plain folder and a plain file.
      mkdirSync(win32.join(kinds, 'plain-dir'));
      writeFileSync(win32.join(kinds, 'plain-file.txt'), 'x\n');

      // The listing only: no entry is asked for its type by its own path (WIN-010).
      const listing = await NODE_FOLDER_FS.entries(kinds);
      const rows = listing
        .map((entry) => ({ name: entry.name, listed: flags(entry) }))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const row of rows) console.log(`A44a dirent: ${row.name}: listing=${row.listed}`);
      expect(rows.map((row) => row.name).sort()).toEqual(
        [...planned, 'junction-unc', 'plain-dir', 'plain-file.txt'].sort(),
      );
      expect(rows.find((row) => row.name === 'plain-dir')).toMatchObject({ listed: 'dir' });
      expect(rows.find((row) => row.name === 'plain-file.txt')).toMatchObject({ listed: 'file' });

      // P16 (round 9): the scan relies on the listing marking every kind as a link; a kind it does
      // not mark stops the work and goes to the plan reviewer.
      const kindRows = rows.filter((row) => planned.includes(row.name));
      const unmarked = kindRows.filter((row) => !row.listed.split('+').includes('link'));
      expect(
        unmarked.map((row) => row.name),
        'a kind the listing does not mark as a link: stop (P16)',
      ).toEqual([]);
      listingChecked = true;
      console.log(
        `A44a dirent: kinds checked=${planned.join(',')} all listed as links` +
          (planned.includes('volume-junction') ? '' : ' (volume junction not made)'),
      );
    },
    LONG,
  );

  it(
    'the clone, with the committed caps: one warm-up and 10 scans, not refused, median at most 1000 ms',
    async () => {
      expect(listingChecked, 'the Dirent check did not pass').toBe(true);
      const withVsCode = readdirSync(root).includes('.vscode-test');
      const run = await measure(withVsCode ? 'clone (with .vscode-test)' : 'clone', root);
      // The link analysis refuses neither clone (round 16).
      expect(run.result.linkGraph).toBeUndefined();
      if (withVsCode) {
        // While the .asar substring rule stands, the variant with .vscode-test is refused at
        // node_modules.asar.unpacked (`kind`): expected, not red (A44b, round 14 verifiers). The
        // variant without it is the one that must pass; it is counted by the measuring walk below.
        console.log('A44b clone: .vscode-test present; the production scan refuses it (kind)');
        expect(run.result).toMatchObject({ refused: true, reason: 'kind' });
        const without = await measuringWalk(root, ['.vscode-test']);
        cloneScan = { dirs: without.dirs, entries: without.entries };
        return;
      }
      cloneScan = run.result;
      expect(run.result.refused).toBe(false);
      expect(run.median).toBeLessThanOrEqual(1000);
    },
    LONG,
  );

  // D8 (round 14): the caps measurements of both clone variants, by a read-only measuring walk:
  // the scan's listing (`NODE_FOLDER_FS.entries`), no caps, no refusal stop, no listing of a link or
  // of anything below one. The variant without `.vscode-test` leaves that root folder out; the
  // variant with it needs a `.vscode-test` in the clone (VS Code 1.146 copied in, as for A20) and
  // is red when it is missing. Each variant's larger tree is ten copies of its names, empty.
  it(
    'D8: both clone variants and a larger tree of each, by the measuring walk (folders, entries, links, time)',
    async () => {
      expect(capsChecked, 'the committed caps were not checked').toBe(true);
      expect(
        readdirSync(root),
        'the variant with .vscode-test needs VS Code in the clone',
      ).toContain('.vscode-test');
      for (const variant of ['without .vscode-test', 'with .vscode-test'] as const) {
        const skip = variant === 'without .vscode-test' ? ['.vscode-test'] : [];
        const clone = await measuringWalk(root, skip);
        console.log(
          `A44b D8 ${variant}: folders=${clone.dirs} entries=${clone.entries} links=${clone.links} ` +
            `ms=${Math.round(clone.ms)}`,
        );
        const tree = shape(root, skip);
        expect(tree.dirs.length, variant).toBe(clone.dirs);
        expect(tree.dirs.length - 1 + tree.files.length + tree.links.length, variant).toBe(
          clone.entries,
        );
        const base = realpathSync.native(mkdtempSync(win32.join(tmpdir(), 'magipilot-a44-d8-')));
        made.folders.push(base);
        try {
          for (let copy = 0; copy < 10; copy++) {
            const top = win32.join(base, `c${copy}`);
            for (const dir of tree.dirs) mkdirSync(win32.join(top, dir), { recursive: true });
            for (const file of [...tree.files, ...tree.links]) {
              closeSync(openSync(win32.join(top, file), 'w'));
            }
          }
          const larger = await measuringWalk(base, []);
          console.log(
            `A44b D8 larger tree (10 x clone ${variant}): folders=${larger.dirs} entries=${larger.entries} ` +
              `links=${larger.links} ms=${Math.round(larger.ms)}; 2 times: ${2 * larger.dirs} folders, ` +
              `${2 * larger.entries} entries; committed caps ${SCAN_MAX_DIRS}/${SCAN_MAX_ENTRIES}`,
          );
          expect(larger.dirs, variant).toBe(1 + 10 * clone.dirs);
          expect(larger.entries, variant).toBe(10 + 10 * clone.entries);
        } finally {
          rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
          made.folders.splice(made.folders.indexOf(base), 1);
        }
      }
    },
    LONG,
  );

  it(
    'the clone with a link to \\\\localhost\\C$ in its deepest folder: the time to the refusal',
    async () => {
      expect(listingChecked, 'the Dirent check did not pass').toBe(true);
      // The deepest folder outside .vscode-test: there the link is the scan's only refusal unless
      // .vscode-test is present, whose node_modules.asar.unpacked may refuse first (kind).
      const withVsCode = readdirSync(root).includes('.vscode-test');
      const tree = shape(root, ['.vscode-test']);
      const base = realpathSync.native(mkdtempSync(win32.join(tmpdir(), 'magipilot-a44-unc-')));
      made.folders.push(base);
      const link = win32.join(root, tree.deepest, 'zz-a44-unc-link');
      console.log(
        `A44b refusal: deepest folder depth=${tree.deepest === '' ? 0 : tree.deepest.split('\\').length} ` +
          `path=<clone>\\${tree.deepest}`,
      );
      symlinkSync(unc(base), link, 'dir');
      made.links.push(link);
      try {
        const run = await measure('clone + link to \\\\localhost\\C$ in its deepest folder', root);
        expect(run.result.refused).toBe(true);
        if (!withVsCode) expect(run.result.reason).toBe('link');
      } finally {
        rmdirSync(link);
        made.links.splice(made.links.indexOf(link), 1);
      }
    },
    LONG,
  );

  it(
    'a generated tree 10 times the clone (ten copies of its names, empty), with the committed caps: not refused',
    async () => {
      expect(listingChecked, 'the Dirent check did not pass').toBe(true);
      expect(cloneScan, 'the clone was not scanned').toBeDefined();
      // The variant without .vscode-test (the one that must pass, round 14).
      const tree = shape(root, ['.vscode-test']);
      // The shape walk reads what the scan reads: the same folders and entries.
      expect(tree.dirs.length).toBe(cloneScan!.dirs);
      expect(tree.dirs.length - 1 + tree.files.length + tree.links.length).toBe(cloneScan!.entries);
      const base = realpathSync.native(mkdtempSync(win32.join(tmpdir(), 'magipilot-a44-tree-')));
      made.folders.push(base);
      const started = performance.now();
      for (let copy = 0; copy < 10; copy++) {
        const top = win32.join(base, `c${copy}`);
        for (const dir of tree.dirs) mkdirSync(win32.join(top, dir), { recursive: true });
        for (const file of tree.files) closeSync(openSync(win32.join(top, file), 'w'));
        // A link of the clone becomes an empty file: the larger tree holds no link.
        for (const file of tree.links) closeSync(openSync(win32.join(top, file), 'w'));
      }
      console.log(
        `A44b larger tree: generated in ${Math.round((performance.now() - started) / 1000)} s ` +
          `(10 copies of ${tree.dirs.length} folders and ${tree.files.length + tree.links.length} files)`,
      );
      try {
        const run = await measure('larger tree (10 x clone)', base);
        expect(run.result.refused).toBe(false);
        expect(run.result.dirs).toBe(1 + 10 * cloneScan!.dirs);
        expect(run.result.entries).toBe(10 + 10 * cloneScan!.entries);
        console.log(
          `A44b headroom: 2 times the larger tree is ${2 * run.result.dirs} folders and ` +
            `${2 * run.result.entries} entries; committed caps ${SCAN_MAX_DIRS}/${SCAN_MAX_ENTRIES}`,
        );
      } finally {
        const removing = performance.now();
        rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        made.folders.splice(made.folders.indexOf(base), 1);
        console.log(
          `A44b larger tree: removed in ${Math.round((performance.now() - removing) / 1000)} s`,
        );
      }
    },
    LONG,
  );
});

// A44b, round 9 (F13): the listings, the walk and three requests through the production adapters,
// one warm-up and 10 runs each. Every adapter call is recorded; none may be `lstat`.
const PATTERNS = ['.env*', '*.pem', 'secrets/**'];

/** Median, maximum and p95 (nearest rank) of the runs, in ms with one decimal. */
function spread(times: number[]): { median: number; max: number; p95: number } {
  const sorted = [...times].sort((a, b) => a - b);
  const at = (q: number): number => sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]!;
  const mid = sorted.length / 2;
  const median =
    sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[Math.floor(mid)]!;
  const round = (n: number): number => Math.round(n * 10) / 10;
  return { median: round(median), max: round(sorted[sorted.length - 1]!), p95: round(at(0.95)) };
}

/** The requests' runs (round 14, D6): 5 warm-ups and 60 timed runs, p95 nearest rank. */
const REQUEST_RUNS = { warmups: 5, runs: 60 };

/** Whether this is `Code.exe` run as Node, where the request bounds are decided (round 14). */
const CODE_EXE = (process.versions as NodeJS.ProcessVersions & { electron?: string }).electron;

/** Warm-ups and timed runs of `run` (one and RUNS unless given), logged as one line. */
async function timed(
  label: string,
  run: () => unknown,
  counts: { warmups: number; runs: number } = { warmups: 1, runs: RUNS },
): Promise<{ median: number; max: number; p95: number }> {
  for (let i = 0; i < counts.warmups; i++) await run();
  const times: number[] = [];
  for (let i = 0; i < counts.runs; i++) {
    const started = performance.now();
    await run();
    times.push(performance.now() - started);
  }
  const summary = spread(times);
  console.log(
    `A44b ${label}: median=${summary.median}ms max=${summary.max}ms p95=${summary.p95}ms ` +
      `warmups=${counts.warmups} runs=${counts.runs} ` +
      `[${times.map((t) => Math.round(t * 10) / 10).join(',')}]`,
  );
  return summary;
}

/** Each function member of an adapter, logged as `<member> <path>` (the root-relative rule is no call). */
function recorded<T extends object>(fs: T, calls: string[]): T {
  const out: Record<string, unknown> = {};
  for (const [name, member] of Object.entries(fs)) {
    if (typeof member !== 'function' || name === 'resolveRootRelative') {
      out[name] = member;
      continue;
    }
    const call = member as (path: string, ...rest: unknown[]) => unknown;
    out[name] = (path: string, ...rest: unknown[]) => {
      calls.push(`${name} ${path}`);
      return call(path, ...rest);
    };
  }
  return out as T;
}

/** The recorded calls by member, for the log. */
function members(calls: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const call of calls) {
    const name = call.slice(0, call.indexOf(' '));
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].map(([name, n]) => `${name}=${n}`).join(' ');
}

/** The files below `folder` (sorted, depth first; only `.ts` files with `tsOnly`), at most `max`. */
function filesBelow(folder: string, max: number, tsOnly = true): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    const listing = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of listing) {
      if (out.length >= max) return;
      const path = win32.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) visit(path);
      else if (!tsOnly || entry.name.endsWith('.ts')) out.push(path);
    }
  };
  visit(folder);
  return out;
}

describe.skipIf(process.platform !== 'win32')(
  'pre-scan cost (A44) - listings and requests (A44b, round 9)',
  () => {
    const root = process.env.MAGIPILOT_SCAN_ROOT ?? '';
    const scratch: string[] = [];

    afterAll(() => {
      for (const folder of scratch) {
        rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    }, LONG);

    it('the runtime and the clone', () => {
      const versions = process.versions as NodeJS.ProcessVersions & { electron?: string };
      console.log(
        `A44b runtime: node ${versions.node}, uv ${versions.uv}, electron ${versions.electron ?? '-'}, execPath ${process.execPath}`,
      );
      expect(root, 'set MAGIPILOT_SCAN_ROOT to the clone').toMatch(/^[A-Za-z]:\\.*[^\\]$/);
      expect(readdirSync(root)).toContain('package.json');
    });

    it(
      'listings: readdirSync and promises.readdir with types, folders of 5, 50, 200, 2 000 and 20 000 entries',
      async () => {
        const base = realpathSync.native(mkdtempSync(win32.join(tmpdir(), 'magipilot-a44b-list-')));
        scratch.push(base);
        for (const count of [5, 50, 200, 2_000, 20_000]) {
          const folder = win32.join(base, `n${count}`);
          mkdirSync(folder);
          for (let i = 0; i < count; i++) {
            closeSync(openSync(win32.join(folder, `f${String(i).padStart(5, '0')}.txt`), 'w'));
          }
          await timed(`readdirSync withFileTypes ${count} entries`, () =>
            readdirSync(folder, { withFileTypes: true }),
          );
          await timed(`promises.readdir withFileTypes ${count} entries`, () =>
            promises.readdir(folder, { withFileTypes: true }),
          );
        }
      },
      LONG,
    );

    it(
      'a depth-7 walk through NODE_FOLDER_FS, cold (a memo per walk) and warm (one memo), with no lstat',
      async () => {
        const base = realpathSync.native(mkdtempSync(win32.join(tmpdir(), 'magipilot-a44b-walk-')));
        scratch.push(base);
        const deepest = win32.join(base, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7');
        mkdirSync(deepest, { recursive: true });
        const file = win32.join(deepest, 'f.txt');
        writeFileSync(file, 'x\n');
        const calls: string[] = [];
        const fs = recorded(NODE_FOLDER_FS, calls);
        let outcome: unknown;
        await timed('depth-7 walk, cold', async () => {
          outcome = await walkLinks(file, fs, W, new Set());
        });
        const memo = new Set<string>();
        await timed('depth-7 walk, warm', async () => {
          outcome = await walkLinks(file, fs, W, memo);
        });
        console.log(`A44b depth-7 walk: outcome ${String(outcome)}; calls ${members(calls)}`);
        expect(calls.filter((call) => call.startsWith('lstat '))).toEqual([]);
        expect(outcome).toBe('local');
      },
      LONG,
    );

    /** One inline request in a folder made at `parent` (the clone, or a folder below it). */
    const inlineRequest = (parent: string, calls: string[]) => {
      const tabs = filesBelow(win32.join(root, 'src', 'core', 'context'), 10);
      expect(tabs).toHaveLength(10);
      mkdirSync(parent, { recursive: true });
      const folder = realpathSync.native(mkdtempSync(win32.join(parent, '.a44b-inline-')));
      scratch.push(folder);
      const document = win32.join(folder, 'doc.ts');
      const imports = tabs.map((tab, i) => {
        const from = win32.relative(folder, tab).replace(/\\/g, '/').replace(/\.ts$/, '');
        return `import * as m${i} from '${from.startsWith('.') ? from : `./${from}`}';\n`;
      });
      const documentText = `${imports.join('')}export const all = [${tabs.map((_, i) => `m${i}`).join(', ')}];\n`;
      writeFileSync(document, documentText);
      const oracle = createPathOracle({
        fs: recorded(NODE_ORACLE_FS, calls),
        patterns: () => PATTERNS,
        options: () => W,
        folders: () => [root],
        asRelativePath: (path) =>
          path.toLowerCase().startsWith(`${root.toLowerCase()}\\`)
            ? path.slice(root.length + 1)
            : path,
        gitRoots: () => [root],
      });
      const nodeCalls: Pick<ImportFs, 'realpath' | 'stat' | 'readFile'> = {
        realpath: (path: string) => promises.realpath(path),
        stat: async (path: string) => {
          const stats = await promises.stat(path);
          return { size: stats.size, mtimeMs: stats.mtimeMs, isFile: stats.isFile() };
        },
        readFile: (path: string) => promises.readFile(path, 'utf8'),
      };
      const importFs: ImportFs = {
        ...recorded(NODE_FOLDER_FS, calls),
        ...recorded(nodeCalls, calls),
        openDocument: () => undefined,
      };
      const context = new ImportContext(importFs, DEFAULT_IMPORT_OPTIONS);
      // Round 19 (WIN-PERF-1): the provider's stretch entry point, looked up by name so the file
      // compiles at a red ref; each call of `excludedPart` is one synchronous stretch, one memo.
      const stretch = (
        oracle as unknown as { inlineRealPaths?: () => (path: string) => string | undefined }
      ).inlineRealPaths;
      expect(typeof stretch, 'PathOracle gives inlineRealPaths() (round 19)').toBe('function');
      const excludedPart = (): void => {
        const realPath = stretch!.call(oracle);
        inlineExcluded(document, document, PATTERNS, W, realPath);
        for (const tab of tabs) inlineExcluded(tab, tab, PATTERNS, W, realPath);
      };
      const request = async (): Promise<number> => {
        excludedPart();
        const result = await context.collect({
          languageId: 'typescript',
          documentText,
          documentPath: document,
          folderPath: root,
          exclude: PATTERNS,
          excludeOptions: W,
        });
        return result.snippets.length;
      };
      return { request, excludedPart };
    };

    // Round 14 (D6): 5 warm-ups and 60 runs; the bound is decided on Code.exe (p95 under 10 ms) and
    // recorded under Node; the listings per request are exactly 71 with the clone at depth 2 (that
    // of C:\mp work\p16b2, where 71 was fixed; step 7b close-out); the synchronous inlineExcluded
    // part alone and a request in a folder at depth 6 are recorded. Round 19 (WIN-PERF-1): with one
    // memo per synchronous stretch the count is 14 (7 + 7, the header's derivation); 71 stays red.
    it(
      'round 14: an inline request through the production adapters: 14 listings per request with one memo per synchronous stretch (round 19, WIN-PERF-1) and the clone at depth 2 (as C:\\mp work\\p16b2), p95 under 10 ms on Code.exe',
      async () => {
        const calls: string[] = [];
        const { request, excludedPart } = inlineRequest(root, calls);
        let snippets = 0;
        const summary = await timed(
          'inline request (a document, 10 tabs, 10 imports)',
          async () => {
            snippets = await request();
          },
          REQUEST_RUNS,
        );
        const listings = calls.filter((call) => call.startsWith('entries ')).length;
        const perRequest = listings / (REQUEST_RUNS.warmups + REQUEST_RUNS.runs);
        console.log(
          `A44b inline request: snippets ${snippets}; listings per request ${perRequest}; ` +
            `runtime ${CODE_EXE !== undefined ? `Code.exe (electron ${CODE_EXE})` : 'Node'}; calls ${members(calls)}`,
        );
        await timed('inlineExcluded alone (10 tabs and the document)', excludedPart, REQUEST_RUNS);
        const deepCalls: string[] = [];
        const deep = inlineRequest(
          win32.join(root, '.a44b-d6', '1', '2', '3', '4', '5'),
          deepCalls,
        );
        scratch.push(win32.join(root, '.a44b-d6'));
        await timed(
          'inline request in a folder at depth 6 (recorded, no bound)',
          deep.request,
          REQUEST_RUNS,
        );
        expect(calls.filter((call) => call.startsWith('lstat '))).toEqual([]);
        expect(deepCalls.filter((call) => call.startsWith('lstat '))).toEqual([]);
        expect(
          driveDepth(root),
          `the listing count holds with the clone at depth ${A44B_CLONE_DEPTH}; the clone is ${root}`,
        ).toBe(A44B_CLONE_DEPTH);
        // Round 19 (WIN-PERF-1): 7 for the synchronous stretch and 7 for the imports (the header).
        // Faz 5c C7 (D-k), re-derived on the VM (Node and Code.exe, the same calls): the first
        // request's collect reads 3 imports (its snippets) and re-walks each read path with a fresh
        // memo, 6 listings each (`C:\`, `C:\mp work`, the clone, `src`, `core`, `context`), so it
        // lists 14 + 18 = 32; every later request finds the contents cached, reads none and lists 14.
        expect(listings).toBe(14 * (REQUEST_RUNS.warmups + REQUEST_RUNS.runs) + 3 * 6);
        if (CODE_EXE !== undefined) expect(summary.p95).toBeLessThan(10);
      },
      LONG,
    );

    it(
      'an inline request through the production adapters: a document, 10 tabs, a file with 10 imports (round 9 record, 1 + 10 runs, no bound)',
      async () => {
        const tabs = filesBelow(win32.join(root, 'src', 'core', 'context'), 10);
        expect(tabs).toHaveLength(10);
        const folder = realpathSync.native(mkdtempSync(win32.join(root, '.a44b-inline-')));
        scratch.push(folder);
        const document = win32.join(folder, 'doc.ts');
        const imports = tabs.map((tab, i) => {
          const from = win32.relative(folder, tab).replace(/\\/g, '/').replace(/\.ts$/, '');
          return `import * as m${i} from '${from}';\n`;
        });
        const documentText = `${imports.join('')}export const all = [${tabs.map((_, i) => `m${i}`).join(', ')}];\n`;
        writeFileSync(document, documentText);
        const calls: string[] = [];
        const oracle = createPathOracle({
          fs: recorded(NODE_ORACLE_FS, calls),
          patterns: () => PATTERNS,
          options: () => W,
          folders: () => [root],
          asRelativePath: (path) =>
            path.toLowerCase().startsWith(`${root.toLowerCase()}\\`)
              ? path.slice(root.length + 1)
              : path,
          gitRoots: () => [root],
        });
        const nodeCalls: Pick<ImportFs, 'realpath' | 'stat' | 'readFile'> = {
          realpath: (path: string) => promises.realpath(path),
          stat: async (path: string) => {
            const stats = await promises.stat(path);
            return { size: stats.size, mtimeMs: stats.mtimeMs, isFile: stats.isFile() };
          },
          readFile: (path: string) => promises.readFile(path, 'utf8'),
        };
        const importFs: ImportFs = {
          ...recorded(NODE_FOLDER_FS, calls),
          ...recorded(nodeCalls, calls),
          openDocument: () => undefined,
        };
        // One long-lived ImportContext, as the inline provider keeps one.
        const context = new ImportContext(importFs, DEFAULT_IMPORT_OPTIONS);
        const realPath = (path: string): string | undefined => oracle.inlineRealPath(path);
        let snippets = 0;
        const request = async (): Promise<void> => {
          inlineExcluded(document, document, PATTERNS, W, realPath);
          for (const tab of tabs) inlineExcluded(tab, tab, PATTERNS, W, realPath);
          const result = await context.collect({
            languageId: 'typescript',
            documentText,
            documentPath: document,
            folderPath: root,
            exclude: PATTERNS,
            excludeOptions: W,
          });
          snippets = result.snippets.length;
        };
        // Superseded (round 14): the 5 ms bound; the run at commit 2 is recorded red against it.
        await timed('inline request, round 9 form (a document, 10 tabs, 10 imports)', request);
        console.log(
          `A44b inline request (round 9 form): snippets ${snippets}; calls ${members(calls)}`,
        );
        expect(calls.filter((call) => call.startsWith('lstat '))).toEqual([]);
      },
      LONG,
    );

    /** An oracle over three folders of the clone, with its calls recorded. */
    const chatOracle = (calls: string[]) => {
      const folders = ['src', 'test', 'scripts'].map((name) => win32.join(root, name));
      return {
        folders,
        oracle: createPathOracle({
          fs: recorded(NODE_ORACLE_FS, calls),
          patterns: () => PATTERNS,
          options: () => W,
          folders: () => folders,
          asRelativePath: (path) => {
            for (const folder of folders) {
              if (path.toLowerCase().startsWith(`${folder.toLowerCase()}\\`)) {
                return path.slice(folder.length + 1);
              }
            }
            return path;
          },
          gitRoots: () => [root],
        }),
      };
    };

    it(
      'a chat request: 20 absolute paths, 3 workspace folders (p95 under 25 ms on Code.exe; round 14: 5 warm-ups, 60 runs)',
      async () => {
        const calls: string[] = [];
        const { folders, oracle } = chatOracle(calls);
        const paths = [
          ...filesBelow(folders[0]!, 7),
          ...filesBelow(folders[1]!, 7),
          ...filesBelow(folders[2]!, 6),
        ];
        expect(paths).toHaveLength(20);
        let excluded = 0;
        const summary = await timed(
          'chat request (20 absolute paths, 3 folders)',
          () => {
            excluded = paths.filter((path) => oracle.isExcludedPath(path, 'attachment')).length;
          },
          REQUEST_RUNS,
        );
        console.log(
          `A44b chat request: excluded ${excluded}; runtime ${CODE_EXE !== undefined ? 'Code.exe' : 'Node'}; calls ${members(calls)}`,
        );
        expect(calls.filter((call) => call.startsWith('lstat '))).toEqual([]);
        if (CODE_EXE !== undefined) expect(summary.p95).toBeLessThan(25);
      },
      LONG,
    );

    it(
      'a chat request with a long history: 200 paths across turns, filtered by filterTurns (recorded, no bound)',
      async () => {
        const calls: string[] = [];
        const { folders, oracle } = chatOracle(calls);
        // Files of any kind: the clone holds about 63 in src, 197 in test and 61 in scripts.
        const paths = [
          ...filesBelow(folders[0]!, 60, false),
          ...filesBelow(folders[1]!, 110, false),
          ...filesBelow(folders[2]!, 30, false),
        ];
        expect(paths).toHaveLength(200);
        // 20 user turns of 10 attachments each, with an answer after each.
        const turns: ChatTurn[] = [];
        for (let turn = 0; turn < 20; turn++) {
          const body = paths
            .slice(turn * 10, turn * 10 + 10)
            .map(
              (path, i) =>
                `<attachment id="a${turn}-${i}">\n// filepath: ${path}\nexport const x = ${i};\n</attachment>`,
            )
            .join('\n');
          turns.push({ role: 'user', text: body }, { role: 'assistant', text: `answer ${turn}` });
        }
        let kept = 0;
        await timed(
          'chat request with a long history (200 paths, 20 turns)',
          () => {
            const filtered = filterTurns(
              turns,
              (path, kind) => oracle.isExcludedPath(path, kind),
              undefined,
              {},
            );
            kept = filtered.turns.length;
          },
          REQUEST_RUNS,
        );
        console.log(`A44b long history: turns ${kept}; calls ${members(calls)}`);
        expect(calls.filter((call) => call.startsWith('lstat '))).toEqual([]);
      },
      LONG,
    );
  },
);
