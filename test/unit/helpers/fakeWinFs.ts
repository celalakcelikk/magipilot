// A recording, case-insensitive Windows file system for the path oracle (docs/plans/phase-5-windows.md
// T6, T11): every call is logged, so a test can show that a network path reaches none. Paths use
// `path.win32`; links resolve with both realpaths, 8.3 short names with the native one only (M9).
// A call that resolves through a link to a network target is also recorded in `throughNetwork`,
// so that `networkCalls()` sees a share reached through a local path (review of step 3).
// `{ exact: true }` compares names exactly (round 6): NTFS does not fold case as JS `toLowerCase`
// does (`Kc` with U+212A and `kc` are two entries), and a case-sensitive folder folds none.
// `{ fold: 'ascii' }` folds A-Z only, as NTFS's upcase table treats `KC` and `kc` as one name and
// `KC` and U+212A `c` as two.
//
// WIN-010 (P13 round 9, A7 round 9): `entries` is the typed listing of a folder (original-case
// names; short names are not listed). `unsupported(path, target)` is a reparse point that
// `readlink` cannot read: listed as a link, its `readlink` throws `EINVAL` (or the code given), and
// any call that crosses it (`exists`, `realpath*`, `stat`, `readdir`, `entries`, a `readlink` below
// it, and the recorded `lstat`, which libuv's fallback makes follow) records `FOLLOW <path>` in
// `witness`, and `CONTACT <host>` for a network target, then answers as the target would.
// `device(path)` is listed with every type false. `lstat` stays a recorded member here, outside
// the seam's interface after WIN-010: `guard()` hands production a proxy that records it as a
// violation. Errors are errno-shaped only.
import { win32 } from 'node:path';
import type { PathOracleFs } from '../../../src/core/context/pathOracle';
import { errnoError, guarded, newWitness, SEAM, shareHost, type Witness } from './fsWitness';

/** One entry of `entries` (Node's `Dirent`): a type with every `is…()` false is unknown. */
export interface FakeEntry {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** How an `unsupported` entry behaves when a call crosses it. */
export interface UnsupportedOptions {
  /** What its `readlink` throws (libuv: `EINVAL`; any `readlink` failure makes `lstat` follow). */
  code?: string;
  /** Whether crossing it reaches the network (default: the target is a share). */
  contact?: boolean;
  /** What a call through it gets instead of the target's answer (Node's UNC junction: `ENOENT`). */
  answer?: string;
}

interface Unsupported {
  original: string;
  target: string;
  code: string;
  contact: boolean;
  answer?: string;
}

const ROOT = /^[A-Za-z]:\\$/;
/** A drive as `hostDrive` takes it. */
const DRIVE = /^[A-Za-z]:$/;
/** One leading separator, not two: the walk's own root-relative rule (`networkLinks.ts`). */
const ROOT_RELATIVE = /^[\\/](?![\\/])/;

export function entryOf(name: string, kind: 'file' | 'dir' | 'link' | 'none'): FakeEntry {
  return {
    name,
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'dir',
    isSymbolicLink: () => kind === 'link',
  };
}

export class FakeWinFs implements PathOracleFs {
  /** `<call> <path>` for every call. */
  readonly calls: string[] = [];
  /** `<call> <path>` for every call that followed a link to a network path. */
  readonly throughNetwork: string[] = [];
  /** FOLLOW, CONTACT, violations and errors without a code (WIN-010). */
  readonly witness: Witness = newWitness();
  private readonly files = new Map<string, string>();
  private readonly dirs = new Map<string, string>();
  /** Alias → target, seen by both realpaths (a symlink or a junction). */
  private readonly links = new Map<string, string>();
  /** Alias key → its path as written, for the listing. */
  private readonly linkNames = new Map<string, string>();
  /** Short name → long name, seen by the native realpath only. */
  private readonly short = new Map<string, string>();
  /** Paths whose native realpath throws although they exist, with the error code it throws. */
  private readonly nativeFails = new Map<string, string>();
  /** Paths whose native realpath is this (a mapped drive's network path). */
  private readonly nativeIs = new Map<string, string>();
  /** Reparse points that `readlink` cannot read (WIN-010). */
  private readonly unsupportedAt = new Map<string, Unsupported>();
  /** Device entries, with the target their `readlink` gives, if any. */
  private readonly devices = new Map<string, string | undefined>();
  /** Folders whose listing throws this code. */
  private readonly entriesFail = new Map<string, string>();
  /** Links whose `readlink` throws this code. */
  private readonly readlinkFail = new Map<string, string>();

  private readonly fold: (path: string) => string;

  constructor(
    files: readonly string[] = [],
    options: {
      exact?: boolean;
      fold?: 'js' | 'ascii' | 'none';
      /**
       * The host's current drive (`C:`), as Node's `path.win32.resolve` reads it (phase 5c step 1):
       * a root-relative path (`\x`, `/x`) then resolves on it. Unset, it comes back unchanged.
       */
      hostDrive?: string;
    } = {},
  ) {
    const fold = options.exact === true ? 'none' : (options.fold ?? 'js');
    this.fold =
      fold === 'none'
        ? (path) => path
        : fold === 'ascii'
          ? (path) => path.replace(/[A-Z]/g, (c) => c.toLowerCase())
          : (path) => path.toLowerCase();
    const drive = options.hostDrive;
    if (drive !== undefined) {
      if (!DRIVE.test(drive)) throw new Error(`hostDrive is a drive such as C:, not ${drive}`);
      this.resolveRootRelative = (path) =>
        ROOT_RELATIVE.test(path) ? win32.normalize(`${drive}${path}`) : path;
    }
    for (const file of files) this.file(file);
  }

  private key(path: string): string {
    return this.fold(win32.normalize(path));
  }

  /**
   * A root-relative path (`\x`) as a host without a current drive gives it back: unchanged. With
   * `hostDrive`, on that drive (`/n` and `\n` give `C:\n`); any other path comes back unchanged.
   */
  resolveRootRelative = (path: string): string => path;

  /** This fake as production gets it: members outside `allowed` are recorded as violations. */
  guard(allowed: readonly string[] = SEAM.oracle): FakeWinFs {
    return guarded(this, allowed, this.witness);
  }

  private parents(path: string): void {
    for (let dir = win32.dirname(path); dir !== win32.dirname(dir); dir = win32.dirname(dir)) {
      this.dirs.set(this.key(dir), win32.normalize(dir));
    }
  }

  file(path: string): this {
    this.files.set(this.key(path), win32.normalize(path));
    this.parents(path);
    return this;
  }

  /** An empty folder (its folders exist too). */
  dir(path: string): this {
    this.dirs.set(this.key(path), win32.normalize(path));
    this.parents(path);
    return this;
  }

  link(alias: string, target: string): this {
    this.links.set(this.key(alias), win32.normalize(target));
    this.linkNames.set(this.key(alias), win32.normalize(alias));
    return this;
  }

  shortName(short: string, long: string): this {
    this.short.set(this.key(short), win32.normalize(long));
    return this;
  }

  /**
   * A reparse point that `readlink` cannot read (a junction to `\??\Volume{…}\…`, Node's junction
   * to `\??\UNC\…`), leading to `target`. Listed as a link; see the file comment.
   */
  unsupported(path: string, target: string, options: UnsupportedOptions = {}): this {
    this.unsupportedAt.set(this.key(path), {
      original: win32.normalize(path),
      target,
      code: options.code ?? 'EINVAL',
      contact: options.contact ?? shareHost(target) !== undefined,
      ...(options.answer !== undefined ? { answer: options.answer } : {}),
    });
    this.parents(path);
    return this;
  }

  /** Node's junction to `\??\UNC\host\x`: unreadable, and Windows answers `ENOENT` with no contact. */
  nodeUncJunction(path: string, host: string): this {
    return this.unsupported(path, `\\??\\UNC\\${host}\\x`, { contact: false, answer: 'ENOENT' });
  }

  /** A device entry (listed with every type false); its `readlink` gives `target` or `EINVAL`. */
  device(path: string, target?: string): this {
    this.devices.set(this.key(path), target);
    this.files.set(this.key(path), win32.normalize(path));
    this.parents(path);
    return this;
  }

  /** The listing of this folder throws `code`. */
  entriesThrow(path: string, code: string): this {
    this.entriesFail.set(this.key(path), code);
    return this;
  }

  /** The `readlink` of this link throws `code`: libuv's `lstat` then follows it, as `unsupported`. */
  readlinkThrows(path: string, code: string): this {
    this.readlinkFail.set(this.key(path), code);
    return this;
  }

  /**
   * The native realpath of this path throws `code` while every other call still works (round 7:
   * `GetFinalPathNameByHandle` can fail on a file that opens and reads, and libuv maps its
   * `ERROR_PATH_NOT_FOUND` to `ENOENT`).
   */
  nativeThrows(path: string, code = 'EPERM'): this {
    this.nativeFails.set(this.key(path), code);
    return this;
  }

  nativeGives(path: string, real: string): this {
    this.nativeIs.set(this.key(path), real);
    return this;
  }

  /**
   * Calls whose path is a network path (`\\…` or `//…`), and calls that reached one through a
   * link of a local path.
   */
  networkCalls(): string[] {
    return [...this.calls.filter((call) => /^\S+ [\\/]{2}/.test(call)), ...this.throughNetwork];
  }

  /** Records a crossing of an unreadable reparse point (libuv's fallback opens its target). */
  private crossed(entry: Unsupported): void {
    this.witness.follow.push(`FOLLOW ${entry.original}`);
    const host = shareHost(entry.target);
    if (entry.contact && host !== undefined) this.witness.contact.push(`CONTACT ${host}`);
  }

  /**
   * The path an alias of the path or of one of its folders leads to (`real`), or the errno a call
   * through it gets (`code`); `real` undefined with no code when nothing is there.
   */
  private walkTo(path: string, native: boolean, call: string): { real?: string; code?: string } {
    let current = win32.normalize(path);
    const unsupported = [...this.unsupportedAt].map(
      ([alias, entry]) => [alias, entry.target, entry] as const,
    );
    // A link whose readlink fails is followed by libuv's lstat fallback as well.
    const failing = [...this.readlinkFail.keys()]
      .filter((alias) => this.links.has(alias))
      .map(
        (alias) =>
          [
            alias,
            this.links.get(alias)!,
            {
              original: this.linkNames.get(alias)!,
              target: this.links.get(alias)!,
              code: this.readlinkFail.get(alias)!,
              contact: shareHost(this.links.get(alias)!) !== undefined,
            },
          ] as const,
      );
    const aliases: (readonly [string, string, Unsupported | undefined])[] = [
      ...failing,
      ...unsupported,
      ...[...this.links].map(([alias, target]) => [alias, target, undefined] as const),
      ...(native ? [...this.short].map(([alias, long]) => [alias, long, undefined] as const) : []),
    ];
    let viaShare = false;
    for (let hops = 0; hops < 8; hops++) {
      const k = this.key(current);
      const hit = aliases.find(([alias]) => k === alias || k.startsWith(alias + '\\'));
      if (hit === undefined) break;
      const [alias, target, entry] = hit;
      if (entry !== undefined) {
        this.crossed(entry);
        if (entry.answer !== undefined) return { code: entry.answer };
        if (shareHost(target) !== undefined) viaShare = true;
      }
      current = target + current.slice(alias.length);
      // A share, or an NT path that Windows follows to one (`\??\GLOBALROOT\Device\Mup\…`,
      // `\??\Global\UNC\…`, round 5).
      if (entry === undefined && /^([\\/]{2}|\\\?\?\\(?![A-Za-z]:)|\\device\\)/i.test(target)) {
        this.throughNetwork.push(`${call} ${path}`);
      }
    }
    const k = this.key(current);
    if (this.files.has(k)) return { real: this.files.get(k) };
    if (this.dirs.has(k)) return { real: this.dirs.get(k) };
    if (ROOT.test(current)) return { real: current };
    // A share behind an unreadable reparse point with nothing there: the connection fails.
    return viaShare ? { code: 'ECONNRESET' } : {};
  }

  private resolve(path: string, native: boolean, call: string): string | undefined {
    const found = this.walkTo(path, native, call);
    if (found.code !== undefined) throw errnoError(found.code, call, path);
    return found.real;
  }

  exists(path: string): boolean {
    this.calls.push(`exists ${path}`);
    try {
      return (
        this.resolve(path, true, 'exists') !== undefined || this.nativeFails.has(this.key(path))
      );
    } catch {
      return false;
    }
  }

  realpath(path: string): string {
    this.calls.push(`realpath ${path}`);
    const real = this.resolve(path, false, 'realpath');
    if (real !== undefined) return real;
    // Node's JS realpath keeps an 8.3 short name that only the native one expands (M9).
    if (this.resolve(path, true, 'realpath') !== undefined) return win32.normalize(path);
    throw errnoError('ENOENT', 'realpath', path);
  }

  realpathNative(path: string): string {
    this.calls.push(`realpathNative ${path}`);
    const code = this.nativeFails.get(this.key(path));
    if (code !== undefined) throw errnoError(code, 'realpath', path);
    const given = this.nativeIs.get(this.key(path));
    if (given !== undefined) return given;
    const real = this.resolve(path, true, 'realpathNative');
    if (real === undefined) throw errnoError('ENOENT', 'realpath', path);
    return real;
  }

  stat(path: string): { isDirectory(): boolean } {
    this.calls.push(`stat ${path}`);
    const real = this.resolve(path, true, 'stat');
    if (real === undefined) throw errnoError('ENOENT', 'stat', path);
    const directory = this.isDir(this.key(real));
    return { isDirectory: () => directory };
  }

  readdir(path: string): string[] {
    this.calls.push(`readdir ${path}`);
    const real = this.resolve(path, true, 'readdir');
    if (real === undefined || !this.dirs.has(this.key(real))) {
      throw errnoError('ENOTDIR', 'scandir', path);
    }
    const prefix = this.key(real) + '\\';
    // Lower-case names: the checker compares in its case-folded form.
    const names = new Set<string>();
    for (const k of [...this.files.keys(), ...this.dirs.keys(), ...this.links.keys()]) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      if (rest !== '' && !rest.includes('\\')) names.add(rest);
    }
    return [...names];
  }

  /** The typed listing (WIN-010): original-case names, short names not listed, never opened. */
  entries(path: string): FakeEntry[] {
    this.calls.push(`entries ${path}`);
    const code = this.entriesFail.get(this.key(path));
    if (code !== undefined) throw errnoError(code, 'scandir', path);
    const real = this.resolve(path, true, 'entries');
    if (real === undefined) throw errnoError('ENOENT', 'scandir', path);
    const folder = this.key(real);
    if (!this.isDir(folder)) {
      throw errnoError('ENOTDIR', 'scandir', path);
    }
    const listed = new Map<string, FakeEntry>();
    const add = (k: string, original: string, kind: 'file' | 'dir' | 'link' | 'none'): void => {
      if (win32.dirname(k) !== folder || k === folder || listed.has(k)) return;
      listed.set(k, entryOf(win32.basename(original), kind));
    };
    for (const k of this.devices.keys()) add(k, this.files.get(k)!, 'none');
    for (const [k, entry] of this.unsupportedAt) add(k, entry.original, 'link');
    for (const [k, original] of this.linkNames) add(k, original, 'link');
    for (const [k, original] of this.dirs) add(k, original, 'dir');
    for (const [k, original] of this.files) add(k, original, 'file');
    return [...listed.values()];
  }

  /**
   * A link is reported as one (its folders are resolved first, as Windows does); anything else
   * that exists is an entry. A walk asks only for paths whose folders are no links. An unreadable
   * reparse point is followed (libuv's fallback) and reported as what it leads to.
   */
  lstat(path: string): { isSymbolicLink(): boolean } {
    this.calls.push(`lstat ${path}`);
    const parent = win32.dirname(path);
    const folder = parent === path ? path : (this.resolve(parent, true, 'lstat') ?? parent);
    const own = win32.join(folder, win32.basename(path));
    const k = this.key(own);
    if (this.links.has(k) && !this.readlinkFail.has(k)) return { isSymbolicLink: () => true };
    if (this.resolve(own, true, 'lstat') === undefined) throw errnoError('ENOENT', 'lstat', path);
    return { isSymbolicLink: () => false };
  }

  readlink(path: string): string {
    this.calls.push(`readlink ${path}`);
    const normal = win32.normalize(path);
    const parent = win32.dirname(normal);
    let own = normal;
    if (parent !== normal) {
      const folder = this.resolve(parent, true, 'readlink');
      if (folder === undefined) throw errnoError('ENOENT', 'readlink', path);
      if (!this.isDir(this.key(folder))) {
        throw errnoError('ENOENT', 'readlink', path);
      }
      own = win32.join(folder, win32.basename(normal));
    }
    // A stream (`name::$DATA`, `name::$INDEX_ALLOCATION`) opens its entry as a plain file.
    const base = win32.basename(own);
    // An empty name before the stream (`C:\users\:id`) names nothing (ERROR_INVALID_NAME).
    if (base.startsWith(':')) throw errnoError('ENOENT', 'readlink', path);
    if (base.includes(':')) {
      const named = win32.join(win32.dirname(own), base.slice(0, base.indexOf(':')));
      if (this.answerOf(this.key(named)) !== 'absent') {
        throw errnoError('EINVAL', 'readlink', path);
      }
      throw errnoError('ENOENT', 'readlink', path);
    }
    let answer = this.answerOf(this.key(own));
    // An 8.3 name or another case reaches the long name's entry.
    const long = this.short.get(this.key(own));
    if (answer === 'absent' && long !== undefined) answer = this.answerOf(this.key(long));
    if (typeof answer === 'object') {
      if ('target' in answer) return answer.target;
      throw errnoError(answer.code, 'readlink', path);
    }
    throw errnoError(answer === 'absent' ? 'ENOENT' : 'EINVAL', 'readlink', path);
  }

  /** A folder: one that holds an entry, or a drive root; never a file. */
  private isDir(k: string): boolean {
    return !this.files.has(k) && (this.dirs.has(k) || ROOT.test(k));
  }

  /** What `readlink` of an entry gives: its target, an error, a plain entry, or nothing there. */
  private answerOf(k: string): { target: string } | { code: string } | 'plain' | 'absent' {
    const unsupported = this.unsupportedAt.get(k);
    if (unsupported !== undefined) return { code: unsupported.code };
    const failure = this.readlinkFail.get(k);
    if (failure !== undefined && this.links.has(k)) return { code: failure };
    const target = this.links.get(k);
    if (target !== undefined) return { target };
    if (this.devices.has(k)) {
      const device = this.devices.get(k);
      return device === undefined ? { code: 'EINVAL' } : { target: device };
    }
    if (this.files.has(k) || this.dirs.has(k)) return 'plain';
    return 'absent';
  }
}
