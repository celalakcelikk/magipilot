// Index of excluded workspace files for the chat content net (docs/plans/phase-2-hardening.md §3).
// Files matching `magipilot.exclude` are read only inside the extension host; their lines and
// names are never logged or sent anywhere.
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import * as vscode from 'vscode';
import { discoveryGlobs } from '../../core/context/discovery';
import { isExcluded, type ExcludeOptions } from '../../core/context/exclude';
import { indexDiscovery, rewalk } from '../../core/context/networkLinks';
import { NODE_FOLDER_FS } from '../../core/context/nodeLinkFs';
import { indexSearchFolders } from '../../core/context/pathOracle';
import type { Log } from '../../ui/log';
import {
  buildExcludedContent,
  decodeText,
  discoverExcluded,
  planIndexReads,
  type ExcludedContent,
} from './contentGuard';
import { contentCoverage, TTL_MS } from './coverage';
import { IndexCache } from './indexCache';

/**
 * What dropped or invalidated the cached index (WIN-INDEX-CONTROL-RACE-1, round 22): the test API,
 * a change of the settings the index reads, of the workspace folders, the index's disposal, or one
 * of its watchers' events by kind. Fixed words only, never a path (AGENTS rule 7).
 */
export type IndexInvalidationSource =
  'api' | 'settings' | 'folders' | 'dispose' | 'watch-create' | 'watch-change' | 'watch-delete';

export interface ExcludedIndexDeps {
  patterns(): string[];
  options(): ExcludeOptions;
  log: Log;
  /** The index does not cover every excluded file (a cap was reached). */
  onTruncated?(): void;
  /** The meta of each `exclude index` line, as logged (the test API; never a path or a line). */
  onIndexLine?(meta: Readonly<Record<string, unknown>>): void;
  /**
   * Each drop or invalidation of the cached index, with its source, the epoch it starts and the
   * cache clock's reading (the test API, round 22; meta only, never a path).
   */
  onInvalidation?(
    meta: Readonly<{ source: IndexInvalidationSource; epoch: number; at: number; probe?: true }>,
  ): void;
  /**
   * Whether a watcher event's file is the test's barrier file (the test API, round 22): its
   * invalidation then carries `probe: true`, so a test can wait until the index has handled every
   * file event made before the barrier's. A boolean only; the path is never recorded.
   */
  isWatchProbe?(uri: vscode.Uri): boolean;
}

/**
 * The first `bytes` of a regular file, or undefined for anything else (a FIFO, a device, a
 * socket, also behind a symlink). `O_NONBLOCK` keeps open() from waiting for a FIFO's writer,
 * which would stall every chat request; it does not change reads of a regular file.
 */
async function readHead(path: string, bytes: number): Promise<Buffer | undefined> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await file.stat()).isFile()) return undefined;
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await file.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

export class ExcludedContentIndex implements vscode.Disposable {
  // The default clock: monotonic (`performance.now()`), so a step of the wall clock cannot extend
  // the reuse of a build (P16, round 15).
  private readonly cache = new IndexCache((startedAt) => this.build(startedAt), TTL_MS);
  private watchedKey = '';
  private watchers: vscode.Disposable[] = [];
  /**
   * Counts every invalidate() and drop() of the cache, which bump its epoch one for one (both go
   * through this class only), so it names the epoch each build and each invalidation belongs to
   * (round 22, the test API only).
   */
  private epoch = 0;

  constructor(private readonly deps: ExcludedIndexDeps) {}

  /**
   * The current index, built on first use and after a change (reused while its build started less
   * than TTL_MS ago, on the cache's clock). Never a build that started before the last
   * invalidate(). It carries its build's `startedAt` and, when the cache gave its last build after
   * a file kept changing, `stale` (P16, round 14 and round 15).
   */
  async get(): Promise<ExcludedContent> {
    const dated = await this.cache.getDated();
    return {
      ...dated.value,
      startedAt: dated.startedAt,
      ...(dated.stale ? { stale: true } : {}),
    };
  }

  /** The cache's own clock, which dates each build (the dispatch-time age check reads it). */
  now(): number {
    return this.cache.clock();
  }

  /** Settings or workspace folders changed: get() waits for a build that starts after this. */
  invalidate(source: 'api' | 'settings' | 'folders' | 'dispose' = 'settings'): void {
    this.cache.invalidate();
    this.noteInvalidation(source);
  }

  private noteInvalidation(source: IndexInvalidationSource, probe = false): void {
    this.epoch++;
    this.deps.onInvalidation?.({
      source,
      epoch: this.epoch,
      at: this.cache.clock(),
      ...(probe ? { probe: true as const } : {}),
    });
  }

  private async build(startedAt: number): Promise<ExcludedContent> {
    // Read before the first await: the cache starts a build right after reading its epoch.
    const epoch = this.epoch;
    const began = Date.now();
    const patterns = this.deps.patterns();
    const options = this.deps.options();
    const globs = discoveryGlobs(patterns, options);
    const workspace = vscode.workspace.workspaceFolders ?? [];
    // A folder on a network path is neither searched nor read (docs/plans/phase-5-windows.md P11,
    // O4): its excluded files are unknown, so the discovery counts as cut and wildcards, folders
    // and command lines fail closed. On Windows a folder reached through a mapped drive counts too:
    // its native real path is read once per build (review of step 3), after the walk that finds a
    // folder at or below a link to a share (WIN-005). P16: on Windows a folder whose
    // search.followSymlinks is on is scanned next, and one that holds a link out of itself is left
    // out the same way (`linkRefused`), since findFiles would follow that link. The setting is read
    // in each build. The chosen folders go unchanged to the watchers and to findFiles. (Round 14,
    // round 15) A folder with the setting off is scanned too, for content coverage only: it keeps
    // its search, and any link in it makes the coverage incomplete (`link`).
    const choice = await indexSearchFolders({
      folders: workspace,
      fsPath: (folder) => folder.uri.fsPath,
      // The raw value: `indexSearchFolders` classifies it (LINKOUT-6, round 19; booleans only).
      followsSymlinks: (folder) =>
        vscode.workspace.getConfiguration('search', folder.uri).get<unknown>('followSymlinks'),
      fs: NODE_FOLDER_FS,
      options,
    });
    const folders = choice.folders;
    this.watch(folders, globs);

    // Discovery globs find a superset (H7, HARD-R001); the oracle's own matching decides, on the
    // workspace-relative path as in extension.ts (HARD-I002), before any file cap (HARD-I003).
    const discovered = await discoverExcluded(
      folders.flatMap((folder) =>
        globs.map(
          (glob) => (max: number) =>
            // `null`: files.exclude must not hide files from the index (HARD-R002).
            vscode.workspace.findFiles(new vscode.RelativePattern(folder, glob), null, max),
        ),
      ),
      (uri) =>
        uri.scheme === 'file' &&
        isExcluded(vscode.workspace.asRelativePath(uri, false), patterns, options),
    );
    const found = new Set(discovered.found.map((uri) => uri.fsPath));
    // A found path that reaches a share through a link of a local folder (findFiles follows links
    // with search.followSymlinks) is neither stat()ed nor read, and the discovery counts as cut:
    // the share's excluded files are unknown (review of step 3). So is one whose native real path
    // is a network path, as through a link to a mapped drive letter (round 6), or cannot be read
    // (round 7). Off Windows nothing is walked. `indexDiscovery` holds the rule, under unit tests.
    // On Windows `reals` gets each kept path's walk real path (C7).
    const reals = new Map<string, string>();
    const {
      kept,
      cut: discoveryCut,
      searchCut,
      dropped,
    } = await indexDiscovery(
      found,
      { cut: discovered.cut, workspaceFolders: workspace.length, searchedFolders: folders.length },
      NODE_FOLDER_FS,
      options,
      reals,
    );

    const sized: { path: string; size: number }[] = [];
    // A FIFO, a device or a socket is never read; like a binary file, it adds only its name.
    const files: { path: string; text?: string }[] = [];
    let unreadable = 0;
    for (const path of kept) {
      try {
        const stats = await stat(path);
        if (stats.isFile()) sized.push({ path, size: stats.size });
        else files.push({ path });
      } catch {
        unreadable++;
      }
    }
    const plan = planIndexReads(sized);
    let bytes = 0;
    for (const read of plan.reads) {
      try {
        const head = await readHead(read.path, read.bytes);
        if (head === undefined) {
          // Replaced by a special file since stat().
          files.push({ path: read.path });
          continue;
        }
        // C7 (D-k): the path walked again with a fresh memo after the read; when it now ends on
        // another real path, the head is dropped and the path counts as unreadable.
        const real = reals.get(read.path);
        if (real !== undefined && (await rewalk(read.path, NODE_FOLDER_FS, options)) !== real) {
          unreadable++;
          continue;
        }
        bytes += head.length;
        // UTF-16 files are decoded by their byte order mark; other heads with a NUL are binary
        // and add only their name.
        const text = decodeText(head);
        files.push(text === undefined ? { path: read.path } : { path: read.path, text });
      } catch {
        unreadable++;
      }
    }
    // Every discovered path, read or not, for the tool-input checks (phase-4-tools.md T8).
    const content = buildExcludedContent(files, options, {
      paths: found,
      complete: !discoveryCut,
    });
    // P16, "Content coverage under Y": each cause gives only its own word. `truncated` here is
    // INDEX_CAPS cutting the matched files only, never an index emptied by left-out folders; the
    // log's `truncated` and the warning keep their causes, so warning counts are unchanged.
    const coverage = contentCoverage({
      folders: choice.reasons,
      searchCut,
      droppedPaths: dropped,
      truncated: plan.truncated,
      unreadable,
      settingInvalid: choice.settingInvalid,
    });
    const truncated = plan.truncated || discoveryCut;
    // Meta only (AGENTS rule 7): never a path or a line. `linkRefused` is a count (P16); `reasons`
    // fixed words; `refusedDepth` a number and `linkGraph` one word, of the first refusal;
    // `startedAt` the cache clock's reading that dates the build (round 17, LINKOUT-5).
    const line = {
      files: files.length,
      lines: content.lines.size,
      bytes,
      ms: Date.now() - began,
      truncated,
      discoveryCut,
      unreadable,
      linkRefused: choice.linkRefused,
      // LINKOUT-6 (round 19): folders left out for a search.followSymlinks value that is not a
      // boolean (a count).
      settingInvalid: choice.settingInvalid,
      reasons: [...coverage.reasons],
      ...(choice.refusedDepth !== undefined ? { refusedDepth: choice.refusedDepth } : {}),
      ...(choice.linkGraph !== undefined ? { linkGraph: choice.linkGraph } : {}),
      startedAt,
    };
    // The log takes scalars: the words joined by "," (as `calledTools` is); the test API keeps
    // the list.
    this.deps.log.info('exclude index', { ...line, reasons: line.reasons.join(',') });
    // The test API's copy also names the build's epoch (round 22); the log line is unchanged.
    this.deps.onIndexLine?.({ ...line, epoch });
    if (truncated) this.deps.onTruncated?.();
    return { ...content, coverage };
  }

  /** Watches the discovery globs; any event drops the cached index. */
  private watch(folders: readonly vscode.WorkspaceFolder[], globs: readonly string[]): void {
    const key = JSON.stringify([folders.map((folder) => folder.uri.toString()), globs]);
    if (key === this.watchedKey) return;
    this.disposeWatchers();
    this.watchedKey = key;
    const drop =
      (source: IndexInvalidationSource) =>
      (uri: vscode.Uri): void => {
        this.cache.drop();
        this.noteInvalidation(source, this.deps.isWatchProbe?.(uri) === true);
      };
    for (const folder of folders) {
      for (const glob of globs) {
        const watcher = vscode.workspace.createFileSystemWatcher(
          new vscode.RelativePattern(folder, glob),
        );
        this.watchers.push(
          watcher,
          watcher.onDidCreate(drop('watch-create')),
          watcher.onDidChange(drop('watch-change')),
          watcher.onDidDelete(drop('watch-delete')),
        );
      }
    }
  }

  private disposeWatchers(): void {
    for (const watcher of this.watchers) watcher.dispose();
    this.watchers = [];
    this.watchedKey = '';
  }

  dispose(): void {
    this.disposeWatchers();
    this.invalidate('dispose');
  }
}
