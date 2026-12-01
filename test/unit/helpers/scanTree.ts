// A recording Windows folder tree for P16's pre-scan (docs/plans/phase-5-windows.md P16, A43): the
// listing (`readdir` with file types, as `entries`) and `readlink` that `scanFolderLinks` makes,
// and the native real path that `folderOnShare` makes before it. Every call is logged as
// `<call> <path>`, so a case can show that no call names a link's target or a path below a link.
// Paths use `path.win32` and are compared exactly (round 6: no case folding). The listing's type of
// an entry can be set apart from what it is.
//
// WIN-010 (P16 round 9, A43 round 9): `entries` is the scan's listing (recorded as
// `entries <path>`). `unsupported(path, target)` is a
// reparse point that `readlink` cannot read: listed as a link, its `readlink` throws `EINVAL` (or
// the code given), and any call that crosses it (`entries`, `readdir`, `realpathNative`, and the
// recorded `lstat`, which libuv's fallback makes follow) records `FOLLOW <path>` and, for a network
// target, `CONTACT <host>` in `witness`, then answers as the target would. `device(path)` is listed
// with every type false. `guard()` hands production a proxy that records any member outside
// `ScanFs` after the change (`entries`, `readlink`) as a violation.
import { win32 } from 'node:path';
import type { ScanEntry, ScanFs } from '../../../src/core/context/networkLinks';
import { errnoError, guarded, newWitness, SEAM, shareHost, type Witness } from './fsWitness';

/** What the listing says an entry is (`unknown`: a `Dirent` with no type, every `is…()` false). */
export type ListedAs = 'link' | 'dir' | 'file' | 'unknown';

const DRIVE_ROOT = /^[A-Za-z]:\\$/;

const fail = (code: string, call = 'scan', path = ''): never => {
  throw errnoError(code, call, path);
};

interface Unreadable {
  target: string;
  code: string;
  contact: boolean;
  answer?: string;
  /** What the target is, as a call through it reports. */
  kind: 'dir' | 'file';
}

export class ScanTree implements ScanFs {
  readonly calls: string[] = [];
  private readonly dirs = new Set<string>();
  private readonly files = new Set<string>();
  private readonly links = new Map<string, string>();
  private readonly listed = new Map<string, ListedAs>();
  private readonly errors = new Map<string, string>();
  private readonly unreadable = new Set<string>();
  private readonly native = new Map<string, string>();
  /** Reparse points that `readlink` cannot read (WIN-010). */
  private readonly unsupportedAt = new Map<string, Unreadable>();
  /** Device entries, with the target their `readlink` gives, if any. */
  private readonly devices = new Map<string, string | undefined>();
  /** FOLLOW, CONTACT, violations and errors without a code (WIN-010). */
  readonly witness: Witness = newWitness();
  /** Root-relative paths as a host without a current drive gives them back: unchanged. */
  resolveRootRelative = (path: string): string => path;

  /** Files (each folder above one exists too); a path ending in `\` is a folder. */
  constructor(paths: readonly string[] = []) {
    for (const path of paths) {
      if (path.endsWith('\\')) this.dir(path.slice(0, -1));
      else this.file(path);
    }
  }

  private parents(path: string): void {
    for (let at = win32.dirname(path); at !== win32.dirname(at); at = win32.dirname(at)) {
      this.dirs.add(at);
    }
  }

  dir(path: string): this {
    this.dirs.add(path);
    this.parents(path);
    return this;
  }

  file(path: string): this {
    this.files.add(path);
    this.parents(path);
    return this;
  }

  /** A symbolic link or a junction at `path`, with `target` as `readlink` gives it back. */
  link(path: string, target: string): this {
    this.links.set(path, target);
    this.parents(path);
    return this;
  }

  /** The listing's type of this entry, in place of its own. */
  listAs(path: string, kind: ListedAs): this {
    this.listed.set(path, kind);
    return this;
  }

  /** `op` (`entries`, `lstat`, `readlink`, `realpathNative`) on `path` throws `code`. */
  throws(op: string, path: string, code: string): this {
    this.errors.set(`${op} ${path}`, code);
    return this;
  }

  /** `readlink` of this link throws, as for a reparse point whose target it cannot read. */
  unreadableLink(path: string): this {
    this.unreadable.add(path);
    return this;
  }

  /**
   * A reparse point that `readlink` cannot read (a junction to `\\??\\Volume{…}\\…`), leading to
   * `target` (a folder unless `kind` says a file). Listed as a link; see the file comment.
   */
  unsupported(
    path: string,
    target: string,
    options: { code?: string; contact?: boolean; answer?: string; kind?: 'dir' | 'file' } = {},
  ): this {
    this.unsupportedAt.set(path, {
      target,
      code: options.code ?? 'EINVAL',
      contact: options.contact ?? shareHost(target) !== undefined,
      kind: options.kind ?? 'dir',
      ...(options.answer !== undefined ? { answer: options.answer } : {}),
    });
    this.parents(path);
    return this;
  }

  /** Node's junction to `\\??\\UNC\\host\\x`: unreadable; Windows answers ENOENT, no contact. */
  nodeUncJunction(path: string, host: string): this {
    return this.unsupported(path, `\\??\\UNC\\${host}\\x`, { contact: false, answer: 'ENOENT' });
  }

  /** A device entry, listed with every type false; its readlink gives `target` or EINVAL. */
  device(path: string, target?: string): this {
    this.devices.set(path, target);
    this.parents(path);
    return this;
  }

  /** This fake as `scanFolderLinks` gets it (`ScanFs` after WIN-010). */
  guard(allowed: readonly string[] = SEAM.scan): ScanTree {
    return guarded(this, allowed, this.witness);
  }

  /**
   * The same tree with no call and no witness recorded yet (round 15): a case written for the
   * followSymlinks-on scan runs its tree again in the off mode under the same describe.
   */
  clone(): ScanTree {
    const copy = new ScanTree();
    for (const path of this.dirs) copy.dirs.add(path);
    for (const path of this.files) copy.files.add(path);
    for (const [path, target] of this.links) copy.links.set(path, target);
    for (const [path, kind] of this.listed) copy.listed.set(path, kind);
    for (const [key, code] of this.errors) copy.errors.set(key, code);
    for (const path of this.unreadable) copy.unreadable.add(path);
    for (const [path, real] of this.native) copy.native.set(path, real);
    for (const [path, entry] of this.unsupportedAt) copy.unsupportedAt.set(path, { ...entry });
    for (const [path, target] of this.devices) copy.devices.set(path, target);
    copy.resolveRootRelative = this.resolveRootRelative;
    return copy;
  }

  /** The unreadable reparse point that `path` is or lies below, if any. */
  private crossing(path: string): [string, Unreadable] | undefined {
    for (const [at, entry] of this.unsupportedAt) {
      if (path === at || path.startsWith(`${at}\\`)) return [at, entry];
    }
    return undefined;
  }

  /** Records a call through an unreadable reparse point; true when it crossed one. */
  private follow(path: string, call: string): Unreadable | undefined {
    const crossed = this.crossing(path);
    if (crossed === undefined) return undefined;
    const [at, entry] = crossed;
    this.witness.follow.push(`FOLLOW ${at}`);
    const host = shareHost(entry.target);
    if (entry.contact && host !== undefined) this.witness.contact.push(`CONTACT ${host}`);
    if (entry.answer !== undefined) fail(entry.answer, call, path);
    if (host !== undefined) fail('ECONNRESET', call, path);
    return entry;
  }

  /** The native real path of `path` (a mapped drive's network path). */
  nativeGives(path: string, real: string): this {
    this.native.set(path, real);
    return this;
  }

  /** What the listing says `path` is, or undefined when it is no entry. */
  listedAs(path: string): ListedAs | undefined {
    const own = this.listed.get(path);
    if (own !== undefined) return own;
    if (this.devices.has(path)) return 'unknown';
    if (this.links.has(path) || this.unsupportedAt.has(path)) return 'link';
    if (this.dirs.has(path)) return 'dir';
    if (this.files.has(path)) return 'file';
    return undefined;
  }

  /** What `lstat` says `path` is (libuv's follow included), or undefined when it is no entry. */
  lstatOf(path: string): 'link' | 'dir' | 'file' | undefined {
    const unreadable = this.unsupportedAt.get(path);
    if (unreadable !== undefined) return unreadable.kind;
    if (this.devices.has(path)) return 'file';
    if (this.links.has(path)) return 'link';
    if (this.dirs.has(path)) return 'dir';
    if (this.files.has(path)) return 'file';
    return undefined;
  }

  private record(op: string, path: string): void {
    this.calls.push(`${op} ${path}`);
    const code = this.errors.get(`${op} ${path}`);
    if (code !== undefined) fail(code, op, path);
  }

  /** The scan's listing (WIN-010), recorded as `entries <path>`. */
  entries(path: string): Promise<readonly ScanEntry[]> {
    return Promise.resolve().then(() => this.listing('entries', path));
  }

  private listing(op: string, path: string): readonly ScanEntry[] {
    {
      this.record(op, path);
      if (this.follow(path, 'scandir') !== undefined) return [];
      if (this.links.has(path)) return fail('EACCES', 'scandir', path);
      // A drive root is a folder too: `folderOnShare`'s walk lists it before the scan (P13 round
      // 9), so the lookup and the index of P16 can run on this tree.
      if (!this.dirs.has(path) && !DRIVE_ROOT.test(path)) {
        return fail(this.files.has(path) ? 'ENOTDIR' : 'ENOENT', 'scandir', path);
      }
      const names = new Set<string>();
      for (const entry of [
        ...this.dirs,
        ...this.files,
        ...this.links.keys(),
        ...this.unsupportedAt.keys(),
        ...this.devices.keys(),
      ]) {
        if (win32.dirname(entry) === path && entry !== path) names.add(win32.basename(entry));
      }
      return [...names].sort().map((name) => {
        const kind = this.listedAs(win32.join(path, name));
        return {
          name,
          isFile: () => kind === 'file',
          isDirectory: () => kind === 'dir',
          isSymbolicLink: () => kind === 'link',
        };
      });
    }
  }

  /**
   * Outside `ScanFs` (WIN-010): kept, recorded, so that a scan that still asked for an entry's type
   * by its path would record libuv's follow and a violation through `guard()`.
   */
  lstat(path: string): Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean }> {
    return Promise.resolve().then(() => {
      this.record('lstat', path);
      // libuv's fallback: an unreadable reparse point is opened and its target reported.
      this.follow(path, 'lstat');
      const kind = this.lstatOf(path);
      if (kind === undefined) return fail('ENOENT', 'lstat', path);
      return { isSymbolicLink: () => kind === 'link', isDirectory: () => kind === 'dir' };
    });
  }

  readlink(path: string): Promise<string> {
    return Promise.resolve().then(() => {
      this.record('readlink', path);
      if (win32.dirname(path) !== path) this.follow(win32.dirname(path), 'readlink');
      const unreadable = this.unsupportedAt.get(path);
      if (unreadable !== undefined) return fail(unreadable.code, 'readlink', path);
      if (this.devices.has(path)) {
        const device = this.devices.get(path);
        return device === undefined ? fail('EINVAL', 'readlink', path) : device;
      }
      const target = this.links.get(path);
      if (target === undefined || this.unreadable.has(path))
        return fail('EINVAL', 'readlink', path);
      return target;
    });
  }

  realpathNative(path: string): Promise<string> {
    return Promise.resolve().then(() => {
      this.record('realpathNative', path);
      this.follow(path, 'realpath');
      const real = this.native.get(path);
      if (real !== undefined) return real;
      if (this.lstatOf(path) === undefined) return fail('ENOENT', 'realpath', path);
      return path;
    });
  }
}

/**
 * The calls of one scan of `root` that P16 does not allow, in order (A43, round 9): an `entries`
 * other than of `root` or of a folder that a listing made before it shows as a plain folder; a
 * `readlink` other than of an entry of such a listing that it marks as a link or with no type; and
 * any other call. So no call may name a link's target or a path below a link, since neither is an
 * entry of a listing.
 */
export function scanViolations(calls: readonly string[], tree: ScanTree, root: string): string[] {
  const listed = new Set<string>();
  const bad: string[] = [];
  for (const call of calls) {
    const space = call.indexOf(' ');
    const op = call.slice(0, space);
    const path = call.slice(space + 1);
    const parentListed = listed.has(win32.dirname(path));
    const kind = tree.listedAs(path);
    let ok = false;
    if (op === 'entries') {
      ok = path === root || (parentListed && kind === 'dir');
      if (ok) listed.add(path);
    } else if (op === 'readlink') {
      ok = parentListed && (kind === 'link' || kind === 'unknown');
    }
    if (!ok) bad.push(call);
  }
  return bad;
}
