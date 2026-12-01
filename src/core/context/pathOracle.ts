// The file-system side of the chat and inline exclusion filters (docs/plans/phase-5-windows.md P2,
// P3, P6, P10, P12), moved out of src/extension.ts so that it runs under vitest: which path
// `magipilot.exclude` patterns are matched against, whether a chat path is excluded (patterns,
// existence, realpath), the lookups of the tool-input checker, a document's native real path, and
// the id-only attachment names. vscode-free: the file system and the workspace come in as
// functions.
//
// Windows (the options read "\" as a separator):
// - A network path (`isNetworkPath`) reaches no file-system or search call (AGENTS rule 5, O4):
//   as a chat attachment or diff path it counts as excluded, as an element's path attribute it is
//   judged by the patterns, as a lookup it is absent; a workspace folder on one is never resolved.
// - Real paths come from the native realpath, which expands 8.3 short names (M9). An existing
//   entry whose native real path fails, or is a network path (a mapped drive), has the real path
//   `UNKNOWN_REAL_PATH`, which the matcher counts as excluded (P6).
// - A native real path that cannot be read is unknown, and no `exists`, `stat`, `readdir` or
//   search of that path follows (round 7, fail closed): `GetFinalPathNameByHandle` can fail on an
//   SMB file that still opens and reads, so a local link to a mapped drive letter whose real path
//   fails may lead to a share. The lookup's real path is the marker (whether the entry exists comes
//   from the walk, which has already read each component from its folder's listing), `isDirectory`
//   is false, `readdir` undefined, and `folderOnShare` counts the folder as on a share.
// - A chat path that the walk reads gets no `exists` call: the walk says whether it exists. Under
//   the win32 options a path the walk does not read fails closed, with no `exists` and no real
//   path (round 9); off win32 it asks `exists`, as before.
// - Every path is walked before any other call on it (`walkLinksSync`, review of step 3; WIN-010,
//   round 9): each component is read from its folder's typed listing, and only an entry the listing
//   does not show as a plain folder or file, or a name it does not hold exactly, gets a `readlink`.
//   No call asks for an entry's type by its own path, since Windows would follow a reparse point
//   that `readlink` cannot read. Only a walk that ends `local` permits a further call: a path that
//   reaches a network path, or cannot be read safely, counts as excluded as a chat path, has the
//   real path `UNKNOWN_REAL_PATH` as a lookup, is no directory and has no listing; an absent path is
//   absent, with no real-path call. A workspace folder is walked before its real path is taken
//   (plan review round 4, WIN-005): one whose walk is not `local` is never resolved (for
//   `matchPath`) and counts as on a share (`folderOnShare`).
// - P16 (step 7b): before VS Code's search may follow links in a folder (`search.followSymlinks`
//   on), the folder is scanned for a link out of itself (`searchRefused`). A refused folder is left
//   out of the content index (`indexSearchFolders`), and while any folder is refused the id-only
//   lookup searches no folder. Off win32 nothing is scanned.
import { posix, sep, win32 } from 'node:path';
import { resolveExcludedNames } from '../../features/chat/contentGuard';
import type { ToolInputDeps } from '../../features/chat/toolInput';
import {
  braceForms,
  isDriveRelative,
  isExcluded,
  isNetworkPath,
  localDevicePath,
  matchKey,
  type ExcludeOptions,
} from './exclude';
import {
  confirmReal,
  DISK_CHANGED,
  isLocal,
  SCAN_MAX_DIRS,
  SCAN_MAX_ENTRIES,
  SCAN_MAX_LINK_CHAIN,
  SCAN_MAX_LINK_EDGES,
  SCAN_MAX_LINK_NODES,
  scanFolderLinks,
  STAT_FAILED,
  walkLinksSync,
  type AsyncRealLinkFs,
  type LinkMemo,
  type WalkReal,
  type ListEntry,
  type FolderScan,
  type LinkGraph,
  type ScanConfig,
} from './networkLinks';

/** Where a chat path came from (`PathKind` of src/features/chat/messages.ts). */
export type OraclePathKind = 'attachment' | 'diff' | 'element';

/**
 * The real path of an entry that exists but whose native real path could not be read, or is a
 * network path (P6). It holds a NUL, which no file name can, and the matcher counts it as excluded.
 */
export const UNKNOWN_REAL_PATH = '\u0000unknown real path';

/** The brace forms of one pattern that `patternNames` makes, as discovery's `MAX_GLOBS_PER_PATTERN`. */
const MAX_PATTERN_FORMS = 64;

/** The file-system calls the oracle may make; each throws as Node's does. */
export interface PathOracleFs {
  exists(path: string): boolean;
  realpath(path: string): string;
  realpathNative(path: string): string;
  stat(path: string): { isDirectory(): boolean };
  readdir(path: string): string[];
  /** The folder's entries with their types; never opens an entry. Windows only. */
  entries(path: string): readonly ListEntry[];
  /** A link's target, not followed. Windows only. */
  readlink(path: string): string;
  /** A root-relative path (`\x`) on the current drive (`resolveOnCurrentDrive`). Windows only. */
  resolveRootRelative(path: string): string;
}

export interface PathOracleDeps {
  fs: PathOracleFs;
  patterns(): readonly string[];
  options(): ExcludeOptions;
  /** Absolute paths of the workspace folders. */
  folders(): readonly string[];
  /** Relative to its workspace folder when inside one, else as given (`asRelativePath`). */
  asRelativePath(path: string): string;
  /** Roots of the Git repositories VS Code knows. */
  gitRoots(): readonly string[];
}

export interface PathOracle {
  /** The path `magipilot.exclude` patterns are matched against. */
  matchPath(path: string): string;
  /** A chat path against `magipilot.exclude`, with the file-system rules. */
  isExcludedPath(path: string, kind: OraclePathKind): boolean;
  /** The tool-input checker's matcher: patterns only (phase-4-tools.md T8); the marker is true. */
  matches(path: string): boolean;
  /** The realpath of an existing entry (or `UNKNOWN_REAL_PATH`); undefined when it is absent. */
  realpath(path: string): string | undefined;
  isDirectory(path: string): boolean;
  readdir(path: string): string[] | undefined;
  /**
   * P10: the native real path of a document, as `matchPath` gives it, or `UNKNOWN_REAL_PATH`;
   * undefined off Windows, for a network path, and when it is absent. Off Windows nothing is read.
   */
  inlineRealPath(path: string): string | undefined;
  /**
   * WIN-PERF-1 (round 19, A44b): `inlineRealPath` for one synchronous stretch of the inline
   * provider. The function it gives shares one listing memo across its calls; each call of
   * `inlineRealPaths` gives a fresh memo. The provider calls it at the start of each stretch and
   * never keeps the function across an `await` or a request.
   */
  inlineRealPaths(): (path: string) => string | undefined;
  /** The tool-input checker's lookups over these roots (phase-4-tools.md T8, P3, P8). */
  toolDeps(
    roots: readonly string[],
  ): Pick<
    ToolInputDeps,
    'roots' | 'matches' | 'realpath' | 'isDirectory' | 'readdir' | 'key' | 'patternNames'
  >;
}

export function createPathOracle(deps: PathOracleDeps): PathOracle {
  const windows = (): boolean => deps.options().backslashIsSeparator === true;
  // The path rules of the platform the options describe.
  const path = (): typeof posix => (windows() ? win32 : posix);
  const network = (given: string): boolean => isNetworkPath(given, deps.options());
  // A name no lookup may take: a network path, or the marker (it holds a NUL).
  const offLimits = (given: string): boolean => network(given) || given.includes('\u0000');

  /**
   * On Windows, the walk's real path (C7) when a further call may be made on a path (round 9): its
   * walk is `local`; undefined when it reaches a network path, cannot be read safely, is absent, or
   * is not walked. The memo keeps the listings already read for one call or one tool-input check;
   * without one the walk lists every folder afresh (C7's re-walk).
   */
  const walkedReal = (given: string, memo?: LinkMemo): WalkReal | undefined => {
    const walked: WalkReal = { path: '', alias: [] };
    return walkLinksSync(given, deps.fs, deps.options(), memo, walked) === 'local'
      ? walked
      : undefined;
  };

  /** The real path of a local entry: native on Windows; throws as the call does. */
  const realOf = (given: string): string =>
    windows() ? deps.fs.realpathNative(given) : deps.fs.realpath(given);

  /**
   * Workspace-relative inside a workspace folder, else absolute (phase-2.md D4, as the inline
   * provider does). Matching the absolute path of a workspace file too would also match the
   * folders above the workspace, which the content net's discovery cannot search (inspection
   * HARD-I002, red-team case over-r1-8). `memo` keeps the folders already walked.
   */
  const matchPath = (given: string, memo?: LinkMemo): string => {
    const relative = deps.asRelativePath(given);
    if (!path().isAbsolute(relative)) return relative;
    // No workspace folder is resolved for a network path: none of its real paths can hold one.
    if (network(given)) return relative;
    // A realpath of a workspace file (H8d) when the folder itself is reached through a symlink
    // (on macOS /var and /tmp are links to /private/...): relative to the folder's realpath.
    for (const folder of deps.folders()) {
      // A folder on a network path is never resolved; its paths match by pattern only (P2). Nor
      // is a folder whose walk is not `local` (at or below a link to a share, unreadable, or gone):
      // the walk comes before its realpath (WIN-005, round 9), and any chat path reaches this loop.
      if (network(folder)) continue;
      const walked = windows() ? walkedReal(folder, memo) : undefined;
      if (windows() && walked === undefined) continue;
      try {
        const real = realOf(folder);
        // C7: a real path that is not where the walk ended is skipped too.
        if (walked !== undefined && !confirmReal(real, walked, deps.options())) continue;
        if (given.startsWith(real + path().sep)) return given.slice(real.length + 1);
      } catch {
        // A folder that is gone: no realpath to compare with.
      }
    }
    return relative;
  };

  const patternMatch = (candidate: string, memo?: LinkMemo): boolean =>
    isExcluded(matchPath(candidate, memo), deps.patterns(), deps.options());

  /**
   * A chat path against `magipilot.exclude` (phase-2.md D4, phase-2-hardening.md H8). The filter
   * has already decoded `file:` URIs; `kind` says whether the path came from a diff header.
   */
  const isExcludedPath = (given: string, kind: OraclePathKind): boolean => {
    // The folders read once per path: the workspace folders and the path itself are walked.
    const memo: LinkMemo = new Set();
    if (patternMatch(given, memo)) return true;
    // A drive-relative path (`C:ENV~1`) is opened in the drive's current folder: it names no
    // definite file, so an attachment's or an element's path counts as excluded (review of step 3).
    // A diff path is joined to its repository below.
    if (windows() && kind !== 'diff' && isDriveRelative(given)) return true;
    // A network path is never looked up (O4): file metadata on one counts as excluded, an
    // element's path attribute is judged by the patterns, as for a missing path below. A local
    // device path (`\\?\C:\x`) names the local `C:\x`, which Node opens through an 8.3 name, a
    // junction or a `.` segment as well: an element's path is then judged by the local rules
    // (review of step 3); as file metadata it still counts as excluded.
    if (network(given)) {
      if (kind !== 'element') return true;
      const local = localDevicePath(given, deps.options());
      return local !== undefined && isExcludedPath(local, kind);
    }
    if (path().isAbsolute(given)) {
      // A path cut short by an odd file name (a quote, `>` or a line break in it) names no real
      // file; such metadata cannot be trusted, so it counts as excluded (inspection P2-I011). An
      // element's path attribute is not file metadata (`<Route path="/dashboard">`): patterns only.
      // A path through a link to a share is not followed: its file is unknown (review of step 3).
      // On Windows the walk also says whether the path exists, so no `exists` call follows a link
      // onto a share before the native real path shows where it lands (round 7 verifiers); only a
      // path the walk does not read, off win32, asks `exists`.
      const found: WalkReal = { path: '', alias: [] };
      const walked = windows()
        ? walkLinksSync(given, deps.fs, deps.options(), memo, found)
        : 'unwalked';
      if (walked === 'network') return true;
      // Absent, or under the win32 options not walked (round 9, fail closed): no further call.
      if (walked === 'absent' || (walked === 'unwalked' && windows())) return kind !== 'element';
      if (walked === 'unwalked' && !deps.fs.exists(given)) return kind !== 'element';
      // A symlinked alias of an excluded file (H8d); an 8.3 short name on Windows (P6).
      try {
        const real = realOf(given);
        // A real path on a network share (a mapped drive) is not followed (P6).
        if (network(real)) return true;
        // C7: a real path that is not where the walk ended counts as excluded.
        if (windows() && !confirmReal(real, found, deps.options())) return true;
        return real !== given && patternMatch(real, memo);
      } catch {
        return true;
      }
    }
    // Diff paths are relative to their repository, which may sit below the workspace root
    // (inspection P2-I009). Attachment ids are not, so they are not joined (H8e, red-team case 04).
    if (kind !== 'diff') return false;
    // Every repository counts, so a repository inside an excluded folder also excludes the diffs of
    // the others with the same relative path (case 04, a documented cost). Dropping a repository
    // because the path is missing from its disk or from the Git extension's cached state would let
    // the removed lines of a file deleted there through (security review of `ff6bdfc`).
    return deps.gitRoots().some((root) => patternMatch(path().join(root, given), memo));
  };

  const matches = (given: string, memo?: LinkMemo): boolean =>
    given === UNKNOWN_REAL_PATH ||
    isExcluded(
      path().isAbsolute(given) ? matchPath(given, memo) : given,
      deps.patterns(),
      deps.options(),
    );

  /**
   * The tool-input lookups; `shared` is the memo of one checker's lookups. Without it each lookup
   * takes one memo per call (round 9), so its walks share the listings of one call only.
   */
  const lookups = (shared?: LinkMemo) => {
    // A local device path (`\\?\C:\x`) is looked up as the local path it names (review of step 3).
    const local = (given: string): string => localDevicePath(given, deps.options()) ?? given;

    const realpath = (raw: string, memo: LinkMemo = shared ?? new Set()): string | undefined => {
      const given = local(raw);
      if (offLimits(given)) return undefined;
      if (!windows()) {
        try {
          return deps.fs.realpath(given);
        } catch {
          return undefined;
        }
      }
      const found: WalkReal = { path: '', alias: [] };
      const walked = walkLinksSync(given, deps.fs, deps.options(), memo, found);
      // An entry reached through a link to a share: its real path is unknown (review of step 3).
      if (walked === 'network') return UNKNOWN_REAL_PATH;
      // A component is absent (its folder's listing and its probe said so): no entry, no real path.
      if (walked === 'absent') return undefined;
      // Under the win32 options a path the walk does not read is unknown, with no real path.
      if (walked === 'unwalked') return UNKNOWN_REAL_PATH;
      let real: string;
      try {
        real = deps.fs.realpathNative(given);
      } catch {
        // The entry exists (the walk read each component) but its real path cannot be read: it
        // may be an alias of an excluded file, or lie on a share behind a link to a mapped drive
        // letter. It is unknown, and nothing more is asked about it (round 7): an `ENOENT` here
        // does not mean absent (libuv maps `GetFinalPathNameByHandle`'s `ERROR_PATH_NOT_FOUND` to
        // it).
        return UNKNOWN_REAL_PATH;
      }
      if (network(real)) return UNKNOWN_REAL_PATH;
      // C7: a real path that is not where the walk ended means the disk changed under the call.
      if (!confirmReal(real, found, deps.options())) throw DISK_CHANGED;
      return real;
    };

    /**
     * `call` on a path, `none` when it may not be made or throws. On Windows the path's walk is
     * `local` first, and its native real path is no network path (round 6: a mapped drive letter,
     * or a link to one, has no lexical sign of a share; a real path that cannot be read counts as
     * on a share, round 7) and is where the walk ended (C7). After the call the path is walked again
     * with a fresh memo (C7's re-walk): another real path means the disk changed under the call.
     */
    const lookup = <T>(raw: string, call: (given: string) => T, none: T, failed?: () => T): T => {
      const given = local(raw);
      if (offLimits(given)) return none;
      const walked = windows() ? walkedReal(given, shared ?? new Set()) : undefined;
      if (windows()) {
        if (walked === undefined) return none;
        let native: string;
        try {
          native = deps.fs.realpathNative(given);
        } catch {
          return none;
        }
        if (network(native)) return none;
        if (!confirmReal(native, walked, deps.options())) throw DISK_CHANGED;
      }
      let answer: T;
      try {
        answer = call(given);
      } catch {
        answer = failed ? failed() : none;
      }
      if (walked !== undefined && walkedReal(given)?.path !== walked.path) throw DISK_CHANGED;
      return answer;
    };

    // Windows (R7): a `stat` that throws after a local walk throws `STAT_FAILED`.
    const statFailed = (): boolean => {
      throw STAT_FAILED;
    };
    const isDirectory = (raw: string): boolean =>
      lookup(
        raw,
        (given) => deps.fs.stat(given).isDirectory(),
        false,
        windows() ? statFailed : undefined,
      );

    const readdir = (raw: string): string[] | undefined =>
      lookup(raw, (given): string[] | undefined => deps.fs.readdir(given), undefined);

    return { realpath: (raw: string) => realpath(raw), isDirectory, readdir, realpathIn: realpath };
  };
  const { isDirectory, readdir, realpathIn } = lookups();

  /**
   * P10's real path of a document under `memo` (one call's, or one stretch's, WIN-PERF-1). A real
   * path that C7 does not confirm is unknown.
   */
  const inlineReal = (given: string, memo: LinkMemo): string | undefined => {
    if (!windows()) return undefined;
    let real: string | undefined;
    try {
      real = realpathIn(given, memo);
    } catch (error) {
      if (error !== DISK_CHANGED) throw error;
      return UNKNOWN_REAL_PATH;
    }
    return real === undefined || real === UNKNOWN_REAL_PATH ? real : matchPath(real, memo);
  };

  return {
    // One memo per call (round 9): the folder walks and the path walk share its listings.
    matchPath: (given) => matchPath(given, new Set()),
    isExcludedPath,
    matches: (given) => matches(given, new Set()),
    realpath: (given) => realpathIn(given, new Set()),
    isDirectory,
    readdir,
    inlineRealPath: (given) => inlineReal(given, new Set()),
    inlineRealPaths: () => {
      // One memo for this stretch's calls (WIN-PERF-1); it dies with the function.
      const memo: LinkMemo = new Set();
      return (given) => inlineReal(given, memo);
    },
    toolDeps: (roots) => {
      // One memo for the lookups and the matcher of one checker.
      const memo: LinkMemo = new Set();
      const { realpath, isDirectory, readdir } = lookups(memo);
      return {
        roots,
        matches: (given) => matches(given, memo),
        realpath,
        isDirectory,
        readdir,
        key: (text) => matchKey(text, deps.options()),
        // W7's short names (phase-5c §3.3): each pattern whole, its brace lists expanded as the
        // matcher reads them; `shortNamesOf` skips `**` and `*` segments and counts the others
        // before the last as folder names (`secrets/keys/**`: `secrets` and `keys`). Beyond
        // `MAX_PATTERN_FORMS` forms, `?*`: a name that every short name matches (fail closed).
        // Built where the reader reads it (its `WINDOWS`), so POSIX pays nothing for it (Z6).
        ...(sep === '\\'
          ? {
              patternNames: deps
                .patterns()
                .flatMap((pattern) => braceForms(pattern.trim(), MAX_PATTERN_FORMS) ?? ['?*']),
            }
          : {}),
      };
    },
  };
}

/**
 * P10: the inline exclusion test of one document (the edited one, a gathered import, an open
 * tab): its path as the inline provider matches it (workspace-relative, else absolute), and on
 * Windows its native real path too (`realPath`, from `PathOracle.inlineRealPath`), so a file opened
 * under its 8.3 short name is matched by its long name. A document on a network path is judged by
 * the patterns only, and nothing is read for it.
 */
export function inlineExcluded(
  path: string,
  fsPath: string | undefined,
  patterns: readonly string[],
  options: ExcludeOptions,
  realPath?: (fsPath: string) => string | undefined,
): boolean {
  if (isExcluded(path, patterns, options)) return true;
  if (fsPath === undefined || realPath === undefined) return false;
  // A local device path (`\\?\C:\x`) is looked up as the local path it names (review of step 3).
  if (isNetworkPath(fsPath, options) && localDevicePath(fsPath, options) === undefined) {
    return false;
  }
  const real = realPath(fsPath);
  if (real === undefined) return false;
  return real === UNKNOWN_REAL_PATH || isExcluded(real, patterns, options);
}

/** The calls `folderOnShare` makes on Windows: the walk of P13, then the native real path. */
export type FolderFs = AsyncRealLinkFs;

/**
 * Whether a workspace folder is on a share (P11, P12): by its written path, or on Windows by its
 * native real path, so that a folder opened through a mapped drive (`Z:\proj`) counts too (review
 * of step 3). The real path costs one call on the user's own folder, before any search or read in
 * it; a folder whose real path cannot be read counts as on a share (round 7, fail closed). Before
 * it the folder is walked with one memo for this call (P13, WIN-005, P15 round 9): its listing
 * from the drive root down and a `readlink` per listed link. A folder whose walk is not `local`
 * (at or below a link to a share, unreadable, or gone) is on a share, and its real path is not
 * taken.
 */
export async function folderOnShare(
  folder: string,
  fs: FolderFs,
  options: ExcludeOptions,
): Promise<boolean> {
  if (isNetworkPath(folder, options)) return true;
  if (options.backslashIsSeparator !== true) return false;
  if (!(await isLocal(folder, fs, options, new Set()))) return true;
  const real = await fs.realpathNative(folder).catch(() => undefined);
  return real === undefined || isNetworkPath(real, options);
}

/** P16's production caps and link-analysis bounds, as a scan config (round 16). */
const productionScan = (): ScanConfig => ({
  maxDirs: SCAN_MAX_DIRS,
  maxEntries: SCAN_MAX_ENTRIES,
  maxLinkNodes: SCAN_MAX_LINK_NODES,
  maxLinkEdges: SCAN_MAX_LINK_EDGES,
  maxLinkChain: SCAN_MAX_LINK_CHAIN,
});

/**
 * P16 (step 7b, owner delegation 2026-11-14): whether VS Code's search must not run in a workspace
 * folder whose `search.followSymlinks` is on, because the folder holds a link out of itself
 * (`scanFolderLinks`, in the on mode: an in-folder link passes unless it leads to its own folder or
 * above, or the link analysis refuses, round 16). Off win32 nothing is read and nothing is refused.
 * Under the win32 options a call with no `fs` refuses. The caller asks `folderOnShare` first: a
 * folder on a share is never scanned (its listing would be the contact). `scan` defaults to the
 * production caps and bounds.
 */
export async function searchRefused(
  folder: string,
  fs: FolderFs | undefined,
  options: ExcludeOptions,
  scan: ScanConfig = productionScan(),
): Promise<boolean> {
  if (options.backslashIsSeparator !== true) return false;
  if (fs === undefined) return true;
  return (await scanFolderLinks(folder, fs, options, scan, { acceptInside: true })).refused;
}

/**
 * LINKOUT-6 (round 19): the one classifier of `search.followSymlinks` that both readers go through
 * (vscode-free). Only the booleans are valid; any other value (`0`, `1`, `""`, `null`, a string such
 * as `"false"`, an object, `undefined`) is invalid, `undefined` here. VS Code's search reads the
 * setting by truthiness, so taking every value but `false` as on let the on-mode scan pass a link
 * the search then did not follow. The off and on modes are chosen only from a boolean.
 */
export function followSymlinksSetting(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** What the content index gives `indexSearchFolders`: its folders, and how to read each. */
export interface IndexFolders<T> {
  folders: readonly T[];
  fsPath(folder: T): string;
  /**
   * The folder's raw `search.followSymlinks` value, read in each build (P16); classified by
   * `followSymlinksSetting` (LINKOUT-6).
   */
  followsSymlinks(folder: T): unknown;
  /** The calls of `folderOnShare` and of the scan; under the win32 options none refuses all. */
  fs?: FolderFs;
  options: ExcludeOptions;
  /** The scan's caps; the production caps when left out. */
  scan?: ScanConfig;
}

/**
 * The words `indexSearchFolders` gives, in the order of P16's reason list (`coverage.ts`); `failed`
 * for a folder whose `search.followSymlinks` value is not a boolean (LINKOUT-6, round 19).
 */
const FOLDER_WORDS = ['link', 'kind', 'error', 'cap', 'folder', 'share', 'failed'] as const;

/** `indexSearchFolders`' answer: the folders to search, and what the content coverage needs. */
export interface IndexFolderChoice<T> {
  folders: T[];
  /** Folders whose setting is on that the scan refused (a count only, rule 7). */
  linkRefused: number;
  /**
   * LINKOUT-6 (round 19): folders left out, before any scan, because their `search.followSymlinks`
   * value is not a boolean (win32 only; a count only, rule 7). Each gives `failed`.
   */
  settingInvalid: number;
  /** A folder was left out: the discovery counts as cut (A7, A43, P11). */
  cut: boolean;
  /**
   * P16's refusal words of every scanned folder, a folder with the setting off included, and
   * `share` for a folder left out as on a share: each once, in P16's order (round 14).
   */
  reasons: string[];
  /** The first refusal's entry depth, when one entry gave it (meta only). */
  refusedDepth?: number;
  /** The first refusal's link analysis word (round 16; meta only). */
  linkGraph?: LinkGraph;
}

/**
 * P16: the workspace folders the content index may search and watch (vscode-free; `excludedIndex.ts`
 * passes the folders unchanged to `watch()` and to its `findFiles` calls). For each folder, in this
 * order: `folderOnShare` (a folder on a share is left out and never scanned, P11; `share`); then
 * its `search.followSymlinks`, through the reader; then the scan. A folder with the setting on is
 * scanned with `acceptInside` true, and a refused one is left out and counted in `linkRefused`.
 * (Round 14, the `followSymlinks`-off gap; round 15) A folder with the setting off is scanned too,
 * for content coverage only, with `acceptInside` false (no link passes): it keeps its search and
 * watchers, since `findFiles` follows no link there, and is not counted in `linkRefused`, but its
 * refusal word joins `reasons`. Under the win32 options with no `fs`, every folder that is not on a
 * network path by its written path is refused (`folder`), before its setting is read. (LINKOUT-6,
 * round 19) A folder whose setting is not a boolean (`followSymlinksSetting`) is left out before any
 * scan, `findFiles` or watcher, counted in `settingInvalid`, with the word `failed`, never `link`. A
 * folder left out cuts the discovery (`cut`), as P11 does for a folder on a share. Off win32 nothing
 * is read but the written path, and the setting is not asked.
 */
export async function indexSearchFolders<T>(input: IndexFolders<T>): Promise<IndexFolderChoice<T>> {
  const { fs, options } = input;
  const windows = options.backslashIsSeparator === true;
  const scan = input.scan ?? productionScan();
  const folders: T[] = [];
  let linkRefused = 0;
  let settingInvalid = 0;
  const words = new Set<string>();
  let first: Pick<FolderScan, 'refusedDepth' | 'linkGraph'> | undefined;
  const note = (result: FolderScan): void => {
    words.add(result.reason ?? 'link');
    first ??= {
      ...(result.refusedDepth !== undefined ? { refusedDepth: result.refusedDepth } : {}),
      ...(result.linkGraph !== undefined ? { linkGraph: result.linkGraph } : {}),
    };
  };
  for (const folder of input.folders) {
    const path = input.fsPath(folder);
    if (isNetworkPath(path, options)) {
      words.add('share');
      continue;
    }
    if (windows && fs === undefined) {
      linkRefused++;
      words.add('folder');
      continue;
    }
    if (fs !== undefined && (await folderOnShare(path, fs, options))) {
      words.add('share');
      continue;
    }
    if (!windows || fs === undefined) {
      folders.push(folder);
      continue;
    }
    const follows = followSymlinksSetting(input.followsSymlinks(folder));
    if (follows === undefined) {
      settingInvalid++;
      words.add('failed');
      continue;
    }
    const result = await scanFolderLinks(path, fs, options, scan, { acceptInside: follows });
    if (result.refused) note(result);
    if (result.refused && follows) {
      linkRefused++;
      continue;
    }
    folders.push(folder);
  }
  return {
    folders,
    linkRefused,
    settingInvalid,
    cut: folders.length < input.folders.length,
    reasons: FOLDER_WORDS.filter((word) => words.has(word)),
    ...first,
  };
}

/** P16's fixed event of the id-only lookup while a workspace folder is refused. */
const LINK_REFUSED_EVENT = 'binary attachments removed: a workspace folder holds a link out of it';

/** LINKOUT-6's fixed event of the id-only lookup (round 19). */
const SETTING_INVALID_EVENT =
  'binary attachments removed: search.followSymlinks is not true or false';

/** The workspace side of the id-only attachment lookup (`resolveAttachmentNames`). */
export interface AttachmentLookup {
  /**
   * One entry per workspace folder, with its raw `search.followSymlinks` value (classified by
   * `followSymlinksSetting`, LINKOUT-6).
   */
  folders: readonly { fsPath: string; followsSymlinks: unknown }[];
  /** `findFiles` in one folder (`files.exclude` off, HARD-R002). */
  findFiles(
    folder: number,
    glob: string,
    max: number,
  ): PromiseLike<readonly { scheme: string; fsPath: string }[]>;
  isExcludedPath(path: string): boolean;
  options: ExcludeOptions;
  warn(event: string, meta: Record<string, number>): void;
  /**
   * The folder calls of `folderOnShare` and of P16's scan. Without them only the written path
   * counts for a share, and under the win32 options the scan refuses (no folder is searched).
   */
  fs?: FolderFs;
  /** P16's scan caps; the production caps when left out. */
  scan?: ScanConfig;
}

/**
 * The names (`matchKey` form) of id-only attachments to remove: a workspace file with that name
 * is excluded, also through a symlink with another name, since `isExcludedPath` tests the
 * realpath (phase-2-followup.md, HARD-I013). Failures and caps count as excluded. The order: a
 * folder on a share, then a `search.followSymlinks` value that is not a boolean in any folder
 * (LINKOUT-6, round 19, on every platform), then the setting off in any folder (FOLLOWUP-I005), then
 * P16's scan of each folder, then the search; each of the first four excludes every name.
 */
export async function resolveAttachmentNames(
  names: readonly string[],
  lookup: AttachmentLookup,
): Promise<ReadonlySet<string>> {
  const { folders, options } = lookup;
  const everyName = (): ReadonlySet<string> =>
    new Set(names.map((name) => matchKey(name, options)));
  // A folder on a network path cannot be searched (O4, review finding WIN-001), and the answer
  // must hold for every folder: no folder is searched and every name counts as excluded (P12).
  // On Windows a folder reached through a mapped drive counts too (its native real path).
  const onShare = await Promise.all(
    folders.map((folder) =>
      lookup.fs === undefined
        ? Promise.resolve(isNetworkPath(folder.fsPath, options))
        : folderOnShare(folder.fsPath, lookup.fs, options),
    ),
  );
  if (onShare.some(Boolean)) {
    lookup.warn('binary attachments removed: a workspace folder is on a network path', {
      names: names.length,
    });
    return everyName();
  }
  // LINKOUT-6 (round 19): VS Code's search reads the setting by truthiness, so with a value that
  // is not a boolean neither mode can be told; no folder is searched, on every platform.
  const settings = folders.map((folder) => followSymlinksSetting(folder.followsSymlinks));
  if (settings.some((setting) => setting === undefined)) {
    lookup.warn(SETTING_INVALID_EVENT, { names: names.length });
    return everyName();
  }
  // findFiles follows symlinks only with search.followSymlinks; with it off an alias with
  // another name is not found, so every name counts as excluded (FOLLOWUP-I005).
  if (!settings.every((setting) => setting === true)) {
    lookup.warn('binary attachments removed: search.followSymlinks is off', {
      names: names.length,
    });
    return everyName();
  }
  // P16: with search.followSymlinks on, findFiles follows links, so on Windows each folder is
  // scanned first. While any folder holds a link out of itself, no folder is searched, every root
  // of a multi-root window included, and every name counts as excluded. Under the win32 options a
  // lookup with no `fs` refuses here. Off win32 nothing is scanned.
  const scan = lookup.scan ?? productionScan();
  for (const folder of folders) {
    if (await searchRefused(folder.fsPath, lookup.fs, options, scan)) {
      lookup.warn(LINK_REFUSED_EVENT, { names: names.length });
      return everyName();
    }
  }
  return resolveExcludedNames(
    names,
    async (glob, max) => {
      const paths: string[] = [];
      let cut = false;
      for (let folder = 0; folder < folders.length; folder++) {
        const uris = await lookup.findFiles(folder, glob, max);
        if (uris.length >= max) cut = true;
        for (const uri of uris) if (uri.scheme === 'file') paths.push(uri.fsPath);
      }
      return { paths, cut };
    },
    (path) => lookup.isExcludedPath(path),
    options,
  );
}
