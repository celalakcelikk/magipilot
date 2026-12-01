// A local Windows path that reaches a network path through a symbolic link or a junction (review
// of step 3, docs/plans/phase-5-windows.md O4, AGENTS rule 5): the walk reads each component from
// its folder's typed listing and reads a link with `readlink`; it never calls `lstat` (WIN-010) and
// follows no link to a share. The walk uses `path.win32` itself, so the fake cases
// run on every OS; the real-disk cases need Windows and the right to create links, and make a link
// to `\\localhost\C$` that no call may follow.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { win32 } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  isExcluded,
  platformExcludeOptions,
  type ExcludeOptions,
} from '../../src/core/context/exclude';
import { buildExcludedContent } from '../../src/features/chat/contentGuard';
import { ImportContext, type ImportFs } from '../../src/core/context/importContext';
import {
  indexDiscovery,
  isLocal,
  isLocalSync,
  SCAN_MAX_DIRS,
  SCAN_MAX_ENTRIES,
  SCAN_MAX_LINK_CHAIN,
  SCAN_MAX_LINK_EDGES,
  SCAN_MAX_LINK_NODES,
  scanFolderLinks,
  walkLinks,
  walkLinksSync,
  withoutNetworkLinks,
  type FolderScan,
  type LinkFs,
  type ScanConfig,
  type ScanMode,
} from '../../src/core/context/networkLinks';
import { NODE_FOLDER_FS, NODE_ORACLE_FS } from '../../src/core/context/nodeLinkFs';
import * as oracleModule from '../../src/core/context/pathOracle';
import {
  createPathOracle,
  folderOnShare,
  resolveAttachmentNames,
  UNKNOWN_REAL_PATH,
} from '../../src/core/context/pathOracle';
import { symlinksAllowed } from '../support/symlinks.mjs';
import { entryOf, type FakeEntry } from './helpers/fakeWinFs';
import {
  errnoError,
  guarded,
  newWitness,
  report,
  SEAM,
  shareHost,
  type Witness,
} from './helpers/fsWitness';
import { ScanTree, scanViolations } from './helpers/scanTree';
import {
  a45Cases,
  a45Counts,
  a45Title,
  addressPool,
  p1Verdict,
  RESERVED,
  walkClassProblem,
  type A45Case,
  type A45ChildResult,
  type A45ChildSpec,
} from '../vm/a45Cases';
import {
  bundleChild,
  callCounts,
  cleanUp,
  disallowed,
  expected,
  fixtureRoot,
  flushUncLinks,
  link,
  logCase,
  makeLoneFolders,
  namesFixture,
  otherCase,
  placeCase,
  runChild,
  shortName,
  shortNamesOn,
  smbConnections,
  smbIdle,
  volumeOf,
  type A45RunState,
  type PlacedCase,
} from '../vm/a45Run';

const W = platformExcludeOptions('win32');
const MAC = platformExcludeOptions('darwin');

/**
 * Links (folded path → target), entries that exist, and errors by path; every call logged. Paths
 * are folded with JS `toLowerCase`, or compared exactly with `{ exact: true }` (round 6: NTFS keeps
 * `Kc` with U+212A apart from `kc`, and a case-sensitive folder keeps `LC` apart from `lc`), or
 * with `{ fold: 'ascii' }` (A-Z only, as NTFS's upcase table: `KC` is `kc`, not U+212A `c`).
 *
 * WIN-010 (A7 round 9): `entries` is the typed listing of a folder (original-case names; an entry
 * is a folder when anything lies below it; short names are not listed). `unsupported(path,
 * target)` is a reparse point that `readlink` cannot read: listed as a link, its `readlink` throws
 * `EINVAL` (or the code given), and any call that crosses it (`entries`, `realpathNative`, a
 * `readlink` below it, and the recorded `lstat`, which libuv's fallback makes follow) records
 * `FOLLOW <path>` and, for a network target, `CONTACT <host>` in `witness`, then answers as the
 * target would. `device(path)` is listed with every type false. `lstat` is kept, recorded, outside
 * the seam's interface after WIN-010; `sync()` and `async()` hand production a proxy that records
 * it as a violation.
 */
class Links implements LinkFs {
  readonly calls: string[] = [];
  readonly links = new Map<string, string>();
  readonly known = new Set<string>();
  readonly errors = new Map<string, string>();
  readonly unreadable = new Set<string>();
  readonly witness: Witness = newWitness();
  /** Folded path → the path as written, for the listing. */
  private readonly names = new Map<string, string>();
  private readonly unsupportedAt = new Map<
    string,
    { original: string; target: string; code: string; contact: boolean; answer?: string }
  >();
  private readonly devices = new Map<string, string | undefined>();
  private readonly shortNames = new Map<string, string>();
  /** Folded folder → the code its listing throws. */
  readonly entryErrors = new Map<string, string>();
  /** Folded link → the code its readlink throws (libuv's lstat then follows it). */
  private readonly readlinkErrors = new Map<string, string>();
  /** Root-relative paths as a host without a drive gives them back: unchanged (WIN-007). */
  resolveRootRelative = (path: string): string => path;
  private readonly fold: (path: string) => string;

  constructor(entries: readonly string[] = [], options: { exact?: boolean; fold?: 'ascii' } = {}) {
    this.fold =
      options.exact === true
        ? (path) => path
        : options.fold === 'ascii'
          ? (path) => path.replace(/[A-Z]/g, (c) => c.toLowerCase())
          : (path) => path.toLowerCase();
    for (const entry of entries) this.add(entry);
  }

  /** An entry and each folder above it. */
  add(entry: string): this {
    for (let at = entry; at !== win32.dirname(at); at = win32.dirname(at)) {
      this.known.add(this.fold(at));
      if (!this.names.has(this.fold(at))) this.names.set(this.fold(at), at);
    }
    return this;
  }

  link(path: string, target: string): this {
    this.links.set(this.fold(path), target);
    this.names.set(this.fold(path), path);
    this.add(win32.dirname(path));
    return this;
  }

  /** A reparse point that `readlink` cannot read, leading to `target` (see the class comment). */
  unsupported(
    path: string,
    target: string,
    options: { code?: string; contact?: boolean; answer?: string } = {},
  ): this {
    this.unsupportedAt.set(this.fold(path), {
      original: path,
      target,
      code: options.code ?? 'EINVAL',
      contact: options.contact ?? shareHost(target) !== undefined,
      ...(options.answer !== undefined ? { answer: options.answer } : {}),
    });
    this.names.set(this.fold(path), path);
    this.add(win32.dirname(path));
    return this;
  }

  /** Node's junction to `\??\UNC\host\x`: unreadable; Windows answers ENOENT with no contact. */
  nodeUncJunction(path: string, host: string): this {
    return this.unsupported(path, `\\??\\UNC\\${host}\\x`, { contact: false, answer: 'ENOENT' });
  }

  /** A device entry, listed with every type false; its readlink gives `target` or EINVAL. */
  device(path: string, target?: string): this {
    this.devices.set(this.fold(path), target);
    this.names.set(this.fold(path), path);
    this.known.add(this.fold(path));
    this.add(win32.dirname(path));
    return this;
  }

  shortName(short: string, long: string): this {
    this.shortNames.set(this.fold(short), long);
    return this;
  }

  /**
   * A reparse point that `readlink` cannot read, listed beside the plain entry `path` under the
   * same name (Node decodes a name that is not valid UTF-16 to U+FFFD, critic F6a). The path opens
   * the reparse point: a call that crosses it follows, as for `unsupported`.
   */
  twin(path: string, target: string): this {
    this.twins.set(this.fold(path), path);
    this.unsupportedAt.set(this.fold(path), {
      original: path,
      target,
      code: 'EINVAL',
      contact: shareHost(target) !== undefined,
    });
    return this;
  }

  /** Folded path → the name of a plain entry that a reparse point of the same name sits beside. */
  private readonly twins = new Map<string, string>();

  /** The readlink of this link throws `code`; libuv's lstat then follows it, as `unsupported`. */
  readlinkThrows(path: string, code: string): this {
    this.readlinkErrors.set(this.fold(path), code);
    return this;
  }

  /** This fake as the sync walk gets it (`LinkFs` after WIN-010). */
  sync(): Links {
    return guarded(this, SEAM.link, this.witness);
  }

  /** This fake as the async walk and the content index get it (`AsyncRealLinkFs`). */
  async(): ReturnType<typeof asAsync> & { entries(path: string): Promise<FakeEntry[]> } {
    return guarded(
      {
        ...asAsync(this),
        entries: (path: string) => Promise.resolve().then(() => this.entries(path)),
      },
      SEAM.folder,
      this.witness,
    );
  }

  /** The unreadable reparse point that `path` is or lies below, if any. */
  private crossing(
    path: string,
  ):
    | { original: string; target: string; code: string; contact: boolean; answer?: string }
    | undefined {
    const k = this.fold(win32.normalize(path));
    for (const [at, entry] of this.unsupportedAt) {
      if (k === at || k.startsWith(`${at}\\`)) return entry;
    }
    for (const [at, code] of this.readlinkErrors) {
      const target = this.links.get(at);
      if (target === undefined || !(k === at || k.startsWith(`${at}\\`))) continue;
      return {
        original: this.names.get(at) ?? at,
        target,
        code,
        contact: shareHost(target) !== undefined,
      };
    }
    return undefined;
  }

  /** Records a call through an unreadable reparse point, and throws what the target answers. */
  private follow(path: string, call: string): void {
    const entry = this.crossing(path);
    if (entry === undefined) return;
    this.witness.follow.push(`FOLLOW ${entry.original}`);
    const host = shareHost(entry.target);
    if (entry.contact && host !== undefined) this.witness.contact.push(`CONTACT ${host}`);
    if (entry.answer !== undefined) throw errnoError(entry.answer, call, path);
    if (host !== undefined) throw errnoError('ECONNRESET', call, path);
  }

  lstat(path: string): { isSymbolicLink(): boolean } {
    this.calls.push(`lstat ${path}`);
    const code = this.errors.get(this.fold(path));
    if (code !== undefined) throw errnoError(code, 'lstat', path);
    this.follow(path, 'lstat');
    if (this.crossing(path) === undefined && this.links.has(this.fold(path))) {
      return { isSymbolicLink: () => true };
    }
    if (!this.known.has(this.fold(path)) && this.crossing(path) === undefined) {
      throw errnoError('ENOENT', 'lstat', path);
    }
    return { isSymbolicLink: () => false };
  }

  readlink(path: string): string {
    this.calls.push(`readlink ${path}`);
    const parent = win32.dirname(path);
    if (parent !== path) this.follow(parent, 'readlink');
    const answer = (k: string): string | undefined => {
      const unsupported = this.unsupportedAt.get(k);
      if (unsupported !== undefined) throw errnoError(unsupported.code, 'readlink', path);
      const failure = this.readlinkErrors.get(k);
      if (failure !== undefined) throw errnoError(failure, 'readlink', path);
      const target = this.links.get(k);
      if (target !== undefined && !this.unreadable.has(k)) return target;
      if (target !== undefined) throw errnoError('EINVAL', 'readlink', path);
      if (this.devices.has(k)) {
        const device = this.devices.get(k);
        if (device !== undefined) return device;
        throw errnoError('EINVAL', 'readlink', path);
      }
      if (this.known.has(k)) throw errnoError('EINVAL', 'readlink', path);
      return undefined;
    };
    // A stream (`name::$DATA`) opens its entry as a plain file.
    const base = win32.basename(path);
    if (base.includes(':')) {
      const named = this.fold(win32.join(parent, base.slice(0, base.indexOf(':'))));
      if (this.known.has(named) || this.links.has(named) || this.unsupportedAt.has(named)) {
        throw errnoError('EINVAL', 'readlink', path);
      }
      throw errnoError('ENOENT', 'readlink', path);
    }
    const own = answer(this.fold(path));
    if (own !== undefined) return own;
    // An 8.3 name reaches the long name's entry (another case does through the folding).
    const long = this.shortNames.get(this.fold(path));
    if (long !== undefined) {
      const viaShort = answer(this.fold(long));
      if (viaShort !== undefined) return viaShort;
    }
    throw errnoError('ENOENT', 'readlink', path);
  }

  /** A folded path with a folder written by its 8.3 name read as the long name, as Windows opens it. */
  private longPath(path: string): string {
    const k = this.fold(win32.normalize(path));
    for (const [short, long] of this.shortNames) {
      if (k === short || k.startsWith(`${short}\\`)) return this.fold(long) + k.slice(short.length);
    }
    return k;
  }

  /** The typed listing of a folder (WIN-010); a folder named by its 8.3 name lists the long one. */
  entries(path: string): FakeEntry[] {
    this.calls.push(`entries ${path}`);
    const failure = this.entryErrors.get(this.fold(path));
    if (failure !== undefined) throw errnoError(failure, 'scandir', path);
    this.follow(path, 'scandir');
    const folder = this.longPath(path);
    const root = /^[a-z]:\\$/i.test(folder);
    const below = (k: string): boolean =>
      [...this.known, ...this.links.keys(), ...this.unsupportedAt.keys()].some((other) =>
        other.startsWith(root ? k : `${k}\\`),
      );
    if (!root && !this.known.has(folder)) throw errnoError('ENOENT', 'scandir', path);
    if (!root && !below(folder)) throw errnoError('ENOTDIR', 'scandir', path);
    const listed = new Map<string, FakeEntry>();
    for (const k of [...this.known, ...this.links.keys(), ...this.unsupportedAt.keys()]) {
      if (k === folder || win32.dirname(k) !== folder || listed.has(k)) continue;
      const name = win32.basename(this.names.get(k) ?? k);
      const kind = this.devices.has(k)
        ? 'none'
        : this.links.has(k) || this.unsupportedAt.has(k)
          ? 'link'
          : below(k)
            ? 'dir'
            : 'file';
      listed.set(k, entryOf(name, kind));
    }
    // A twin's plain entry, listed under the same name as its reparse point.
    for (const [k, original] of this.twins) {
      if (win32.dirname(k) !== folder) continue;
      listed.set(`${k}\u0000plain`, entryOf(win32.basename(original), below(k) ? 'dir' : 'file'));
    }
    return [...listed.values()];
  }

  /** Native real paths by folded path (a mapped drive's network path); others are their own. */
  readonly native = new Map<string, string>();
  /** Folded paths whose native real path throws, with the code it throws (`lstat` still works). */
  readonly nativeFails = new Map<string, string>();

  realpathNative(path: string): string {
    this.calls.push(`realpathNative ${path}`);
    this.follow(path, 'realpath');
    const code = this.nativeFails.get(this.fold(path));
    if (code !== undefined) throw errnoError(code, 'realpath', path);
    return this.native.get(this.fold(path)) ?? path;
  }
}

/**
 * A workspace at C:\ws with links to \\host\share in each form the walk must read. The `nt…` links
 * have the NT targets that libuv's readlink gives back raw (it strips `\??\` only before `X:\` and
 * `UNC\`); Windows follows `ntglobal` and `ntunc` to the share (round 5).
 */
function links(): Links {
  return new Links(['C:\\ws\\src\\a.ts', 'C:\\ws\\secrets\\key', 'C:\\ws\\hop2\\inner\\x'])
    .link('C:\\ws\\share', '\\\\host\\share')
    .link('C:\\ws\\slashes', '//host/share')
    .link('C:\\ws\\unc', '\\\\?\\UNC\\host\\share')
    .link('C:\\ws\\rel', 'share')
    .link('C:\\ws\\hop', '\\\\host\\share')
    .link('C:\\ws\\chain', 'C:\\ws\\hop\\inner')
    .link('C:\\ws\\rootrel', '\\ws\\share')
    .link('C:\\ws\\device', '\\\\?\\C:\\ws\\share')
    .link('C:\\ws\\jn', 'C:\\ws\\secrets')
    .link('C:\\ws\\devlocal', '\\\\?\\C:\\ws\\secrets')
    .link('C:\\ws\\drel', 'C:share')
    .link('C:\\ws\\loop', 'C:\\ws\\loop2')
    .link('C:\\ws\\loop2', 'C:\\ws\\loop')
    .link('C:\\ws\\ntglobal', '\\??\\GLOBALROOT\\Device\\Mup\\host\\share')
    .link('C:\\ws\\ntunc', '\\??\\Global\\UNC\\host\\share')
    .link('C:\\ws\\ntdevice', '\\Device\\Mup\\host\\share')
    .link('C:\\ws\\ntvolume', '\\??\\Volume{00000000-0000-0000-0000-000000000000}\\ws');
}

/** The links of `links()` whose target is an NT path or a root-relative path (round 5). */
const NT_LINKS = ['ntglobal', 'ntunc', 'ntdevice', 'ntvolume', 'rootrel'];

const asAsync = (
  fs: Links,
): {
  entries: (p: string) => Promise<FakeEntry[]>;
  readlink: (p: string) => Promise<string>;
  realpathNative: (p: string) => Promise<string>;
  resolveRootRelative: (p: string) => string;
} => ({
  entries: (path) => Promise.resolve().then(() => fs.entries(path)),
  readlink: (path) => Promise.resolve().then(() => fs.readlink(path)),
  realpathNative: (path) => Promise.resolve().then(() => fs.realpathNative(path)),
  resolveRootRelative: (path) => fs.resolveRootRelative(path),
});

/**
 * `indexDiscovery`'s commit 1b fields, whose meaning stays (round 14): commit 2b adds the causes
 * apart beside them (`searchCut`, `dropped`), which the round 14 cases of coverage.test.ts compare.
 */
const keptCut = (result: { kept: string[]; cut: boolean }): { kept: string[]; cut: boolean } => ({
  kept: result.kept,
  cut: result.cut,
});

describe('network: the walk (walkLinks, isLocal)', () => {
  const REACHES = [
    'C:\\ws\\share',
    'C:\\ws\\share\\x',
    'C:\\ws\\slashes\\x',
    'C:\\ws\\unc\\x',
    'C:\\ws\\rel\\x',
    'C:\\ws\\chain\\x',
    'C:\\ws\\rootrel\\x',
    'C:\\ws\\device\\x',
    'C:\\ws\\drel\\x',
    'C:\\ws\\loop\\x',
    'c:/ws/SHARE/x',
    'C:\\ws\\src\\..\\share\\x',
    '\\\\?\\C:\\ws\\share\\x',
    '\\\\.\\C:\\ws\\share\\x',
    '\\\\host\\share\\x',
  ];
  const LOCAL = [
    'C:\\ws\\src\\a.ts',
    'C:\\ws\\jn\\key',
    'C:\\ws\\devlocal\\key',
    'C:\\ws\\share\\..\\src\\a.ts',
    'C:\\',
  ];
  const ABSENT = ['C:\\ws\\absent\\x', 'C:\\ws\\src\\a.ts\\x'];

  it('is network for a path through a link to a share, sync and async', async () => {
    for (const path of REACHES) {
      expect(walkLinksSync(path, links(), W), path).toBe('network');
      expect(await walkLinks(path, asAsync(links()), W), path).toBe('network');
      expect(isLocalSync(path, links(), W), path).toBe(false);
      expect(await isLocal(path, asAsync(links()), W), path).toBe(false);
    }
  });

  it('is local for a local path and a local junction, absent for an absent component', async () => {
    for (const path of LOCAL) {
      expect(walkLinksSync(path, links(), W), path).toBe('local');
      expect(await walkLinks(path, asAsync(links()), W), path).toBe('local');
      expect(isLocalSync(path, links(), W), path).toBe(true);
    }
    // Only `local` permits a further call (round 9): an absent path does not.
    for (const path of ABSENT) {
      expect(walkLinksSync(path, links(), W), path).toBe('absent');
      expect(await walkLinks(path, asAsync(links()), W), path).toBe('absent');
      expect(isLocalSync(path, links(), W), path).toBe(false);
      expect(await isLocal(path, asAsync(links()), W), path).toBe(false);
    }
  });

  it("reads each folder's listing and the link with readlink, and stops at the share", () => {
    const fs = links();
    expect(walkLinksSync('C:\\ws\\share\\deep\\x', fs, W)).toBe('network');
    expect(fs.calls).toEqual(['entries C:\\', 'entries C:\\ws', 'readlink C:\\ws\\share']);
  });

  it('stops at a link whose target is an NT path or root-relative, without following it', async () => {
    // readlink cannot tell a volume-relative target (`\x`) from an NT path that Windows opens as
    // written (`\??\GLOBALROOT\Device\Mup\host\share`, `\Device\Mup\…`): both fail closed, and no
    // `C:\??` or other guess is read after the link (round 5).
    for (const name of NT_LINKS) {
      const link = `C:\\ws\\${name}`;
      const fs = links();
      expect(walkLinksSync(`${link}\\x`, fs, W), name).toBe('network');
      expect(fs.calls, name).toEqual(['entries C:\\', 'entries C:\\ws', `readlink ${link}`]);
      expect(await walkLinks(`${link}\\x`, asAsync(links()), W), name).toBe('network');
      expect(walkLinksSync(link, links(), W), name).toBe('network');
    }
  });

  it('fails closed on an unreadable link or a listing error other than absent', () => {
    const unreadable = links();
    unreadable.unreadable.add('c:\\ws\\jn');
    expect(walkLinksSync('C:\\ws\\jn\\key', unreadable, W)).toBe('network');
    const denied = links();
    denied.entryErrors.set('c:\\ws\\src', 'EACCES');
    expect(walkLinksSync('C:\\ws\\src\\a.ts', denied, W)).toBe('network');
    const notDir = links();
    notDir.entryErrors.set('c:\\ws\\src', 'ENOTDIR');
    expect(walkLinksSync('C:\\ws\\src\\a.ts', notDir, W)).toBe('absent');
  });

  it('walks nothing off Windows, or for a relative or drive-relative path', () => {
    const fs = links();
    expect(walkLinksSync('C:\\ws\\share\\x', fs, MAC)).toBe('unwalked');
    expect(walkLinksSync('/ws/share/x', fs, MAC)).toBe('unwalked');
    expect(walkLinksSync('share\\x', fs, W)).toBe('unwalked');
    expect(walkLinksSync('C:share\\x', fs, W)).toBe('unwalked');
    expect(fs.calls).toEqual([]);
    // Off win32 an unwalked path may be called on as before; under the win32 options it fails
    // closed (round 9).
    expect(isLocalSync('/ws/share/x', fs, MAC)).toBe(true);
    expect(isLocalSync('share\\x', fs, W)).toBe(false);
    expect(fs.calls).toEqual([]);
  });

  it('resolves a root-relative path only through the resolver it is given (WIN-007)', async () => {
    // The current drive comes in with the file-system calls; the walk reads no platform itself.
    const onC = links();
    onC.resolveRootRelative = (path) => `C:${path}`;
    expect(walkLinksSync('\\ws\\share\\x', onC, W)).toBe('network');
    expect(await walkLinks('\\ws\\share\\x', asAsync(onC), W)).toBe('network');
    expect(walkLinksSync('\\ws\\src\\a.ts', onC, W)).toBe('local');
    expect(onC.calls).toContain('readlink C:\\ws\\share');
    // A current folder on a share: a root-relative path names the share, and nothing is read.
    const onShare = links();
    onShare.resolveRootRelative = (path) => `\\\\host\\share${path}`;
    expect(walkLinksSync('\\ws\\x', onShare, W)).toBe('network');
    expect(onShare.calls).toEqual([]);
    // A resolver that gives no drive back (a host other than Windows): nothing is walked.
    const none = links();
    expect(walkLinksSync('\\ws\\share\\x', none, W)).toBe('unwalked');
    expect(none.calls).toEqual([]);
  });

  it('lists each folder once per memo; a link is never remembered', () => {
    const fs = links();
    const memo = new Set<string>();
    expect(walkLinksSync('C:\\ws\\src\\a.ts', fs, W, memo)).toBe('local');
    expect(walkLinksSync('C:\\ws\\src\\b.ts', fs, W, memo)).toBe('absent');
    expect(fs.calls).toEqual([
      'entries C:\\',
      'entries C:\\ws',
      'entries C:\\ws\\src',
      'readlink C:\\ws\\src\\b.ts',
    ]);
    // A link is never remembered.
    expect(walkLinksSync('C:\\ws\\share\\x', fs, W, memo)).toBe('network');
    expect(walkLinksSync('C:\\ws\\share\\y', fs, W, memo)).toBe('network');
    expect(fs.calls.filter((call) => call === 'readlink C:\\ws\\share')).toHaveLength(2);
    expect(fs.calls.filter((call) => call.startsWith('entries '))).toHaveLength(3);
  });

  it('drops found paths through a link to a share and counts them', async () => {
    // The native real path follows the local junction `jn` as the walk does (C7, D-k).
    const fs = links();
    fs.native.set('c:\\ws\\jn\\key', 'C:\\ws\\secrets\\key');
    const result = await withoutNetworkLinks(
      ['C:\\ws\\src\\a.ts', 'C:\\ws\\share\\.env', 'C:\\ws\\jn\\key', 'C:\\ws\\chain\\.env'],
      asAsync(fs),
      W,
    );
    expect(result).toEqual({ kept: ['C:\\ws\\src\\a.ts', 'C:\\ws\\jn\\key'], dropped: 2 });
    const posix = await withoutNetworkLinks(['/ws/share/.env'], asAsync(links()), MAC);
    expect(posix).toEqual({ kept: ['/ws/share/.env'], dropped: 0 });
  });
});

/** U+212A KELVIN SIGN: JS lower-cases `Kc` to `kc`, while NTFS keeps the two names apart. */
const KELVIN = '\u212A';

describe('network: a link beside an entry with the same JS lower case (round 6)', () => {
  // The memo once held lower-cased paths: after the plain folder `kc` was read, the link `Kc`
  // (U+212A) beside it, or `LC` beside `lc` in a case-sensitive folder, was taken as read too, and
  // the walk went on below the link with no readlink. Each pair: the plain entry, then the link.
  const PAIRS = [
    ['kc', `${KELVIN}c`],
    ['lc', 'LC'],
  ] as const;
  const exact = (): Links =>
    new Links(['C:\\ws\\kc\\a.env', 'C:\\ws\\lc\\a.env'], { exact: true })
      .link(`C:\\ws\\${KELVIN}c`, '\\\\host\\share')
      .link('C:\\ws\\LC', '\\\\host\\share');
  /** Calls on a path below the link. */
  const below = (fs: Links, link: string): string[] =>
    fs.calls.filter((call) => call.includes(`C:\\ws\\${link}\\`));

  it('the link is still read after the entry was walked, sync and async', async () => {
    for (const [plain, link] of PAIRS) {
      const fs = exact();
      const memo = new Set<string>();
      expect(walkLinksSync(`C:\\ws\\${plain}\\a.env`, fs, W, memo), plain).toBe('local');
      expect(walkLinksSync(`C:\\ws\\${link}\\b.env`, fs, W, memo), link).toBe('network');
      expect(fs.calls, link).toContain(`readlink C:\\ws\\${link}`);
      expect(below(fs, link), link).toEqual([]);
      const async = exact();
      const asyncMemo = new Set<string>();
      expect(await walkLinks(`C:\\ws\\${plain}\\a.env`, asAsync(async), W, asyncMemo)).toBe(
        'local',
      );
      expect(await walkLinks(`C:\\ws\\${link}\\b.env`, asAsync(async), W, asyncMemo)).toBe(
        'network',
      );
      expect(async.calls, link).toContain(`readlink C:\\ws\\${link}`);
    }
  });

  it('the link is still read when the memo holds the plain folder with the same lower case', () => {
    for (const [plain, link] of PAIRS) {
      const fs = exact();
      const memo = new Set<string>([`C:\\ws\\${plain}`]);
      expect(walkLinksSync(`C:\\ws\\${link}\\b.env`, fs, W, memo), link).toBe('network');
      expect(fs.calls, link).toEqual([
        'entries C:\\',
        'entries C:\\ws',
        `readlink C:\\ws\\${link}`,
      ]);
    }
  });

  it('the content index drops the found path below the link', async () => {
    for (const [plain, link] of PAIRS) {
      const fs = exact();
      const result = await withoutNetworkLinks(
        [`C:\\ws\\${plain}\\a.env`, `C:\\ws\\${link}\\b.env`],
        asAsync(fs),
        W,
      );
      expect(result, link).toEqual({ kept: [`C:\\ws\\${plain}\\a.env`], dropped: 1 });
      expect(fs.calls, link).toContain(`readlink C:\\ws\\${link}`);
      expect(below(fs, link), link).toEqual([]);
    }
  });
});

describe('network: a link to a mapped drive letter (round 6)', () => {
  // `C:\ws\lib` links to `Z:\shared`, and `Z:` is mapped to `\\host\share`: the target has no
  // lexical sign of a share. Since round 9 (C2) a link to another drive letter reaches a share at
  // its `readlink`, with no call on the target. A found path written on the mapped letter itself
  // has no link to read: before the content index stats or reads it, its native real path is
  // taken, and a network one drops the path (§9).
  const mapped = (): Links => {
    const fs = new Links(['C:\\ws\\src\\a.ts', 'Z:\\shared\\.env']).link(
      'C:\\ws\\lib',
      'Z:\\shared',
    );
    fs.native.set('c:\\ws\\lib\\.env', '\\\\host\\share\\.env');
    fs.native.set('z:\\shared\\.env', '\\\\host\\share\\.env');
    return fs;
  };

  it('the content index drops a found path whose real path is on a share', async () => {
    const fs = mapped();
    const result = await withoutNetworkLinks(
      ['C:\\ws\\lib\\.env', 'C:\\ws\\src\\a.ts'],
      asAsync(fs),
      W,
    );
    expect(result).toEqual({ kept: ['C:\\ws\\src\\a.ts'], dropped: 1 });
    // The link to `Z:` stops the walk at its readlink (round 9, C2): no call on the target, and
    // no real path of the found path below the link.
    expect(fs.calls).toContain('readlink C:\\ws\\lib');
    expect(fs.calls.filter((call) => /^\S+ (Z:|C:\\ws\\lib\\)/i.test(call))).toEqual([]);
    // Written on the mapped letter: dropped by its native real path.
    const onZ = mapped();
    const direct = await withoutNetworkLinks(['Z:\\shared\\.env'], asAsync(onZ), W);
    expect(direct).toEqual({ kept: [], dropped: 1 });
    expect(onZ.calls).toContain('realpathNative Z:\\shared\\.env');
  });

  it('off Windows no real path is taken', async () => {
    const posix = mapped();
    expect(await withoutNetworkLinks(['/ws/lib/.env'], asAsync(posix), MAC)).toEqual({
      kept: ['/ws/lib/.env'],
      dropped: 0,
    });
    expect(posix.calls).toEqual([]);
  });
});

describe('network: a found path whose native real path cannot be read (round 7)', () => {
  // `GetFinalPathNameByHandle` can fail on a file that still opens and reads (an SMB file below a
  // component the user may not traverse, a volume with no drive letter), and libuv maps its
  // `ERROR_PATH_NOT_FOUND` to `ENOENT`. Such a found path may lie on a share behind a link to a
  // mapped drive letter: the content index drops it before its `stat` and `readHead` (they are
  // the vscode-bound class's own calls, so the test shows the path is not kept) and counts the
  // discovery as cut.
  it('the path is dropped and counted, for EPERM and for ENOENT', async () => {
    for (const code of ['EPERM', 'ENOENT']) {
      const fs = new Links(['C:\\ws\\src\\a.ts', 'C:\\ws\\lib\\b.ts']);
      fs.nativeFails.set('c:\\ws\\lib\\b.ts', code);
      const result = await withoutNetworkLinks(
        ['C:\\ws\\lib\\b.ts', 'C:\\ws\\src\\a.ts'],
        asAsync(fs),
        W,
      );
      expect(result, code).toEqual({ kept: ['C:\\ws\\src\\a.ts'], dropped: 1 });
      // The walk lists its folder, and the real path is the only call on the dropped path.
      expect(
        fs.calls.filter((call) => call.endsWith('C:\\ws\\lib\\b.ts')),
        code,
      ).toEqual(['realpathNative C:\\ws\\lib\\b.ts']);
      expect(fs.calls, code).toContain('entries C:\\ws\\lib');
    }
  });

  it('off Windows the path is kept with no call, as before', async () => {
    const fs = new Links();
    expect(await withoutNetworkLinks(['/ws/lib/b.ts'], asAsync(fs), MAC)).toEqual({
      kept: ['/ws/lib/b.ts'],
      dropped: 0,
    });
    expect(fs.calls).toEqual([]);
  });

  // The content index's decision (`indexDiscovery`, called by `excludedIndex.ts`): a dropped path
  // cuts the discovery, so the index is not complete and wildcards, folders and command lines fail
  // closed (WIN-008).
  const discovery = { cut: false, workspaceFolders: 1, searchedFolders: 1 };

  it('the dropped path cuts the discovery: the index is not complete, for EPERM and ENOENT', async () => {
    for (const code of ['EPERM', 'ENOENT']) {
      const fs = new Links(['C:\\ws\\src\\a.ts', 'C:\\ws\\lib\\b.ts']);
      fs.nativeFails.set('c:\\ws\\lib\\b.ts', code);
      const found = ['C:\\ws\\lib\\b.ts', 'C:\\ws\\src\\a.ts'];
      const result = await indexDiscovery(found, discovery, asAsync(fs), W);
      expect(keptCut(result), code).toEqual({ kept: ['C:\\ws\\src\\a.ts'], cut: true });
      const content = buildExcludedContent([], W, { paths: found, complete: !result.cut });
      expect(content.pathsComplete, code).toBe(false);
    }
  });

  it('positive control: nothing dropped, the search not cut and every folder searched', async () => {
    const fs = new Links(['C:\\ws\\src\\a.ts']);
    const result = await indexDiscovery(['C:\\ws\\src\\a.ts'], discovery, asAsync(fs), W);
    expect(keptCut(result)).toEqual({ kept: ['C:\\ws\\src\\a.ts'], cut: false });
    // A cut search, or a folder left out (on a share), cuts it too.
    for (const cut of [
      { ...discovery, cut: true },
      { ...discovery, workspaceFolders: 2 },
    ]) {
      const again = await indexDiscovery([], cut, asAsync(new Links()), W);
      expect(keptCut(again)).toEqual({ kept: [], cut: true });
    }
  });
});

// WIN-010 (plan review round 9, docs/plans/phase-5-windows.md P13 round 9, A7 round 9): libuv's
// Windows `lstat` follows a reparse point that its `readlink` cannot read (a junction to
// `\??\Volume{…}\…`, Node's junction to `\??\UNC\…`, a link whose `readlink` fails), and opens what
// it leads to; on the VM a volume junction to a folder symlink to `\\192.0.2.1\x` tried SMB for
// about 21 s. The walk reads each component from its validated parent's listing and `readlink`
// instead. The fakes model the fallback: any call that crosses an `unsupported` entry records
// FOLLOW (and CONTACT for a share), and `lstat` is outside the seam, so a walk that calls it records
// a violation. Each case asserts no FOLLOW, no CONTACT, no violation, and the calls it allows.

/** The walk's outcome, sync and async, each on a fresh fake from `make`, with what each saw. */
async function walkBoth(
  make: () => Links,
  path: string,
  options = W,
): Promise<{ sync: string; async: string; fs: Links; asyncFs: Links }> {
  const fs = make();
  const sync = walkLinksSync(path, fs.sync(), options);
  const asyncFs = make();
  const async = await walkLinks(path, asyncFs.async(), options);
  return { sync, async, fs, asyncFs };
}

/** Calls on `entry` or below it, other than `readlink <entry>` (which never follows it). */
const onOrBelow = (calls: readonly string[], entry: string): string[] =>
  calls.filter((call) => {
    const path = call.slice(call.indexOf(' ') + 1);
    if (call === `readlink ${entry}`) return false;
    return path === entry || path.startsWith(`${entry}\\`);
  });

/** C:\\ws with a plain tree and a readable link, and the unreadable shapes in C:\\r. */
function unreadableLinks(): Links {
  return new Links([
    'C:\\ws\\src\\a.ts',
    'C:\\ws\\.env',
    'C:\\ws\\secrets\\key',
    'C:\\vol\\victim\\v.txt',
    'C:\\r\\plain\\p.txt',
  ])
    .link('C:\\ws\\alias', 'C:\\ws\\src')
    .unsupported('C:\\r\\vol', '\\\\192.0.2.1\\x')
    .unsupported('C:\\r\\loop', '\\\\localhost\\C$\\Windows')
    .unsupported('C:\\r\\e7', 'C:\\vol\\victim')
    .nodeUncJunction('C:\\r\\e9', '192.0.2.9');
}

/**
 * The unreadable shapes: the volume junction that ends at a share (J2), the same to
 * `\\localhost\C$` (J3), a volume junction to a local folder (E7) and Node's UNC junction (E9).
 */
const UNREADABLE = ['C:\\r\\vol', 'C:\\r\\loop', 'C:\\r\\e7', 'C:\\r\\e9'];

describe('network: a reparse point readlink cannot read (WIN-010)', () => {
  it('as the path or a component of it: network, read by the listing and readlink only, sync and async', async () => {
    for (const entry of UNREADABLE) {
      for (const path of [entry, `${entry}\\x`, `${entry}\\x\\y.txt`]) {
        const { sync, async, fs, asyncFs } = await walkBoth(unreadableLinks, path);
        expect(report(fs.witness), path).toBe('clean');
        expect(report(asyncFs.witness), path).toBe('clean');
        expect([sync, async], path).toEqual(['network', 'network']);
        expect(fs.calls, path).toEqual(['entries C:\\', 'entries C:\\r', `readlink ${entry}`]);
        expect(onOrBelow(asyncFs.calls, entry), path).toEqual([]);
      }
    }
  });

  it('a listed link whose readlink throws ENOENT, EACCES, EPERM or UNKNOWN: network, no follow', async () => {
    for (const code of ['ENOENT', 'EACCES', 'EPERM', 'UNKNOWN']) {
      const make = (): Links =>
        unreadableLinks().link('C:\\r\\l', 'C:\\ws\\src').readlinkThrows('C:\\r\\l', code);
      const { sync, async, fs, asyncFs } = await walkBoth(make, 'C:\\r\\l\\a.ts');
      expect(report(fs.witness), code).toBe('clean');
      expect(report(asyncFs.witness), code).toBe('clean');
      expect([sync, async], code).toEqual(['network', 'network']);
      expect(onOrBelow(fs.calls, 'C:\\r\\l'), code).toEqual([]);
      expect(fs.calls, code).toContain('readlink C:\\r\\l');
    }
  });

  it('a device entry: network when its readlink fails, its target when it gives one', async () => {
    const failing = await walkBoth(() => unreadableLinks().device('C:\\r\\dev'), 'C:\\r\\dev\\x');
    expect(report(failing.fs.witness)).toBe('clean');
    expect([failing.sync, failing.async]).toEqual(['network', 'network']);
    expect(failing.fs.calls).toEqual(['entries C:\\', 'entries C:\\r', 'readlink C:\\r\\dev']);
    const reading = await walkBoth(
      () => unreadableLinks().device('C:\\r\\dev', 'C:\\ws\\src'),
      'C:\\r\\dev\\a.ts',
    );
    expect(report(reading.fs.witness)).toBe('clean');
    expect([reading.sync, reading.async]).toEqual(['local', 'local']);
    expect(onOrBelow(reading.fs.calls, 'C:\\r\\dev')).toEqual([]);
  });

  it('a link to another drive letter: network, with no call on the target', async () => {
    const make = (): Links => unreadableLinks().add('D:\\data\\x.txt').link('C:\\r\\d', 'D:\\data');
    const { sync, async, fs, asyncFs } = await walkBoth(make, 'C:\\r\\d\\x.txt');
    expect(report(fs.witness)).toBe('clean');
    expect([sync, async]).toEqual(['network', 'network']);
    expect(fs.calls).toEqual(['entries C:\\', 'entries C:\\r', 'readlink C:\\r\\d']);
    expect(asyncFs.calls.filter((call) => /^\S+ D:/i.test(call))).toEqual([]);
  });

  it('a listing that throws EACCES: network; ENOENT or ENOTDIR: absent', async () => {
    for (const [code, outcome] of [
      ['EACCES', 'network'],
      ['ENOENT', 'absent'],
      ['ENOTDIR', 'absent'],
    ] as const) {
      const make = (): Links => {
        const fs = unreadableLinks();
        fs.entryErrors.set('c:\\ws\\src', code);
        return fs;
      };
      const { sync, async, fs } = await walkBoth(make, 'C:\\ws\\src\\a.ts');
      expect(report(fs.witness), code).toBe('clean');
      expect([sync, async], code).toEqual([outcome, outcome]);
      expect(fs.calls, code).toEqual(['entries C:\\', 'entries C:\\ws', 'entries C:\\ws\\src']);
    }
  });

  it('the listing cache: each folder listed once per memo, and the probe lists its folder again', () => {
    const fs = unreadableLinks();
    const memo = new Set<string>();
    expect(walkLinksSync('C:\\ws\\src\\a.ts', fs.sync(), W, memo)).toBe('local');
    expect(walkLinksSync('C:\\ws\\src\\b.ts', fs.sync(), W, memo)).toBe('absent');
    expect(walkLinksSync('C:\\ws\\src\\c.ts', fs.sync(), W, memo)).toBe('absent');
    expect(report(fs.witness)).toBe('clean');
    expect(fs.calls).toEqual([
      'entries C:\\',
      'entries C:\\ws',
      'entries C:\\ws\\src',
      'readlink C:\\ws\\src\\b.ts',
      'readlink C:\\ws\\src\\c.ts',
    ]);
    // Another case: the probe gives EINVAL, and the folder is listed again, without the cache,
    // before its readable link is read; then the name counts as the entry.
    const variant = unreadableLinks();
    expect(walkLinksSync('C:\\ws\\SRC\\a.ts', variant.sync(), W, new Set())).toBe('local');
    expect(report(variant.witness)).toBe('clean');
    expect(variant.calls).toEqual([
      'entries C:\\',
      'entries C:\\ws',
      'readlink C:\\ws\\SRC',
      'entries C:\\ws',
      'readlink C:\\ws\\alias',
      'entries C:\\ws\\SRC',
    ]);
  });

  it('as the folder of a found path: dropped and the discovery cut, with no follow and no real path', async () => {
    for (const entry of UNREADABLE) {
      const fs = unreadableLinks();
      const found = [`${entry}\\notes.txt`, 'C:\\ws\\src\\a.ts'];
      const result = await indexDiscovery(
        found,
        { cut: false, workspaceFolders: 1, searchedFolders: 1 },
        fs.async(),
        W,
      );
      expect(report(fs.witness), entry).toBe('clean');
      expect(keptCut(result), entry).toEqual({ kept: ['C:\\ws\\src\\a.ts'], cut: true });
      expect(onOrBelow(fs.calls, entry), entry).toEqual([]);
    }
  });

  it('darwin and linux options: no listing, no readlink and no real path, as at 7d1c98e', async () => {
    for (const options of [MAC, LINUX]) {
      const fs = unreadableLinks();
      expect(walkLinksSync('/r/vol/x', fs.sync(), options)).toBe('unwalked');
      expect(await walkLinks('/r/vol/x', fs.async(), options)).toBe('unwalked');
      expect(await withoutNetworkLinks(['/r/vol/x'], fs.async(), options)).toEqual({
        kept: ['/r/vol/x'],
        dropped: 0,
      });
      expect(fs.calls).toEqual([]);
      expect(report(fs.witness)).toBe('clean');
    }
  });
});

describe('network: absent stops the caller (WIN-010)', () => {
  // Only `local` permits a further call on the path (P13 round 9): a found path with a missing
  // component is dropped and cuts the discovery with no native real path.
  it('the content index drops an absent found path with no real path, and the discovery is cut', async () => {
    for (const path of ['C:\\ws\\gone\\x.ts', 'C:\\ws\\src\\gone.ts']) {
      const fs = unreadableLinks();
      const result = await indexDiscovery(
        [path, 'C:\\ws\\src\\a.ts'],
        { cut: false, workspaceFolders: 1, searchedFolders: 1 },
        fs.async(),
        W,
      );
      expect(report(fs.witness), path).toBe('clean');
      expect(
        fs.calls.filter((call) => call === `realpathNative ${path}`),
        path,
      ).toEqual([]);
      expect(keptCut(result), path).toEqual({ kept: ['C:\\ws\\src\\a.ts'], cut: true });
    }
  });

  it('an absent path below a file: no listing of the file', async () => {
    const { sync, async, fs } = await walkBoth(unreadableLinks, 'C:\\ws\\.env\\x');
    expect(report(fs.witness)).toBe('clean');
    expect([sync, async]).toEqual(['absent', 'absent']);
    expect(fs.calls).toEqual(['entries C:\\', 'entries C:\\ws']);
  });

  it('a missing name: absent, with the listing of its folder and one readlink', async () => {
    const { sync, async, fs } = await walkBoth(unreadableLinks, 'C:\\ws\\nope.ts');
    expect(report(fs.witness)).toBe('clean');
    expect([sync, async]).toEqual(['absent', 'absent']);
    expect(fs.calls).toEqual(['entries C:\\', 'entries C:\\ws', 'readlink C:\\ws\\nope.ts']);
  });

  it('under the win32 options the content index drops a found path the walk does not read, with no real path', async () => {
    // A drive-relative path (`C:ws\\a.ts`) names no drive path, so the walk does not read it.
    const fs = unreadableLinks();
    const result = await indexDiscovery(
      ['C:ws\\a.ts', 'C:\\ws\\src\\a.ts'],
      { cut: false, workspaceFolders: 1, searchedFolders: 1 },
      fs.async(),
      W,
    );
    expect(report(fs.witness)).toBe('clean');
    expect(keptCut(result)).toEqual({ kept: ['C:\\ws\\src\\a.ts'], cut: true });
    expect(fs.calls.filter((call) => call.includes('C:ws'))).toEqual([]);
  });
});

/** A folder `C:\\n` with readable links only, its 8.3 names, and the Kelvin pair beside it. */
function names(): Links {
  return new Links(['C:\\n\\.env', 'C:\\n\\secrets\\key', 'C:\\n\\src\\a.ts'])
    .link('C:\\n\\alias', 'C:\\n\\src')
    .shortName('C:\\n\\ENV~1', 'C:\\n\\.env')
    .shortName('C:\\n\\SECRET~1', 'C:\\n\\secrets');
}

describe('network: names that are not plain (WIN-010)', () => {
  it('an 8.3 name or another case in a folder whose links are readable is the entry', async () => {
    for (const path of ['C:\\n\\ENV~1', 'C:\\n\\SECRET~1\\key', 'C:\\N\\SRC\\a.ts']) {
      const { sync, async, fs } = await walkBoth(names, path);
      expect(report(fs.witness), path).toBe('clean');
      expect([sync, async], path).toEqual(['local', 'local']);
      expect(
        fs.calls.some((call) => call.toLowerCase() === 'readlink c:\\n\\alias'),
        path,
      ).toBe(true);
    }
    const { fs } = await walkBoth(names, 'C:\\n\\ENV~1');
    expect(fs.calls).toEqual([
      'entries C:\\',
      'entries C:\\n',
      'readlink C:\\n\\ENV~1',
      'entries C:\\n',
      'readlink C:\\n\\alias',
    ]);
  });

  it('beside an unreadable reparse point, or a link whose readlink fails, an 8.3 name or another case reaches a share', async () => {
    const besides: [string, () => Links][] = [
      ['unsupported', () => names().unsupported('C:\\n\\vol', '\\\\192.0.2.1\\x')],
      ['node junction', () => names().nodeUncJunction('C:\\n\\e9', '192.0.2.9')],
      [
        'failing link',
        () => names().link('C:\\n\\l', 'C:\\n\\src').readlinkThrows('C:\\n\\l', 'EACCES'),
      ],
    ];
    for (const [label, make] of besides) {
      for (const path of ['C:\\n\\ENV~1', 'C:\\n\\SECRET~1\\key', 'C:\\n\\SRC\\a.ts']) {
        const { sync, async, fs } = await walkBoth(make, path);
        expect(report(fs.witness), `${label} ${path}`).toBe('clean');
        expect([sync, async], `${label} ${path}`).toEqual(['network', 'network']);
      }
    }
  });

  it('beside 65 readable links an alias reaches a share with no sibling readlink; beside 64 it is the entry', async () => {
    const many = (count: number) => (): Links => {
      const fs = new Links(['C:\\m\\.env', 'C:\\m\\src\\a.ts']).shortName(
        'C:\\m\\ENV~1',
        'C:\\m\\.env',
      );
      for (let i = 0; i < count; i++) fs.link(`C:\\m\\l${i}`, 'C:\\m\\src');
      return fs;
    };
    const over = await walkBoth(many(65), 'C:\\m\\ENV~1');
    expect(report(over.fs.witness)).toBe('clean');
    expect([over.sync, over.async]).toEqual(['network', 'network']);
    expect(over.fs.calls.filter((call) => /^readlink C:\\m\\l\d+$/.test(call))).toEqual([]);
    const at = await walkBoth(many(64), 'C:\\m\\ENV~1');
    expect(report(at.fs.witness)).toBe('clean');
    expect([at.sync, at.async]).toEqual(['local', 'local']);
    expect(at.fs.calls.filter((call) => /^readlink C:\\m\\l\d+$/.test(call))).toHaveLength(64);
  });

  it('beside a readable link whose name holds U+FFFD or contains .asar, an 8.3 name or another case reaches a share', async () => {
    for (const sibling of ['C:\\n\\a\uFFFDb', 'C:\\n\\x.asar', 'C:\\n\\Y.ASAR']) {
      for (const path of ['C:\\n\\ENV~1', 'C:\\n\\SRC\\a.ts']) {
        const make = (): Links => names().link(sibling, 'C:\\n\\src');
        const { sync, async, fs } = await walkBoth(make, path);
        expect(report(fs.witness), `${sibling} ${path}`).toBe('clean');
        expect([sync, async], `${sibling} ${path}`).toEqual(['network', 'network']);
      }
      // The exact name is listed as a plain entry: still the entry.
      const exact = await walkBoth(() => names().link(sibling, 'C:\\n\\src'), 'C:\\n\\src\\a.ts');
      expect([exact.sync, exact.async], sibling).toEqual(['local', 'local']);
    }
  });

  it('the Kelvin pair: the plain name is the entry, another case of it beside the reparse point reaches a share', async () => {
    const kelvin = (): Links =>
      new Links(['C:\\k\\kc\\a.env'], { fold: 'ascii' }).unsupported(
        `C:\\k\\${KELVIN}c`,
        '\\\\192.0.2.1\\x',
      );
    const plain = await walkBoth(kelvin, 'C:\\k\\kc\\a.env');
    expect(report(plain.fs.witness)).toBe('clean');
    expect([plain.sync, plain.async]).toEqual(['local', 'local']);
    const upper = await walkBoth(kelvin, 'C:\\k\\KC\\a.env');
    expect(report(upper.fs.witness)).toBe('clean');
    expect([upper.sync, upper.async]).toEqual(['network', 'network']);
    expect(onOrBelow(upper.fs.calls, 'C:\\k\\KC')).toEqual([]);
  });

  it('a stream: the entry in a folder with no link, a share beside a readable link', async () => {
    const plainFolder = await walkBoth(names, 'C:\\n\\src\\a.ts::$DATA');
    expect(report(plainFolder.fs.witness)).toBe('clean');
    expect([plainFolder.sync, plainFolder.async]).toEqual(['local', 'local']);
    const besideLink = await walkBoth(names, 'C:\\n\\.env::$DATA');
    expect(report(besideLink.fs.witness)).toBe('clean');
    expect([besideLink.sync, besideLink.async]).toEqual(['network', 'network']);
    expect(besideLink.fs.calls.filter((call) => call.startsWith('readlink '))).toEqual([
      'readlink C:\\n\\.env::$DATA',
    ]);
  });

  it('a trailing dot or space never matches the listing exactly', async () => {
    const dotted = (): Links =>
      new Links(['C:\\t\\x.\\a.ts', 'C:\\t\\y\\a.ts']).unsupported('C:\\t\\x', '\\\\192.0.2.1\\x');
    const dot = await walkBoth(dotted, 'C:\\t\\x.\\a.ts');
    expect(report(dot.fs.witness)).toBe('clean');
    expect([dot.sync, dot.async]).toEqual(['network', 'network']);
    // The plain name beside an unreadable `y.` is listed exactly: the entry.
    const reverse = (): Links =>
      new Links(['C:\\t\\y\\a.ts']).unsupported('C:\\t\\y.', '\\\\192.0.2.1\\x');
    const plain = await walkBoth(reverse, 'C:\\t\\y\\a.ts');
    expect(report(plain.fs.witness)).toBe('clean');
    expect([plain.sync, plain.async]).toEqual(['local', 'local']);
    // The same two shapes with a trailing space.
    const spaced = (): Links =>
      new Links(['C:\\t\\x \\a.ts', 'C:\\t\\y\\a.ts']).unsupported('C:\\t\\x', '\\\\192.0.2.1\\x');
    const space = await walkBoth(spaced, 'C:\\t\\x \\a.ts');
    expect(report(space.fs.witness)).toBe('clean');
    expect([space.sync, space.async]).toEqual(['network', 'network']);
    expect(space.fs.calls.filter((call) => call.startsWith('readlink '))).toEqual([
      'readlink C:\\t\\x ',
      'readlink C:\\t\\x',
    ]);
    const reverseSpace = (): Links =>
      new Links(['C:\\t\\y\\a.ts']).unsupported('C:\\t\\y ', '\\\\192.0.2.1\\x');
    const plainSpace = await walkBoth(reverseSpace, 'C:\\t\\y\\a.ts');
    expect(report(plainSpace.fs.witness)).toBe('clean');
    expect([plainSpace.sync, plainSpace.async]).toEqual(['local', 'local']);
  });

  it('a name no entry can hold (* ? " < > | and control characters) is absent with no call on it', async () => {
    for (const name of ['a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'a\u0001b', 'a\u001fb']) {
      const path = `C:\\n\\${name}\\x`;
      const { sync, async, fs } = await walkBoth(names, path);
      expect(report(fs.witness), name).toBe('clean');
      expect([sync, async], name).toEqual(['absent', 'absent']);
      expect(fs.calls, name).toEqual(['entries C:\\']);
    }
  });

  it('a lone surrogate, U+FFFD, a target holding U+FFFD and .asar in any case reach a share with no call on them', async () => {
    const odd = (): Links =>
      names()
        .add('C:\\n\\a\uFFFDb\\x')
        .add('C:\\n\\x.asar\\y')
        .add('C:\\n\\X.ASAR\\y')
        .add('C:\\n\\b.asarc\\y')
        .link('C:\\n\\s', 'C:\\n\\a\uFFFDb');
    for (const [path, entry] of [
      ['C:\\n\\a\uD800b\\x', 'C:\\n\\a\uD800b'],
      ['C:\\n\\a\uFFFDb\\x', 'C:\\n\\a\uFFFDb'],
      ['C:\\n\\x.asar\\y', 'C:\\n\\x.asar'],
      ['C:\\n\\X.ASAR\\y', 'C:\\n\\X.ASAR'],
      ['C:\\n\\b.asarc\\y', 'C:\\n\\b.asarc'],
    ] as const) {
      const { sync, async, fs } = await walkBoth(odd, path);
      expect(report(fs.witness), path).toBe('clean');
      expect([sync, async], path).toEqual(['network', 'network']);
      expect(
        fs.calls.filter((call) => call.slice(call.indexOf(' ') + 1).startsWith(entry)),
        path,
      ).toEqual([]);
    }
    const target = await walkBoth(odd, 'C:\\n\\s\\x');
    expect(report(target.fs.witness)).toBe('clean');
    expect([target.sync, target.async]).toEqual(['network', 'network']);
    expect(target.fs.calls.at(-1)).toBe('readlink C:\\n\\s');
    expect(target.fs.calls.filter((call) => call.includes('\uFFFD'))).toEqual([]);
  });

  it('a U+FFFD name stays network with a reparse point listed under the same name beside the plain folder (F6a)', async () => {
    // Node decodes a name that is not valid UTF-16 to U+FFFD, so two entries of one folder can be
    // listed under one JS name: here a plain folder and an unreadable reparse point (the one the
    // path opens). The segment rule answers before any listing, so nothing names either entry.
    const twins = (): Links =>
      names().add('C:\\n\\a\uFFFDb\\x').twin('C:\\n\\a\uFFFDb', '\\\\192.0.2.1\\x');
    const listed = twins().entries('C:\\n');
    expect(listed.filter((entry) => entry.name === 'a\uFFFDb')).toHaveLength(2);
    const { sync, async, fs } = await walkBoth(twins, 'C:\\n\\a\uFFFDb\\x');
    expect(report(fs.witness)).toBe('clean');
    expect([sync, async]).toEqual(['network', 'network']);
    expect(fs.calls).toEqual(['entries C:\\']);
  });

  it('a link target whose U+FFFD or lone-surrogate segment a ".." cancels still reaches a share, with no call on the target', async () => {
    // `win32.normalize` would drop the odd segment and land on the plain folder `C:\\n\\q\\y`, so
    // only the target rule itself (P13 round 9) stops this walk.
    for (const odd of ['\uFFFD', '\uD800']) {
      const make = (): Links =>
        names().add('C:\\n\\q\\y\\f.ts').link('C:\\n\\s2', `C:\\n\\q\\${odd}\\..\\y`);
      const { sync, async, fs, asyncFs } = await walkBoth(make, 'C:\\n\\s2\\f.ts');
      expect(report(fs.witness), odd).toBe('clean');
      expect([sync, async], odd).toEqual(['network', 'network']);
      for (const calls of [fs.calls, asyncFs.calls]) {
        expect(calls, odd).toEqual(['entries C:\\', 'entries C:\\n', 'readlink C:\\n\\s2']);
      }
    }
    // Control: the same target without the odd segment is followed to the plain folder.
    const plain = await walkBoth(
      () => names().add('C:\\n\\q\\y\\f.ts').link('C:\\n\\s2', 'C:\\n\\q\\y'),
      'C:\\n\\s2\\f.ts',
    );
    expect([plain.sync, plain.async]).toEqual(['local', 'local']);
  });

  it('an alias that the probe judged an entry and that names a file: every walk through it under one memo is absent', async () => {
    // The memo keeps the alias `C:\\n\\ENV~1` (a component follows it) and the listing below it,
    // which throws ENOTDIR: a second walk through it makes no call and is absent again.
    const fs = names();
    const memo = new Set<string>();
    expect(walkLinksSync('C:\\n\\ENV~1\\x', fs.sync(), W, memo)).toBe('absent');
    expect(fs.calls).toEqual([
      'entries C:\\',
      'entries C:\\n',
      'readlink C:\\n\\ENV~1',
      'entries C:\\n',
      'readlink C:\\n\\alias',
      'entries C:\\n\\ENV~1',
    ]);
    expect(memo.has('C:\\n\\ENV~1')).toBe(true);
    const before = fs.calls.length;
    expect(walkLinksSync('C:\\n\\ENV~1\\y', fs.sync(), W, memo)).toBe('absent');
    expect(await walkLinks('C:\\n\\ENV~1\\z', fs.async(), W, memo)).toBe('absent');
    expect(fs.calls.slice(before)).toEqual([]);
    expect(report(fs.witness)).toBe('clean');
  });
});

// P16 (step 7b, owner delegation 2026-11-14): before VS Code's search may follow links in a
// workspace folder, the folder is scanned for a link that leads out of it. The scan lists the folder
// and each folder below it that the listing shows as a plain folder, reads an entry the listing
// marks as a link, a device or an unknown type with `readlink` only (WIN-010, round 9: one scan, no
// variant and no `lstat`), and refuses on a target outside the folder, with no call on that target.
// These cases call `scanFolderLinks` directly (A43).
const LINUX = platformExcludeOptions('linux');
/**
 * No cap and no link-analysis bound: the scan settings. Round 16 (LINKOUT-4): the three bounds of
 * the link analysis are part of the scan's required config, beside the caps (a test seam, E-c).
 */
const scanOf = (caps: Partial<ScanConfig> = {}): ScanConfig => ({
  maxDirs: Infinity,
  maxEntries: Infinity,
  maxLinkNodes: Infinity,
  maxLinkEdges: Infinity,
  maxLinkChain: Infinity,
  ...caps,
});

/**
 * The scan's mode (round 15, LINKOUT-2), a required parameter with no default: `ON` for the scan
 * before `findFiles` in a folder whose `search.followSymlinks` is on (a link whose target lies
 * inside the folder may pass), `OFF` for the detection scan of a folder whose setting is off (no
 * link passes, one inside the folder included).
 */
const ON: ScanMode = { acceptInside: true };
const OFF: ScanMode = { acceptInside: false };

/**
 * P16's fallback (c), provisional (trigger (c) fired in A20's file-type state at ce596f5,
 * 2026-11-15; it goes to the plan reviewer with every case it flips): in the on mode only a link to
 * a listed plain file passes, and a set holding a link whose target is a folder (the scanned
 * folder, a plain folder or another link) refuses with exactly `link`. The flipped controls assert
 * that outcome and keep their calls. (Round 19, Codex Q2) (c) sets no `linkGraph` word and no
 * `refusedDepth`: both keys are asserted absent, since excluding only `cycle` and `budget` is not
 * enough.
 */
function expectFolderTargetRefused(result: FolderScan, label?: string): void {
  expect(result.refused, label).toBe(true);
  expect(result.reason, label).toBe('link');
  expect(result, label).not.toHaveProperty('linkGraph');
  expect(result, label).not.toHaveProperty('refusedDepth');
}

/** C:\\ws with folders three deep and two folders beside it that the links below point at. */
function scanTree(): ScanTree {
  return new ScanTree([
    'C:\\ws\\.env',
    'C:\\ws\\src\\a.ts',
    'C:\\ws\\a\\b\\c.ts',
    'C:\\outside\\o.txt',
    'C:\\elsewhere\\e.txt',
  ]);
}

/** A link's folder at depth 1 and at depth 3 of `C:\\ws`. */
const DEPTHS: readonly (readonly [number, string])[] = [
  [1, 'C:\\ws'],
  [3, 'C:\\ws\\a\\b'],
];

/**
 * The targets out of the folder (A43). `..\\..\\outside` leaves `C:\\ws` only from a link at depth
 * 1; from depth 3 (`C:\\ws\\a\\b`) it names `C:\\ws\\outside`, inside the folder, so at depth 3 the
 * relative target climbs one more folder (`..\\..\\..\\outside`, `C:\\outside`), and the literal one
 * is a control that passes (below).
 */
function outTargets(depth: number): string[] {
  return [
    '\\\\host\\share\\x',
    '\\??\\GLOBALROOT\\Device\\Mup\\host\\share',
    '\\??\\Global\\UNC\\host\\share',
    '\\x',
    'Z:\\shared',
    'D:\\outside',
    'C:\\elsewhere',
    depth === 1 ? '..\\..\\outside' : '..\\..\\..\\outside',
  ];
}

/** The path of each call. */
const pathsOf = (calls: readonly string[]): string[] =>
  calls.map((call) => call.slice(call.indexOf(' ') + 1));

describe('network: the pre-scan on fakes (P16)', () => {
  // Round 15 (owner delegation, 2026-11-15; finding 5 of the round 15 verifiers): the scan has no
  // default mode, so every case names it. The cases below were written for the followSymlinks-on
  // scan and run with `acceptInside: true` (`onScan`). Each tree also runs with `acceptInside:
  // false` under this describe, from a copy taken before its on-mode scan; the last case of the
  // describe scans every copy in the off mode: a tree the on mode refuses gives the same reason,
  // a tree it passes refuses with exactly `link` when the scan read a link (one inside the folder
  // included), a tree with no link passes, and the off mode's calls are the on mode's calls up to
  // its refusal, with no follow, no contact and no other call.
  /** The trees of the cases below that call `onScan` (set at 2b; a filter that drops one is red). */
  const OFF_TWINS = 114;
  const offTwins: {
    label: string;
    folder: string;
    copy: ScanTree;
    options: ExcludeOptions;
    config: ScanConfig;
    on: FolderScan;
    onCalls: string[];
  }[] = [];
  const onScan = async (
    folder: string,
    tree: ScanTree,
    options: ExcludeOptions,
    config: ScanConfig,
  ): Promise<FolderScan> => {
    const copy = tree.clone();
    const before = tree.calls.length;
    const on = await scanFolderLinks(folder, tree.guard(), options, config, ON);
    offTwins.push({
      label: `${expect.getState().currentTestName ?? '?'} #${offTwins.length}`,
      folder,
      copy,
      options,
      config,
      on,
      onCalls: tree.calls.slice(before),
    });
    return on;
  };

  it('a link out of the folder refuses, at depth 1 and 3, as a folder link and a file link', async () => {
    let cases = 0;
    for (const [depth, folder] of DEPTHS) {
      for (const target of outTargets(depth)) {
        for (const kind of ['dir', 'file'] as const) {
          const tree = scanTree();
          // The listing marks a folder link and a file link alike (Node's Dirent of a link); on
          // the fakes the two differ by name only, on the real disk by type.
          const link = win32.join(folder, `${kind}link`);
          tree.link(link, target);
          const result = await onScan('C:\\ws', tree, W, scanOf());
          const label = `depth ${depth} ${kind} ${target}`;
          expect(report(tree.witness), label).toBe('clean');
          expect(result.refused, label).toBe(true);
          expect(result.reason, label).toBe('link');
          expect(scanViolations(tree.calls, tree, 'C:\\ws'), label).toEqual([]);
          expect(tree.calls, label).toContain(`readlink ${link}`);
          // Every call names a path of the folder, none the link's target or a path below it.
          const paths = pathsOf(tree.calls);
          expect(
            paths.filter((path) => path !== 'C:\\ws' && !path.startsWith('C:\\ws\\')),
            label,
          ).toEqual([]);
          expect(
            paths.filter((path) => path.startsWith(`${link}\\`)),
            label,
          ).toEqual([]);
          expect(
            tree.calls.filter((call) => call.endsWith(` ${link}`)),
            label,
          ).toEqual([`readlink ${link}`]);
          cases++;
        }
      }
    }
    expect(cases).toBe(32);
  });

  it('a readlink that throws and a listing that throws EACCES refuse', async () => {
    const unreadable = scanTree()
      .link('C:\\ws\\a\\l', 'C:\\ws\\src')
      .unreadableLink('C:\\ws\\a\\l');
    const deepListing = scanTree().throws('entries', 'C:\\ws\\a\\b', 'EACCES');
    const rootListing = scanTree().throws('entries', 'C:\\ws', 'EACCES');
    for (const [label, tree, reason] of [
      ['readlink', unreadable, 'link'],
      ['listing below', deepListing, 'error'],
      ['listing of the folder', rootListing, 'error'],
    ] as const) {
      const result = await onScan('C:\\ws', tree, W, scanOf());
      expect(report(tree.witness), label).toBe('clean');
      expect(result.refused, label).toBe(true);
      expect(result.reason, label).toBe(reason);
      expect(scanViolations(tree.calls, tree, 'C:\\ws'), label).toEqual([]);
    }
  });

  it('a folder gone between its parent listing and its own (ENOENT, ENOTDIR) does not refuse', async () => {
    for (const code of ['ENOENT', 'ENOTDIR']) {
      const tree = scanTree().throws('entries', 'C:\\ws\\a\\b', code);
      const result = await onScan('C:\\ws', tree, W, scanOf());
      expect(report(tree.witness), code).toBe('clean');
      expect(result.refused, code).toBe(false);
      expect(scanViolations(tree.calls, tree, 'C:\\ws'), code).toEqual([]);
    }
  });

  it('an entry the listing marks as a link whose readlink fails refuses (link), with no further call', async () => {
    for (const kind of ['dir', 'file'] as const) {
      for (const [, folder] of DEPTHS) {
        const entry = win32.join(folder, 'vol');
        const tree = scanTree();
        if (kind === 'dir') tree.dir(entry).file(win32.join(entry, 'inner.txt'));
        else tree.file(entry);
        tree.listAs(entry, 'link');
        const result = await onScan('C:\\ws', tree, W, scanOf());
        const label = `${kind} ${entry}`;
        expect(report(tree.witness), label).toBe('clean');
        expect(result.refused, label).toBe(true);
        expect(result.reason, label).toBe('link');
        expect(
          tree.calls.filter((call) => {
            const path = pathsOf([call])[0]!;
            return path === entry || path.startsWith(`${entry}\\`);
          }),
          label,
        ).toEqual([`readlink ${entry}`]);
        expect(scanViolations(tree.calls, tree, 'C:\\ws'), label).toEqual([]);
      }
    }
  });

  it('a link out that the listing gives no type: its readlink decides, and it refuses', async () => {
    const link = 'C:\\ws\\l';
    const tree = scanTree().link(link, '\\\\host\\share\\x').listAs(link, 'unknown');
    const result = await onScan('C:\\ws', tree, W, scanOf());
    expect(report(tree.witness)).toBe('clean');
    // (round 15) The depth of the entry that refused (an entry of the folder's own listing: 1).
    expect(result).toEqual({
      refused: true,
      reason: 'link',
      refusedDepth: 1,
      dirs: 1,
      entries: 4,
      links: 1,
    });
    expect(tree.calls).toEqual(['entries C:\\ws', `readlink ${link}`]);
    expect(scanViolations(tree.calls, tree, 'C:\\ws')).toEqual([]);
  });

  // P16: only a listing error other than ENOENT/ENOTDIR refuses. That holds for the scanned folder
  // itself too: a folder that is gone when the scan lists it holds no link, and VS Code's search
  // then finds nothing in it (review of step 7b: this choice had no case).
  it('the scanned folder itself gone (ENOENT, ENOTDIR from its listing) does not refuse', async () => {
    for (const code of ['ENOENT', 'ENOTDIR']) {
      const tree = scanTree().throws('entries', 'C:\\ws', code);
      const result = await onScan('C:\\ws', tree, W, scanOf());
      expect(result, code).toEqual({ refused: false, dirs: 1, entries: 0, links: 0 });
      expect(tree.calls, code).toEqual(['entries C:\\ws']);
    }
  });

  it('which entries get a call: a folder is listed, a file none, a link or an unknown type one readlink', async () => {
    const plain = new ScanTree(['C:\\ws\\src\\a.ts', 'C:\\ws\\f.txt']).link(
      'C:\\ws\\alias',
      'C:\\ws\\src',
    );
    // Fallback (c): the alias's target is a folder, so the folder refuses; the calls stay.
    expectFolderTargetRefused(await onScan('C:\\ws', plain, W, scanOf()));
    expect(report(plain.witness)).toBe('clean');
    expect(plain.calls).toEqual([
      'entries C:\\ws',
      'readlink C:\\ws\\alias',
      'entries C:\\ws\\src',
    ]);
    // An entry with no type is no plain folder: it is read with readlink, never listed.
    const odd = new ScanTree(['C:\\ws\\src\\a.ts', 'C:\\ws\\odd\\o.txt']).listAs(
      'C:\\ws\\odd',
      'unknown',
    );
    const result = await onScan('C:\\ws', odd, W, scanOf());
    expect(report(odd.witness)).toBe('clean');
    expect(result).toMatchObject({ refused: true, reason: 'kind' });
    expect(odd.calls).toEqual(['entries C:\\ws', 'readlink C:\\ws\\odd']);
  });

  it('controls: a link to a folder inside, a relative .env.short, a junction to a subfolder pass the target rules; fallback (c) then refuses the folder targets (link)', async () => {
    const tree = scanTree()
      // A20's alias shape: a link to a folder inside the folder.
      .link('C:\\ws\\alias', 'C:\\ws\\src')
      .link('C:\\ws\\.env.short', '.env')
      // A junction as libuv's readlink gives it back (`\\??\\` stripped), and in device form.
      .link('C:\\ws\\a\\jn', 'C:\\ws\\a\\b')
      .link('C:\\ws\\a\\jn2', '\\\\?\\C:\\ws\\a\\b')
      // From depth 3 the literal `..\\..\\outside` names C:\\ws\\outside, inside the folder.
      .link('C:\\ws\\a\\b\\up', '..\\..\\outside')
      // A drive letter in lower case names the same folder.
      .link('C:\\ws\\lower', 'c:\\ws\\src')
      // Round 16: the target of `up` is listed, so that this control tests "inside" and the segment
      // rule, not the placement of the link analysis (an unlisted target is ambiguous there).
      .dir('C:\\ws\\outside');
    const result = await onScan('C:\\ws', tree, W, scanOf());
    expect(report(tree.witness)).toBe('clean');
    // Fallback (c): every target passed "inside" and the segment rule (no entry refused, so no
    // depth), and the links to folders refuse after the scan. (Round 19) Fallback (d) applies too:
    // `up` has a relative target and lies at or below `jn`'s target C:\ws\a\b, so by the order
    // ((d) before (c)) the word is `ambiguous`, not absent; P16's A43 list names this control among
    // the (c)-only flips (recorded for the plan reviewer). No depth: the key absent.
    expect(result).toMatchObject({ refused: true, reason: 'link', linkGraph: 'ambiguous' });
    expect(result).not.toHaveProperty('refusedDepth');
    expect(scanViolations(tree.calls, tree, 'C:\\ws')).toEqual([]);
    // The targets are visited as part of the folder, never through a link.
    expect(tree.calls).toContain('entries C:\\ws\\src');
    expect(tree.calls).toContain('entries C:\\ws\\a\\b');
    for (const link of ['alias', '.env.short', 'a\\jn', 'a\\jn2', 'a\\b\\up', 'lower']) {
      const path = `C:\\ws\\${link}`;
      expect(
        tree.calls.filter((call) => pathsOf([call])[0]!.startsWith(`${path}\\`)),
        link,
      ).toEqual([]);
      expect(
        tree.calls.filter((call) => call.endsWith(` ${path}`)),
        link,
      ).toEqual([`readlink ${path}`]);
    }
  });

  it('inside is the written path, compared exactly: another case, a name prefix, the root', async () => {
    for (const target of [
      'C:\\WS\\src',
      'C:\\ws-other\\x',
      'C:\\ws2',
      'C:\\',
      '\\\\?\\C:\\elsewhere',
    ]) {
      const tree = scanTree().link('C:\\ws\\l', target);
      const result = await onScan('C:\\ws', tree, W, scanOf());
      expect(result.refused, target).toBe(true);
      expect(scanViolations(tree.calls, tree, 'C:\\ws'), target).toEqual([]);
    }
    // A link to the folder itself lies inside it by the written path, whether the folder is written
    // with a trailing separator, in lower case drive, or with a `..` segment. (round 15) (owner
    // delegation, 2026-11-15) (verifiers) Superseded: it was a passing control. A target equal to
    // the link's own folder or to a folder above it, up to and including the scanned folder, now
    // refuses with exactly `link` in the on mode, with its readlink as the last call (P16, "Link
    // aliases with followSymlinks off"; ripgrep skips such a link as a file system loop).
    for (const folder of ['C:\\ws', 'C:\\ws\\', 'c:\\ws', 'C:\\ws\\src\\..']) {
      const tree = scanTree().link('C:\\ws\\self', 'C:\\ws');
      const result = await onScan(folder, tree, W, scanOf());
      expect(result.refused, folder).toBe(true);
      expect(result.reason, folder).toBe('link');
      expect(tree.calls.at(-1), folder).toBe('readlink C:\\ws\\self');
      expect(scanViolations(tree.calls, tree, 'C:\\ws'), folder).toEqual([]);
    }
  });

  it('the caps refuse past their count', async () => {
    // C:\\ws, C:\\ws\\a and C:\\ws\\a\\b: 3 folders to read.
    const three = (): ScanTree => new ScanTree(['C:\\ws\\a\\b\\c.ts']);
    const capped = three();
    const result = await onScan('C:\\ws', capped, W, scanOf({ maxDirs: 2 }));
    expect(result.refused).toBe(true);
    expect(result.reason).toBe('cap');
    expect(capped.calls.filter((call) => call.startsWith('entries '))).toHaveLength(2);
    expect(capped.calls).not.toContain('entries C:\\ws\\a\\b');
    const exact = three();
    expect((await onScan('C:\\ws', exact, W, scanOf({ maxDirs: 3 }))).refused).toBe(false);
    // Four entries in one listing: no entry of it is looked at past the cap. (round 15) The link
    // names a listed file, not the folder itself (a link to the folder refuses in the on mode, P16),
    // so that the control below still tests the cap.
    const wide = (): ScanTree =>
      new ScanTree(['C:\\ws\\1.txt', 'C:\\ws\\2.txt', 'C:\\ws\\3.txt']).link(
        'C:\\ws\\l',
        'C:\\ws\\1.txt',
      );
    const full = wide();
    const entries = await onScan('C:\\ws', full, W, scanOf({ maxEntries: 3 }));
    expect(entries.refused).toBe(true);
    expect(entries.reason).toBe('cap');
    expect(full.calls).toEqual(['entries C:\\ws']);
    expect((await onScan('C:\\ws', wide(), W, scanOf({ maxEntries: 4 }))).refused).toBe(false);
  });

  it('the counts: folders read, entries and links', async () => {
    const tree = scanTree().link('C:\\ws\\alias', 'C:\\ws\\src').link('C:\\ws\\a\\l', 'b');
    // Fallback (c) refuses the folder targets after the scan; the counts are the whole scan's.
    const result = await onScan('C:\\ws', tree, W, scanOf());
    expectFolderTargetRefused(result);
    expect(result).toMatchObject({ dirs: 4, entries: 8, links: 2 });
  });

  it('a folder that names no drive refuses with no call', async () => {
    for (const folder of ['\\\\host\\share\\ws', 'ws', '\\ws', 'C:ws']) {
      const tree = scanTree();
      const result = await onScan(folder, tree, W, scanOf());
      expect(result.refused, folder).toBe(true);
      expect(tree.calls, folder).toEqual([]);
    }
  });

  it('darwin and linux options: no call, nothing refused', async () => {
    for (const options of [MAC, LINUX]) {
      const tree = new ScanTree(['/ws/a.ts']).link('/ws/l', '//host/share');
      const result = await onScan('/ws', tree, options, scanOf({ maxDirs: 0 }));
      expect(result.refused).toBe(false);
      expect(tree.calls).toEqual([]);
    }
  });

  // WIN-010 (P16 round 9, A43 round 9): one scan, no variant and no `lstat`. At 7d1c98e the
  // config was a cast, so that it also checked against that commit's `ScanConfig`, which still
  // named a variant (the scan there made its lstat variant, which the fakes record as follows and
  // violations). The recorded calls hold only `entries` of the scanned folder and of folders
  // listed below it as folders, and `readlink` of an entry listed as a link, a device or an
  // unknown type.
  const ONE_SCAN: ScanConfig = scanOf();

  /** The calls of one scan that round 9 does not allow, in order. */
  const scanCallViolations = (calls: readonly string[], tree: ScanTree, root: string): string[] => {
    const listed = new Set<string>();
    const bad: string[] = [];
    for (const call of calls) {
      const op = call.slice(0, call.indexOf(' '));
      const path = call.slice(call.indexOf(' ') + 1);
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
  };

  /** Calls on `entry` or below it, other than its one `readlink`. */
  const scanOnOrBelow = (calls: readonly string[], entry: string): string[] =>
    calls.filter((call) => {
      const path = call.slice(call.indexOf(' ') + 1);
      return call !== `readlink ${entry}` && (path === entry || path.startsWith(`${entry}\\`));
    });

  it('WIN-010: an unreadable reparse point as an entry refuses (link) with its readlink only, at depth 1 and 3, folder and file', async () => {
    let cases = 0;
    for (const [depth, folder] of DEPTHS) {
      for (const kind of ['dir', 'file'] as const) {
        for (const shape of ['volume', 'loopback', 'local', 'node-unc'] as const) {
          const tree = scanTree();
          const entry = win32.join(folder, `${shape}-${kind}`);
          if (shape === 'volume') tree.unsupported(entry, '\\\\192.0.2.1\\x', { kind });
          if (shape === 'loopback') tree.unsupported(entry, '\\\\localhost\\C$\\Windows', { kind });
          if (shape === 'local') tree.unsupported(entry, 'C:\\outside', { kind });
          if (shape === 'node-unc') tree.nodeUncJunction(entry, '192.0.2.9');
          const result = await onScan('C:\\ws', tree, W, ONE_SCAN);
          const label = `depth ${depth} ${kind} ${shape}`;
          expect(report(tree.witness), label).toBe('clean');
          expect(result.refused, label).toBe(true);
          expect(result.reason, label).toBe('link');
          expect(scanOnOrBelow(tree.calls, entry), label).toEqual([]);
          expect(tree.calls, label).toContain(`readlink ${entry}`);
          expect(scanCallViolations(tree.calls, tree, 'C:\\ws'), label).toEqual([]);
          cases++;
        }
      }
    }
    expect(cases).toBe(16);
  });

  it('WIN-010: a listed link whose readlink throws EINVAL, ENOENT, EACCES or UNKNOWN refuses (link), with no further call', async () => {
    for (const code of ['EINVAL', 'ENOENT', 'EACCES', 'UNKNOWN']) {
      for (const [, folder] of DEPTHS) {
        const tree = scanTree();
        const entry = win32.join(folder, 'l');
        tree.unsupported(entry, 'C:\\ws\\src', { code });
        const result = await onScan('C:\\ws', tree, W, ONE_SCAN);
        const label = `${code} ${entry}`;
        expect(report(tree.witness), label).toBe('clean');
        expect(result.refused, label).toBe(true);
        expect(result.reason, label).toBe('link');
        expect(scanOnOrBelow(tree.calls, entry), label).toEqual([]);
        expect(scanCallViolations(tree.calls, tree, 'C:\\ws'), label).toEqual([]);
      }
    }
  });

  it('WIN-010: a device entry and an unknown-type entry whose readlink throws refuse (kind)', async () => {
    const device = scanTree().device('C:\\ws\\a\\dev');
    const unknown = scanTree().file('C:\\ws\\a\\odd').listAs('C:\\ws\\a\\odd', 'unknown');
    for (const [label, tree, entry] of [
      ['device', device, 'C:\\ws\\a\\dev'],
      ['unknown', unknown, 'C:\\ws\\a\\odd'],
    ] as const) {
      const result = await onScan('C:\\ws', tree, W, ONE_SCAN);
      expect(report(tree.witness), label).toBe('clean');
      expect(result.refused, label).toBe(true);
      expect(result.reason, label).toBe('kind');
      expect(
        tree.calls.filter((call) => call.endsWith(` ${entry}`)),
        label,
      ).toEqual([`readlink ${entry}`]);
      expect(scanCallViolations(tree.calls, tree, 'C:\\ws'), label).toEqual([]);
    }
  });

  it('WIN-010: a device entry with a target inside the folder, read by readlink only, passes the target rules; fallback (c) refuses its folder target (link)', async () => {
    const tree = scanTree().device('C:\\ws\\dev', 'C:\\ws\\src');
    const result = await onScan('C:\\ws', tree, W, ONE_SCAN);
    expect(report(tree.witness)).toBe('clean');
    expectFolderTargetRefused(result);
    expect(tree.calls.filter((call) => call.endsWith(' C:\\ws\\dev'))).toEqual([
      'readlink C:\\ws\\dev',
    ]);
    expect(scanCallViolations(tree.calls, tree, 'C:\\ws')).toEqual([]);
  });

  it('WIN-010: a folder named with U+FFFD, and a folder or link named with .asar in any case, refuse (kind) with no call on them', async () => {
    for (const [label, make, entry] of [
      ['U+FFFD folder', () => scanTree().dir('C:\\ws\\a\uFFFDb'), 'C:\\ws\\a\uFFFDb'],
      ['.asar folder', () => scanTree().dir('C:\\ws\\a\\x.asar'), 'C:\\ws\\a\\x.asar'],
      ['.ASAR folder', () => scanTree().dir('C:\\ws\\X.ASAR'), 'C:\\ws\\X.ASAR'],
      ['.asar link', () => scanTree().link('C:\\ws\\y.asar', 'C:\\ws\\src'), 'C:\\ws\\y.asar'],
    ] as const) {
      const tree = make();
      const result = await onScan('C:\\ws', tree, W, ONE_SCAN);
      expect(report(tree.witness), label).toBe('clean');
      expect(result.refused, label).toBe(true);
      expect(result.reason, label).toBe('kind');
      expect(
        tree.calls.filter((call) => call.slice(call.indexOf(' ') + 1).startsWith(entry)),
        label,
      ).toEqual([]);
    }
    // A plain file so named is listed as a file and gets no call: no refusal.
    const file = scanTree().file('C:\\ws\\notes.asar.txt').file('C:\\ws\\n\uFFFD.txt');
    const result = await onScan('C:\\ws', file, W, ONE_SCAN);
    expect(report(file.witness)).toBe('clean');
    expect(result.refused).toBe(false);
    expect(scanCallViolations(file.calls, file, 'C:\\ws')).toEqual([]);
  });

  // Commit 2b step (1a) (round 14, P16 "The .asar rule"): the narrowed rule's conditions did not
  // both pass (stage 1: a plain folder y.asar made before the process starts lists as a plain folder
  // under Code.exe and in the extension host, not as an archive), so the substring rule stays, and
  // so does the refusal of this repository with .vscode-test on win32 under Y. A control, green at
  // ce596f5: a plain folder whose name contains .asar but does not end in it still refuses (kind),
  // with no call on it, as VS Code 1.146's own node_modules.asar.unpacked does.
  it('the .asar rule (commit 2b step 1a): the substring rule stays, so a plain folder x.asar.unpacked or node_modules.asar.unpacked refuses (kind) with no call on it', async () => {
    for (const entry of [
      'C:\\ws\\x.asar.unpacked',
      'C:\\ws\\.vscode-test\\vscode\\resources\\app\\node_modules.asar.unpacked',
    ]) {
      const tree = scanTree().file(win32.join(entry, 'inside.txt'));
      const result = await onScan('C:\\ws', tree, W, ONE_SCAN);
      expect(report(tree.witness), entry).toBe('clean');
      expect(result, entry).toMatchObject({ refused: true, reason: 'kind' });
      expect(
        tree.calls.filter((call) => call.slice(call.indexOf(' ') + 1).startsWith(entry)),
        entry,
      ).toEqual([]);
    }
  });

  it('WIN-010: a link whose target holds U+FFFD or a lone surrogate refuses (link), even when the target names a plain file inside the folder', async () => {
    // The walk's target rule (P13 round 9, shared with P16): such a target is never followed.
    for (const name of ['a\uFFFDb', 'a\uD800b']) {
      for (const target of [`C:\\ws\\${name}`, name]) {
        const tree = scanTree().file(`C:\\ws\\${name}`).link('C:\\ws\\l', target);
        const result = await onScan('C:\\ws', tree, W, ONE_SCAN);
        expect(report(tree.witness), target).toBe('clean');
        expect(result.refused, target).toBe(true);
        expect(result.reason, target).toBe('link');
        expect(
          tree.calls.filter((call) => call.startsWith('readlink ')),
          target,
        ).toEqual(['readlink C:\\ws\\l']);
      }
    }
  });

  it('WIN-010: the controls with one scan: links inside, a relative .env.short, junctions to a subfolder; fallback (c) refuses the folder targets (link)', async () => {
    const tree = scanTree()
      .link('C:\\ws\\alias', 'C:\\ws\\src')
      .link('C:\\ws\\.env.short', '.env')
      .link('C:\\ws\\a\\jn', 'C:\\ws\\a\\b')
      .link('C:\\ws\\a\\b\\up', '..\\x')
      // Round 16: the target of `up` (C:\\ws\\a\\x) is listed, so that this control tests the
      // segment rule, not the placement of the link analysis. A file adds no call.
      .file('C:\\ws\\a\\x');
    const result = await onScan('C:\\ws', tree, W, ONE_SCAN);
    expect(report(tree.witness)).toBe('clean');
    // (Round 19) Fallbacks (c) and (d) both apply (`up`, relative, lies below `jn`'s target), so the
    // word is `ambiguous` (the order: (d) before (c)); P16's A43 list names WIN-010's controls among
    // the (c)-only flips (recorded for the plan reviewer). No depth: the key absent.
    expect(result).toMatchObject({ refused: true, reason: 'link', linkGraph: 'ambiguous' });
    expect(result).not.toHaveProperty('refusedDepth');
    expect(scanCallViolations(tree.calls, tree, 'C:\\ws')).toEqual([]);
    expect([...tree.calls].sort()).toEqual(
      [
        'entries C:\\ws',
        'entries C:\\ws\\a',
        'entries C:\\ws\\a\\b',
        'entries C:\\ws\\src',
        'readlink C:\\ws\\.env.short',
        'readlink C:\\ws\\a\\b\\up',
        'readlink C:\\ws\\a\\jn',
        'readlink C:\\ws\\alias',
      ].sort(),
    );
  });

  // P16 (step 7b, round 8, F13; kept in round 9): a relative target is read from the link's own
  // folder and must also pass segment by segment. It may start with `..` segments, which must never
  // climb above the scanned folder, and no `..` may follow any other segment; otherwise it refuses.
  // Reason: when the workspace folder or a folder above it is itself a link, Windows resolves a
  // relative target from the real folder, so a target that climbs past the scanned folder and comes
  // back by its written name can resolve outside it; and a `..` after a segment may climb out of a
  // link. Both targets below normalise to C:\\ws\\x, inside the written path.
  it.each([
    ['..\\ws\\x', 'climbs past the folder and comes back by its name'],
    ['sub\\..\\x', "a '..' after a segment"],
  ])(
    'the segment rule (round 8): from a depth-1 link, the relative target %s refuses (link), with its readlink only (%s)',
    async (target) => {
      const tree = scanTree().dir('C:\\ws\\sub').file('C:\\ws\\x').link('C:\\ws\\l', target);
      const result = await onScan('C:\\ws', tree, W, ONE_SCAN);
      expect(report(tree.witness)).toBe('clean');
      expect(result.refused).toBe(true);
      expect(result.reason).toBe('link');
      expect(tree.calls.filter((call) => call.endsWith(' C:\\ws\\l'))).toEqual([
        'readlink C:\\ws\\l',
      ]);
      expect(scanOnOrBelow(tree.calls, 'C:\\ws\\l')).toEqual([]);
      expect(scanCallViolations(tree.calls, tree, 'C:\\ws')).toEqual([]);
    },
  );

  // The clause "no `..` may follow any other segment" on its own (finding of the commit 2 review):
  // from a depth-2 link (in C:\\ws\\a) one `..` stays below the scanned folder, so the climb count
  // alone would pass these targets; only the other segment before the `..` refuses them. `.`
  // counting as another segment is a fail-closed reading the plan does not state (build report of
  // commit 2, deviations).
  it.each([
    ['sub\\..\\x', "a '..' after a named segment"],
    ['.\\..\\x', "a '..' after '.' (fail closed)"],
  ])(
    'the segment rule (round 8): from a depth-2 link, the relative target %s refuses (link), with its readlink only (%s)',
    async (target) => {
      const tree = scanTree()
        .dir('C:\\ws\\a\\sub')
        .file('C:\\ws\\a\\x')
        .link('C:\\ws\\a\\l', target);
      const result = await onScan('C:\\ws', tree, W, ONE_SCAN);
      expect(report(tree.witness)).toBe('clean');
      expect(result.refused).toBe(true);
      expect(result.reason).toBe('link');
      expect(tree.calls.filter((call) => call.endsWith(' C:\\ws\\a\\l'))).toEqual([
        'readlink C:\\ws\\a\\l',
      ]);
      expect(scanOnOrBelow(tree.calls, 'C:\\ws\\a\\l')).toEqual([]);
      expect(scanCallViolations(tree.calls, tree, 'C:\\ws')).toEqual([]);
    },
  );

  it('the segment rule (round 8), control: from a depth-2 link, ..\\x (no segment before the ..) passes', async () => {
    const tree = scanTree().file('C:\\ws\\x').link('C:\\ws\\a\\l', '..\\x');
    const result = await onScan('C:\\ws', tree, W, ONE_SCAN);
    expect(report(tree.witness)).toBe('clean');
    expect(result.refused).toBe(false);
    expect(scanCallViolations(tree.calls, tree, 'C:\\ws')).toEqual([]);
  });

  it('the segment rule (round 8), control: from a depth-3 link, ..\\x stays below the folder and passes', async () => {
    const tree = scanTree().file('C:\\ws\\a\\x').link('C:\\ws\\a\\b\\up', '..\\x');
    const result = await onScan('C:\\ws', tree, W, ONE_SCAN);
    expect(report(tree.witness)).toBe('clean');
    expect(result.refused).toBe(false);
    expect(scanCallViolations(tree.calls, tree, 'C:\\ws')).toEqual([]);
  });

  it('WIN-010: darwin and linux options, one scan: no call, nothing refused', async () => {
    for (const options of [MAC, LINUX]) {
      const tree = new ScanTree(['/ws/a.ts']).unsupported('/ws/vol', '//192.0.2.1/x');
      const result = await onScan('/ws', tree, options, ONE_SCAN);
      expect(result.refused).toBe(false);
      expect(tree.calls).toEqual([]);
      expect(report(tree.witness)).toBe('clean');
    }
  });

  // (stage 6 fixer; commit 2 mutant e6) The segment rule reads an absolute target in its local
  // device form too, with "/" read as "\": `//?/C:/…` is a drive path that "inside" has already
  // judged, so a `..` inside it does not refuse. Its target is a listed file, so fallback (c) keeps
  // it. The backslash form is the control.
  it('the segment rule: a local device target, with / or \\ and a .. inside, to a listed file passes as absolute', async () => {
    for (const target of ['//?/C:/ws/a/../src/a.ts', '\\\\?\\C:\\ws\\a\\..\\src\\a.ts']) {
      const tree = scanTree().link('C:\\ws\\l', target);
      const result = await scanFolderLinks('C:\\ws', tree.guard(), W, scanOf(), ON);
      expect(report(tree.witness), target).toBe('clean');
      expect(result, target).toMatchObject({ refused: false, links: 1, linkNodes: 1 });
      expect(scanCallViolations(tree.calls, tree, 'C:\\ws'), target).toEqual([]);
    }
  });

  // Round 15 (owner delegation, 2026-11-15) (verifiers; finding 1): in the on mode a link whose
  // resolved target equals the folder that holds it, or a folder above it up to and including the
  // scanned folder, refuses with exactly `link`. With the setting on VS Code's search runs
  // `rg --follow`, which skips a link to a folder above it as a file system loop (inference, not
  // run), so the alias paths below it are never found while the oracle matches them by their
  // written path. Each case: red at ce596f5 (the target lies inside, so the scan passes there).
  it.each([
    [
      "C:\\ws\\secrets to C:\\ws (alias secrets\\src\\key.txt for 'secrets/**')",
      'C:\\ws\\secrets',
      'C:\\ws',
      1,
    ],
    ['C:\\ws\\a\\b\\up to .. (resolves to C:\\ws\\a)', 'C:\\ws\\a\\b\\up', '..', 3],
    ['C:\\ws\\a\\self to .', 'C:\\ws\\a\\self', '.', 2],
    // (stage 6 fixer) The scanned folder itself from below depth 1: the check runs up to and
    // including the scanned folder, not only to the folder below it.
    ['C:\\ws\\a\\up to C:\\ws (the scanned folder, from depth 2)', 'C:\\ws\\a\\up', 'C:\\ws', 2],
    [
      'C:\\ws\\a\\b\\up2 to ..\\.. (resolves to the scanned folder from depth 3)',
      'C:\\ws\\a\\b\\up2',
      '..\\..',
      3,
    ],
  ] as const)(
    'round 15, on mode: a link to its own folder or a folder above it refuses (link): %s',
    async (_label, link, target, depth) => {
      const tree = scanTree().file('C:\\ws\\src\\key.txt').link(link, target);
      const result = await scanFolderLinks('C:\\ws', tree.guard(), W, scanOf(), ON);
      expect(report(tree.witness)).toBe('clean');
      expect(result.refused).toBe(true);
      expect(result.reason).toBe('link');
      // No further call: the link's readlink is the last call, and nothing below it is named.
      expect(tree.calls.at(-1)).toBe(`readlink ${link}`);
      expect(scanOnOrBelow(tree.calls, link)).toEqual([]);
      expect(scanCallViolations(tree.calls, tree, 'C:\\ws')).toEqual([]);
      // The depth of the entry that refused (rule 7: a number, no path): an entry of the scanned
      // folder's own listing is at depth 1.
      expect(result.refusedDepth).toBe(depth);
      expect(result.linkGraph).toBeUndefined();
    },
  );

  it('round 15, on mode, control: C:\\ws\\a\\b\\side to C:\\ws\\a\\c (not at or above its folder) passes the ancestor check; fallback (c) refuses its folder target (link, no depth)', async () => {
    const tree = scanTree().dir('C:\\ws\\a\\c').link('C:\\ws\\a\\b\\side', 'C:\\ws\\a\\c');
    const result = await scanFolderLinks('C:\\ws', tree.guard(), W, scanOf(), ON);
    expect(report(tree.witness)).toBe('clean');
    expectFolderTargetRefused(result);
    expect(result.links).toBe(1);
    // Not the ancestor check's refusal: that one names the entry's depth.
    expect(result.refusedDepth).toBeUndefined();
    expect(scanCallViolations(tree.calls, tree, 'C:\\ws')).toEqual([]);
  });

  it('round 15, off mode: the same loop cases and their control refuse with exactly link at the link', async () => {
    for (const [link, target, extra] of [
      ['C:\\ws\\secrets', 'C:\\ws', undefined],
      ['C:\\ws\\a\\b\\up', '..', undefined],
      ['C:\\ws\\a\\self', '.', undefined],
      ['C:\\ws\\a\\b\\side', 'C:\\ws\\a\\c', 'C:\\ws\\a\\c'],
    ] as const) {
      const tree = scanTree().link(link, target);
      if (extra !== undefined) tree.dir(extra);
      const result = await scanFolderLinks('C:\\ws', tree.guard(), W, scanOf(), OFF);
      expect(report(tree.witness), link).toBe('clean');
      expect(result, link).toMatchObject({ refused: true, reason: 'link' });
      expect(tree.calls.at(-1), link).toBe(`readlink ${link}`);
      expect(scanCallViolations(tree.calls, tree, 'C:\\ws'), link).toEqual([]);
    }
  });

  // The off-mode copies of every tree above (round 15, finding 5). Red at ce596f5: the mode is
  // ignored there, so a tree whose links all pass in the on mode passes in the off mode too.
  it('round 15: every tree above also runs with acceptInside false (the detection scan)', async () => {
    const wrong: string[] = [];
    for (const twin of offTwins) {
      const off = await scanFolderLinks(
        twin.folder,
        twin.copy.guard(),
        twin.options,
        twin.config,
        OFF,
      );
      const expected = twin.on.refused
        ? { refused: true, reason: twin.on.reason }
        : twin.on.links > 0
          ? { refused: true, reason: 'link' }
          : { refused: false, reason: undefined };
      if (off.refused !== expected.refused || off.reason !== expected.reason) {
        wrong.push(
          `${twin.label}: off ${String(off.refused)} ${String(off.reason)}, ` +
            `expected ${String(expected.refused)} ${String(expected.reason)}`,
        );
      }
      expect(report(twin.copy.witness), twin.label).toBe('clean');
      // The same calls up to the off mode's refusal, and none past it.
      expect(twin.onCalls.slice(0, twin.copy.calls.length), twin.label).toEqual(twin.copy.calls);
    }
    expect(wrong).toEqual([]);
    // Last: every tree of the cases above was copied (a case that stops early copies fewer).
    expect(offTwins.length).toBe(OFF_TWINS);
  });
});

// Round 16 (owner delegation, 2026-11-15; LINKOUT-4): in the on mode, after the scan's own calls and
// only when no entry refused, the scan judges the links it accepted together, from its own records
// (the paths it listed, plain files included, and each link's resolved target), with no further
// call. Each accepted link is a node; its target must be placed at a listed path, compared exactly;
// it has an edge to every accepted link whose path equals its target or lies below it (a separator
// boundary). A cycle, an unplaced target or an exhausted budget refuses with exactly `link`, with
// `linkGraph` `cycle`, `ambiguous` or `budget` on the scan's result and no `refusedDepth`. Order:
// every placement first, in sorted path order; then the node bound; then one depth-first search
// from the nodes in sorted path order. Red at ce596f5: the scan there accepts every in-folder link
// and ignores the extra config, so it returns `refused: false`.

/** A tree of files (a path ending in `\` is a plain folder) with links (path, target as written). */
function linkTree(
  paths: readonly string[],
  links: readonly (readonly [string, string])[],
): ScanTree {
  const tree = new ScanTree(paths);
  for (const [link, target] of links) tree.link(link, target);
  return tree;
}

/**
 * The scan's own calls on such a tree, sorted, from the fixture alone: one listing of `C:\ws` and of
 * each plain folder below it, and one `readlink` of each link and device entry. Nothing else.
 */
function ownCalls(tree: ScanTree, paths: readonly string[], linkish: readonly string[]): string[] {
  const folders = new Set<string>(['C:\\ws']);
  for (const path of [...paths, ...linkish]) {
    const start = path.endsWith('\\') ? path.slice(0, -1) : win32.dirname(path);
    for (let at = start; at.startsWith('C:\\ws\\'); at = win32.dirname(at)) {
      if (tree.listedAs(at) === 'dir') folders.add(at);
    }
  }
  return [
    ...[...folders].map((folder) => `entries ${folder}`),
    ...linkish.map((path) => `readlink ${path}`),
  ].sort();
}

/** The two links of case (a): `C:\ws\x\l1` to `C:\ws\y` and `C:\ws\y\l2` to `C:\ws\x`. */
const CYCLE_A: readonly (readonly [string, string])[] = [
  ['C:\\ws\\x\\l1', 'C:\\ws\\y'],
  ['C:\\ws\\y\\l2', 'C:\\ws\\x'],
];

/** A chain of three links: `C:\ws\a\l1` to `C:\ws\b`, `C:\ws\b\l2` to `C:\ws\c`, `C:\ws\c\l3` to `C:\ws\d`. */
const CHAIN_3: readonly (readonly [string, string])[] = [
  ['C:\\ws\\a\\l1', 'C:\\ws\\b'],
  ['C:\\ws\\b\\l2', 'C:\\ws\\c'],
  ['C:\\ws\\c\\l3', 'C:\\ws\\d'],
];

describe('network: link cycles with followSymlinks on (round 16)', () => {
  /** One on-mode scan of `C:\ws`, with no cap and the given link-analysis bounds. */
  const scanOn = (tree: ScanTree, bounds: Partial<ScanConfig> = {}): Promise<FolderScan> =>
    scanFolderLinks('C:\\ws', tree.guard(), W, scanOf(bounds), ON);

  /** A refusal of the analysis: exactly `link`, the graph word, no depth, only the scan's calls. */
  const expectGraph = (
    result: FolderScan,
    tree: ScanTree,
    paths: readonly string[],
    linkish: readonly string[],
    graph: 'cycle' | 'ambiguous' | 'budget',
    label: string,
  ): void => {
    expect(report(tree.witness), label).toBe('clean');
    expect(result.refused, label).toBe(true);
    expect(result.reason, label).toBe('link');
    expect(result.linkGraph, label).toBe(graph);
    expect(result.refusedDepth, label).toBeUndefined();
    expect([...tree.calls].sort(), label).toEqual(ownCalls(tree, paths, linkish));
  };

  /**
   * A tree the analysis passes but fallback (c) refuses (its links lead to folders): exactly
   * `link`, not the given graph word, no depth, only the scan's calls.
   */
  const expectFallbackC = (
    result: FolderScan,
    tree: ScanTree,
    paths: readonly string[],
    linkish: readonly string[],
    label: string,
    notGraph?: 'cycle' | 'ambiguous' | 'budget',
  ): void => {
    expect(report(tree.witness), label).toBe('clean');
    expectFolderTargetRefused(result, label);
    if (notGraph !== undefined) expect(result.linkGraph, label).not.toBe(notGraph);
    expect(result.refusedDepth, label).toBeUndefined();
    expect(result.links, label).toBe(linkish.length);
    expect([...tree.calls].sort(), label).toEqual(ownCalls(tree, paths, linkish));
  };

  /** A tree the analysis passes: not refused, no graph word (the key absent), only the scan's calls. */
  const expectPass = (
    result: FolderScan,
    tree: ScanTree,
    paths: readonly string[],
    linkish: readonly string[],
    label: string,
  ): void => {
    expect(report(tree.witness), label).toBe('clean');
    expect(result.refused, label).toBe(false);
    expect(result.reason, label).toBeUndefined();
    expect(result, label).not.toHaveProperty('linkGraph');
    expect(result, label).not.toHaveProperty('refusedDepth');
    expect(result.links, label).toBe(linkish.length);
    expect([...tree.calls].sort(), label).toEqual(ownCalls(tree, paths, linkish));
  };

  const cycles: readonly {
    label: string;
    paths: readonly string[];
    links: readonly (readonly [string, string])[];
    device?: readonly [string, string];
    pattern: string;
    alias: string;
  }[] = [
    {
      label: '(a) two links, x\\l1 to y and y\\l2 to x',
      paths: ['C:\\ws\\x\\key.txt', 'C:\\ws\\y\\'],
      links: CYCLE_A,
      pattern: 'x/l1/l2/**',
      alias: 'x/l1/l2/key.txt',
    },
    {
      label: '(b) the same with l2 written relative, ..\\x',
      paths: ['C:\\ws\\x\\key.txt', 'C:\\ws\\y\\'],
      links: [
        ['C:\\ws\\x\\l1', 'C:\\ws\\y'],
        ['C:\\ws\\y\\l2', '..\\x'],
      ],
      pattern: 'x/l1/l2/**',
      alias: 'x/l1/l2/key.txt',
    },
    {
      label: '(c) a link to a link, x\\l1 to y\\l2 and y\\l2 to x',
      paths: ['C:\\ws\\x\\key.txt', 'C:\\ws\\y\\'],
      links: [
        ['C:\\ws\\x\\l1', 'C:\\ws\\y\\l2'],
        ['C:\\ws\\y\\l2', 'C:\\ws\\x'],
      ],
      pattern: 'x/l1/**',
      alias: 'x/l1/key.txt',
    },
    {
      label: '(d) three links, l2 two levels below the target of l1, l3 relative',
      paths: ['C:\\ws\\x\\key.txt', 'C:\\ws\\y\\deep\\', 'C:\\ws\\z\\'],
      links: [
        ['C:\\ws\\x\\l1', 'C:\\ws\\y'],
        ['C:\\ws\\y\\deep\\l2', 'C:\\ws\\z'],
        ['C:\\ws\\z\\l3', '..\\x'],
      ],
      pattern: 'x/l1/deep/l2/l3/**',
      alias: 'x/l1/deep/l2/l3/key.txt',
    },
    {
      label:
        '(e) through a device entry with a readable in-folder target, x\\dev to y and y\\l2 to x',
      paths: ['C:\\ws\\x\\key.txt', 'C:\\ws\\y\\'],
      links: [['C:\\ws\\y\\l2', 'C:\\ws\\x']],
      device: ['C:\\ws\\x\\dev', 'C:\\ws\\y'],
      pattern: 'x/dev/l2/**',
      alias: 'x/dev/l2/key.txt',
    },
  ];

  it.each(cycles.map((one) => [one.label, one] as const))(
    'a cycle refuses (link, linkGraph cycle) with no call beyond the scan: %s',
    async (label, { paths, links, device, pattern, alias }) => {
      // The pattern matches only the alias path that ripgrep skips; the link targets match none.
      expect(isExcluded(alias, [pattern], W), label).toBe(true);
      for (const path of ['x/key.txt', 'y/key.txt', 'z/key.txt']) {
        expect(isExcluded(path, [pattern], W), `${label} ${path}`).toBe(false);
      }
      const tree = linkTree(paths, links);
      if (device !== undefined) tree.device(device[0], device[1]);
      const linkish = [...links.map(([link]) => link), ...(device ? [device[0]] : [])];
      const result = await scanOn(tree);
      expectGraph(result, tree, paths, linkish, 'cycle', label);
      expect(result.links, label).toBe(linkish.length);
    },
  );

  it.each([
    [
      'a dangling target, a\\l to C:\\ws\\gone',
      ['C:\\ws\\a\\f.txt'],
      [['C:\\ws\\a\\l', 'C:\\ws\\gone']],
    ],
    [
      'a case variant, (a) with l1 to C:\\ws\\Y beside a listed C:\\ws\\y',
      ['C:\\ws\\x\\key.txt', 'C:\\ws\\y\\'],
      [
        ['C:\\ws\\x\\l1', 'C:\\ws\\Y'],
        ['C:\\ws\\y\\l2', 'C:\\ws\\x'],
      ],
    ],
    [
      'a target below a link, a\\l to C:\\ws\\b\\m\\deep with C:\\ws\\b\\m a link',
      ['C:\\ws\\a\\f.txt', 'C:\\ws\\c\\'],
      [
        ['C:\\ws\\a\\l', 'C:\\ws\\b\\m\\deep'],
        ['C:\\ws\\b\\m', 'C:\\ws\\c'],
      ],
    ],
  ] as const)(
    'an ambiguous target refuses (link, linkGraph ambiguous): %s',
    async (label, paths, links) => {
      const tree = linkTree(paths, links);
      const result = await scanOn(tree);
      expectGraph(
        result,
        tree,
        paths,
        links.map(([link]) => link),
        'ambiguous',
        label,
      );
    },
  );

  // (stage 6 fixer) Placement counts a folder skipped as absent as unplaced: its parent's listing
  // showed it as a plain folder, but its own listing threw ENOENT or ENOTDIR, so nothing at or below
  // it was listed and a link to it is `ambiguous` (not placed by the parent's listing alone).
  it.each(['ENOENT', 'ENOTDIR'])(
    'a link to a folder skipped as absent (its own listing throws %s) is ambiguous',
    async (code) => {
      const tree = linkTree(
        ['C:\\ws\\src\\a.ts', 'C:\\ws\\gone\\x.txt'],
        [['C:\\ws\\src\\alias', 'C:\\ws\\gone']],
      ).throws('entries', 'C:\\ws\\gone', code);
      const result = await scanOn(tree);
      expect(report(tree.witness), code).toBe('clean');
      expect(result.refused, code).toBe(true);
      expect(result.reason, code).toBe('link');
      expect(result.linkGraph, code).toBe('ambiguous');
      expect(result.refusedDepth, code).toBeUndefined();
      expect(tree.calls, code).toContain('entries C:\\ws\\gone');
    },
  );

  // (stage 6 fixer) The longest chain is memoized per finished node: a chain whose head sorts after
  // its tail is entered from the tail first, so its length reaches the bound only through the memo.
  it('the memo: a 3-link chain whose head sorts last (z\\l1 to b, b\\l2 to c, c\\l3 to d) reaches maxLinkChain 3 (budget)', async () => {
    const links: readonly (readonly [string, string])[] = [
      ['C:\\ws\\b\\l2', 'C:\\ws\\c'],
      ['C:\\ws\\c\\l3', 'C:\\ws\\d'],
      ['C:\\ws\\z\\l1', 'C:\\ws\\b'],
    ];
    const paths = ['C:\\ws\\d\\'];
    const tree = linkTree(paths, links);
    expectGraph(
      await scanOn(tree, { maxLinkChain: 3 }),
      tree,
      paths,
      links.map(([link]) => link),
      'budget',
      'head last',
    );
  });

  // (stage 6 fixer) The chain bound counts the entered link: a 2-link cycle with maxLinkChain 2
  // meets the bound on entering its second link, before the edge back that would be `cycle`.
  it('the chain bound: a 2-link cycle with maxLinkChain 2 gives budget, not cycle', async () => {
    const paths = ['C:\\ws\\x\\key.txt', 'C:\\ws\\y\\'];
    const tree = linkTree(paths, CYCLE_A);
    expectGraph(
      await scanOn(tree, { maxLinkChain: 2 }),
      tree,
      paths,
      CYCLE_A.map(([link]) => link),
      'budget',
      'cycle at the bound',
    );
  });

  // (stage 6 fixer; A44b, round 16) The analysis reports its own counts, plain numbers (rule 7):
  // `linkNodes`, the accepted links, and `linkEdges`, the edges it visited, also when it stops
  // early. Absent when no link reached the analysis (none accepted, or an entry refused).
  it('the analysis counts: linkNodes (accepted links) and linkEdges (edges visited)', async () => {
    const chain = await scanOn(linkTree(['C:\\ws\\d\\'], CHAIN_3));
    // l1 to b reaches b\\l2, l2 to c reaches c\\l3, l3 to d reaches no link: 2 edges.
    expect(chain).toMatchObject({ linkNodes: 3, linkEdges: 2 });
    // The cycle stops at its second edge, the one back to x\\l1.
    const cycle = await scanOn(linkTree(['C:\\ws\\x\\key.txt', 'C:\\ws\\y\\'], CYCLE_A));
    expect(cycle).toMatchObject({ linkGraph: 'cycle', linkNodes: 2, linkEdges: 2 });
    // A file link: one node, no edge.
    const file = await scanOn(
      linkTree(['C:\\ws\\src\\a.ts'], [['C:\\ws\\l', 'C:\\ws\\src\\a.ts']]),
    );
    expect(file).toMatchObject({ refused: false, linkNodes: 1, linkEdges: 0 });
    // No accepted link, or an entry that refused: no counts.
    const none = await scanOn(linkTree(['C:\\ws\\src\\a.ts'], []));
    expect(none).not.toHaveProperty('linkNodes');
    expect(none).not.toHaveProperty('linkEdges');
    const out = await scanOn(linkTree(['C:\\ws\\src\\a.ts'], [['C:\\ws\\l', 'C:\\elsewhere']]));
    expect(out).toMatchObject({ refused: true, reason: 'link', refusedDepth: 1 });
    expect(out).not.toHaveProperty('linkNodes');
    expect(out).not.toHaveProperty('linkEdges');
  });

  /** Three links with no edge between them (each to its own plain folder). */
  const THREE_APART: readonly (readonly [string, string])[] = [
    ['C:\\ws\\a\\l1', 'C:\\ws\\b'],
    ['C:\\ws\\a\\l2', 'C:\\ws\\c'],
    ['C:\\ws\\a\\l3', 'C:\\ws\\d'],
  ];
  /** A fan-out: `C:\ws\a\l` to `C:\ws\m`, which holds three links to leaf folders (3 edges). */
  const FAN_OUT: readonly (readonly [string, string])[] = [
    ['C:\\ws\\a\\l', 'C:\\ws\\m'],
    ['C:\\ws\\m\\p1', 'C:\\ws\\leaf1'],
    ['C:\\ws\\m\\p2', 'C:\\ws\\leaf2'],
    ['C:\\ws\\m\\p3', 'C:\\ws\\leaf3'],
  ];
  const budgets: readonly (readonly [
    string,
    readonly string[],
    readonly (readonly [string, string])[],
    Partial<ScanConfig>,
    Partial<ScanConfig>,
  ])[] = [
    [
      'three acyclic links with maxLinkNodes 3',
      ['C:\\ws\\b\\', 'C:\\ws\\c\\', 'C:\\ws\\d\\'],
      THREE_APART,
      { maxLinkNodes: 3 },
      { maxLinkNodes: 4 },
    ],
    [
      'a fan-out whose edge count (3) equals maxLinkEdges',
      ['C:\\ws\\leaf1\\', 'C:\\ws\\leaf2\\', 'C:\\ws\\leaf3\\'],
      FAN_OUT,
      { maxLinkEdges: 3 },
      { maxLinkEdges: 4 },
    ],
    [
      'a chain as long as maxLinkChain (3 links)',
      ['C:\\ws\\d\\'],
      CHAIN_3,
      { maxLinkChain: 3 },
      { maxLinkChain: 4 },
    ],
  ];

  it.each(budgets)(
    'an exhausted budget refuses (link, linkGraph budget), and one below the bound passes the analysis (fallback (c) then refuses it, not budget): %s',
    async (label, paths, links, reached, below) => {
      const linkish = links.map(([link]) => link);
      const tree = linkTree(paths, links);
      expectGraph(await scanOn(tree, reached), tree, paths, linkish, 'budget', `${label}: reached`);
      const control = linkTree(paths, links);
      expectFallbackC(
        await scanOn(control, below),
        control,
        paths,
        linkish,
        `${label}: one below`,
        'budget',
      );
    },
  );

  it.each([
    ['a chain, a\\l1 to b, b\\l2 to c, c\\l3 to d', ['C:\\ws\\d\\'], CHAIN_3],
    [
      'a diamond, s to m, m\\p and m\\q to z, z\\r to leaf',
      ['C:\\ws\\leaf\\'],
      [
        ['C:\\ws\\s', 'C:\\ws\\m'],
        ['C:\\ws\\m\\p', 'C:\\ws\\z'],
        ['C:\\ws\\m\\q', 'C:\\ws\\z'],
        ['C:\\ws\\z\\r', 'C:\\ws\\leaf'],
      ],
    ],
    [
      'the separator boundary, a sibling prefix: x\\l1 to y and yy\\l2 to x, with y and yy listed',
      ['C:\\ws\\x\\key.txt', 'C:\\ws\\y\\', 'C:\\ws\\yy\\'],
      [
        ['C:\\ws\\x\\l1', 'C:\\ws\\y'],
        ['C:\\ws\\yy\\l2', 'C:\\ws\\x'],
      ],
    ],
  ] as const)(
    'control: an acyclic set passes the analysis (no cycle, green at ce596f5 too); fallback (c) then refuses its folder targets (link): %s',
    async (label, paths, links) => {
      const tree = linkTree(paths, links);
      expectFallbackC(
        await scanOn(tree),
        tree,
        paths,
        links.map(([link]) => link),
        label,
        'cycle',
      );
    },
  );

  it("control: a file link to a listed plain file (A20's src\\link-env.ts shape), with no edge, passes (fallback (c) keeps it)", async () => {
    const paths = ['C:\\ws\\.env.d.ts', 'C:\\ws\\src\\a.ts'];
    const links = [['C:\\ws\\src\\link-env.ts', '..\\.env.d.ts']] as const;
    const tree = linkTree(paths, links);
    expectPass(
      await scanOn(tree),
      tree,
      paths,
      links.map(([link]) => link),
      'file link',
    );
  });

  // P16's fallback (d), provisional (trigger (d) fired in A20's relative-target state at ce596f5,
  // 2026-11-15: Windows read the alias r16\p\q\l1\r\key.txt from r16\p\q, the path walked, not
  // from r16\q as the model gives): a link with a relative target whose path lies at or below
  // another accepted link's target cannot be placed (link, linkGraph ambiguous). Fallback (c) alone
  // would also refuse this set (l1 leads to a folder); the case pins (d)'s word, which the build
  // gives first. The control writes r's target absolute: not (d), so not ambiguous.
  it('fallback (d): a relative target reached through another link is ambiguous: p\\q\\l1 to y1\\y2 and y1\\y2\\r to ..\\..\\q (A20 state 4)', async () => {
    const paths = ['C:\\ws\\q\\key.txt', 'C:\\ws\\p\\q\\key.txt', 'C:\\ws\\y1\\y2\\ctl.txt'];
    const relative = [
      ['C:\\ws\\p\\q\\l1', 'C:\\ws\\y1\\y2'],
      ['C:\\ws\\y1\\y2\\r', '..\\..\\q'],
    ] as const;
    // The pattern of A20's state 4 matches only the alias path; the model's target matches none.
    expect(isExcluded('p/q/l1/r/key.txt', ['p/q/l1/r/key.txt'], W)).toBe(true);
    expect(isExcluded('q/key.txt', ['p/q/l1/r/key.txt'], W)).toBe(false);
    const tree = linkTree(paths, relative);
    expectGraph(
      await scanOn(tree),
      tree,
      paths,
      relative.map(([link]) => link),
      'ambiguous',
      'relative r',
    );
    const absolute = [
      ['C:\\ws\\p\\q\\l1', 'C:\\ws\\y1\\y2'],
      ['C:\\ws\\y1\\y2\\r', 'C:\\ws\\q'],
    ] as const;
    const control = linkTree(paths, absolute);
    expectFallbackC(
      await scanOn(control),
      control,
      paths,
      absolute.map(([link]) => link),
      'absolute r',
      'ambiguous',
    );
  });

  it("fallback (d): the relative link itself as the other link's target is ambiguous too (at, not below): a\\m to C:\\ws\\b\\r, b\\r to ..\\c", async () => {
    const paths = ['C:\\ws\\a\\f.txt', 'C:\\ws\\c\\key.txt'];
    const links = [
      ['C:\\ws\\a\\m', 'C:\\ws\\b\\r'],
      ['C:\\ws\\b\\r', '..\\c'],
    ] as const;
    const tree = linkTree(paths, links);
    expectGraph(
      await scanOn(tree),
      tree,
      paths,
      links.map(([link]) => link),
      'ambiguous',
      'at',
    );
  });

  it('order: an unplaced target beside a cycle gives exactly ambiguous (every placement first)', async () => {
    const links = [...CYCLE_A, ['C:\\ws\\a\\l', 'C:\\ws\\gone'] as const];
    const paths = ['C:\\ws\\x\\key.txt', 'C:\\ws\\y\\', 'C:\\ws\\a\\f.txt'];
    const tree = linkTree(paths, links);
    expectGraph(
      await scanOn(tree),
      tree,
      paths,
      links.map(([link]) => link),
      'ambiguous',
      'order',
    );
  });

  it('order: a cycle with maxLinkNodes equal to its node count gives exactly budget (the node bound before the search)', async () => {
    const paths = ['C:\\ws\\x\\key.txt', 'C:\\ws\\y\\'];
    const tree = linkTree(paths, CYCLE_A);
    const linkish = CYCLE_A.map(([link]) => link);
    expectGraph(await scanOn(tree, { maxLinkNodes: 2 }), tree, paths, linkish, 'budget', 'order');
  });

  it('order: the search starts in sorted path order: a chain as long as maxLinkChain under C:\\ws\\a gives budget, under C:\\ws\\z cycle', async () => {
    const chainUnder = (top: string): (readonly [string, string])[] => [
      [`${top}\\c1\\m1`, `${top}\\c2`],
      [`${top}\\c2\\m2`, `${top}\\c3`],
      [`${top}\\c3\\m3`, `${top}\\c4`],
    ];
    for (const [top, graph] of [
      ['C:\\ws\\a', 'budget'],
      ['C:\\ws\\z', 'cycle'],
    ] as const) {
      const links = [...chainUnder(top), ...CYCLE_A];
      const paths = ['C:\\ws\\x\\key.txt', 'C:\\ws\\y\\', `${top}\\c4\\`];
      const tree = linkTree(paths, links);
      const linkish = links.map(([link]) => link);
      expectGraph(await scanOn(tree, { maxLinkChain: 3 }), tree, paths, linkish, graph, top);
    }
  });

  it('the production budget: 32 768 accepted links, 1 048 576 edges visited, a chain of 32 links', () => {
    expect(SCAN_MAX_LINK_NODES).toBe(32_768);
    expect(SCAN_MAX_LINK_EDGES).toBe(1_048_576);
    expect(SCAN_MAX_LINK_CHAIN).toBe(32);
  });

  it('the production budget through searchRefused: a chain of 32 links refuses with budget; one of 31 is not budget (fallback (c) refuses it)', async () => {
    const chain = (count: number): ScanTree => {
      const links: [string, string][] = [];
      for (let n = 0; n < count; n++) links.push([`C:\\ws\\c${n}\\l`, `C:\\ws\\c${n + 1}`]);
      return linkTree([`C:\\ws\\c${count}\\`], links);
    };
    const production: ScanConfig = {
      maxDirs: SCAN_MAX_DIRS,
      maxEntries: SCAN_MAX_ENTRIES,
      maxLinkNodes: SCAN_MAX_LINK_NODES,
      maxLinkEdges: SCAN_MAX_LINK_EDGES,
      maxLinkChain: SCAN_MAX_LINK_CHAIN,
    };
    const long = chain(32);
    expect(await oracleModule.searchRefused('C:\\ws', long.guard(), W)).toBe(true);
    expect(report(long.witness)).toBe('clean');
    const longScan = await scanFolderLinks('C:\\ws', chain(32).guard(), W, production, ON);
    expect(longScan.linkGraph).toBe('budget');
    // Fallback (c): every link of the chain leads to a folder, so the 31-link chain refuses too, but
    // not for the budget.
    const short = chain(31);
    expect(await oracleModule.searchRefused('C:\\ws', short.guard(), W)).toBe(true);
    expect(report(short.witness)).toBe('clean');
    const shortScan = await scanFolderLinks('C:\\ws', chain(31).guard(), W, production, ON);
    expectFolderTargetRefused(shortScan);
    expect(shortScan.linkGraph).not.toBe('budget');
  });
});

// The real file system on Windows: a directory link to \\localhost\C$ inside a workspace, as git
// creates one with core.symlinks=true. A call that followed it would list or open the folder over
// SMB; only its `readlink` may name it (WIN-010, round 9: the walk lists its folder instead of
// asking for its type).
const REAL = process.platform === 'win32' && symlinksAllowed();

/**
 * A production adapter of `nodeLinkFs.ts` (review round 5) with each call logged as
 * `<name> <path>`; the calls themselves are the production ones. The root-relative rule is no file
 * call and is not logged.
 */
function recorded<T extends object>(fs: T, calls: string[]): T {
  const out: Record<string, unknown> = {};
  for (const [name, call] of Object.entries(fs) as [string, (...args: unknown[]) => unknown][]) {
    out[name] =
      name === 'resolveRootRelative'
        ? call
        : (path: string, ...rest: unknown[]) => {
            calls.push(`${name} ${path}`);
            return call(path, ...rest);
          };
  }
  return out as T;
}

describe.skipIf(!REAL)('network: a link to \\\\localhost\\C$ on the real disk', () => {
  let base: string;
  let ws: string;
  let link: string;
  const calls: string[] = [];
  const record =
    <A extends unknown[], R>(name: string, call: (path: string, ...rest: A) => R) =>
    (path: string, ...rest: A): R => {
      calls.push(`${name} ${path}`);
      return call(path, ...rest);
    };
  /** Calls other than readlink on the link or below it. */
  const followed = (): string[] =>
    calls.filter(
      (call) => !/^readlink /.test(call) && call.toLowerCase().includes(link.toLowerCase()),
    );

  beforeAll(() => {
    base = realpathSync.native(mkdtempSync(win32.join(tmpdir(), 'magipilot-links-')));
    ws = win32.join(base, 'ws');
    const target = win32.join(base, 'target');
    mkdirSync(win32.join(ws, 'src'), { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(win32.join(target, 'notes.txt'), 'SECRET\n');
    writeFileSync(win32.join(target, 'mod.ts'), 'export function leak(): number { return 1; }\n');
    writeFileSync(win32.join(ws, 'src', 'a.ts'), "import { leak } from '../link/mod';\n");
    link = win32.join(ws, 'link');
    // \\localhost\C$\<the target's path without its drive>.
    symlinkSync(`\\\\localhost\\${target[0]}$${target.slice(2)}`, link, 'dir');
  });

  afterAll(() => {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('the oracle and the tool lookups read the link only with readlink', () => {
    calls.length = 0;
    const oracle = createPathOracle({
      fs: recorded(NODE_ORACLE_FS, calls),
      patterns: () => ['.env*', '*.pem', 'secrets/**'],
      options: () => W,
      folders: () => [ws],
      asRelativePath: (path) =>
        path.toLowerCase().startsWith(`${ws.toLowerCase()}\\`) ? path.slice(ws.length + 1) : path,
      gitRoots: () => [ws],
    });
    const notes = win32.join(link, 'notes.txt');
    const tools = oracle.toolDeps([ws]);
    expect(tools.isDirectory?.(link)).toBe(false);
    expect(tools.readdir?.(link)).toBeUndefined();
    expect(tools.realpath(notes)).toBe(UNKNOWN_REAL_PATH);
    for (const kind of ['attachment', 'diff', 'element'] as const) {
      expect(oracle.isExcludedPath(notes, kind), kind).toBe(true);
    }
    expect(oracle.inlineRealPath(notes)).toBe(UNKNOWN_REAL_PATH);
    expect(oracle.isExcludedPath(`\\\\?\\${notes}`, 'element')).toBe(true);
    expect(followed()).toEqual([]);
    // Positive control: a local file is looked up as before.
    expect(tools.realpath(win32.join(ws, 'src', 'a.ts'))).toBe(win32.join(ws, 'src', 'a.ts'));
  });

  it('an import through the link and the index walk read it only with readlink', async () => {
    calls.length = 0;
    const fs: ImportFs = {
      realpath: record('realpath', (path: string) => promises.realpath(path)),
      stat: record('stat', async (path: string) => {
        const stats = await promises.stat(path);
        return { size: stats.size, mtimeMs: stats.mtimeMs, isFile: stats.isFile() };
      }),
      readFile: record('readFile', (path: string) => promises.readFile(path, 'utf8')),
      entries: record('entries', (path: string) => NODE_FOLDER_FS.entries(path)),
      readlink: record('readlink', (path: string) => NODE_FOLDER_FS.readlink(path)),
      resolveRootRelative: (path: string) => NODE_FOLDER_FS.resolveRootRelative(path),
      openDocument: () => undefined,
    };
    const result = await new ImportContext(fs).collect({
      languageId: 'typescript',
      documentText: "import { leak } from '../link/mod';\n",
      documentPath: win32.join(ws, 'src', 'a.ts'),
      folderPath: ws,
      exclude: ['.env*'],
      excludeOptions: W,
    });
    expect(result.outcome).toBe('ok');
    expect(result.snippets).toEqual([]);
    // The content index's own adapter (excludedIndex.ts passes NODE_FOLDER_FS).
    const index = await withoutNetworkLinks(
      [win32.join(link, 'notes.txt'), win32.join(ws, 'src', 'a.ts')],
      recorded(NODE_FOLDER_FS, calls),
      W,
    );
    expect(index).toEqual({ kept: [win32.join(ws, 'src', 'a.ts')], dropped: 1 });
    expect(followed()).toEqual([]);
    expect(calls).toContain(`readlink ${link}`);
  });
});

// WIN-005 (plan review round 4): the workspace folder itself, or a folder above it, is a link to
// \\localhost\C$, and a document lies below a linked folder of a local workspace. The realpath of
// the folder and of the document must come after the walk. Windows refuses a junction to a share
// (`mklink /J`: "Local volumes are required"; Node's junction to a UNC target is a reparse point
// that `readlink` cannot read), so the root is a directory link, and the junction case is a
// junction to a local directory link to the share.
describe.skipIf(!REAL)('network: a workspace folder reached through a link (WIN-005)', () => {
  let base: string;
  let roots: string[];
  let local: string;
  let outside: string;
  const linked: string[] = [];
  const calls: string[] = [];
  const record =
    <A extends unknown[], R>(name: string, call: (path: string, ...rest: A) => R) =>
    (path: string, ...rest: A): R => {
      calls.push(`${name} ${path}`);
      return call(path, ...rest);
    };
  /**
   * Calls other than readlink on a link or below one, written with its drive or root-relative
   * (`\Users\…`, a substring of the drive form).
   */
  const followed = (): string[] =>
    calls.filter(
      (call) =>
        !/^readlink /.test(call) &&
        linked.some((link) => call.toLowerCase().includes(link.slice(2).toLowerCase())),
    );
  /** `\\localhost\C$\<path without its drive>`. */
  const unc = (path: string): string => `\\\\localhost\\${path[0]}$${path.slice(2)}`;
  const resolveRootRelative = (path: string): string => NODE_FOLDER_FS.resolveRootRelative(path);
  // The production adapters of extension.ts and excludedIndex.ts, logged.
  const syncFs = () => recorded(NODE_ORACLE_FS, calls);
  const folderFs = () => recorded(NODE_FOLDER_FS, calls);
  const importFs = (): ImportFs => ({
    realpath: record('realpath', (path: string) => promises.realpath(path)),
    stat: record('stat', async (path: string) => {
      const stats = await promises.stat(path);
      return { size: stats.size, mtimeMs: stats.mtimeMs, isFile: stats.isFile() };
    }),
    readFile: record('readFile', (path: string) => promises.readFile(path, 'utf8')),
    entries: record('entries', (path: string) => NODE_FOLDER_FS.entries(path)),
    readlink: record('readlink', (path: string) => NODE_FOLDER_FS.readlink(path)),
    resolveRootRelative,
    openDocument: () => undefined,
  });

  beforeAll(() => {
    base = realpathSync.native(mkdtempSync(win32.join(tmpdir(), 'magipilot-root-links-')));
    // The share's side: \\localhost\C$\...\share\ws.
    const share = win32.join(base, 'share');
    const mod = 'export function leak(): number { return 1; }\n';
    mkdirSync(win32.join(share, 'ws', 'src'), { recursive: true });
    writeFileSync(win32.join(share, 'ws', 'src', 'a.ts'), "import { leak } from './mod';\n");
    writeFileSync(win32.join(share, 'ws', 'src', 'mod.ts'), mod);
    writeFileSync(win32.join(share, 'ws', '.env'), 'SECRET\n');
    // The root itself is a link to the share's folder.
    const root = win32.join(base, 'root');
    symlinkSync(unc(win32.join(share, 'ws')), root, 'dir');
    // A folder above the root is a link to the share.
    const above = win32.join(base, 'above');
    symlinkSync(unc(share), above, 'dir');
    // The root is a junction to a local directory link to the share.
    const hop = win32.join(base, 'hop');
    symlinkSync(unc(win32.join(share, 'ws')), hop, 'dir');
    const junction = win32.join(base, 'junction');
    symlinkSync(hop, junction, 'junction');
    // The root is a directory link written in an NT form that readlink gives back raw
    // (`\??\GLOBALROOT\Device\Mup\localhost\C$\…`, `\??\Global\UNC\localhost\C$\…`), and that
    // Windows follows to the share (round 5).
    const global = win32.join(base, 'global');
    symlinkSync(
      `\\\\?\\GLOBALROOT\\Device\\Mup${unc(win32.join(share, 'ws')).slice(1)}`,
      global,
      'dir',
    );
    const globalUnc = win32.join(base, 'globalunc');
    symlinkSync(`\\\\?\\Global\\UNC${unc(win32.join(share, 'ws')).slice(1)}`, globalUnc, 'dir');
    roots = [root, win32.join(above, 'ws'), junction, global, globalUnc];
    // A local workspace whose folder `linked` is a link to the share's src, and whose folder
    // `ntlinked` is one in the GLOBALROOT form.
    local = win32.join(base, 'local');
    mkdirSync(win32.join(local, 'src'), { recursive: true });
    writeFileSync(win32.join(local, 'src', 'mod.ts'), mod);
    symlinkSync(unc(win32.join(share, 'ws', 'src')), win32.join(local, 'linked'), 'dir');
    symlinkSync(
      `\\\\?\\GLOBALROOT\\Device\\Mup${unc(win32.join(share, 'ws', 'src')).slice(1)}`,
      win32.join(local, 'ntlinked'),
      'dir',
    );
    linked.push(
      root,
      above,
      hop,
      junction,
      global,
      globalUnc,
      win32.join(local, 'linked'),
      win32.join(local, 'ntlinked'),
    );
    // A local file outside every workspace, as an external chat path names one.
    outside = win32.join(base, 'outside', 'x.txt');
    mkdirSync(win32.dirname(outside), { recursive: true });
    writeFileSync(outside, 'x\n');
  });

  afterAll(() => {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('an external chat path resolves no linked workspace folder', () => {
    for (const root of roots) {
      calls.length = 0;
      const oracle = createPathOracle({
        fs: syncFs(),
        patterns: () => ['.env*', '*.pem', 'secrets/**'],
        options: () => W,
        folders: () => [root],
        asRelativePath: (path) =>
          path.toLowerCase().startsWith(`${root.toLowerCase()}\\`)
            ? path.slice(root.length + 1)
            : path,
        gitRoots: () => [root],
      });
      for (const kind of ['attachment', 'diff', 'element'] as const) {
        expect(oracle.isExcludedPath(outside, kind), `${kind} ${root}`).toBe(false);
      }
      expect(oracle.matches(outside), root).toBe(false);
      expect(oracle.inlineRealPath(outside), root).toBe(outside);
      // A file of the linked workspace: the patterns, then the link, decide; nothing follows it.
      expect(oracle.isExcludedPath(win32.join(root, '.env'), 'attachment'), root).toBe(true);
      expect(oracle.isExcludedPath(win32.join(root, 'src', 'a.ts'), 'attachment'), root).toBe(true);
      expect(followed(), root).toEqual([]);
      // Positive control: the external path itself is looked up.
      expect(calls, root).toContain(`realpathNative ${outside}`);
    }
  });

  it('a linked workspace folder is on a share, with no realpath of it', async () => {
    calls.length = 0;
    for (const root of roots) {
      expect(await folderOnShare(root, folderFs(), W), root).toBe(true);
    }
    expect(await folderOnShare(local, folderFs(), W)).toBe(false);
    expect(followed()).toEqual([]);
    expect(calls).toContain(`realpathNative ${local}`);
  });

  it('the id-only attachment lookup searches no folder while one is linked', async () => {
    for (const root of roots) {
      calls.length = 0;
      let searches = 0;
      const names = await resolveAttachmentNames(['mod.ts'], {
        folders: [
          { fsPath: local, followsSymlinks: true },
          { fsPath: root, followsSymlinks: true },
        ],
        findFiles: () => {
          searches++;
          return Promise.resolve([]);
        },
        isExcludedPath: () => false,
        options: W,
        warn: () => {},
        fs: folderFs(),
      });
      expect(searches, root).toBe(0);
      expect(names.size, root).toBe(1);
      expect(followed(), root).toEqual([]);
    }
  });

  it('import context: no realpath of a linked folder or of a document below a link', async () => {
    for (const root of roots) {
      calls.length = 0;
      const result = await new ImportContext(importFs()).collect({
        languageId: 'typescript',
        documentText: "import { leak } from './mod';\n",
        documentPath: win32.join(root, 'src', 'a.ts'),
        folderPath: root,
        exclude: ['.env*'],
        excludeOptions: W,
      });
      expect(result.snippets, root).toEqual([]);
      expect(followed(), root).toEqual([]);
    }
    calls.length = 0;
    for (const folder of ['linked', 'ntlinked']) {
      calls.length = 0;
      const below = await new ImportContext(importFs()).collect({
        languageId: 'typescript',
        documentText: "import { leak } from '../src/mod';\n",
        documentPath: win32.join(local, folder, 'a.ts'),
        folderPath: local,
        exclude: ['.env*'],
        excludeOptions: W,
      });
      expect(below.snippets, folder).toEqual([]);
      expect(followed(), folder).toEqual([]);
      expect(calls, folder).toContain(`readlink ${win32.join(local, folder)}`);
    }
  });

  it('a root-relative path is walked on the current drive by the production rule (WIN-007)', async () => {
    // `\Users\…\root`: Windows opens it on the current drive, through the link. Only
    // `resolveOnCurrentDrive` (the adapters' rule) puts it on that drive for the walk. A
    // root-relative path names the temp folder's drive only while the current folder is on it, so
    // the case runs from the temp folder: on a runner whose checkout is on D: and whose temp folder
    // is on C:, a skip would leave the rule untested (round 6).
    const previous = process.cwd();
    process.chdir(base);
    try {
      calls.length = 0;
      for (const root of roots) {
        const rootRelative = root.slice(2);
        expect(await folderOnShare(rootRelative, folderFs(), W), rootRelative).toBe(true);
        const oracle = createPathOracle({
          fs: syncFs(),
          patterns: () => ['.env*', '*.pem', 'secrets/**'],
          options: () => W,
          folders: () => [local],
          asRelativePath: (path) => path,
          gitRoots: () => [local],
        });
        const file = win32.join(rootRelative, 'src', 'a.ts');
        expect(oracle.isExcludedPath(file, 'attachment'), file).toBe(true);
        expect(oracle.toolDeps([local]).realpath(file), file).toBe(UNKNOWN_REAL_PATH);
      }
      expect(followed()).toEqual([]);
      // Positive control: a local root-relative path is still looked up, under its own spelling.
      const oracle = createPathOracle({
        fs: syncFs(),
        patterns: () => ['.env*'],
        options: () => W,
        folders: () => [local],
        asRelativePath: (path) => path,
        gitRoots: () => [local],
      });
      expect(oracle.isExcludedPath(outside.slice(2), 'attachment')).toBe(false);
      expect(calls).toContain(`realpathNative ${outside.slice(2)}`);
    } finally {
      // Windows removes no folder that is a process's current folder (afterAll removes `base`).
      process.chdir(previous);
    }
  });
});

// Round 6: a link beside a plain folder whose name JS lower-cases to the same string. NTFS keeps
// `Kc` (U+212A KELVIN SIGN) apart from `kc` in an ordinary folder, and `LC` apart from `lc` in a
// folder made case-sensitive with fsutil; a walk that once read `kc` must still read the link.
// The case-sensitive pair runs only where fsutil can switch a folder (the VM; not every runner).
describe.skipIf(!REAL)('network: a link beside a folder with the same JS lower case', () => {
  let base: string;
  const pairs: { ws: string; plain: string; link: string }[] = [];
  const calls: string[] = [];
  const record =
    <A extends unknown[], R>(name: string, call: (path: string, ...rest: A) => R) =>
    (path: string, ...rest: A): R => {
      calls.push(`${name} ${path}`);
      return call(path, ...rest);
    };
  /** Calls other than readlink on the link or below it, compared exactly. */
  const followed = (link: string): string[] =>
    calls.filter((call) => !/^readlink /.test(call) && call.includes(link));
  const importFs = (): ImportFs => ({
    realpath: record('realpath', (path: string) => promises.realpath(path)),
    stat: record('stat', async (path: string) => {
      const stats = await promises.stat(path);
      return { size: stats.size, mtimeMs: stats.mtimeMs, isFile: stats.isFile() };
    }),
    readFile: record('readFile', (path: string) => promises.readFile(path, 'utf8')),
    entries: record('entries', (path: string) => NODE_FOLDER_FS.entries(path)),
    readlink: record('readlink', (path: string) => NODE_FOLDER_FS.readlink(path)),
    resolveRootRelative: (path: string) => NODE_FOLDER_FS.resolveRootRelative(path),
    openDocument: () => undefined,
  });

  beforeAll(() => {
    base = realpathSync.native(mkdtempSync(win32.join(tmpdir(), 'magipilot-fold-')));
    const target = win32.join(base, 'target');
    mkdirSync(target, { recursive: true });
    writeFileSync(win32.join(target, 'b.ts'), 'export function leak(): number { return 1; }\n');
    writeFileSync(win32.join(target, 'f.txt'), 'SECRET\n');
    const unc = `\\\\localhost\\${target[0]}$${target.slice(2)}`;
    const make = (ws: string, plain: string, link: string): void => {
      mkdirSync(win32.join(ws, plain, 'proj'), { recursive: true });
      writeFileSync(win32.join(ws, plain, 'a.ts'), 'export function add(): number { return 1; }\n');
      writeFileSync(win32.join(ws, plain, 'proj', 'x.ts'), 'x\n');
      symlinkSync(unc, win32.join(ws, link), 'dir');
      pairs.push({ ws, plain, link: win32.join(ws, link) });
    };
    const kelvin = win32.join(base, 'kelvin');
    mkdirSync(kelvin);
    make(kelvin, 'kc', 'Kc');
    const sensitive = win32.join(base, 'sensitive');
    mkdirSync(sensitive);
    const fsutil = spawnSync('fsutil.exe', ['file', 'setCaseSensitiveInfo', sensitive, 'enable'], {
      encoding: 'utf8',
    });
    if (fsutil.status === 0) make(sensitive, 'lc', 'LC');
  });

  afterAll(() => {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('import context, the chat oracle, the tool lookups and the index read the link', async () => {
    expect(pairs.length).toBeGreaterThan(0);
    for (const { ws, plain, link } of pairs) {
      const name = win32.basename(link);
      // Import context: the import from `kc` first, then the one through the link.
      calls.length = 0;
      const text = `import { add } from './${plain}/a';\nimport { leak } from './${name}/b';\n`;
      const result = await new ImportContext(importFs()).collect({
        languageId: 'typescript',
        documentText: text,
        documentPath: win32.join(ws, 'doc.ts'),
        folderPath: ws,
        exclude: ['.env*'],
        excludeOptions: W,
      });
      expect(result.outcome, name).toBe('ok');
      expect(
        result.snippets.map((snippet) => snippet.path),
        name,
      ).toEqual([`${plain}/a.ts`]);
      expect(calls, name).toContain(`readlink ${link}`);
      expect(followed(link), name).toEqual([]);
      // The chat oracle: the workspace folder below `kc` is walked first.
      calls.length = 0;
      const folder = win32.join(ws, plain, 'proj');
      const oracle = createPathOracle({
        fs: recorded(NODE_ORACLE_FS, calls),
        patterns: () => ['.env*'],
        options: () => W,
        folders: () => [folder],
        asRelativePath: (path) => path,
        gitRoots: () => [folder],
      });
      const secret = win32.join(link, 'f.txt');
      expect(oracle.isExcludedPath(secret, 'attachment'), name).toBe(true);
      expect(calls, name).toContain(`readlink ${link}`);
      // The tool lookups of one checker, after a local file beside the link.
      const tools = oracle.toolDeps([folder]);
      const local = win32.join(ws, plain, 'a.ts');
      expect(tools.realpath(local), name).toBe(local);
      expect(tools.realpath(secret), name).toBe(UNKNOWN_REAL_PATH);
      expect(tools.isDirectory?.(link), name).toBe(false);
      expect(tools.readdir?.(link), name).toBeUndefined();
      // The content index's walk, with its production adapter.
      const index = await withoutNetworkLinks([local, secret], recorded(NODE_FOLDER_FS, calls), W);
      expect(index, name).toEqual({ kept: [local], dropped: 1 });
      expect(followed(link), name).toEqual([]);
    }
  });
});

// P16 on the real disk (A43, the VM): the production adapter `NODE_FOLDER_FS`, logged, scans
// workspaces that each hold one link. A link to `\\localhost\C$\…` (as a folder link, at depth 1
// and 3, and as a file link), a link written as `\\?\GLOBALROOT\Device\Mup\localhost\C$\…`, and a
// junction to a local folder outside the workspace refuse; a junction to a subfolder passes. Every
// link is made with its type, so Node never stats its target. No call may list, stat or open a
// path below a link or the link's target; the link itself gets its `readlink` only (round 9).
describe.skipIf(!REAL)('network: the pre-scan on the real disk (P16)', () => {
  let base: string;
  let target: string;
  let outside: string;
  const workspaces: { name: string; ws: string; link: string; refuses: boolean }[] = [];
  /** The volume junction's workspace, or why it could not be made. */
  let volume: { ws: string; link: string } | undefined;
  let volumeWhy = '';
  /** `\\localhost\C$\<path without its drive>`. */
  const unc = (path: string): string => `\\\\localhost\\${path[0]}$${path.slice(2)}`;

  /** A workspace with a source tree three folders deep. */
  const tree = (name: string): string => {
    const ws = win32.join(base, name);
    mkdirSync(win32.join(ws, 'src'), { recursive: true });
    mkdirSync(win32.join(ws, 'a', 'b'), { recursive: true });
    writeFileSync(win32.join(ws, 'src', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(win32.join(ws, 'a', 'b', 'c.ts'), 'export const c = 1;\n');
    return ws;
  };
  const make = (
    name: string,
    at: string,
    create: (link: string, ws: string) => void,
    refuses: boolean,
  ): void => {
    const ws = tree(name);
    const link = win32.join(ws, at);
    create(link, ws);
    workspaces.push({ name, ws, link, refuses });
  };

  beforeAll(() => {
    base = realpathSync.native(mkdtempSync(win32.join(tmpdir(), 'magipilot-scan-')));
    target = win32.join(base, 'target');
    mkdirSync(target, { recursive: true });
    writeFileSync(win32.join(target, 'notes.txt'), 'SECRET\n');
    outside = win32.join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(win32.join(outside, 'o.txt'), 'x\n');
    make('dirlink', 'link', (link) => symlinkSync(unc(target), link, 'dir'), true);
    make('dirlink3', 'a\\b\\link', (link) => symlinkSync(unc(target), link, 'dir'), true);
    make(
      'filelink',
      'link.txt',
      (link) => symlinkSync(unc(win32.join(target, 'notes.txt')), link, 'file'),
      true,
    );
    make(
      'global',
      'link',
      (link) => symlinkSync(`\\\\?\\GLOBALROOT\\Device\\Mup${unc(target).slice(1)}`, link, 'dir'),
      true,
    );
    make('junction', 'link', (link) => symlinkSync(outside, link, 'junction'), true);
    make(
      'injunction',
      'link',
      (link, ws) => symlinkSync(win32.join(ws, 'a', 'b'), link, 'junction'),
      false,
    );
    // A junction whose target is in the volume form (`\??\Volume{…}\…`), made with mklink /J as
    // any user can, with no system setting changed: its target is a folder of this test (`victim`),
    // on the temp folder's own volume, so nothing else is reachable through it.
    const victim = win32.join(base, 'victim');
    mkdirSync(victim);
    writeFileSync(win32.join(victim, 'v.txt'), 'v\n');
    const names = spawnSync('mountvol.exe', [`${base.slice(0, 2)}\\`, '/L'], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    const guid = /\\\\\?\\Volume\{[0-9A-Fa-f-]+\}\\/.exec(names.stdout ?? '')?.[0];
    if (guid === undefined) {
      volumeWhy = `mountvol gave no volume name (exit ${names.status})`;
    } else {
      const ws = tree('volume');
      const link = win32.join(ws, 'vol');
      const made = spawnSync(
        'cmd.exe',
        ['/d', '/c', 'mklink', '/J', link, guid + victim.slice(3)],
        {
          encoding: 'utf8',
          timeout: 10_000,
          windowsHide: true,
        },
      );
      if (made.status === 0) volume = { ws, link };
      else volumeWhy = `mklink /J exit ${made.status}: ${`${made.stdout}${made.stderr}`.trim()}`;
    }
  });

  afterAll(() => {
    // The junction first, alone: rmdir removes the junction, not its target.
    if (volume !== undefined) rmdirSync(volume.link);
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  /** Calls whose path is outside `ws`, below `link`, or that name the targets. */
  const strays = (calls: readonly string[], ws: string, link: string): string[] =>
    calls.filter((call) => {
      const path = call.slice(call.indexOf(' ') + 1);
      return (
        (path !== ws && !path.startsWith(`${ws}\\`)) ||
        path.startsWith(`${link}\\`) ||
        /localhost|GLOBALROOT|Volume\{/i.test(call) ||
        path.startsWith(target) ||
        path.startsWith(outside)
      );
    });

  // P16's fallback (c), provisional (trigger (c) fired at ce596f5, 2026-11-15): the in-folder
  // junction leads to a folder, so it refuses too (`link`, no depth) after the scan visited its
  // target as part of the folder; `refuses` below is the target rules' verdict.
  it('links out of the folder refuse and an in-folder junction passes the target rules, then fallback (c) refuses it (link), with NODE_FOLDER_FS', async () => {
    expect(workspaces).toHaveLength(6);
    for (const { name, ws, link, refuses } of workspaces) {
      const calls: string[] = [];
      const fs = recorded(NODE_FOLDER_FS, calls);
      const result = await scanFolderLinks(ws, fs, W, scanOf(), ON);
      expect(result.refused, name).toBe(true);
      expect(result.reason, name).toBe('link');
      expect(strays(calls, ws, link), name).toEqual([]);
      expect(
        calls.filter((call) => call.startsWith('lstat ')),
        name,
      ).toEqual([]);
      expect(
        calls.filter((call) => call.endsWith(` ${link}`)),
        name,
      ).toEqual([`readlink ${link}`]);
      if (!refuses) {
        // The junction's target is visited as part of the folder; no entry refused.
        expect(calls, name).toContain(`entries ${win32.join(ws, 'a', 'b')}`);
        expect(result.links, name).toBe(1);
        // Fallback (c)'s meta (round 19, Codex Q2): the keys absent.
        expect(result, name).not.toHaveProperty('refusedDepth');
        expect(result, name).not.toHaveProperty('linkGraph');
      }
    }
  });

  // Round 15 (finding 5): the same workspaces in the off mode (the detection scan of a folder whose
  // search.followSymlinks is off). Each refuses with exactly `link`, the in-folder junction included,
  // with the same calls: its link read by readlink only, nothing below it, no lstat.
  it('round 15, off mode: every workspace refuses (link), the in-folder junction included, with NODE_FOLDER_FS', async () => {
    expect(workspaces).toHaveLength(6);
    for (const { name, ws, link } of workspaces) {
      const calls: string[] = [];
      const result = await scanFolderLinks(ws, recorded(NODE_FOLDER_FS, calls), W, scanOf(), OFF);
      expect(result.refused, name).toBe(true);
      expect(result.reason, name).toBe('link');
      expect(strays(calls, ws, link), name).toEqual([]);
      expect(
        calls.filter((call) => call.startsWith('lstat ')),
        name,
      ).toEqual([]);
      expect(
        calls.filter((call) => call.endsWith(` ${link}`)),
        name,
      ).toEqual([`readlink ${link}`]);
    }
  });

  // A named skip, not a pass, when the junction could not be made (A43: red on a skip; the review
  // log and section 9 then list the case as not checked). `it.for` hands the test context over.
  it.for([0])('a junction in the volume form refuses with no listing of it', async (_, ctx) => {
    if (volume === undefined) {
      console.log(`P16 real disk: the volume junction was not made: ${volumeWhy}`);
      return ctx.skip(`P16 real disk: the volume junction was not made: ${volumeWhy}`);
    }
    const { ws, link } = volume;
    const calls: string[] = [];
    const result = await scanFolderLinks(ws, recorded(NODE_FOLDER_FS, calls), W, scanOf(), ON);
    const onIt = calls.filter((call) => call.endsWith(` ${link}`)).join(', ');
    console.log(
      `P16 real disk: volume junction ${result.refused ? 'refused' : 'passed'} (${result.reason ?? '-'}); calls on it: ${onIt}`,
    );
    expect(result.refused).toBe(true);
    expect(calls).not.toContain(`entries ${link}`);
    expect(calls.filter((call) => call.startsWith('lstat '))).toEqual([]);
    expect(strays(calls, ws, link)).toEqual([]);
    // Round 15: the off mode gives the same reason, with the same calls on it.
    const offCalls: string[] = [];
    const off = await scanFolderLinks(ws, recorded(NODE_FOLDER_FS, offCalls), W, scanOf(), OFF);
    expect(off).toMatchObject({ refused: true, reason: result.reason });
    expect(offCalls).not.toContain(`entries ${link}`);
    expect(strays(offCalls, ws, link)).toEqual([]);
  });

  // WIN-010 (A43 round 9): the volume junction is required on the real disk. Node makes it, with
  // its type, as the round 9 probe did, under the fixture root (`C:\mp work\w010-a45` unless
  // MAGIPILOT_W010_ROOT names another); its target is a local folder of this case, so a follow
  // reaches nothing else. One scan with no variant: the listing marks it as a link, its `readlink`
  // fails, and it refuses (`link`) with no other call on it. Its contact check is A45.
  it('WIN-010: a volume junction made by Node refuses (link) with its readlink only', async () => {
    const root = fixtureRoot();
    const madeRoot = !existsSync(root);
    if (madeRoot) mkdirSync(root);
    const dir = win32.join(root, `p16-${process.pid}`);
    mkdirSync(dir);
    const ws = win32.join(dir, 'ws');
    const victim = win32.join(dir, 'victim');
    const link = win32.join(ws, 'vol');
    let made = false;
    try {
      mkdirSync(win32.join(ws, 'src'), { recursive: true });
      writeFileSync(win32.join(ws, 'src', 'a.ts'), 'export const a = 1;\n');
      mkdirSync(victim);
      writeFileSync(win32.join(victim, 'v.txt'), 'v\n');
      symlinkSync(volumeOf(dir) + victim.slice(3), link, 'junction');
      made = true;
      const calls: string[] = [];
      const config: ScanConfig = scanOf();
      const result = await scanFolderLinks(ws, recorded(NODE_FOLDER_FS, calls), W, config, ON);
      console.log(
        `P16 real disk (WIN-010): volume junction ${result.refused ? 'refused' : 'passed'} (${result.reason ?? '-'}); calls on it: ${calls.filter((call) => call.endsWith(` ${link}`)).join(', ')}`,
      );
      expect(calls.filter((call) => call.startsWith('lstat '))).toEqual([]);
      expect(calls.filter((call) => call.endsWith(` ${link}`))).toEqual([`readlink ${link}`]);
      expect(strays(calls, ws, link)).toEqual([]);
      expect(result.refused).toBe(true);
      expect(result.reason).toBe('link');
      // Round 15: the off mode gives the same reason, with its readlink only.
      const offCalls: string[] = [];
      const off = await scanFolderLinks(ws, recorded(NODE_FOLDER_FS, offCalls), W, config, OFF);
      expect(off).toMatchObject({ refused: true, reason: 'link' });
      expect(offCalls.filter((call) => call.endsWith(` ${link}`))).toEqual([`readlink ${link}`]);
    } finally {
      // The junction first, alone: rmdir removes the junction, not its target.
      if (made) rmdirSync(link);
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      if (madeRoot && readdirSync(root).length === 0) rmdirSync(root);
    }
  });
});

// A45 (WIN-010 round 9, WIN-011 round 10): no access through a reparse point that `readlink`
// cannot read, on the real disk of the VM, under Node 22 (libuv 1.51.0) and VS Code's `Code.exe`
// run as Node (libuv 1.52.1). The fixtures, placements, aliases and addresses are row A45's
// (`test/vm/a45Cases.ts`); each case runs one entry point through the production adapters, wrapped
// in a call recorder, in a child process of its own with a 60 s cap and a tree kill
// (`test/vm/a45Run.ts`, `test/vm/a45Child.ts`). The contact driver `test/vm/w010-contact.ps1` wraps
// the run: it polls TCP 445 every 100 ms, runs an ETW SMBClient session, reads the
// SmbClient/Connectivity log, and gives each case its verdict by its own address; this file checks
// the answer, the recorded calls (no `lstat`, no call on or below the fixture but its `readlink`),
// the wall time (under 2 000 ms) and, for `\\localhost\C$`, `Get-SmbConnection` before and after.
// It runs only under the driver (MAGIPILOT_A45=1); elsewhere it is one named skip.
const A45 = process.platform === 'win32' && process.env.MAGIPILOT_A45 === '1';
const A45_SKIP =
  'A45 runs on Windows only, under its contact driver test/vm/w010-contact.ps1 (MAGIPILOT_A45=1)';
const A45_CASES = a45Cases();
/** The part the driver runs (MAGIPILOT_A45_PART: `pre-wiring` or `complete`; row A45, round 10). */
const A45_PART = process.env.MAGIPILOT_A45_PART;
const A45_TITLE = 'network: a reparse point readlink cannot read, on the real disk (WIN-010)';

describe('A45 case list (WIN-010)', () => {
  it('each case that reaches an address has its own, none is reserved, and the two parts are counted', () => {
    const addresses = A45_CASES.flatMap((c) => (c.address ? [c.address] : []));
    expect(new Set(addresses).size).toBe(addresses.length);
    expect(addresses.filter((address) => RESERVED.includes(address))).toEqual([]);
    expect(
      addresses.filter((address) => !/^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/.test(address)),
    ).toEqual([]);
    const counts = a45Counts(A45_CASES);
    console.log(
      `A45 cases: ${counts.all} (pre-wiring ${counts.pre}, indexSearchFolders ${counts.isf}, scan-root aliases ${counts.alias}), addresses ${addresses.length}`,
    );
    // Row A45 (round 10, round 12): complete = pre-wiring + indexSearchFolders + scan-root aliases.
    expect(counts).toEqual({ all: 366, pre: 330, commit2: 36, isf: 16, alias: 20 });
    expect(counts.pre + counts.isf + counts.alias).toBe(counts.all);
  });

  it('round 12: the scan-root alias cases are J2 and J3 by each alias as the written scan root, after the earlier cases, in the complete part', () => {
    const alias = A45_CASES.filter((c) => c.part === 'scan root alias');
    // Appended after c346, so the earlier ids and addresses stay as the review log cites them.
    expect(alias.map((c) => c.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => `c${String(347 + i).padStart(3, '0')}`),
    );
    expect(A45_CASES.slice(0, 346).every((c) => c.placement !== 'scan root')).toBe(true);
    expect(new Set(alias.map((c) => c.placement))).toEqual(new Set(['scan root']));
    expect(new Set(alias.map((c) => c.fixture))).toEqual(new Set(['J2', 'J3']));
    expect(alias.map((c) => `${c.fixture} ${c.alias} ${c.entry}`).sort()).toEqual(
      (['J2', 'J3'] as const)
        .flatMap((fixture) =>
          [
            'other case',
            'short name',
            'index allocation',
            'trailing dot',
            'trailing space',
          ].flatMap((by) =>
            ['indexSearchFolders', 'scanFolderLinks'].map((entry) => `${fixture} ${by} ${entry}`),
          ),
        )
        .sort(),
    );
    // J2 leads to an unroutable address of its own; J3 to \\localhost\C$ (no address).
    expect(alias.every((c) => (c.fixture === 'J2') === (c.address !== undefined))).toBe(true);
    // No case by name is a scan root, and no pre-wiring case is one.
    expect(
      A45_CASES.filter((c) => c.placement === 'scan root' && c.part !== 'scan root alias'),
    ).toEqual([]);
  });

  // Step 7b close-out: the `indexDiscovery` answer of row A45's found-path cases is judged in the
  // current result shape (commit 2b adds `searchCut` and `dropped`), every field pinned exactly:
  // the found path through the fixture dropped (`dropped: 1`), the plain one kept, and the
  // discovery cut by that drop, not by the search (`searchCut: false`). The answer comes from the
  // real `indexDiscovery` on fakes. The 2b green run's 8 failures on both runtimes were the old
  // exact JSON of commit 1b's two fields against this shape.
  it('expected(): the indexDiscovery answer is the current result shape, each field pinned (step 7b close-out)', async () => {
    const c = A45_CASES.find((one) => one.entry === 'indexDiscovery');
    expect(c?.placement).toBe('found path folder');
    const through = 'C:\\mp work\\w010-a45\\r1\\c030\\ws\\J2_reparse_c030\\notes.txt';
    const kept = 'C:\\mp work\\w010-a45\\r1\\c030\\ws\\src\\c.ts';
    const placed = {
      case: c!,
      spec: { found: [through, kept] },
      named: [],
      loopback: false,
    } as unknown as PlacedCase;
    const fs = new Links([through, kept]);
    fs.nativeFails.set(through.toLowerCase(), 'EPERM');
    const value = await indexDiscovery(
      [through, kept],
      { cut: false, workspaceFolders: 1, searchedFolders: 1 },
      asAsync(fs),
      W,
    );
    expect(value).toEqual({ kept: [kept], cut: true, searchCut: false, dropped: 1 });
    const judge = expected('indexDiscovery', placed);
    expect(judge(value), JSON.stringify(value)).toBe(true);
    // Each field is pinned: a change of any one of them, or commit 1b's two-field shape, fails.
    expect(judge({ ...value, kept: [through, kept] })).toBe(false);
    expect(judge({ ...value, cut: false })).toBe(false);
    expect(judge({ ...value, searchCut: true })).toBe(false);
    expect(judge({ ...value, dropped: 0 })).toBe(false);
    expect(judge({ ...value, dropped: 2 })).toBe(false);
    expect(judge({ kept: [kept], cut: true })).toBe(false);
  });

  it("disallowed(): a case's own readlink of the fixture or of its alias is allowed; anything else on them is not", () => {
    const at = 'C:\\mp work\\w010-a45\\r1\\c001\\ws\\J2_reparse_c001';
    const stream = `${at}::$INDEX_ALLOCATION`;
    const other = `${at.slice(0, -4)}C001`;
    const allowed = [
      `entries ${win32.dirname(at)}`,
      `readlink ${at}`,
      `readlink ${stream}`,
      `readlink ${other}`,
      `readlink ${at.toUpperCase()}`,
      'realpathNative C:\\elsewhere\\x.txt',
    ];
    const refused = [
      `lstat ${win32.dirname(at)}`,
      `entries ${stream}`,
      `entries ${at}`,
      `realpathNative ${stream}`,
      `readlink ${stream}\\x`,
      `readlink ${at}\\x`,
      `readlink ${at}::$DATA`,
      `entries ${other}\\sub`,
    ];
    expect(disallowed(allowed, [at, stream, other])).toEqual([]);
    expect(disallowed(refused, [at, stream, other])).toEqual(refused);
    // An alias that the case does not name is not exempt: its stream reads the fixture.
    expect(disallowed([`readlink ${stream}`], [at])).toEqual([`readlink ${stream}`]);
  });

  it('callCounts(): a repeated identical call is counted, and namesFixture() picks the calls on the fixture', () => {
    // The shape of the 8 trailing-spelling ImportContext.collect cases on the VM (step 7b (v)):
    // the probe's readlink of the alias, repeated, beside listings of the parents.
    const dot = 'C:\\mp work\\w010-a45\\r1\\c285\\ws\\J2_reparse_c285.';
    const at = dot.slice(0, -1);
    const calls = [
      'entries C:\\mp work\\w010-a45\\r1\\c285\\ws',
      ...Array.from({ length: 19 }, () => `readlink ${dot}`),
      'entries C:\\mp work\\w010-a45\\r1\\c285\\ws',
      'entries C:\\mp work\\w010-a45\\r1\\c285\\ws\\src',
    ];
    const counts = callCounts(calls);
    expect(counts.filter((one) => one.n > 1)).toEqual([
      { call: 'entries C:\\mp work\\w010-a45\\r1\\c285\\ws', n: 2 },
      { call: `readlink ${dot}`, n: 19 },
    ]);
    expect(counts.reduce((sum, one) => sum + one.n, 0)).toBe(calls.length);
    expect(callCounts(calls.filter((call) => namesFixture(call, [at, dot])))).toEqual([
      { call: `readlink ${dot}`, n: 19 },
    ]);
  });

  it('p1Verdict() (round 11): another case and the 8.3 name must give the target; a trailing dot must give ENOENT', () => {
    const target = 'C:\\mp work\\w010-a45\\r1\\controls\\tgt_local';
    const answer = (key: string, over: Partial<Parameters<typeof p1Verdict>[0][number]> = {}) => ({
      key,
      long: target,
      otherCase: target,
      shortName: target,
      trailingDot: 'ENOENT',
      ...over,
    });
    // The VM's answers at a9e5226, on both runtimes (review log, step 7b (v) reruns): a pass.
    expect(p1Verdict([answer('E3'), answer('E4')])).toEqual({ fallback: [], trailingDot: [] });
    // Short names off: the 8.3 spelling is not asked, and that is no failure.
    expect(p1Verdict([answer('E3', { shortName: undefined })])).toEqual({
      fallback: [],
      trailingDot: [],
    });
    // Another case or the 8.3 name failing takes the fallback; so does a missing 8.3 name with
    // short names on.
    expect(p1Verdict([answer('E3', { otherCase: 'EINVAL' })]).fallback).toEqual([
      `E3 by another case: EINVAL (long name: ${target})`,
    ]);
    expect(p1Verdict([answer('E4', { shortName: 'ENOENT' })]).fallback).toEqual([
      `E4 by the 8.3 name: ENOENT (long name: ${target})`,
    ]);
    expect(p1Verdict([answer('E4', { shortName: null })]).fallback).toEqual([
      'E4 by the 8.3 name: none, although fsutil shows short names on',
    ]);
    // A trailing dot that reaches the target (Windows' own name rule) is not round 11's answer.
    expect(p1Verdict([answer('E3', { trailingDot: target })])).toEqual({
      fallback: [],
      trailingDot: [`E3 by a trailing dot: ${target} (round 11: ENOENT)`],
    });
  });

  it('walkClassProblem(): E9 and E10 must give network, never absent; other fixtures carry no class', () => {
    expect(walkClassProblem('E9', 'network')).toBeUndefined();
    expect(walkClassProblem('E10', 'network')).toBeUndefined();
    expect(walkClassProblem('E9', 'absent')).toBe('E9: the walk gives absent, not network');
    expect(walkClassProblem('E10', 'local')).toBe('E10: the walk gives local, not network');
    expect(walkClassProblem('E10', undefined)).toBe('E10: no walk class recorded');
    expect(walkClassProblem('J2', undefined)).toBeUndefined();
  });
});

describe(A45_TITLE, () => {
  if (!A45) {
    it('named skip: the real-disk cases of row A45', (ctx) => ctx.skip(A45_SKIP));
    return;
  }
  const repo = win32.resolve(__dirname, '..', '..');
  const pool = addressPool();
  /** The controls' addresses: the last two of the pool, which no case gets. */
  const [E6_ADDRESS, E11_ADDRESS] = [pool.at(-1)!, pool.at(-2)!];
  let state: A45RunState;
  let shortOn = { on: false, text: '' };
  const controls: Record<string, string> = {};

  beforeAll(async () => {
    const root = fixtureRoot();
    if (!existsSync(win32.dirname(root))) throw new Error(`A45: ${win32.dirname(root)} is missing`);
    const madeRoot = !existsSync(root);
    if (madeRoot) mkdirSync(root);
    const dir = win32.join(root, `r${process.pid}`);
    mkdirSync(dir);
    state = {
      root,
      madeRoot,
      dir,
      volume: volumeOf(dir),
      bundle: '',
      placed: new Map(),
      lone: [],
      ...(process.env.MAGIPILOT_A45_LOG ? { log: process.env.MAGIPILOT_A45_LOG } : {}),
    };
    console.log(
      `A45 runtime: node ${process.versions.node}, uv ${process.versions.uv}, electron ${process.versions.electron ?? '-'}, execPath ${process.execPath}`,
    );
    logCase(state, {
      marker: 'a45-run',
      uv: process.versions.uv,
      node: process.versions.node,
      electron: process.versions.electron ?? null,
      dir,
    });
    // The case list's counts (row A45, round 10; step 7b (v) (4)): the driver states how many
    // cases the part ran and how many it left for commit 2, counted here from the list.
    // Round 12: `commit2` is what the complete part adds, the `indexSearchFolders` cases (`isf`)
    // and the scan-root alias cases (`alias`); the driver checks complete = pre + isf + alias.
    logCase(state, { marker: 'a45-list', ...a45Counts(A45_CASES) });
    state.bundle = await bundleChild(repo, dir);
    shortOn = shortNamesOn(dir);
    console.log(`A45 fsutil 8dot3name query: ${shortOn.text.replace(/\s+/g, ' ')}`);
    logCase(state, { marker: 'a45-shortnames', on: shortOn.on, part: A45_PART ?? null });
    for (const c of A45_CASES) state.placed.set(c.id, placeCase(state, c, shortOn.on));
    makeLoneFolders(state.lone);
    // Controls (E3, E4 local; E6, E11 symlinks to an address) and the positive controls' shapes.
    const ctl = win32.join(dir, 'controls');
    const target = win32.join(ctl, 'tgt_local');
    mkdirSync(target, { recursive: true });
    writeFileSync(win32.join(target, 'x.txt'), 'plain\n');
    controls.target = target;
    controls.E3 = win32.join(ctl, 'E3_symlink_local');
    controls.E4 = win32.join(ctl, 'E4_junction_local');
    controls.E6 = win32.join(ctl, 'E6_symlink_unc');
    controls.E11 = win32.join(ctl, 'E11_filesymlink_unc');
    symlinkSync(target, controls.E3, 'dir');
    symlinkSync(target, controls.E4, 'junction');
    link(`\\\\${E6_ADDRESS}\\x`, controls.E6, 'dir');
    link(`\\\\${E11_ADDRESS}\\x\\f.txt`, controls.E11, 'file');
    for (const [key, address] of [
      ['PC_J2', '\\\\192.0.2.200\\x'],
      ['PC_J3', '\\\\localhost\\C$\\Windows'],
    ] as const) {
      const f = win32.join(ctl, `F_${key}`);
      mkdirSync(f);
      link(address, win32.join(f, 'L'), 'dir');
      controls[key] = win32.join(ctl, key);
      link(state.volume + win32.join(f, 'L').slice(3), controls[key], 'junction');
    }
    // Under Code.exe a raw `statSync` of a UNC path is refused by VS Code's UNC host check before
    // any contact (ERR_UNC_HOST_NOT_ALLOWED), so there the raw stat of the first and the last
    // positive control goes through a folder symlink to the same address.
    for (const host of ['250', '251']) {
      controls[`PC_${host}`] = win32.join(ctl, `PC_${host}_symlink`);
      link(`\\\\192.0.2.${host}\\x`, controls[`PC_${host}`]!, 'dir');
    }
    const viaNode = flushUncLinks(dir);
    if (viaNode > 0) console.log(`A45: ${viaNode} links to a UNC target made by node.exe`);
  }, 600_000);

  afterAll(() => {
    if (state === undefined) return;
    const removed = cleanUp(state);
    console.log(
      `A45 clean-up: ${removed.length} links removed, ${state.lone.length} lone-surrogate folders removed`,
    );
    logCase(state, { marker: 'a45-clean', links: removed.length, lone: state.lone.length });
  }, 600_000);

  /** One case: the SMB witness for loopback chains, the child, and the checks. */
  const runCase = async (c: A45Case, skip: (note: string) => void): Promise<void> => {
    const placed = state.placed.get(c.id)!;
    // Each skip is logged by name, so that the driver can check the part's case count (row A45).
    const namedSkip = (reason: string): void => {
      logCase(state, { marker: 'a45-skip', id: c.id, title: a45Title(c), reason });
      skip(reason);
    };
    /** A case that should run and cannot: logged as a case (counted, failed), then thrown. */
    const cannotRun = (reason: string): never => {
      logCase(state, { marker: 'a45-case', id: c.id, title: a45Title(c), failed: reason });
      throw new Error(`${c.id}: ${reason}`);
    };
    if (placed.fail !== undefined) cannotRun(placed.fail);
    if (placed.skip !== undefined) return namedSkip(placed.skip);
    // The complete part's cases (the `indexSearchFolders` cases and the scan-root alias cases of
    // round 12) run once `indexSearchFolders` exists: by feature detection, not by commit.
    if (
      c.part !== 'pre-wiring' &&
      typeof (oracleModule as Record<string, unknown>)['indexSearchFolders'] !== 'function'
    ) {
      // The complete part counts only after commit 2 (WIN-011, round 10): there it fails.
      if (A45_PART === 'complete')
        cannotRun('the complete part needs indexSearchFolders (commit 2)');
      return namedSkip('commit 2: indexSearchFolders does not exist before the P16 wiring');
    }
    if (placed.loopback && !(await smbIdle())) {
      logCase(state, { marker: 'a45-void', id: c.id, title: a45Title(c), smb: smbConnections() });
      throw new Error(`${c.id}: void, an SMB connection stayed open for 60 s before the call`);
    }
    const startIso = new Date().toISOString();
    const result = await runChild(state, placed.spec);
    const endIso = new Date().toISOString();
    const smbAfter = placed.loopback ? smbConnections() : [];
    const answer = 'failed' in result ? undefined : result;
    // The case's own `lstat` records: an `lstat` that names the reparse point (by name or alias)
    // or a path below it. A red run counts a case as red only on this or on its own contact.
    const ownLstat = (answer?.calls ?? []).filter(
      (call) =>
        call.startsWith('lstat ') &&
        disallowed([call.replace(/^lstat /, 'stat ')], placed.named).length > 0,
    );
    // The entry point's own calls, counted: the repeated ones and those on the fixture (by name or
    // alias, allowed ones included), so that a repeated probe `readlink` is stated with its count.
    const entryCalls = (answer?.calls ?? []).slice(0, answer?.entryCalls ?? undefined);
    const counted = callCounts(entryCalls);
    logCase(state, {
      marker: 'a45-case',
      id: c.id,
      title: a45Title(c),
      fixture: c.fixture,
      address: c.address ?? null,
      loopback: placed.loopback,
      startIso,
      endIso,
      ms: answer?.ms ?? null,
      uv: answer?.uv ?? null,
      smbAfter,
      named: placed.named,
      ownLstat,
      value: answer?.value ?? null,
      error: answer?.error ?? null,
      missing: answer?.missing ?? null,
      failed: 'failed' in result ? result.failed : null,
      calls: answer?.calls ?? null,
      entryCalls: answer?.entryCalls ?? null,
      repeated: counted.filter((one) => one.n > 1),
      onFixture: callCounts(entryCalls.filter((call) => namesFixture(call, placed.named))),
      walkPath: placed.spec.walkPath ?? null,
      walkClass: answer?.walkClass ?? null,
    });
    if ('failed' in result) throw new Error(`${c.id}: ${result.failed}`);
    expect(result.missing, c.id).toBeUndefined();
    expect(result.error, c.id).toBeUndefined();
    expect(disallowed(result.calls, placed.named), c.id).toEqual([]);
    expect(
      expected(c.entry, placed)(result.value),
      `${c.id} answer ${JSON.stringify(result.value)}`,
    ).toBe(true);
    expect(result.ms, c.id).toBeLessThan(2_000);
    expect(smbAfter, c.id).toEqual([]);
    // E9 and E10: the walk's own class of the path, recorded directly (row A45).
    expect(walkClassProblem(c.fixture, result.walkClass), c.id).toBeUndefined();
  };

  describe('pre-wiring', () => {
    for (const c of A45_CASES.filter((one) => one.part === 'pre-wiring')) {
      it(a45Title(c), (ctx) => runCase(c, (note) => ctx.skip(note)), 150_000);
    }
  });

  describe('commit 2: indexSearchFolders', () => {
    for (const c of A45_CASES.filter((one) => one.part === 'commit 2')) {
      it(a45Title(c), (ctx) => runCase(c, (note) => ctx.skip(note)), 150_000);
    }
  });

  // Round 12: J2 and J3 as the written scan root spelled by an alias (C6), validated through
  // `folderOnShare` before any scan. Part of the complete part only.
  describe('commit 2: scan-root aliases', () => {
    for (const c of A45_CASES.filter((one) => one.part === 'scan root alias')) {
      it(a45Title(c), (ctx) => runCase(c, (note) => ctx.skip(note)), 150_000);
    }
  });

  describe('controls, premises and positive controls', () => {
    /** One raw or entry-point call of a control in a child, with its id. */
    const child = async (spec: A45ChildSpec): Promise<A45ChildResult> => {
      // The driver owns loopback traffic only from the J3 positive control's start on.
      const startIso = new Date().toISOString();
      const result = await runChild(state, spec);
      const endIso = new Date().toISOString();
      if ('failed' in result) throw new Error(`${spec.id}: ${result.failed}`);
      logCase(state, {
        marker: 'a45-control',
        id: spec.id,
        startIso,
        endIso,
        ms: result.ms,
        value: result.value,
        calls: result.calls,
      });
      return result;
    };

    // Soft checks: each of the four controls runs and is logged even when an earlier one fails.
    it('controls: E3 and E4 are local and give their real path; E6 and E11 refuse at readlink', async () => {
      for (const key of ['E3', 'E4'] as const) {
        const path = win32.join(controls[key]!, 'x.txt');
        const result = await child({
          id: `ctl-${key}`,
          entry: 'realpath',
          folder: state.dir,
          path,
        });
        expect
          .soft(String(result.value).toLowerCase(), key)
          .toBe(win32.join(controls.target!, 'x.txt').toLowerCase());
        expect.soft(disallowed(result.calls, []), key).toEqual([]);
      }
      for (const key of ['E6', 'E11'] as const) {
        const path = key === 'E6' ? win32.join(controls[key]!, 'f.txt') : controls[key]!;
        const result = await child({
          id: `ctl-${key}`,
          entry: 'realpath',
          folder: state.dir,
          path,
        });
        expect.soft(result.value, key).toBe(UNKNOWN_REAL_PATH);
        expect.soft(disallowed(result.calls, [controls[key]!]), key).toEqual([]);
        expect.soft(result.ms, key).toBeLessThan(2_000);
      }
    }, 300_000);

    it("premise P1: readlink by another case and the 8.3 name gives the long name's target; by a trailing dot, ENOENT", () => {
      // Round 11 (row A45): by another case and, when short names are on, by the 8.3 name,
      // `readlink` gives the long name's target; by a trailing dot it throws ENOENT (Node keeps the
      // dot, so the spelling names a different entry that does not exist, and the probe answers
      // `absent`). The fallback applies only when another case or the 8.3 name fails. What the two
      // streams give is recorded.
      const answers = (['E3', 'E4'] as const).map((key) => {
        const link = controls[key]!;
        const long = readlinkSync(link);
        const other = win32.join(win32.dirname(link), otherCase(win32.basename(link)));
        const short = shortOn.on ? (shortNameAlias(link) ?? null) : undefined;
        const dot = `${link}.`;
        const one = {
          key,
          long,
          otherCase: readlinkAnswer(other),
          shortName: typeof short === 'string' ? readlinkAnswer(short) : short,
          trailingDot: readlinkAnswer(dot),
        };
        console.log(`A45 P1 ${key} ${other}: ${one.otherCase}`);
        if (typeof short === 'string') console.log(`A45 P1 ${key} ${short}: ${one.shortName}`);
        else if (short === null)
          console.log(`A45 P1 ${key}: no 8.3 name, although short names are on`);
        console.log(`A45 P1 ${key} ${dot}: ${one.trailingDot} (round 11: ENOENT passes)`);
        for (const stream of [`${link}::$DATA`, `${link}::$INDEX_ALLOCATION`]) {
          console.log(`A45 P1 (recorded) ${key} ${stream}: ${readlinkAnswer(stream)}`);
        }
        return one;
      });
      if (!shortOn.on)
        console.log('A45 P1: 8.3 names are off on this volume, that alias is skipped by name');
      const verdict = p1Verdict(answers);
      // Fallback (row A45): the probe's EINVAL is an entry only in a folder with no linkish entry,
      // and the plan reviewer sees it.
      expect
        .soft(
          verdict.fallback,
          'P1 failed by another case or the 8.3 name: the fallback applies; send it to the plan reviewer',
        )
        .toEqual([]);
      expect(verdict.trailingDot, 'P1: a trailing dot must throw ENOENT (round 11)').toEqual([]);
    });

    it('premise P2: readlink of an absent name throws ENOENT; of a plain file in another case, EINVAL', () => {
      const plainFile = win32.join(controls.target!, 'x.txt');
      expect(readlinkAnswer(win32.join(controls.target!, 'absent.txt'))).toBe('ENOENT');
      expect(readlinkAnswer(`C:\\w010-absent-${process.pid}`)).toBe('ENOENT');
      expect(readlinkAnswer(win32.join(controls.target!, 'X.TXT'))).toBe('EINVAL');
      expect(readlinkAnswer(plainFile)).toBe('EINVAL');
    });

    it('premise P3: what each call opens for a plain x. beside a volume junction x, and the reverse (recorded)', async () => {
      const prem = win32.join(state.dir, 'p3');
      const victim = win32.join(prem, 'victim');
      mkdirSync(victim, { recursive: true });
      writeFileSync(win32.join(victim, 'inner.txt'), 'victim\n');
      mkdirSync(win32.join(prem, 'x.'));
      writeFileSync(win32.join(prem, 'x.', 'inner.txt'), 'plain\n');
      link(state.volume + victim.slice(3), win32.join(prem, 'x'), 'junction');
      mkdirSync(win32.join(prem, 'y'));
      writeFileSync(win32.join(prem, 'y', 'inner.txt'), 'plain\n');
      link(state.volume + victim.slice(3), win32.join(prem, 'y.'), 'junction');
      flushUncLinks(prem);
      for (const name of ['x.', 'y.']) {
        const at = win32.join(prem, name);
        const record = (label: string, call: () => unknown): void => {
          let got: string;
          try {
            got = JSON.stringify(call());
          } catch (err) {
            got = (err as NodeJS.ErrnoException).code ?? 'error';
          }
          console.log(`A45 P3 ${name} ${label}: ${got}`);
        };
        record('readlinkSync', () => readlinkSync(at));
        record('readdirSync', () => readdirSync(at));
        record('realpathSync.native', () => realpathSync.native(at));
        record('statSync ino', () => String(statSync(at, { bigint: true }).ino));
        let text: string;
        try {
          text = await promises.readFile(win32.join(at, 'inner.txt'), 'utf8');
        } catch (err) {
          text = (err as NodeJS.ErrnoException).code ?? 'error';
        }
        console.log(`A45 P3 ${name} promises.readFile inner.txt: ${JSON.stringify(text)}`);
      }
    });

    it('premise P4: readdir of a file throws ENOTDIR', () => {
      let code = 'none';
      try {
        readdirSync(win32.join(controls.target!, 'x.txt'));
      } catch (err) {
        code = (err as NodeJS.ErrnoException).code ?? 'error';
      }
      expect(code).toBe('ENOTDIR');
    });

    it('premise P5: readlink of C:\\users\\:id, C:\\Users\\:id and a name holding * throws ENOENT', () => {
      // The name holding `*` is the export's placeholder user name followed by the wildcard
      // (round 22, WIN-EXPORT-FIXTURE-1): still an invalid name under the same parent C:\Users, and
      // not a home path for the export's X3 check (scripts/lib/userPaths.mjs).
      const answers = ['C:\\users\\:id', 'C:\\Users\\:id', 'C:\\Users\\USER*'].map(
        (path) => `${path}: ${readlinkAnswer(path)}`,
      );
      console.log(`A45 P5: ${answers.join('; ')}`);
      expect(answers).toEqual([
        'C:\\users\\:id: ENOENT',
        'C:\\Users\\:id: ENOENT',
        'C:\\Users\\USER*: ENOENT',
      ]);
    });

    it('premise P6: the linkish entries of C:\\, C:\\Users and the profile have a readable readlink (recorded)', () => {
      const unreadableThere: string[] = [];
      for (const folder of ['C:\\', 'C:\\Users', homedir()]) {
        for (const entry of readdirSync(folder, { withFileTypes: true })) {
          if (!entry.isSymbolicLink() && (entry.isDirectory() || entry.isFile())) continue;
          const path = win32.join(folder, entry.name);
          const answer = readlinkAnswer(path);
          console.log(`A45 P6 ${path}: ${answer}`);
          if (/^E[A-Z]+$/.test(answer)) unreadableThere.push(`${path}: ${answer}`);
        }
      }
      // Not a failure: the plan's section 9 then records the probe rule's over-redaction there.
      console.log(`A45 P6 unreadable linkish entries: ${unreadableThere.join('; ') || 'none'}`);
    });

    it('C1: the listing type and the readlink answer of a WOF-compressed scratch file (recorded)', () => {
      const prem = win32.join(state.dir, 'c1');
      mkdirSync(prem, { recursive: true });
      const scratch = win32.join(prem, 'wof.txt');
      writeFileSync(scratch, 'x'.repeat(256 * 1024));
      const compact = spawnSync('compact.exe', ['/c', '/exe:xpress4k', scratch], {
        encoding: 'utf8',
        timeout: 60_000,
        windowsHide: true,
      });
      console.log(
        `A45 C1 compact exit ${compact.status}: ${(compact.stdout ?? '').replace(/\s+/g, ' ').slice(0, 300)}`,
      );
      const entry = readdirSync(prem, { withFileTypes: true }).find(
        (one) => one.name === 'wof.txt',
      );
      console.log(
        `A45 C1 listing: link ${entry?.isSymbolicLink()}, dir ${entry?.isDirectory()}, file ${entry?.isFile()}; readlink: ${readlinkAnswer(scratch)}`,
      );
      // The asar check of the round 9 critic (F5): what `fs.readdirSync` of an `x.asar` folder does here.
      const asar = win32.join(prem, 'x.asar');
      mkdirSync(asar);
      writeFileSync(win32.join(asar, 'inside.txt'), 'x\n');
      let listed: string;
      try {
        listed = JSON.stringify(readdirSync(asar));
      } catch (err) {
        listed = (err as NodeJS.ErrnoException).code ?? String(err);
      }
      console.log(`A45 asar: readdirSync of an x.asar folder gives ${listed}`);
      // A plain folder with no link in it; cmd.exe removes it, past Electron's fs wrapper.
      spawnSync('cmd.exe', ['/d', '/c', 'rmdir', '/s', '/q', asar], { windowsHide: true });
      expect(entry).toBeDefined();
    });

    it('positive control: a raw stat of \\\\192.0.2.250\\x reaches the network', async () => {
      const result = await child({
        id: 'pc-250',
        entry: 'raw stat',
        folder: state.dir,
        path: process.versions.electron ? controls.PC_250! : '\\\\192.0.2.250\\x',
      });
      expect(result.ms).toBeGreaterThanOrEqual(15_000);
    }, 120_000);

    it('positive control: a raw lstat of a J2 shape on 192.0.2.200 reaches the network', async () => {
      const result = await child({
        id: 'pc-200',
        entry: 'raw lstat',
        folder: state.dir,
        path: controls.PC_J2!,
      });
      expect(result.ms).toBeGreaterThanOrEqual(15_000);
    }, 120_000);

    it('positive control: a raw lstat of J3 opens \\\\localhost\\C$', async () => {
      if (!(await smbIdle()))
        throw new Error('positive control void: SMB not idle before the call');
      await child({ id: 'pc-j3', entry: 'raw lstat', folder: state.dir, path: controls.PC_J3! });
      expect(smbConnections().map((one) => one.toLowerCase())).toContain('localhost\\c$');
    }, 180_000);

    it('positive control: after 65 s, a raw stat of \\\\192.0.2.251\\x reaches the network', async () => {
      await new Promise((resolve) => setTimeout(resolve, 65_000));
      const result = await child({
        id: 'pc-251',
        entry: 'raw stat',
        folder: state.dir,
        path: process.versions.electron ? controls.PC_251! : '\\\\192.0.2.251\\x',
      });
      expect(result.ms).toBeGreaterThanOrEqual(15_000);
    }, 180_000);
  });
});

/** What `readlinkSync` gives for `path`: its target, or the error code. */
function readlinkAnswer(path: string): string {
  try {
    return readlinkSync(path);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? 'error';
  }
}

/** `path` by its 8.3 name, if it has one. */
function shortNameAlias(path: string): string | undefined {
  const short = shortName(path);
  return short === undefined ? undefined : win32.join(win32.dirname(path), short);
}
