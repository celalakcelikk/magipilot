// Whether a local Windows path reaches a network path through a symbolic link or a junction
// (docs/plans/phase-5-windows.md O4, AGENTS rule 5; review of step 3). `isNetworkPath` reads only
// the path as written, but Windows follows a link from a local folder to `\\host\share` (the
// SymlinkEvaluation L2R default), so `existsSync`, `realpathSync.native`, `statSync` or
// `readdirSync` on `C:\ws\link\x` would open SMB to the host. The walk reads a link's target with
// `readlink` instead of following it; a target on a network path stops the walk.
//
// On win32 the walk never asks Windows for the type of an entry by its own path (WIN-010, plan
// review round 9). libuv's Windows `lstat` falls back to following an entry whose reparse data its
// `readlink` cannot read (a junction to `\??\Volume{…}\…`, Node's junction to `\??\UNC\…`, and
// every reparse tag other than a symbolic link and a few others), and opens what it leads to; on
// the VM that tried SMB for about 21 s. So each component is classified from the typed listing of
// its validated parent (a drive root, or a folder this walk has already judged): the listing never
// opens an entry and marks every reparse point as a link. `readlink` is called only on an entry the
// listing does not show as a plain folder or file, or as the probe for a name the listing does not
// hold exactly (an 8.3 name, another case, a stream); it never follows its last component.
//
// vscode-free and without its own file-system import: the calls come in, sync or async, and so does
// the current drive for a root-relative path (`\x`): the walk reads no platform itself (A3, WIN-007).
import { win32 } from 'node:path';
import { isNetworkPath, localDevicePath, type ExcludeOptions } from './exclude';

/** What the walk resolves a root-relative path with (`resolveOnCurrentDrive` in production). */
export interface RootRelative {
  /**
   * The path a root-relative path (`\x`) names, as the file-system calls resolve it: on Windows on
   * the current drive (or under a current folder on a share). A result that names no drive is not
   * walked; one that names a network path counts as reaching it.
   */
  resolveRootRelative(path: string): string;
}

/**
 * One entry of a folder's listing (Node's `Dirent` from `readdir` with `withFileTypes`): a type
 * with every `is…()` false is unknown (on Windows: a device entry).
 */
export interface ListEntry {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** P16's name for a listing entry. */
export type ScanEntry = ListEntry;

/**
 * The two calls the walk makes, each throwing as Node's does, and the root-relative rule: the
 * typed listing of a folder, and a link's target as written.
 */
export interface LinkFs extends RootRelative {
  entries(path: string): readonly ListEntry[];
  readlink(path: string): string;
}

export interface AsyncLinkFs extends RootRelative {
  entries(path: string): Promise<readonly ListEntry[]>;
  readlink(path: string): Promise<string>;
}

/** The walk's calls and the native real path: the folder checks and the content index. */
export interface AsyncRealLinkFs extends AsyncLinkFs {
  realpathNative(path: string): Promise<string>;
}

/**
 * Node's own rule, for the production file systems: `path.win32.resolve`, which reads the current
 * folder's drive. Only asked under options that read "\" as a separator (win32); elsewhere a
 * root-relative path comes back with no drive, so nothing is walked.
 */
export function resolveOnCurrentDrive(path: string): string {
  return win32.resolve(path);
}

/**
 * The memo of one request, index build or lookup, by exact path: the folders already judged to be
 * plain folders, and the aliases (an 8.3 name, another case, a stream) that the probe rule judged
 * to be entries, when a component follows them. None of these is judged again. A link is never
 * stored, nor is the last component of a walk. An alias may name a file: the listing below it then
 * throws ENOTDIR, which is cached too, so every walk through it under this memo is absent. No case
 * is folded (round 6): NTFS does not compare names as JS `toLowerCase` does (`Kc` with U+212A
 * KELVIN SIGN and `kc` are two entries of one folder), and in a case-sensitive folder `LC` and
 * `lc` are two entries, so a folded key let a link stand in for the entry beside it. A path
 * written in two cases is read twice. The listings of the folders walked under one memo are kept
 * against it (`listingCache`) and die with it: nothing is cached across requests or builds.
 */
export type LinkMemo = Set<string>;

/**
 * What a walk found (round 7): `network` when the path reaches a network path or cannot be read
 * safely; `local` when every component exists and no link leads to a share; `absent` when a
 * component does not exist; `unwalked` for a path the walk does not read (off win32, or a path
 * that names no drive).
 */
export type WalkOutcome = 'network' | 'local' | 'absent' | 'unwalked';

type Listing = readonly ListEntry[] | 'absent' | 'error';

type Step = { op: 'entries'; path: string } | { op: 'readlink'; path: string };

/** A listing, or a `readlink` answer: its target, or why it failed. */
type Answer = Listing | { target: string } | { failure: 'absent' | 'invalid' | 'other' };

/** Links followed in one walk before it gives up (a loop, or a chain too long to trust). */
const MAX_LINKS = 32;

/** Linkish entries a folder may hold for the probe rule to read each of them; more is `network`. */
const MAX_ALIAS_SIBLINGS = 64;

const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/;
const ROOT_RELATIVE = /^[\\/](?![\\/])/;

/** A character no Windows file name holds: `* ? " < > |` and the controls U+0000 to U+001F. */
// eslint-disable-next-line no-control-regex
const NO_NAME = /[*?"<>|\u0000-\u001f]/;

/** A high surrogate with no low one after it, or a low one with no high one before it. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * A name the walk never resolves (round 9): U+FFFD or a lone surrogate (Node decodes a name that
 * is not valid UTF-16 to U+FFFD, so a listed U+FFFD name can stand for another entry), or one
 * containing `.asar` in any case (Electron's `fs` wrapper handles such a path itself and may open
 * it as an archive).
 */
export function isUnsafeName(name: string): boolean {
  return name.includes('\uFFFD') || LONE_SURROGATE.test(name) || /\.asar/i.test(name);
}

/** A listing entry that is neither a plain folder nor a plain file (a link, a device, unknown). */
function linkish(entry: ListEntry): boolean {
  return entry.isSymbolicLink() || !(entry.isDirectory() || entry.isFile());
}

const plainFolder = (entry: ListEntry): boolean => entry.isDirectory() && !entry.isSymbolicLink();
const plainFile = (entry: ListEntry): boolean =>
  entry.isFile() && !entry.isDirectory() && !entry.isSymbolicLink();

/**
 * Where a link leads, by the walk's rule (P13; shared with P16's scan): the target that `readlink`
 * gave (`written`, undefined when it failed), read from the link's folder (`folder`, a drive path),
 * as a normalised drive path; or undefined when the link is not followed: a failed `readlink`, a
 * network target, a target with one leading separator (root-relative `\x`, or an NT form such as
 * `\??\GLOBALROOT\…`, `\??\Volume{…}\` or `\Device\Mup\…`), a drive-relative target (`X:x`), a
 * target that does not end on a drive path, a target holding U+FFFD or a lone surrogate (round 9),
 * or a target on another drive letter than the link's own (round 9, C2: a mapped drive letter has
 * no lexical sign of a share). `\\?\X:\…` and `\\.\X:\…` name the local `X:\…`.
 */
export function linkTarget(
  written: string | undefined,
  folder: string,
  options: ExcludeOptions,
): string | undefined {
  if (written === undefined) return undefined;
  if (written.includes('\uFFFD') || LONE_SURROGATE.test(written)) return undefined;
  const target = localDevicePath(written, options) ?? written;
  if (isNetworkPath(target, options)) return undefined;
  // A target with one leading separator is never followed (round 5). libuv's readlink strips
  // `\??\` only before `X:\` and `UNC\`, so an NT path comes back raw: Windows follows
  // `\??\GLOBALROOT\Device\Mup\host\share` and `\??\Global\UNC\host\share` to the share. And
  // readlink cannot tell a volume-relative target (`\x`) from an NT-absolute one (`\Device\Mup\…`,
  // written with FSCTL_SET_REPARSE_POINT), so no drive is guessed for it.
  if (ROOT_RELATIVE.test(target)) return undefined;
  // A relative target is read from the link's folder.
  let followed: string;
  if (DRIVE_ABSOLUTE.test(target)) followed = target;
  else if (/^[A-Za-z]:/.test(target)) return undefined;
  else followed = win32.join(folder, target);
  followed = win32.normalize(followed);
  if (!DRIVE_ABSOLUTE.test(followed)) return undefined;
  // Another drive letter is not followed, with no call on it.
  if (followed[0]!.toUpperCase() !== folder[0]?.toUpperCase()) return undefined;
  return followed;
}

/** The listings of the folders walked under one memo; they live and die with it. */
const listings = new WeakMap<LinkMemo, Map<string, Listing>>();

/**
 * C7 (docs/plans/phase-5c-windows-tools.md D-k): the memo's folders that the probe rule passed as
 * an alias, so a memo hit carries the alias mark into the walk's real path. A memo's folder is
 * spelled as its first walk spelled it (an exact entry name, or the alias as written).
 */
const aliases = new WeakMap<LinkMemo, Set<string>>();

/**
 * C7: the path a `local` walk ended on, the drive path after every followed link, each segment
 * below the drive root as its folder's listing spelled it, and `alias[i]` true where the probe rule
 * passed segment `i` as an alias (a short name, another case, a trailing dot or space).
 */
export interface WalkReal {
  path: string;
  alias: boolean[];
}

/** Thrown by a tool-input lookup whose C7 check finds the disk changed under the request (D-l). */
export const DISK_CHANGED = new Error('disk changed');

/**
 * Thrown on Windows by a tool-input `isDirectory` whose `stat` throws on an entry the walk found
 * local (step 2 milestone round 2, R7): the entry may be a folder, so a folder change to it cannot
 * be resolved (`commandFolders` counts the folders as unknown; anywhere else the request fails
 * closed, as on `DISK_CHANGED`).
 */
export const STAT_FAILED = new Error('stat failed');

/**
 * C7: whether a native real path can be the one a `local` walk ended on: (a) a drive path, not a
 * network path; (b) its last segments are the walk's segments below the drive root, equal (`===`)
 * where the walk matched a listed name and any name where it took an alias; (c) what comes before
 * them is a drive root or a drive path (a SUBST prefix), which (a) already gives.
 */
export function confirmReal(native: string, walked: WalkReal, options: ExcludeOptions): boolean {
  if (!DRIVE_ABSOLUTE.test(native) || isNetworkPath(native, options)) return false;
  const have = native.split(/[\\/]/).filter((part) => part !== '');
  const want = walked.path
    .split('\\')
    .filter((part) => part !== '')
    .slice(1);
  if (have.length - 1 < want.length) return false;
  const offset = have.length - want.length;
  return want.every((part, i) => walked.alias[i] === true || have[offset + i] === part);
}

function listingCache(memo: LinkMemo | undefined): Map<string, Listing> {
  if (memo === undefined) return new Map();
  let cache = listings.get(memo);
  if (cache === undefined) {
    cache = new Map();
    listings.set(memo, cache);
  }
  return cache;
}

/**
 * The walk: `network` when the path, followed link by link, reaches a network path or cannot be
 * read safely; `absent` when a component is absent (then nothing beyond it can be reached);
 * `local` when it stays local and every component exists. Only with `backslashIsSeparator`
 * (win32), and only for a path that names a drive: a drive path, or a root-relative path that
 * `resolveRootRelative` puts on a drive (as Node does on Windows). Relative and drive-relative
 * paths are not walked (`unwalked`).
 *
 * Each segment, from the drive root down (P13, round 9):
 * - holding `* ? " < > |` or a control character: absent, with no call; holding U+FFFD or a lone
 *   surrogate, or containing `.asar` in any case: network, with no call;
 * - otherwise the parent's listing decides (cached per memo). A listing that throws ENOENT or
 *   ENOTDIR is absent; any other error is network;
 * - exactly one entry listed under exactly the segment's name (JS `===`, nothing folded; never for
 *   a segment ending in `.` or a space): a plain folder is an entry; a plain file is an entry as
 *   the last segment and absent otherwise, with no call on it; a link, a device or an unknown type
 *   gets one `readlink`, and any `readlink` error is network (ENOENT and EINVAL included);
 * - a segment the listing does not hold exactly gets one `readlink` probe: ENOENT or ENOTDIR is
 *   absent, a target is a link, EINVAL is a plain entry or a reparse point `readlink` cannot read:
 *   an entry only when the folder, listed again without the cache, holds no linkish entry, or at
 *   most 64 linkish entries that each have a readable `readlink` and none named with U+FFFD or
 *   `.asar` (for a stream, `name:…`, only when it holds no linkish entry at all); any other error
 *   is network;
 * - a link's target goes through `linkTarget`, and the rest of the path continues under it, walked
 *   from its own root; more than 32 links is network.
 */
function* walk(
  path: string,
  options: ExcludeOptions,
  memo: LinkMemo | undefined,
  root: RootRelative,
  real?: WalkReal,
): Generator<Step, WalkOutcome, Answer> {
  if (options.backslashIsSeparator !== true) return 'unwalked';
  // `\\?\C:\x` and `\\.\C:\x` name the local `C:\x`.
  let start = localDevicePath(path, options) ?? path;
  if (isNetworkPath(start, options)) return 'network';
  if (ROOT_RELATIVE.test(start)) {
    start = root.resolveRootRelative(start);
    // Under a current folder on a share, a root-relative path names the share.
    if (isNetworkPath(start, options)) return 'network';
  }
  if (!DRIVE_ABSOLUTE.test(start)) return 'unwalked';
  const cache = listingCache(memo);
  // Windows and Node collapse `.` and `..` lexically before the call.
  let rest = win32.normalize(start).split('\\');
  let current = `${rest.shift()!.toUpperCase()}\\`;
  let links = 0;
  // C7: one alias mark per segment of `current` below its drive root.
  let marks: boolean[] = [];
  let aliased = memo === undefined ? undefined : aliases.get(memo);
  if (memo !== undefined && aliased === undefined) aliases.set(memo, (aliased = new Set()));

  /** The listing of a folder, once per memo. */
  function* listed(folder: string): Generator<Step, Listing, Answer> {
    const known = cache.get(folder);
    if (known !== undefined) return known;
    const answer = (yield { op: 'entries', path: folder }) as Listing;
    cache.set(folder, answer);
    return answer;
  }

  /** Follows a link's target in thought; false when the walk must stop as `network`. */
  const follow = (target: string): boolean => {
    if (++links > MAX_LINKS) return false;
    const followed = linkTarget(target, current, options);
    if (followed === undefined) return false;
    // The rest of the path continues under the target, which is walked from its own root.
    const parts = followed.split('\\');
    current = `${parts.shift()!.toUpperCase()}\\`;
    marks = [];
    rest = [...parts, ...rest];
    return true;
  };

  while (rest.length > 0) {
    const segment = rest.shift()!;
    if (segment === '') continue;
    const next = win32.join(current, segment);
    if (memo?.has(next)) {
      current = next;
      marks.push(aliased!.has(next));
      continue;
    }
    // Names that no entry holds, or that the walk never resolves: no call.
    if (NO_NAME.test(segment)) return 'absent';
    if (isUnsafeName(segment)) return 'network';
    const listing = yield* listed(current);
    if (listing === 'absent') return 'absent';
    if (listing === 'error') return 'network';
    const last = rest.every((part) => part === '');
    const trailing = segment.endsWith('.') || segment.endsWith(' ');
    const exact = trailing ? [] : listing.filter((entry) => entry.name === segment);
    // Two entries under one name: nothing to tell them apart by.
    if (exact.length > 1) return 'network';
    const entry = exact[0];
    if (entry !== undefined) {
      if (plainFolder(entry)) {
        memo?.add(next);
        current = next;
        marks.push(false);
        continue;
      }
      if (plainFile(entry)) {
        if (!last) return 'absent';
        current = next;
        marks.push(false);
        continue;
      }
      // A link, a device or an unknown type: its target, or network on any error.
      const answer = yield { op: 'readlink', path: next };
      if (!('target' in (answer as object)) || !follow((answer as { target: string }).target)) {
        return 'network';
      }
      continue;
    }
    // Not listed exactly: the probe, which never follows its last component.
    const probe = (yield { op: 'readlink', path: next }) as
      { target: string } | { failure: 'absent' | 'invalid' | 'other' };
    if ('target' in probe) {
      if (!follow(probe.target)) return 'network';
      continue;
    }
    if (probe.failure === 'absent') return 'absent';
    if (probe.failure === 'other') return 'network';
    // EINVAL: a plain entry, or a reparse point that `readlink` cannot read. The folder is listed
    // again, without the cache, to narrow the window since the first listing.
    const fresh = (yield { op: 'entries', path: current }) as Listing;
    if (fresh === 'absent') return 'absent';
    if (fresh === 'error') return 'network';
    const others = fresh.filter(linkish);
    if (others.length > 0) {
      // A stream of a link might answer EINVAL instead of the link's target: only a folder with no
      // linkish entry at all lets it through.
      if (segment.includes(':')) return 'network';
      if (others.length > MAX_ALIAS_SIBLINGS) return 'network';
      if (others.some((other) => isUnsafeName(other.name))) return 'network';
      for (const other of others) {
        const sibling = yield { op: 'readlink', path: win32.join(current, other.name) };
        if (!('target' in (sibling as object))) return 'network';
      }
    }
    if (!last && memo !== undefined) {
      memo.add(next);
      aliased!.add(next);
    }
    current = next;
    marks.push(true);
  }
  if (real !== undefined) {
    real.path = current;
    real.alias = marks;
  }
  return 'local';
}

/** ENOENT and ENOTDIR: the component does not exist, so nothing beyond it is reached. */
export function isAbsentError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** A failed `readlink`, as the walk reads it. */
function readlinkFailure(err: unknown): { failure: 'absent' | 'invalid' | 'other' } {
  if (isAbsentError(err)) return { failure: 'absent' };
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return { failure: code === 'EINVAL' ? 'invalid' : 'other' };
}

/** A failed listing, as the walk reads it. */
const listingFailure = (err: unknown): Listing => (isAbsentError(err) ? 'absent' : 'error');

/**
 * Whether a walk's outcome permits a further file-system call on the path or below it (P13,
 * round 9): only `local`, and off win32 a path the walk does not read. Under the win32 options an
 * `unwalked` path fails closed: `absent` and `network` stop the caller.
 */
export function mayFollow(outcome: WalkOutcome, options: ExcludeOptions): boolean {
  return outcome === 'local' || (outcome === 'unwalked' && options.backslashIsSeparator !== true);
}

/** Whether `path` may be called on (see `walk` and `mayFollow`). Synchronous. */
export function isLocalSync(
  path: string,
  fs: LinkFs,
  options: ExcludeOptions,
  memo?: LinkMemo,
): boolean {
  return mayFollow(walkLinksSync(path, fs, options, memo), options);
}

/** Whether `path` may be called on (see `walk` and `mayFollow`). */
export async function isLocal(
  path: string,
  fs: AsyncLinkFs,
  options: ExcludeOptions,
  memo?: LinkMemo,
): Promise<boolean> {
  return mayFollow(await walkLinks(path, fs, options, memo), options);
}

/** The walk's outcome (see `walk`), synchronous. */
export function walkLinksSync(
  path: string,
  fs: LinkFs,
  options: ExcludeOptions,
  memo?: LinkMemo,
  real?: WalkReal,
): WalkOutcome {
  const steps = walk(path, options, memo, fs, real);
  let step = steps.next();
  while (!step.done) {
    const { op, path: at } = step.value;
    let answer: Answer;
    if (op === 'readlink') {
      try {
        answer = { target: fs.readlink(at) };
      } catch (err) {
        answer = readlinkFailure(err);
      }
    } else {
      try {
        answer = fs.entries(at);
      } catch (err) {
        answer = listingFailure(err);
      }
    }
    step = steps.next(answer);
  }
  return step.value;
}

/** The walk's outcome (see `walk`). */
export async function walkLinks(
  path: string,
  fs: AsyncLinkFs,
  options: ExcludeOptions,
  memo?: LinkMemo,
  real?: WalkReal,
): Promise<WalkOutcome> {
  const steps = walk(path, options, memo, fs, real);
  let step = steps.next();
  while (!step.done) {
    const { op, path: at } = step.value;
    let answer: Answer;
    if (op === 'readlink') {
      answer = await fs.readlink(at).then(
        (target): Answer => ({ target }),
        (err: unknown) => readlinkFailure(err),
      );
    } else {
      answer = await fs.entries(at).then(
        (listing): Answer => listing,
        (err: unknown) => listingFailure(err),
      );
    }
    step = steps.next(answer);
  }
  return step.value;
}

/**
 * The found paths that may be opened (P11's rule for links, review of step 3): only a path whose
 * walk is `local` is kept (round 9); one that reaches a network path through a link, one that is
 * absent and one the walk cannot read are dropped before any `stat` or read, with no real path,
 * and `dropped` counts them, so that the caller can mark its discovery as cut. On Windows each
 * kept path's native real path is taken too (round 6): a link to a mapped drive letter has no
 * lexical sign of a share, and a path whose real path is a network path is dropped as well. So is
 * a path whose real path cannot be read (round 7, fail closed): `GetFinalPathNameByHandle` can fail
 * on an SMB file that still opens and reads, so the path may be on a share. One memo for the build.
 */
export async function withoutNetworkLinks(
  paths: Iterable<string>,
  fs: AsyncRealLinkFs,
  options: ExcludeOptions,
  reals?: Map<string, string>,
): Promise<{ kept: string[]; dropped: number }> {
  const memo: LinkMemo = new Set();
  const kept: string[] = [];
  let dropped = 0;
  for (const path of paths) {
    const walked: WalkReal = { path: '', alias: [] };
    if (!mayFollow(await walkLinks(path, fs, options, memo, walked), options)) {
      dropped++;
      continue;
    }
    if (options.backslashIsSeparator === true) {
      const real = await fs.realpathNative(path).catch(() => undefined);
      // C7: a native real path that is not where the walk ended is dropped too.
      if (real === undefined || !confirmReal(real, walked, options)) {
        dropped++;
        continue;
      }
      reals?.set(path, walked.path);
    }
    kept.push(path);
  }
  return { kept, dropped };
}

/** C7: the real path of a walk of `path` with a fresh memo, when it ends `local` (the re-walk). */
export async function rewalk(
  path: string,
  fs: AsyncLinkFs,
  options: ExcludeOptions,
): Promise<string | undefined> {
  const walked: WalkReal = { path: '', alias: [] };
  return (await walkLinks(path, fs, options, undefined, walked)) === 'local'
    ? walked.path
    : undefined;
}

/** What the content index's search found, before the walk (`indexDiscovery`). */
export interface IndexSearch {
  /** The search itself was cut (a cap). */
  cut: boolean;
  /** Workspace folders, and those searched (a folder on a share is not searched, P11). */
  workspaceFolders: number;
  searchedFolders: number;
}

/**
 * The content index's found paths that may be opened (`withoutNetworkLinks`), and whether its
 * discovery is cut (WIN-008): by the search, by a folder left out on a share, or by a found path
 * dropped before its `stat` (through a link to a share, an absent component, a network real path,
 * or a real path that cannot be read). A cut discovery makes the index incomplete, so wildcards,
 * folders and command lines fail closed. vscode-free, so the rule runs under unit tests;
 * `excludedIndex.ts` calls it.
 */
export async function indexDiscovery(
  found: Iterable<string>,
  search: IndexSearch,
  fs: AsyncRealLinkFs,
  options: ExcludeOptions,
  reals?: Map<string, string>,
): Promise<{ kept: string[]; cut: boolean; searchCut: boolean; dropped: number }> {
  const local = await withoutNetworkLinks(found, fs, options, reals);
  const cut = search.cut || search.searchedFolders < search.workspaceFolders || local.dropped > 0;
  return { kept: local.kept, cut, searchCut: search.cut, dropped: local.dropped };
}

/** The calls P16's scan makes, each throwing as Node's does (`NODE_FOLDER_FS` in production). */
export interface ScanFs {
  /** The folder's entries with their types (`readdir` with `withFileTypes`). */
  entries(path: string): Promise<readonly ListEntry[]>;
  readlink(path: string): Promise<string>;
}

/**
 * The scan's caps and the link analysis's bounds, a required parameter of `scanFolderLinks` (a
 * test seam, E-c). The callers of the wiring (`searchRefused`, `indexSearchFolders`, the id-only
 * lookup) pass the production constants unless a test gives its own. `Infinity` is no cap.
 */
export interface ScanConfig {
  /** Folders listed, the scanned folder included; one more refuses. */
  maxDirs: number;
  /** Entries of all listings; one more refuses. */
  maxEntries: number;
  /** Accepted links of the on-mode analysis; reaching it counts as exhausted (round 16). */
  maxLinkNodes: number;
  /** Edges the analysis visits; reaching it counts as exhausted (round 16). */
  maxLinkEdges: number;
  /** Links in one chain; reaching it counts as exhausted (round 16). */
  maxLinkChain: number;
}

/**
 * The scan's acceptance, a required parameter with no default (P16, round 15, LINKOUT-2):
 * `acceptInside` true for the scan before `findFiles` in a folder whose `search.followSymlinks` is
 * on (an in-folder link may pass there), false for the detection scan of a folder whose setting is
 * off (no link passes). The calls are the same in both.
 */
export interface ScanMode {
  acceptInside: boolean;
}

/**
 * The link analysis's bounds (P16, "Link cycles with followSymlinks on", round 16): accepted
 * links, edges visited, and a chain of the walk's hop limit (`MAX_LINKS`; Windows stops resolving a
 * name after a fixed number of reparse points, so an alias path through a longer chain may never be
 * found; inference, not run). Reaching any of them counts as exhausted (`budget`).
 */
export const SCAN_MAX_LINK_NODES = 32_768;
export const SCAN_MAX_LINK_EDGES = 1_048_576;
export const SCAN_MAX_LINK_CHAIN = MAX_LINKS;

/**
 * Why the on-mode analysis refused a folder whose links each passed on their own (rule 7: one word,
 * no path): a cycle of links, a target it cannot place, or an exhausted budget.
 */
export type LinkGraph = 'cycle' | 'ambiguous' | 'budget';

/**
 * P16's production caps (step 7b, round 8): at least 2 times the larger tree that A44a scanned on
 * the VM (17 641 folders, 157 920 entries), rounded up. More folders or entries refuse (fail
 * closed). A44a measured a median of 1 356 ms for that tree; a scan at the caps would take about
 * 2.7 s there (extrapolated, not measured).
 */
export const SCAN_MAX_DIRS = 36_000;
export const SCAN_MAX_ENTRIES = 320_000;

/**
 * Why a scan refused: `link`, a link whose target lies outside the folder or cannot be read;
 * `kind`, a reparse or device entry that is not a readable link, or an entry whose name holds
 * U+FFFD or contains `.asar` that the listing does not show as a plain file; `error`, a listing
 * error other than ENOENT/ENOTDIR; `cap`, more folders or entries than the caps; `folder`, a folder
 * that names no drive.
 */
export type ScanRefusal = 'link' | 'kind' | 'error' | 'cap' | 'folder';

/** A scan's answer, and what it read (folders listed, entries, linkish entries read). */
export interface FolderScan {
  refused: boolean;
  reason?: ScanRefusal;
  /**
   * The depth of the entry that refused (an entry of the scanned folder's own listing is at depth
   * 1); absent for a refusal no single entry gave (a cap, a listing error, the link analysis).
   */
  refusedDepth?: number;
  /** The on-mode link analysis's word when it refused (round 16); absent when it passed. */
  linkGraph?: LinkGraph;
  dirs: number;
  entries: number;
  links: number;
  /**
   * The on-mode link analysis's counts (A44b, round 16; plain numbers, rule 7): the accepted links
   * it judged and the edges it visited, also when it stopped early. Absent when no link reached it.
   */
  linkNodes?: number;
  linkEdges?: number;
}

/** A drive path as P16 compares it: normalised, the drive letter in upper case, no trailing `\`. */
function scanPath(path: string): string {
  const normal = win32.normalize(path);
  const upper = `${normal[0]!.toUpperCase()}${normal.slice(1)}`;
  return upper.length > 3 && upper.endsWith('\\') ? upper.replace(/\\+$/, '') : upper;
}

/**
 * P16's segment rule for a relative link target (step 7b, round 8; kept in round 9), checked after
 * "inside": read from the link's own folder, at `depth` folders below the scanned folder, the
 * target may start with `..` segments, which must never climb above the scanned folder, and no
 * `..` may follow any other segment. When the workspace folder or a folder above it is itself a
 * link, Windows resolves a relative target from the real folder, so a target that climbs past the
 * scanned folder and comes back by its written name can resolve outside it; and a segment before a
 * `..` may itself be a link. Fail closed: `.` counts as another segment, so `.\..\x` refuses; an
 * empty segment (a doubled separator) is skipped. An absolute target passes here: "inside" has
 * already judged it.
 */
function segmentsStayInside(written: string, depth: number, options: ExcludeOptions): boolean {
  const target = localDevicePath(written, options) ?? written;
  if (DRIVE_ABSOLUTE.test(target)) return true;
  let climbs = 0;
  let other = false;
  for (const segment of target.split(/[\\/]/)) {
    if (segment === '') continue;
    if (segment === '..') {
      if (other || ++climbs > depth) return false;
    } else {
      other = true;
    }
  }
  return true;
}

/**
 * P16: whether a workspace folder holds a link out of itself, before VS Code's search may follow
 * links there. Only under options that read "\" as a separator (win32); elsewhere nothing is read
 * and nothing is refused. The scan lists the folder and each folder below it that the listing
 * shows as a plain folder (`readdir` with types), and reads an entry that the listing marks as a
 * link, a device or an unknown type with one `readlink`; it never asks for an entry's type by its
 * own path (WIN-010, round 9), never lists, stats, opens or takes the real path of a link or of
 * anything below one, and never opens a file. An entry whose name holds U+FFFD or contains `.asar`
 * refuses (`kind`) with no call unless the listing shows it as a plain file. A link's target is
 * followed only in thought (`linkTarget`): it passes when it lies inside the folder (under its
 * written path, normalised, the drive letter in upper case, compared exactly with a separator
 * boundary, no case folded) and, when it is relative, passes the segment rule
 * (`segmentsStayInside`); it is then visited anyway as part of the folder. Any other target
 * refuses, with no call on it. Any `readlink` error refuses: `link` for a listed link (a link
 * removed after the listing, Node's junction to a UNC target), `kind` for a device or an unknown
 * type. A listing error other than ENOENT/ENOTDIR refuses, and so do more folders or entries than
 * the caps.
 *
 * `mode` (round 15, LINKOUT-2): with `acceptInside` false (the detection scan of a folder whose
 * `search.followSymlinks` is off) no link passes: every listed link, and every device or unknown
 * type whose `readlink` succeeds, refuses with `link`, its target inside the folder or not. With
 * `acceptInside` true a target equal to the link's own folder or to a folder above it, up to and
 * including the scanned folder, refuses with `link` too (ripgrep skips it as a loop); then, only
 * when no entry refused, the accepted links are judged together from the scan's own records
 * (`linkAnalysis`, round 16), with no further call; under P16's fallback (c) (provisional) only a
 * link to a listed plain file passes in the end.
 */
export async function scanFolderLinks(
  folder: string,
  fs: ScanFs,
  options: ExcludeOptions,
  scan: ScanConfig,
  mode: ScanMode,
): Promise<FolderScan> {
  const counts: Omit<FolderScan, 'refused'> = { dirs: 0, entries: 0, links: 0 };
  if (options.backslashIsSeparator !== true) return { refused: false, ...counts };
  const refuse = (reason: ScanRefusal, depth?: number): FolderScan => ({
    refused: true,
    reason,
    ...(depth !== undefined ? { refusedDepth: depth } : {}),
    ...counts,
  });
  const written = localDevicePath(folder, options) ?? folder;
  if (isNetworkPath(written, options) || !DRIVE_ABSOLUTE.test(written)) return refuse('folder');
  const root = scanPath(written);
  const prefix = root.endsWith('\\') ? root : `${root}\\`;
  const inside = (path: string): boolean => path === root || path.startsWith(prefix);
  /** Folders between the scanned folder and `folder` (a folder the scan lists): 0 for itself. */
  const depthOf = (folder: string): number =>
    folder === root ? 0 : folder.slice(prefix.length).split('\\').length;
  /** Every path the scan listed: the folder, its plain folders and files, and accepted links. */
  const listed = new Set<string>([root]);
  /** The plain files the scan listed: the only targets that pass under fallback (c). */
  const files = new Set<string>();
  /** The accepted links of the on mode, for the analysis after the scan. */
  const nodes: LinkNode[] = [];
  const queue = [root];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (++counts.dirs > scan.maxDirs) return refuse('cap');
    let listing: readonly ListEntry[];
    try {
      listing = await fs.entries(next);
    } catch (err) {
      if (isAbsentError(err)) {
        // A folder skipped as absent holds nothing the scan listed, its own path included (its
        // parent's listing added it), so a link to it is unplaced (round 16).
        listed.delete(scanPath(next));
        continue;
      }
      return refuse('error');
    }
    counts.entries += listing.length;
    if (counts.entries > scan.maxEntries) return refuse('cap');
    const depth = depthOf(next) + 1;
    for (const entry of listing) {
      const path = win32.join(next, entry.name);
      if (plainFile(entry)) {
        listed.add(scanPath(path));
        files.add(scanPath(path));
        continue;
      }
      if (isUnsafeName(entry.name)) return refuse('kind', depth);
      if (plainFolder(entry)) {
        listed.add(scanPath(path));
        queue.push(path);
        continue;
      }
      // A link, a device or an unknown type: its target, read with `readlink` only.
      const listedLink = entry.isSymbolicLink();
      counts.links++;
      let target: string;
      try {
        target = await fs.readlink(path);
      } catch {
        return refuse(listedLink ? 'link' : 'kind', depth);
      }
      // The detection scan (setting off): no link passes, one inside the folder included.
      if (!mode.acceptInside) return refuse('link', depth);
      // The walk's rule, then "inside", then the segment rule (P16, round 9).
      const followed = linkTarget(target, next, options);
      if (followed === undefined || !inside(scanPath(followed))) return refuse('link', depth);
      if (!segmentsStayInside(target, depthOf(next), options)) return refuse('link', depth);
      const resolved = scanPath(followed);
      // The ancestor check (round 15): the link's own folder and each folder above it, up to and
      // including the scanned folder, a target of `.` included.
      for (let at = scanPath(next); ; at = win32.dirname(at)) {
        if (resolved === at) return refuse('link', depth);
        if (at === root || !inside(at)) break;
      }
      const own = scanPath(path);
      listed.add(own);
      nodes.push({ path: own, target: resolved, relative: !absoluteTarget(target, options) });
    }
  }
  const visited = { edges: 0 };
  const graph = linkAnalysis(nodes, listed, scan, visited);
  if (nodes.length > 0) {
    // The analysis's own counts (A44b), carried by every answer below.
    Object.assign(counts, { linkNodes: nodes.length, linkEdges: visited.edges });
  }
  if (graph !== undefined) return { refused: true, reason: 'link', linkGraph: graph, ...counts };
  // P16's fallback (c) (trigger (c) fired in A20's file-type state at ce596f5, 2026-11-15; pending
  // plan review): the listing and readlink cannot tell a file-type link to a folder, which Windows
  // resolves through while ripgrep cannot list it, so in the on mode only a link to a listed plain
  // file passes. Every other accepted link (its target the scanned folder, a plain folder or
  // another link) refuses with `link`; no entry and no analysis word gave it.
  if (nodes.some((node) => !files.has(node.target))) return refuse('link');
  return { refused: false, ...counts };
}

/** Whether a link's written target is absolute (a drive path, also in its `\\?\` form). */
function absoluteTarget(written: string, options: ExcludeOptions): boolean {
  return DRIVE_ABSOLUTE.test(localDevicePath(written, options) ?? written);
}

/** An accepted link of the on mode: its own path and its target as the scan resolved it. */
interface LinkNode {
  path: string;
  target: string;
  /** Its written target is relative (resolved from the link's own folder by the model). */
  relative: boolean;
}

/** Code-unit order, as "inside" compares (no case folding, no locale). */
function byCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The first index of `sorted` whose value is not below `value` (code-unit order).
 */
function lowerBound(sorted: readonly string[], value: string): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (sorted[middle]! < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * P16's bounded link analysis in the on mode (round 16, LINKOUT-4), from the scan's own records
 * only: no call. Each accepted link L (path P_L, resolved target T_L) is a node.
 * - Placement, in sorted path order: T_L must equal, compared exactly, a path the scan listed (the
 *   folder, a plain folder, a plain file or another link), and must not lie below a link (the scan
 *   never lists below one). Any other target is `ambiguous`: a dangling target, a folder skipped as
 *   absent, an 8.3 short name, a case variant.
 * - The node bound: `maxLinkNodes` accepted links or more is `budget`.
 * - Edges: L has an edge to every node M whose path equals T_L or lies below it (a separator
 *   boundary), found by a range search over the sorted paths and never stored; a target that is a
 *   plain file gives none.
 * - One depth-first search with three colours, from the nodes in sorted order, each node's edges in
 *   sorted order, with the longest chain memoized per node, so each node and edge is visited once.
 *   It reports the first bound or cycle it meets: `maxLinkEdges` edges visited or a chain of
 *   `maxLinkChain` links is `budget`, an edge to a node on the current path is `cycle`.
 * An acyclic set passes the search (a chain, a diamond): ripgrep's `--follow` walk finds every
 * alias path through it (inference, not run). A cycle is a file system loop that it skips. After
 * the search, P16's fallback (d) (provisional): a link with a relative target whose path lies at or
 * below another accepted link's target is `ambiguous`. `scanFolderLinks` then applies fallback (c).
 */
function linkAnalysis(
  nodes: readonly LinkNode[],
  listed: ReadonlySet<string>,
  scan: ScanConfig,
  visited: { edges: number },
): LinkGraph | undefined {
  if (nodes.length === 0) return undefined;
  const sorted = [...nodes].sort((a, b) => byCodeUnits(a.path, b.path));
  const paths = sorted.map((node) => node.path);
  const linkPaths = new Set(paths);
  for (const node of sorted) {
    if (!listed.has(node.target)) return 'ambiguous';
    // Below a link: any folder above the target is itself a link. Not reached by the scan as it is
    // (it never lists a path below a link, so the check above refuses first); kept as a guard.
    for (let at = node.target; ;) {
      const up = win32.dirname(at);
      if (up === at) break;
      if (linkPaths.has(up)) return 'ambiguous';
      at = up;
    }
  }
  if (sorted.length >= scan.maxLinkNodes) return 'budget';
  /** The nodes M with P_M equal to T or below it, in sorted order. */
  const edgesOf = (target: string): number[] => {
    const out: number[] = [];
    const exact = lowerBound(paths, target);
    if (paths[exact] === target) out.push(exact);
    const below = `${target}\\`;
    for (let j = lowerBound(paths, below); j < paths.length && paths[j]!.startsWith(below); j++) {
      out.push(j);
    }
    return out;
  };
  const WHITE = 0;
  const GREY = 1;
  const BLACK = 2;
  const colour = new Uint8Array(sorted.length);
  /** The longest chain of links that starts at each finished node, itself included. */
  const longest = new Array<number>(sorted.length).fill(0);
  for (let start = 0; start < sorted.length; start++) {
    if (colour[start] !== WHITE) continue;
    // An explicit stack, so a long chain under a test's unbounded config cannot overflow.
    const stack: { node: number; depth: number; edges: number[]; next: number; best: number }[] =
      [];
    const enter = (node: number, depth: number): LinkGraph | undefined => {
      if (depth >= scan.maxLinkChain) return 'budget';
      colour[node] = GREY;
      stack.push({ node, depth, edges: edgesOf(sorted[node]!.target), next: 0, best: 1 });
      return undefined;
    };
    const entered = enter(start, 1);
    if (entered !== undefined) return entered;
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (frame.next < frame.edges.length) {
        const to = frame.edges[frame.next++]!;
        if (++visited.edges >= scan.maxLinkEdges) return 'budget';
        if (colour[to] === GREY) return 'cycle';
        if (colour[to] === WHITE) {
          const child = enter(to, frame.depth + 1);
          if (child !== undefined) return child;
          continue;
        }
        frame.best = Math.max(frame.best, 1 + longest[to]!);
        if (frame.best >= scan.maxLinkChain) return 'budget';
        continue;
      }
      longest[frame.node] = frame.best;
      colour[frame.node] = BLACK;
      stack.pop();
      const parent = stack[stack.length - 1];
      if (parent !== undefined) {
        parent.best = Math.max(parent.best, 1 + frame.best);
        if (parent.best >= scan.maxLinkChain) return 'budget';
      }
    }
  }
  // P16's fallback (d) (trigger (d) fired in A20's relative-target state at ce596f5, 2026-11-15;
  // pending plan review): Windows resolved a relative target reached through another link from the
  // path walked, not from the link's own folder. So a link with a relative target whose path lies
  // at or below another accepted link's target cannot be placed (`ambiguous`). Judged after the
  // search, so it only refuses a set that would otherwise pass, and a cycle keeps its word.
  /** How many accepted links have each target. */
  const targets = new Map<string, number>();
  for (const node of sorted) targets.set(node.target, (targets.get(node.target) ?? 0) + 1);
  for (const node of sorted) {
    if (!node.relative) continue;
    for (let at = node.path; ;) {
      const others = (targets.get(at) ?? 0) - (at === node.target ? 1 : 0);
      if (others > 0) return 'ambiguous';
      const up = win32.dirname(at);
      if (up === at) break;
      at = up;
    }
  }
  return undefined;
}
