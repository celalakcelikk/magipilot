// The chat path oracle on Windows (docs/plans/phase-5-windows.md P1 to P3, P5 to P8, P10, P12,
// T6, T11) over a recording fake file system: network paths reach no call (AGENTS rule 5), and the
// names Windows opens for an excluded file are excluded too (rule 6). The oracle reads the path
// rules from the options, so these cases run on every OS; the tool-input cases need "\" as
// `node:path`'s separator (the VM, and `npm run test:win32paths`).
import { sep, win32 } from 'node:path';
// The bare `url`, which test:win32paths does not map to Windows file URLs: coverage.ts is looked up
// by its path on this machine (round 14 detection-scan cases).
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import {
  isExcluded,
  matchKey,
  platformExcludeOptions,
  type ExcludeOptions,
} from '../../src/core/context/exclude';
import {
  indexDiscovery,
  SCAN_MAX_DIRS,
  SCAN_MAX_ENTRIES,
  type ScanConfig,
} from '../../src/core/context/networkLinks';
import {
  createPathOracle,
  folderOnShare,
  indexSearchFolders,
  inlineExcluded,
  resolveAttachmentNames,
  searchRefused,
  UNKNOWN_REAL_PATH,
  type FolderFs,
  type PathOracle,
} from '../../src/core/context/pathOracle';
// LINKOUT-6 (round 19): the shared classifier, looked up by name so the cases fail on a value
// where it does not exist (the red ref).
import * as pathOracleModule from '../../src/core/context/pathOracle';
import { commandFolders, toolInputChecker } from '../../src/features/chat/toolInput';
import { FakeWinFs } from './helpers/fakeWinFs';
import { guarded, report, SEAM } from './helpers/fsWitness';
import { ScanTree, scanViolations } from './helpers/scanTree';

const W = platformExcludeOptions('win32');
const MAC = platformExcludeOptions('darwin');
const PATTERNS = ['.env*', '*.pem', 'secrets/**'];
const WS = 'C:\\ws';
const NETWORK = ['\\\\evil\\share\\x', '//evil/share/x', '\\\\?\\UNC\\evil\\share\\x'];
const SHARE_ROOTS = ['\\\\srv\\share\\ws', '\\\\wsl.localhost\\Ubuntu\\home\\u\\ws'];

/** A workspace at C:\ws: a source file, excluded files, links, and short names. */
function workspace(): FakeWinFs {
  return new FakeWinFs([
    'C:\\ws\\src\\a.ts',
    'C:\\ws\\.env',
    'C:\\ws\\cert.pem',
    'C:\\ws\\secrets\\key',
    'C:\\ws\\sp ace\\readme.md',
  ])
    .link('C:\\ws\\alias.txt', 'C:\\ws\\secrets\\key')
    .link('C:\\ws\\sp ace\\alias.txt', 'C:\\ws\\.env')
    .shortName('C:\\ws\\SECRET~1', 'C:\\ws\\secrets')
    .shortName('C:\\ws\\ENV~1', 'C:\\ws\\.env');
}

/** The workspace with `lib` linked to `Z:\\shared` on a drive mapped to `\\\\host\\share` (round 6). */
function mappedWorkspace(): FakeWinFs {
  return workspace()
    .file('Z:\\shared\\.env')
    .link('C:\\ws\\lib', 'Z:\\shared')
    .nativeGives('C:\\ws\\lib', '\\\\host\\share')
    .nativeGives('C:\\ws\\lib\\.env', '\\\\host\\share\\.env')
    .nativeGives('Z:\\shared', '\\\\host\\share');
}

/** `asRelativePath` for the given folders: relative inside one (case-insensitive), else as given. */
function relativeTo(folders: readonly string[]): (path: string) => string {
  return (path) => {
    for (const folder of folders) {
      const prefix = (folder + '\\').toLowerCase();
      if (win32.normalize(path).toLowerCase().startsWith(prefix)) {
        return win32.normalize(path).slice(prefix.length);
      }
    }
    return path;
  };
}

/** The folder calls of `folderOnShare`, asynchronous, from the fake (P13, P15). */
function folderFsOf(fs: FakeWinFs): FolderFs {
  return {
    realpathNative: (path) => Promise.resolve().then(() => fs.realpathNative(path)),
    entries: (path) => Promise.resolve().then(() => fs.entries(path)),
    readlink: (path) => Promise.resolve().then(() => fs.readlink(path)),
    resolveRootRelative: (path) => fs.resolveRootRelative(path),
  };
}

function oracleOf(
  fs: FakeWinFs,
  options = W,
  folders: readonly string[] = [WS],
  patterns: readonly string[] = PATTERNS,
): PathOracle {
  return createPathOracle({
    fs,
    patterns: () => patterns,
    options: () => options,
    folders: () => folders,
    asRelativePath: relativeTo(folders),
    gitRoots: () => folders,
  });
}

describe('network', () => {
  it('a network path reaches no file-system call, the folder realpath included', () => {
    for (const path of NETWORK) {
      const fs = workspace();
      const oracle = oracleOf(fs);
      expect(oracle.isExcludedPath(path, 'attachment'), path).toBe(true);
      expect(oracle.isExcludedPath(path, 'diff'), path).toBe(true);
      // An element's path attribute is judged by the patterns only.
      expect(oracle.isExcludedPath(path, 'element'), path).toBe(false);
      expect(oracle.realpath(path)).toBeUndefined();
      expect(oracle.isDirectory(path)).toBe(false);
      expect(oracle.readdir(path)).toBeUndefined();
      expect(fs.calls, path).toEqual([]);
    }
  });

  it('a file: URI with a host reaches no call', () => {
    const fs = workspace();
    const oracle = oracleOf(fs);
    for (const kind of ['attachment', 'diff', 'element'] as const) {
      oracle.isExcludedPath('file://evil/share/x', kind);
    }
    expect(fs.calls).toEqual([]);
  });

  it('a workspace folder on a share: no call on it, absolute local and relative candidates', () => {
    const fs = workspace();
    const oracle = oracleOf(fs, W, SHARE_ROOTS);
    for (const root of SHARE_ROOTS) {
      // A file of the share workspace: patterns only, and as an attachment it counts as excluded.
      expect(oracle.isExcludedPath(win32.join(root, '.env'), 'element')).toBe(true);
      expect(oracle.isExcludedPath(win32.join(root, 'src', 'a.ts'), 'element')).toBe(false);
      expect(oracle.isExcludedPath(win32.join(root, 'src', 'a.ts'), 'attachment')).toBe(true);
      // A relative candidate under the share root, as the tool-input checker builds it.
      expect(oracle.realpath(win32.join(root, 'src', 'a.ts'))).toBeUndefined();
      expect(oracle.isDirectory(win32.join(root, 'src'))).toBe(false);
      expect(oracle.readdir(root)).toBeUndefined();
    }
    // An absolute local candidate: looked up itself, but no share folder is resolved for it.
    expect(oracle.isExcludedPath('C:\\ws\\src\\a.ts', 'attachment')).toBe(false);
    expect(fs.networkCalls()).toEqual([]);
  });

  it('the id-only attachment lookup searches no folder while one is on a share', async () => {
    let searches = 0;
    const names = await resolveAttachmentNames(['key', 'a.ts'], {
      folders: [
        { fsPath: WS, followsSymlinks: true },
        { fsPath: SHARE_ROOTS[0]!, followsSymlinks: true },
      ],
      findFiles: () => {
        searches++;
        return Promise.resolve([]);
      },
      isExcludedPath: () => false,
      options: W,
      warn: () => {},
    });
    expect(searches).toBe(0);
    expect(names).toEqual(new Set(['key', 'a.ts'].map((name) => matchKey(name, W))));
  });

  it('a folder on a mapped drive: no folder is searched and every name is excluded', async () => {
    // Z: maps \\\\srv\\share; only the native real path of the folder shows it (review of step 3).
    const mapped = (): FakeWinFs =>
      workspace().file('Z:\\proj\\a.ts').nativeGives('Z:\\proj', '\\\\srv\\share\\proj');
    let searches = 0;
    const names = await resolveAttachmentNames(['key'], {
      folders: [
        { fsPath: WS, followsSymlinks: true },
        { fsPath: 'Z:\\proj', followsSymlinks: true },
      ],
      findFiles: () => {
        searches++;
        return Promise.resolve([]);
      },
      isExcludedPath: () => false,
      options: W,
      warn: () => {},
      fs: folderFsOf(mapped()),
    });
    expect(searches).toBe(0);
    expect(names).toEqual(new Set([matchKey('key', W)]));
    expect(await folderOnShare('Z:\\proj', folderFsOf(mapped()), W)).toBe(true);
    expect(await folderOnShare(WS, folderFsOf(mapped()), W)).toBe(false);
    const unc = mapped();
    expect(await folderOnShare('\\\\srv\\x', folderFsOf(unc), W)).toBe(true);
    expect(unc.calls).toEqual([]);
    // A real path that cannot be read counts as on a share (round 7). Off Windows nothing is read.
    expect(await folderOnShare(WS, folderFsOf(workspace().nativeThrows(WS)), W)).toBe(true);
    const posix = mapped();
    expect(await folderOnShare('/ws', folderFsOf(posix), MAC)).toBe(false);
    expect(posix.calls).toEqual([]);
  });

  it('positive controls: a workspace path is looked up, and on POSIX //x is a local path', async () => {
    const fs = workspace();
    expect(oracleOf(fs).realpath('C:\\ws\\src\\a.ts')).toBe('C:\\ws\\src\\a.ts');
    // One real-path call, after the listing of each folder (no link to a share on the way).
    expect(fs.calls).toEqual([
      'entries C:\\',
      'entries C:\\ws',
      'entries C:\\ws\\src',
      'realpathNative C:\\ws\\src\\a.ts',
    ]);
    const posixFs = workspace();
    oracleOf(posixFs, MAC, ['/ws']).realpath('//evil/share/x');
    expect(posixFs.calls).toEqual(['realpath //evil/share/x']);
    let searches = 0;
    await resolveAttachmentNames(['key'], {
      folders: [{ fsPath: '//srv/share/ws', followsSymlinks: true }],
      findFiles: () => {
        searches++;
        return Promise.resolve([]);
      },
      isExcludedPath: () => false,
      options: MAC,
      warn: () => {},
    });
    expect(searches).toBeGreaterThan(0);
  });

  it('inline: a document on a share reaches no call and is skipped only by the patterns', () => {
    const fs = workspace();
    const oracle = oracleOf(fs, W, SHARE_ROOTS);
    const realPath = (path: string): string | undefined => oracle.inlineRealPath(path);
    const doc = '\\\\srv\\share\\ws\\src\\a.ts';
    expect(inlineExcluded(doc, doc, PATTERNS, W, realPath)).toBe(false);
    const env = '\\\\srv\\share\\ws\\.env';
    expect(inlineExcluded(env, env, PATTERNS, W, realPath)).toBe(true);
    expect(fs.calls).toEqual([]);
  });

  it.skipIf(sep !== '\\')('tool inputs: a network value is excluded, a code comment kept', () => {
    const fs = workspace();
    const check = toolInputChecker({
      ...oracleOf(fs).toolDeps([WS]),
      excludedPaths: new Set(['C:\\ws\\.env', 'C:\\ws\\secrets\\key']),
      excludedPathsComplete: true,
    });
    for (const value of [...NETWORK, 'file://evil/share/x']) {
      expect(check(value, false), value).toBe(true);
    }
    expect(check('const a = 1;\n//TODO later', false)).toBe(false);
    expect(check('see //evil/share/x', false)).toBe(false);
    expect(fs.networkCalls()).toEqual([]);
    expect(fs.calls.filter((call) => call.includes('TODO'))).toEqual([]);
  });
});

describe('network: a link from the workspace to a share (review of step 3)', () => {
  /** C:\\ws with links to \\\\host\\share: direct, relative, through a chain, and in device form. */
  function linked(): FakeWinFs {
    return workspace()
      .file('\\\\host\\share\\notes.txt')
      .file('\\\\host\\share\\inner\\notes.txt')
      .link('C:\\ws\\link', '\\\\host\\share')
      .link('C:\\ws\\rel', 'link')
      .link('C:\\ws\\hop', '\\\\host\\share')
      .link('C:\\ws\\chain', 'C:\\ws\\hop\\inner')
      .link('C:\\ws\\unc', '\\\\?\\UNC\\host\\share')
      .link('C:\\ws\\jn', 'C:\\ws\\secrets');
  }
  const THROUGH = [
    'C:\\ws\\link\\notes.txt',
    'C:\\ws\\rel\\notes.txt',
    'C:\\ws\\chain\\notes.txt',
    'C:\\ws\\unc\\notes.txt',
    'C:\\ws\\src\\..\\link\\notes.txt',
    'c:/ws/LINK/notes.txt',
  ];

  it('a chat path through the link counts as excluded, and nothing follows the link', () => {
    for (const path of THROUGH) {
      const fs = linked();
      const oracle = oracleOf(fs);
      for (const kind of ['attachment', 'diff', 'element'] as const) {
        expect(oracle.isExcludedPath(path, kind), `${kind} ${path}`).toBe(true);
      }
      expect(fs.networkCalls(), path).toEqual([]);
      // The walk lists C:\ and C:\ws and reads the link; nothing else is called.
      expect(
        fs.calls.filter((call) => !/^(readlink |entries C:\\$|entries C:\\ws$)/i.test(call)),
        path,
      ).toEqual([]);
    }
  });

  it('the lookups give the unknown real path, no directory and no listing', () => {
    for (const path of [...THROUGH, 'C:\\ws\\link', 'C:\\ws\\chain']) {
      const fs = linked();
      const oracle = oracleOf(fs);
      expect(oracle.realpath(path), path).toBe(UNKNOWN_REAL_PATH);
      expect(oracle.isDirectory(path), path).toBe(false);
      expect(oracle.readdir(path), path).toBeUndefined();
      expect(oracle.inlineRealPath(path), path).toBe(UNKNOWN_REAL_PATH);
      const realPath = (given: string): string | undefined => oracle.inlineRealPath(given);
      expect(inlineExcluded('notes.txt', path, PATTERNS, W, realPath), path).toBe(true);
      const tools = oracle.toolDeps([WS]);
      expect(tools.realpath(path), path).toBe(UNKNOWN_REAL_PATH);
      expect(tools.isDirectory?.(path), path).toBe(false);
      expect(tools.readdir?.(path), path).toBeUndefined();
      expect(fs.networkCalls(), path).toEqual([]);
    }
  });

  it('a local junction is still followed; an absent path below a local folder is absent', () => {
    const fs = linked();
    const oracle = oracleOf(fs);
    expect(oracle.realpath('C:\\ws\\jn\\key')).toBe('C:\\ws\\secrets\\key');
    expect(oracle.isExcludedPath('C:\\ws\\jn\\key', 'attachment')).toBe(true);
    expect(oracle.isDirectory('C:\\ws\\jn')).toBe(true);
    expect(oracle.realpath('C:\\ws\\src\\absent.ts')).toBeUndefined();
    expect(oracle.isExcludedPath('C:\\ws\\src\\a.ts', 'attachment')).toBe(false);
    expect(fs.networkCalls()).toEqual([]);
  });

  it('a link loop, an unreadable link and a failed listing count as reaching a share', () => {
    const fs = workspace()
      .link('C:\\ws\\loop', 'C:\\ws\\loop2')
      .link('C:\\ws\\loop2', 'C:\\ws\\loop');
    expect(oracleOf(fs).realpath('C:\\ws\\loop\\x')).toBe(UNKNOWN_REAL_PATH);
    // A link the listing marks as one, whose readlink fails: nothing below it is looked up.
    const broken = workspace()
      .link('C:\\ws\\l', 'C:\\ws\\src')
      .readlinkThrows('C:\\ws\\l', 'EINVAL');
    expect(oracleOf(broken).realpath('C:\\ws\\l\\a.ts')).toBe(UNKNOWN_REAL_PATH);
    expect(broken.calls.filter((call) => call.includes('C:\\ws\\l\\'))).toEqual([]);
    const denied = workspace().entriesThrow('C:\\ws', 'EACCES');
    expect(oracleOf(denied).isDirectory('C:\\ws\\src')).toBe(false);
    expect(oracleOf(denied).isExcludedPath('C:\\ws\\src\\a.ts', 'element')).toBe(true);
  });

  it('off Windows nothing is walked', () => {
    const fs = linked();
    oracleOf(fs, MAC, ['/ws']).realpath('/ws/src/a.ts');
    expect(fs.calls).toEqual(['realpath /ws/src/a.ts']);
  });

  it.skipIf(sep !== '\\')('tool inputs through the link are excluded and reach no share', () => {
    const fs = linked();
    const check = toolInputChecker({
      ...oracleOf(fs).toolDeps([WS]),
      excludedPaths: new Set(['C:\\ws\\.env', 'C:\\ws\\secrets\\key']),
      excludedPathsComplete: true,
    });
    for (const value of ['C:\\ws\\link\\notes.txt', 'link\\notes.txt', 'C:\\ws\\link', 'link\\*']) {
      expect(check(value, false), value).toBe(true);
    }
    for (const value of ['cat link\\notes.txt', 'cat link\\*', 'ls C:\\ws\\link']) {
      expect(check(value, true), value).toBe(true);
    }
    expect(check('cat src\\a.ts', true)).toBe(false);
    expect(fs.networkCalls()).toEqual([]);
  });

  it.skipIf(sep !== '\\')('a change of folder into the link cannot be resolved', () => {
    const fs = linked();
    const tools = oracleOf(fs).toolDeps([WS]);
    // The link's real path is unknown, so the folder a later command line runs in is unknown too.
    for (const command of ['cd link', 'cd C:/ws/link', 'pushd chain', 'git -C link status']) {
      expect(commandFolders([command], tools), command).toEqual({ folders: [], unknown: true });
    }
    expect(commandFolders(['cd src'], tools)).toEqual({
      folders: ['C:\\ws\\src'],
      unknown: false,
    });
    expect(commandFolders(['cd absent'], tools)).toEqual({ folders: [], unknown: false });
    const check = toolInputChecker({
      ...tools,
      excludedPaths: new Set(['C:\\ws\\.env', 'C:\\ws\\secrets\\key']),
      excludedPathsComplete: true,
      commandFolders: [],
      foldersUnknown: commandFolders(['cd link'], tools).unknown,
    });
    expect(check('cat notes.txt', true)).toBe(true);
    expect(fs.networkCalls()).toEqual([]);
  });
});

describe('network: a workspace folder reached through a link to a share (WIN-005)', () => {
  /** C:\\root is a link to \\\\host\\share\\ws, C:\\above one to \\\\host\\share (so C:\\above\\ws). */
  function shared(): FakeWinFs {
    return workspace()
      .file('C:\\other\\x.txt')
      .file('\\\\host\\share\\ws\\src\\a.ts')
      .file('\\\\host\\share\\ws\\.env')
      .link('C:\\root', '\\\\host\\share\\ws')
      .link('C:\\above', '\\\\host\\share');
  }
  const ROOTS = ['C:\\root', 'C:\\above\\ws'];
  const OUTSIDE = 'C:\\other\\x.txt';
  /** Calls other than readlink that name a linked folder or a path below it. */
  const followed = (fs: FakeWinFs): string[] =>
    fs.calls.filter((call) => !/^readlink /.test(call) && /^\S+ c:\\(root|above)\b/i.test(call));

  it('an external local chat path resolves no linked workspace folder', () => {
    for (const root of ROOTS) {
      const fs = shared();
      const oracle = oracleOf(fs, W, [root]);
      for (const kind of ['attachment', 'diff', 'element'] as const) {
        expect(oracle.isExcludedPath(OUTSIDE, kind), `${kind} ${root}`).toBe(false);
      }
      expect(oracle.matchPath(OUTSIDE), root).toBe(OUTSIDE);
      expect(oracle.matches(OUTSIDE), root).toBe(false);
      expect(oracle.inlineRealPath(OUTSIDE), root).toBe(OUTSIDE);
      expect(oracle.toolDeps([root]).matches(OUTSIDE), root).toBe(false);
      // A file of the linked workspace: the patterns, then the link, decide.
      expect(oracle.isExcludedPath(win32.join(root, '.env'), 'attachment'), root).toBe(true);
      expect(oracle.isExcludedPath(win32.join(root, 'src', 'a.ts'), 'attachment'), root).toBe(true);
      expect(fs.networkCalls(), root).toEqual([]);
      expect(followed(fs), root).toEqual([]);
      // The walk read the link; the external path itself is still looked up.
      expect(fs.calls, root).toContain(
        `readlink ${root.startsWith('C:\\root') ? root : 'C:\\above'}`,
      );
      expect(fs.calls, root).toContain(`realpathNative ${OUTSIDE}`);
    }
  });

  it('a folder whose walk fails is not resolved', () => {
    // The folder is a link the listing marks as one, whose readlink fails.
    const fs = shared().link('C:\\broken', WS).readlinkThrows('C:\\broken', 'EACCES');
    const oracle = oracleOf(fs, W, ['C:\\broken']);
    expect(oracle.isExcludedPath(OUTSIDE, 'attachment')).toBe(false);
    expect(fs.calls).toContain('readlink C:\\broken');
    expect(fs.calls).not.toContain('realpathNative C:\\broken');
  });

  it('a local link as the folder is still resolved after its walk (H8d)', () => {
    const fs = workspace().link('C:\\lnk', 'C:\\ws');
    const oracle = oracleOf(fs, W, ['C:\\lnk']);
    // The real path of a workspace file is matched relative to the folder's real path.
    expect(oracle.matchPath('C:\\ws\\.env')).toBe('.env');
    expect(oracle.isExcludedPath('C:\\ws\\src\\a.ts', 'attachment')).toBe(false);
    expect(fs.calls.indexOf('readlink C:\\lnk')).toBeGreaterThanOrEqual(0);
    expect(fs.calls.indexOf('readlink C:\\lnk')).toBeLessThan(
      fs.calls.indexOf('realpathNative C:\\lnk'),
    );
    expect(fs.networkCalls()).toEqual([]);
  });

  it('off Windows the folder is resolved with no walk', () => {
    const fs = shared();
    expect(oracleOf(fs, MAC, ['/ws']).matchPath('/other/x.txt')).toBe('/other/x.txt');
    expect(fs.calls).toEqual(['realpath /ws']);
  });

  it('folderOnShare: a linked folder is on a share, with no realpath of it', async () => {
    for (const root of ROOTS) {
      const fs = shared();
      expect(await folderOnShare(root, folderFsOf(fs), W), root).toBe(true);
      expect(followed(fs), root).toEqual([]);
      expect(fs.networkCalls(), root).toEqual([]);
    }
    // A walk that cannot be read fails closed.
    const denied = shared().entriesThrow('C:\\', 'EACCES');
    expect(await folderOnShare(WS, folderFsOf(denied), W)).toBe(true);
    expect(denied.calls).toEqual(['entries C:\\']);
    // A local folder: its walk, then one native realpath; off Windows no call.
    const local = shared();
    expect(await folderOnShare(WS, folderFsOf(local), W)).toBe(false);
    expect(local.calls).toEqual(['entries C:\\', `realpathNative ${WS}`]);
    const posix = shared();
    expect(await folderOnShare('/ws', folderFsOf(posix), MAC)).toBe(false);
    expect(posix.calls).toEqual([]);
  });

  it('the id-only attachment lookup searches no folder while one is linked', async () => {
    for (const root of ROOTS) {
      const fs = shared();
      let searches = 0;
      const names = await resolveAttachmentNames(['key'], {
        folders: [
          { fsPath: WS, followsSymlinks: true },
          { fsPath: root, followsSymlinks: true },
        ],
        findFiles: () => {
          searches++;
          return Promise.resolve([]);
        },
        isExcludedPath: () => false,
        options: W,
        warn: () => {},
        fs: folderFsOf(fs),
      });
      expect(searches, root).toBe(0);
      expect(names, root).toEqual(new Set([matchKey('key', W)]));
      expect(followed(fs), root).toEqual([]);
    }
  });
});

describe('network: a link whose target is an NT path (round 5)', () => {
  // libuv's readlink gives `\??\GLOBALROOT\Device\Mup\host\share` and `\??\Global\UNC\host\share`
  // back raw; Windows follows both to the share. The walk must stop at the link, before any
  // `exists`, `stat`, `readdir` or realpath of it or below it, as it does for a `\\host` target.
  const FORMS = [
    '\\??\\GLOBALROOT\\Device\\Mup\\host\\share\\ws',
    '\\??\\Global\\UNC\\host\\share\\ws',
    '\\Device\\Mup\\host\\share\\ws',
  ];
  /** C:\\g is a link with the NT target; its files exist only through it. */
  const nt = (form: string): FakeWinFs =>
    workspace()
      .file('C:\\other\\x.txt')
      .file(`${form}\\x.txt`)
      .file(`${form}\\.env`)
      .link('C:\\g', form);
  /** Calls other than readlink that name C:\\g or a path below it, and any guess. */
  const followed = (fs: FakeWinFs): string[] =>
    fs.calls.filter(
      (call) => (!/^readlink /.test(call) && /^\S+ c:\\g\b/i.test(call)) || call.includes('??'),
    );

  it('a chat path and the tool lookups through the link are not followed', () => {
    for (const form of FORMS) {
      const fs = nt(form);
      const oracle = oracleOf(fs);
      for (const kind of ['attachment', 'diff', 'element'] as const) {
        expect(oracle.isExcludedPath('C:\\g\\x.txt', kind), `${kind} ${form}`).toBe(true);
      }
      expect(oracle.inlineRealPath('C:\\g\\x.txt'), form).toBe(UNKNOWN_REAL_PATH);
      const tools = oracle.toolDeps([WS]);
      expect(tools.realpath('C:\\g\\x.txt'), form).toBe(UNKNOWN_REAL_PATH);
      expect(tools.isDirectory?.('C:\\g'), form).toBe(false);
      expect(tools.readdir?.('C:\\g'), form).toBeUndefined();
      expect(followed(fs), form).toEqual([]);
      expect(fs.networkCalls(), form).toEqual([]);
      expect(fs.calls, form).toContain('readlink C:\\g');
    }
  });

  it('the link as the workspace folder: matchPath, folderOnShare and the attachment lookup', async () => {
    for (const form of FORMS) {
      const fs = nt(form);
      const oracle = oracleOf(fs, W, ['C:\\g']);
      expect(oracle.isExcludedPath('C:\\other\\x.txt', 'attachment'), form).toBe(false);
      expect(oracle.matchPath('C:\\other\\x.txt'), form).toBe('C:\\other\\x.txt');
      expect(oracle.isExcludedPath('C:\\g\\.env', 'attachment'), form).toBe(true);
      expect(await folderOnShare('C:\\g', folderFsOf(fs), W), form).toBe(true);
      let searches = 0;
      const names = await resolveAttachmentNames(['key'], {
        folders: [{ fsPath: 'C:\\g', followsSymlinks: true }],
        findFiles: () => {
          searches++;
          return Promise.resolve([]);
        },
        isExcludedPath: () => false,
        options: W,
        warn: () => {},
        fs: folderFsOf(fs),
      });
      expect(searches, form).toBe(0);
      expect(names, form).toEqual(new Set([matchKey('key', W)]));
      expect(followed(fs), form).toEqual([]);
      expect(fs.networkCalls(), form).toEqual([]);
      expect(fs.calls, form).toContain('realpathNative C:\\other\\x.txt');
    }
  });
});

describe('network: a link beside a folder with the same JS lower case (round 6)', () => {
  // NTFS keeps `Kp` (U+212A) apart from `kp`, and a case-sensitive folder keeps `LP` apart from
  // `lp`; JS lower-cases each pair to one string. The walk of the workspace folder below `kp` must
  // not stand for the link beside it. The fake compares names exactly.
  const KELVIN = '\u212A';
  const PAIRS = [
    ['kp', `${KELVIN}p`],
    ['lp', 'LP'],
  ] as const;
  const fsOf = (plain: string, link: string): FakeWinFs =>
    new FakeWinFs([`C:\\ws\\${plain}\\proj\\a.ts`, '\\\\host\\share\\f.txt'], { exact: true }).link(
      `C:\\ws\\${link}`,
      '\\\\host\\share',
    );

  it('a chat path through the link is excluded, and nothing follows the link', () => {
    for (const [plain, link] of PAIRS) {
      const fs = fsOf(plain, link);
      const oracle = oracleOf(fs, W, [`C:\\ws\\${plain}\\proj`]);
      const path = `C:\\ws\\${link}\\f.txt`;
      expect(oracle.isExcludedPath(path, 'attachment'), path).toBe(true);
      expect(fs.calls, path).toContain(`readlink C:\\ws\\${link}`);
      expect(fs.networkCalls(), path).toEqual([]);
      expect(
        fs.calls.filter((call) => !/^readlink /.test(call) && call.includes(link)),
        path,
      ).toEqual([]);
    }
  });

  it('the lookups of one checker read the link after the folder beside it', () => {
    for (const [plain, link] of PAIRS) {
      const fs = fsOf(plain, link);
      const tools = oracleOf(fs, W, [`C:\\ws\\${plain}\\proj`]).toolDeps([
        `C:\\ws\\${plain}\\proj`,
      ]);
      expect(tools.realpath(`C:\\ws\\${plain}\\proj\\a.ts`)).toBe(`C:\\ws\\${plain}\\proj\\a.ts`);
      expect(tools.realpath(`C:\\ws\\${link}\\f.txt`), link).toBe(UNKNOWN_REAL_PATH);
      expect(tools.isDirectory?.(`C:\\ws\\${link}`), link).toBe(false);
      expect(tools.readdir?.(`C:\\ws\\${link}`), link).toBeUndefined();
      expect(fs.calls, link).toContain(`readlink C:\\ws\\${link}`);
      expect(fs.networkCalls(), link).toEqual([]);
    }
  });
});

describe('network: a link to a mapped drive letter (round 6)', () => {
  // `C:\\ws\\lib` links to `Z:\\shared`, and `Z:` is mapped to `\\\\host\\share`: neither path has a
  // lexical sign of a share. The link to another drive letter stops the walk at its readlink (round
  // 9, C2); on the letter itself a lookup takes the native real path before any stat or listing,
  // and a network one counts as on a share (§9), as the realpath lookup already did.
  const MAPPED = ['C:\\ws\\lib', 'Z:\\shared'];

  it('the lookups give no directory and no listing, with no stat or readdir of it', () => {
    for (const path of MAPPED) {
      const fs = mappedWorkspace();
      const oracle = oracleOf(fs);
      const tools = oracle.toolDeps([WS]);
      expect(oracle.isDirectory(path), path).toBe(false);
      expect(oracle.readdir(path), path).toBeUndefined();
      expect(tools.isDirectory?.(path), path).toBe(false);
      expect(tools.readdir?.(path), path).toBeUndefined();
      expect(tools.realpath(path), path).toBe(UNKNOWN_REAL_PATH);
      expect(
        fs.calls.filter((call) => /^(stat|readdir) /.test(call)),
        path,
      ).toEqual([]);
    }
  });

  it('positive control: a local folder is still a directory and is listed', () => {
    const fs = mappedWorkspace();
    const tools = oracleOf(fs).toolDeps([WS]);
    expect(tools.isDirectory?.('C:\\ws\\secrets')).toBe(true);
    expect(tools.readdir?.('C:\\ws\\secrets')).toEqual(['key']);
  });
});

describe('network: a native real path that cannot be read (round 7)', () => {
  // `GetFinalPathNameByHandle` can fail on a file that still opens and reads (an SMB file below a
  // component the user may not traverse, a volume with no drive letter, some virtual or RAM-disk
  // drivers), so a local link to a mapped drive letter whose real path fails gives no sign of the
  // share. On Windows such a path is unknown: no `exists`, `stat`, `readdir` or read follows, and
  // it counts as on a share. The fake's `stat`, `readdir` and `exists` would all succeed.
  const LIB = 'C:\\ws\\lib';
  /** `C:\\ws\\lib` with a plain file in it, whose own native real path throws `code`. */
  const unreadable = (code = 'EPERM'): FakeWinFs =>
    workspace().file('C:\\ws\\lib\\notes.txt').nativeThrows(LIB, code);
  /** Calls after the native real path that name `path` itself. */
  const after = (fs: FakeWinFs, path: string): string[] =>
    fs.calls.filter(
      (call) => /^(exists|stat|readdir|realpath) /.test(call) && call.endsWith(` ${path}`),
    );

  it('the realpath lookup gives the marker with no exists call, for EPERM and for ENOENT', () => {
    for (const code of ['EPERM', 'ENOENT']) {
      const fs = unreadable(code);
      const oracle = oracleOf(fs);
      expect(oracle.realpath(LIB), code).toBe(UNKNOWN_REAL_PATH);
      expect(oracle.toolDeps([WS]).realpath(LIB), code).toBe(UNKNOWN_REAL_PATH);
      expect(fs.calls, code).toContain(`realpathNative ${LIB}`);
      expect(after(fs, LIB), code).toEqual([]);
    }
  });

  it('an absent path is still absent, with no exists call', () => {
    const fs = workspace();
    const oracle = oracleOf(fs);
    expect(oracle.realpath('C:\\ws\\src\\absent.ts')).toBeUndefined();
    expect(oracle.toolDeps([WS]).realpath('C:\\ws\\npm')).toBeUndefined();
    expect(fs.calls.filter((call) => call.startsWith('exists '))).toEqual([]);
  });

  it('isDirectory gives false and readdir undefined, with no stat or readdir of it', () => {
    const fs = unreadable();
    const oracle = oracleOf(fs);
    const tools = oracle.toolDeps([WS]);
    expect(oracle.isDirectory(LIB)).toBe(false);
    expect(oracle.readdir(LIB)).toBeUndefined();
    expect(tools.isDirectory?.(LIB)).toBe(false);
    expect(tools.readdir?.(LIB)).toBeUndefined();
    expect(after(fs, LIB)).toEqual([]);
  });

  it('inline: the document counts as excluded, with no exists call', () => {
    const fs = workspace().file('C:\\ws\\src\\locked.ts').nativeThrows('C:\\ws\\src\\locked.ts');
    const oracle = oracleOf(fs);
    expect(oracle.inlineRealPath('C:\\ws\\src\\locked.ts')).toBe(UNKNOWN_REAL_PATH);
    expect(
      inlineExcluded('src\\locked.ts', 'C:\\ws\\src\\locked.ts', PATTERNS, W, (path) =>
        oracle.inlineRealPath(path),
      ),
    ).toBe(true);
    expect(after(fs, 'C:\\ws\\src\\locked.ts')).toEqual([]);
  });

  it('a chat path whose real path fails is excluded, with no stat or readdir of it', () => {
    const fs = workspace().file('C:\\ws\\src\\locked.ts').nativeThrows('C:\\ws\\src\\locked.ts');
    const oracle = oracleOf(fs);
    for (const kind of ['attachment', 'diff', 'element'] as const) {
      expect(oracle.isExcludedPath('C:\\ws\\src\\locked.ts', kind), kind).toBe(true);
    }
    expect(fs.calls.filter((call) => /^(exists|stat|readdir|realpath) /.test(call))).toEqual([]);
  });

  it('matchPath: a workspace folder whose real path fails is not resolved, and not touched again', () => {
    // As a folder whose walk fails (WIN-005): its paths match by pattern only, and nothing after
    // the failed real path names the folder.
    const fs = workspace().file('C:\\other\\x.txt').nativeThrows(WS);
    const oracle = oracleOf(fs);
    expect(oracle.matchPath('C:\\other\\x.txt')).toBe('C:\\other\\x.txt');
    expect(oracle.isExcludedPath('C:\\other\\x.txt', 'attachment')).toBe(false);
    expect(fs.calls).toContain(`realpathNative ${WS}`);
    expect(after(fs, WS)).toEqual([]);
  });

  it('folderOnShare counts the folder as on a share; the attachment lookup searches nothing', async () => {
    for (const code of ['EPERM', 'ENOENT']) {
      const fs = workspace().nativeThrows(WS, code);
      expect(await folderOnShare(WS, folderFsOf(fs), W), code).toBe(true);
      let searches = 0;
      const names = await resolveAttachmentNames(['key', 'a.ts'], {
        folders: [{ fsPath: WS, followsSymlinks: true }],
        findFiles: () => {
          searches++;
          return Promise.resolve([]);
        },
        isExcludedPath: () => false,
        options: W,
        warn: () => {},
        fs: folderFsOf(workspace().nativeThrows(WS, code)),
      });
      expect(searches, code).toBe(0);
      expect(names, code).toEqual(new Set([matchKey('key', W), matchKey('a.ts', W)]));
    }
  });

  it('positive control and POSIX: a readable folder is local, and off Windows nothing changes', async () => {
    expect(await folderOnShare(WS, folderFsOf(workspace()), W)).toBe(false);
    const posix = new FakeWinFs(['/ws/a.ts']);
    expect(await folderOnShare('/ws', folderFsOf(posix), MAC)).toBe(false);
    expect(posix.calls).toEqual([]);
    // POSIX: a realpath that fails is an absent path, as before (no native call is made).
    const oracle = oracleOf(posix, MAC, ['/ws']);
    expect(oracle.realpath('/ws/missing')).toBeUndefined();
    expect(posix.calls.some((call) => call.startsWith('realpathNative '))).toBe(false);
  });

  it('POSIX: isDirectory and readdir ask no real path, so a failing one changes nothing', () => {
    // The fail-closed rule is for Windows only (WIN-008: POSIX behaviour does not change). Off
    // Windows the folder is stat-ed and listed as before, even when its real path would throw;
    // without the POSIX guard of the real-path check it would be no directory and have no listing.
    for (const platform of ['darwin', 'linux'] as const) {
      const fs = new FakeWinFs(['/ws/src/a.ts']).nativeThrows('/ws/src', 'EACCES');
      const oracle = oracleOf(fs, platformExcludeOptions(platform), ['/ws']);
      const tools = oracle.toolDeps(['/ws']);
      expect(oracle.isDirectory('/ws/src'), platform).toBe(true);
      expect(oracle.readdir('/ws/src'), platform).toEqual(['a.ts']);
      expect(tools.isDirectory?.('/ws/src'), platform).toBe(true);
      expect(tools.readdir?.('/ws/src'), platform).toEqual(['a.ts']);
      expect(
        fs.calls.filter((call) => call.startsWith('realpath')),
        platform,
      ).toEqual([]);
    }
  });
});

describe('network: a chat path is not looked up before its native real path (round 7)', () => {
  // A local link to a mapped drive letter (`C:\\ws\\lib` → `Z:\\shared`), or a path on the letter
  // itself, has no lexical sign of a share. On Windows the walk says whether the chat path exists
  // (it has read each component from its folder's listing): no `exists` call follows the link onto
  // the share before the native real path shows where it lands (§9). Since round 9 (C2) a link to
  // another drive letter stops the walk at its readlink, with no call on the target.
  const NOTES = 'C:\\ws\\lib\\notes.txt';
  const mapped = (): FakeWinFs =>
    mappedWorkspace()
      .file('Z:\\shared\\notes.txt')
      .nativeGives(NOTES, '\\\\host\\share\\notes.txt');

  it('through a link to a mapped drive letter: the walk stops at the readlink, no call on Z:', () => {
    for (const kind of ['attachment', 'diff', 'element'] as const) {
      const fs = mapped();
      expect(oracleOf(fs).isExcludedPath(NOTES, kind), kind).toBe(true);
      expect(
        fs.calls.filter((call) => call.startsWith('exists ')),
        kind,
      ).toEqual([]);
      expect(
        fs.calls.filter((call) => / (C:\\ws\\lib|Z:)/.test(call)),
        kind,
      ).toEqual(['readlink C:\\ws\\lib']);
    }
  });

  it('on the mapped letter itself: 3 calls for a file, 3 for an absent path (round 9 recount)', () => {
    const fs = new FakeWinFs(['C:\\ws\\src\\a.ts', 'Z:\\a\\b.txt']).nativeGives(
      'Z:\\a\\b.txt',
      '\\\\host\\share\\a\\b.txt',
    );
    const oracle = oracleOf(fs);
    const onZ = (): string[] => fs.calls.filter((call) => / Z:/.test(call));
    expect(oracle.isExcludedPath('Z:\\a\\b.txt', 'attachment')).toBe(true);
    expect(onZ()).toEqual(['entries Z:\\', 'entries Z:\\a', 'realpathNative Z:\\a\\b.txt']);
    fs.calls.length = 0;
    expect(oracle.isExcludedPath('Z:\\a\\b\\c\\d.txt', 'attachment')).toBe(true);
    expect(oracle.isExcludedPath('Z:\\a\\b\\c\\d.txt', 'element')).toBe(false);
    // Each call: the listings of Z:\\ and Z:\\a, and the probe of the missing name.
    const absent = ['entries Z:\\', 'entries Z:\\a', 'readlink Z:\\a\\b'];
    expect(onZ()).toEqual([...absent, ...absent]);
  });

  it('an absent local path: excluded as file metadata, not as an element, with no exists', () => {
    const fs = workspace();
    const oracle = oracleOf(fs);
    expect(oracle.isExcludedPath('C:\\ws\\src\\gone.ts', 'attachment')).toBe(true);
    expect(oracle.isExcludedPath('C:\\ws\\src\\gone.ts', 'element')).toBe(false);
    expect(
      fs.calls.filter((call) => /^(exists|realpath|realpathNative) .*gone/.test(call)),
    ).toEqual([]);
  });

  it('positive control: a local file is kept, and its symlinked alias of an excluded file is not', () => {
    const fs = workspace();
    const oracle = oracleOf(fs);
    expect(oracle.isExcludedPath('C:\\ws\\src\\a.ts', 'attachment')).toBe(false);
    expect(oracle.isExcludedPath('C:\\ws\\alias.txt', 'attachment')).toBe(true);
    expect(fs.calls.filter((call) => call.startsWith('exists '))).toEqual([]);
  });

  it('POSIX: exists decides, as before, with no walk', () => {
    const fs = new FakeWinFs(['/ws/a.ts']);
    const oracle = oracleOf(fs, MAC, ['/ws']);
    expect(oracle.isExcludedPath('/ws/gone.ts', 'attachment')).toBe(true);
    expect(oracle.isExcludedPath('/ws/gone.ts', 'element')).toBe(false);
    expect(fs.calls).toContain('exists /ws/gone.ts');
    expect(fs.calls.some((call) => /^(entries|lstat|readlink) /.test(call))).toBe(false);
  });
});

describe('local device paths (review of step 3)', () => {
  /** The workspace with a junction to the excluded folder. */
  const devices = (): FakeWinFs => workspace().link('C:\\ws\\jn', 'C:\\ws\\secrets');

  it('an element path in \\\\?\\ or \\\\.\\ form is judged by the local rules', () => {
    for (const path of [
      '\\\\?\\C:\\ws\\ENV~1',
      '\\\\?\\C:\\ws\\jn\\key',
      '\\\\.\\C:\\ws\\cert.pem\\.',
      '\\\\?\\C:\\ws\\alias.txt',
      '//?/C:/ws/SECRET~1/key',
    ]) {
      expect(oracleOf(devices()).isExcludedPath(path, 'element'), path).toBe(true);
    }
    expect(oracleOf(devices()).isExcludedPath('\\\\?\\C:\\ws\\src\\a.ts', 'element')).toBe(false);
  });

  it('as file metadata it still counts as excluded; other device forms reach no call', () => {
    const fs = devices();
    const oracle = oracleOf(fs);
    expect(oracle.isExcludedPath('\\\\?\\C:\\ws\\src\\a.ts', 'attachment')).toBe(true);
    expect(oracle.isExcludedPath('\\\\?\\C:\\ws\\src\\a.ts', 'diff')).toBe(true);
    expect(fs.calls).toEqual([]);
    for (const path of ['\\\\?\\UNC\\evil\\share\\x', '\\\\.\\pipe\\x', '\\\\?\\Volume{1}\\x']) {
      expect(oracle.isExcludedPath(path, 'element'), path).toBe(false);
      expect(oracle.realpath(path), path).toBeUndefined();
    }
    expect(fs.calls).toEqual([]);
  });

  it('the lookups and inline read it as the local path', () => {
    const oracle = oracleOf(devices());
    expect(oracle.realpath('\\\\?\\C:\\ws\\ENV~1')).toBe('C:\\ws\\.env');
    expect(oracle.isDirectory('\\\\.\\C:\\ws\\jn')).toBe(true);
    const realPath = (path: string): string | undefined => oracle.inlineRealPath(path);
    expect(inlineExcluded('x', '\\\\?\\C:\\ws\\ENV~1', PATTERNS, W, realPath)).toBe(true);
    expect(inlineExcluded('x', '\\\\?\\C:\\ws\\jn\\key', PATTERNS, W, realPath)).toBe(true);
    expect(inlineExcluded('x', '\\\\?\\C:\\ws\\src\\a.ts', PATTERNS, W, realPath)).toBe(false);
    expect(inlineExcluded('x', '\\\\?\\UNC\\srv\\x', PATTERNS, W, realPath)).toBe(false);
  });

  it.skipIf(sep !== '\\')('a word of a text in device form is looked up as the local path', () => {
    // The checker also looks up the word as a shell would dequote it (`\?C:wssrca.ts`), a
    // root-relative path. Under the win32 options one the walk does not read fails closed (round
    // 9), so the fake resolves it on the current drive, as `resolveOnCurrentDrive` does.
    const fs = devices();
    fs.resolveRootRelative = (path) => `C:${path}`;
    const check = toolInputChecker({
      ...oracleOf(fs).toolDeps([WS]),
      excludedPaths: new Set(['C:\\ws\\.env', 'C:\\ws\\secrets\\key']),
      excludedPathsComplete: true,
    });
    expect(check('read \\\\?\\C:\\ws\\alias.txt now', false)).toBe(true);
    expect(check('read \\\\?\\C:\\ws\\ENV~1 now', false)).toBe(true);
    expect(check('read \\\\?\\C:\\ws\\src\\a.ts now', false)).toBe(false);
  });
});

describe('Windows names of an excluded file (P5, P6)', () => {
  it('an 8.3 short name is excluded through the native real path', () => {
    const fs = workspace();
    const oracle = oracleOf(fs);
    expect(oracle.isExcludedPath('C:\\ws\\SECRET~1\\key', 'attachment')).toBe(true);
    expect(oracle.isExcludedPath('C:\\ws\\ENV~1', 'attachment')).toBe(true);
    expect(oracle.realpath('C:\\ws\\ENV~1')).toBe('C:\\ws\\.env');
    expect(oracle.matches(oracle.realpath('C:\\ws\\ENV~1')!)).toBe(true);
    expect(oracle.isExcludedPath('C:\\ws\\src\\a.ts', 'attachment')).toBe(false);
  });

  it('an existing file whose native real path fails gives the marker, which is excluded', () => {
    const fs = workspace().file('C:\\ws\\src\\locked.ts').nativeThrows('C:\\ws\\src\\locked.ts');
    const oracle = oracleOf(fs);
    expect(UNKNOWN_REAL_PATH).toContain('\u0000');
    expect(oracle.realpath('C:\\ws\\src\\locked.ts')).toBe(UNKNOWN_REAL_PATH);
    expect(oracle.matches(UNKNOWN_REAL_PATH)).toBe(true);
    expect(oracle.isExcludedPath('C:\\ws\\src\\locked.ts', 'attachment')).toBe(true);
    // An absent path is undefined, which excludes nothing by itself.
    expect(oracle.realpath('C:\\ws\\src\\absent.ts')).toBeUndefined();
  });

  it('a native real path on a share (a mapped drive) counts as excluded', () => {
    const fs = new FakeWinFs(['Z:\\x.ts']).nativeGives('Z:\\x.ts', '\\\\srv\\x.ts');
    const oracle = oracleOf(fs, W, ['Z:\\']);
    expect(oracle.realpath('Z:\\x.ts')).toBe(UNKNOWN_REAL_PATH);
    expect(oracle.isExcludedPath('Z:\\x.ts', 'attachment')).toBe(true);
    expect(fs.networkCalls()).toEqual([]);
  });

  it('a stream name, trailing dots and spaces, a drive-relative name and mixed separators', () => {
    const oracle = oracleOf(workspace());
    for (const path of [
      'C:\\ws\\.env::$DATA',
      'C:\\ws\\cert.pem.',
      'C:\\ws\\cert.pem ',
      'C:\\ws\\secrets.\\key',
      'C:.env',
      'C:\\ws/secrets\\key',
    ]) {
      expect(oracle.isExcludedPath(path, 'element'), path).toBe(true);
    }
    expect(oracle.isExcludedPath('C:\\ws\\src\\a.ts', 'element')).toBe(false);
  });

  it('a drive-relative attachment or element path counts as excluded (review of step 3)', () => {
    const fs = workspace();
    const oracle = oracleOf(fs);
    for (const path of ['C:ENV~1', 'c:SECRET~1\\key', 'C:src\\a.ts']) {
      expect(oracle.isExcludedPath(path, 'attachment'), path).toBe(true);
      expect(oracle.isExcludedPath(path, 'element'), path).toBe(true);
    }
    expect(fs.calls).toEqual([]);
    // Off Windows `C:x` is a relative name, judged by the patterns.
    expect(oracleOf(workspace(), MAC, ['/ws']).isExcludedPath('C:ENV~1', 'attachment')).toBe(false);
  });

  it('a workspace folder reached through its short name is compared by its native real path', () => {
    const fs = new FakeWinFs(['C:\\Work\\long folder name\\ws\\src\\a.ts']).shortName(
      'C:\\Work\\LONGFO~1',
      'C:\\Work\\long folder name',
    );
    const oracle = oracleOf(fs, W, ['C:\\Work\\LONGFO~1\\ws']);
    expect(oracle.matchPath('C:\\Work\\long folder name\\ws\\src\\a.ts')).toBe('src\\a.ts');
  });

  it('inline: a document whose native real path is on a share (a mapped drive) is skipped', () => {
    // The P6 rule and plan §9: a mapped drive is known only after the first call, and its real
    // path counts as excluded afterwards, so inline completion is off in such a workspace.
    const fs = new FakeWinFs(['Z:\\ws\\a.ts']).nativeGives('Z:\\ws\\a.ts', '\\\\srv\\ws\\a.ts');
    const oracle = oracleOf(fs, W, ['Z:\\ws']);
    const realPath = (path: string): string | undefined => oracle.inlineRealPath(path);
    expect(inlineExcluded('a.ts', 'Z:\\ws\\a.ts', PATTERNS, W, realPath)).toBe(true);
    expect(fs.networkCalls()).toEqual([]);
  });

  it('inline: a document opened by its short name is skipped; off Windows nothing is read', () => {
    const fs = workspace();
    const oracle = oracleOf(fs);
    const realPath = (path: string): string | undefined => oracle.inlineRealPath(path);
    expect(inlineExcluded('ENV~1', 'C:\\ws\\ENV~1', PATTERNS, W, realPath)).toBe(true);
    expect(inlineExcluded('src\\a.ts', 'C:\\ws\\src\\a.ts', PATTERNS, W, realPath)).toBe(false);
    const posixFs = workspace();
    expect(oracleOf(posixFs, MAC, ['/ws']).inlineRealPath('/ws/src/a.ts')).toBeUndefined();
    expect(posixFs.calls).toEqual([]);
  });
});

describe.skipIf(sep !== '\\')('tool inputs on Windows (P3, P7, P8)', () => {
  const excludedPaths = new Set(['C:\\ws\\.env', 'C:\\ws\\secrets\\key', 'C:\\ws\\cert.pem']);
  const checker = (patterns = PATTERNS): ((value: string, command: boolean) => boolean) =>
    toolInputChecker({
      ...oracleOf(workspace(), W, [WS], patterns).toolDeps([WS]),
      excludedPaths: patterns.length > 0 ? excludedPaths : new Set<string>(),
      excludedPathsComplete: true,
    });

  it('a glob is compared with the paths in one form', () => {
    const check = checker();
    expect(check('**/k*', false)).toBe(true);
    expect(check('secrets\\k*', false)).toBe(true);
    expect(check('src\\*.ts', false)).toBe(false);
    expect(check('C:\\ws\\.e*', false)).toBe(true);
    // An absolute glob listed from its root: only the listing finds the alias (review of step 3).
    expect(check('C:\\ws\\al*', false)).toBe(true);
    expect(check('C:\\ws\\sp ace\\al*', false)).toBe(true);
    expect(check('C:\\ws\\sp ace\\re*', false)).toBe(false);
  });

  it('a drive-relative value is read relative to the workspace', () => {
    const check = checker();
    expect(check('C:alias.txt', false)).toBe(true);
    expect(check('C:.env', false)).toBe(true);
    expect(check('C:src\\a.ts', false)).toBe(false);
    // A file: URI that decodes to a drive-relative path names no definite file (review of step 3).
    expect(check('file:///C:ENV~1', false)).toBe(true);
    expect(check('file:///C:/ws/src/a.ts', false)).toBe(false);
  });

  it('a quoted Windows path keeps its separators', () => {
    const check = checker();
    expect(check('type "C:\\ws\\sp ace\\alias.txt"', false)).toBe(true);
    expect(check('type "C:\\ws\\sp ace\\readme.md"', false)).toBe(false);
  });

  it('a command line is read on Windows too (5c)', () => {
    expect(checker()('type .e^nv', true)).toBe(true);
    expect(checker()('npm test', true)).toBe(false);
    expect(checker([])('type .e^nv', true)).toBe(false);
  });

  // The P3 and P7 filter cases of toolInput.test.ts (the triage of step 3), over the fake file
  // system so that they run under `npm run test:win32paths` too (P8 is gone since phase 5c).
  describe('the command reader with Windows paths (P3, P7)', () => {
    const deeper = new Set([...excludedPaths, 'C:\\ws\\pkg\\conf\\settings.json']);
    const reader = (): ((value: string, command: boolean) => boolean) =>
      toolInputChecker({
        ...oracleOf(
          workspace()
            .file('C:\\ws\\pkg\\conf\\settings.json')
            .link('C:\\ws\\linkdir', 'C:\\ws\\secrets'),
        ).toolDeps([WS]),
        excludedPaths: deeper,
        excludedPathsComplete: true,
      });

    it('a file: URI with a host is excluded (toolInput.test.ts, malformed URI)', () => {
      expect(reader()('file://remote-host/etc/hosts', false)).toBe(true);
    });

    it('quoted and escaped spaces, a quoted absolute path', () => {
      const check = reader();
      expect(check('cat "sp ace/alias.txt"', true)).toBe(true);
      expect(check("cat 'sp ace\\alias.txt'", false)).toBe(true);
      expect(check('cat "C:\\ws\\sp ace\\alias.txt"', false)).toBe(true);
      expect(check('cat "sp ace/missing.txt"', true)).toBe(false);
    });

    it('wildcards, also through the realpath of the fixed folder', () => {
      const check = reader();
      for (const value of [
        'cat .en?',
        'cat .[e]nv',
        'cat {.env,README.md}',
        'cat secret*\\*',
        'cat C:\\ws\\.e*',
        'cat linkdir\\*',
        'cat linkdir/*',
      ]) {
        expect(check(value, true), value).toBe(true);
      }
    });

    it('relative words and globs from an unknown folder (AC6 a)', () => {
      const check = reader();
      expect(check('cat key', true)).toBe(true);
      expect(check('cat ..\\.env', true)).toBe(true);
      expect(check('cat conf\\settings.json', true)).toBe(true);
      expect(check('cat conf/settings.json', true)).toBe(true);
      expect(check('cat settings.json', true)).toBe(true);
      expect(check('cat k*', true)).toBe(true);
      expect(check('cat ..\\secrets\\k?y', true)).toBe(true);
      expect(check('cat conf/*.json', true)).toBe(true);
      expect(check('cat conf\\*.json', true)).toBe(true);
      expect(check('cat src/*.ts', true)).toBe(false);
    });

    it('a folder linked to a mapped drive is not listed, and its words are excluded (round 6)', () => {
      const fs = mappedWorkspace();
      const check = toolInputChecker({
        ...oracleOf(fs).toolDeps([WS]),
        excludedPaths: deeper,
        excludedPathsComplete: true,
      });
      for (const value of [
        'grep -r KEY lib',
        'cat lib\\*',
        'cat lib/*',
        'cat lib\\.e*',
        'cat Z:\\shared\\*',
      ]) {
        expect(check(value, true), value).toBe(true);
      }
      expect(check('cat src\\*.ts', true)).toBe(false);
      expect(fs.calls.filter((call) => /^(stat|readdir) (C:\\ws\\lib|Z:)/i.test(call))).toEqual([]);
    });

    it('a drive-relative folder argument, and commands that are not a recursive search', () => {
      const check = reader();
      expect(check('ls C:secrets', true)).toBe(true);
      expect(check('ls C:src', true)).toBe(false);
      expect(check('grep -n K src\\a.ts', true)).toBe(false);
      expect(check('ls sec*', true)).toBe(false);
    });
  });
});

describe.skipIf(sep !== '\\')(
  'network: the tool-input checker over a folder whose native real path fails (round 7)',
  () => {
    // `C:\\ws\\lib` exists, is listed and stat()ed by the fake, but its native real path throws:
    // it may be a link to a mapped drive letter. Its words and globs count as excluded, and the
    // checker neither stats, lists nor tests the existence of it.
    const LIB = 'C:\\ws\\lib';
    const checkerOf = (fs: FakeWinFs): ((value: string, command: boolean) => boolean) =>
      toolInputChecker({
        ...oracleOf(fs).toolDeps([WS]),
        excludedPaths: new Set(['C:\\ws\\.env', 'C:\\ws\\secrets\\key', 'C:\\ws\\cert.pem']),
        excludedPathsComplete: true,
      });

    it('cat lib/*, ls lib and cd lib are excluded, with no stat, readdir or exists of lib', () => {
      for (const code of ['EPERM', 'ENOENT']) {
        const fs = workspace().file('C:\\ws\\lib\\notes.txt').nativeThrows(LIB, code);
        const check = checkerOf(fs);
        for (const value of ['cat lib/*', 'cat lib\\*', 'ls lib', 'cd lib && cat x']) {
          expect(check(value, true), `${code} ${value}`).toBe(true);
        }
        expect(
          fs.calls.filter((call) => /^(exists|stat|readdir) /.test(call) && call.endsWith(LIB)),
          code,
        ).toEqual([]);
      }
    });

    it('positive control: a readable folder is still listed and its plain files kept', () => {
      const fs = workspace().file('C:\\ws\\lib\\notes.txt');
      const check = checkerOf(fs);
      expect(check('cat lib/*', true)).toBe(false);
      expect(check('ls lib', true)).toBe(false);
      expect(check('cd lib && cat x', true)).toBe(false);
    });
  },
);

// WIN-010 (plan review round 9, docs/plans/phase-5-windows.md P13 round 9, A7 round 9): libuv's
// Windows `lstat` follows a reparse point that its `readlink` cannot read and opens what it leads
// to. The walk reads each component from its validated parent's listing (`entries`) and `readlink`
// instead. The fake records FOLLOW (and CONTACT for a share) for any call that crosses an
// `unsupported` entry, and production gets it through a proxy that records `lstat` (outside the
// seam after WIN-010) as a violation. Each case asserts a clean witness and the calls it allows.

/** The folder calls of `folderOnShare` after WIN-010, guarded; `lstat` is still served. */
function guardedFolderFs(fs: FakeWinFs): FolderFs {
  return guarded(
    {
      entries: (path: string) => Promise.resolve().then(() => fs.entries(path)),
      readlink: (path: string) => Promise.resolve().then(() => fs.readlink(path)),
      realpathNative: (path: string) => Promise.resolve().then(() => fs.realpathNative(path)),
      lstat: (path: string) => Promise.resolve().then(() => fs.lstat(path)),
      resolveRootRelative: (path: string) => fs.resolveRootRelative(path),
    },
    SEAM.folder,
    fs.witness,
  );
}

/** The oracle over the guarded fake. */
function guardedOracle(
  fs: FakeWinFs,
  options = W,
  folders: readonly string[] = [WS],
  patterns: readonly string[] = PATTERNS,
): PathOracle {
  return createPathOracle({
    fs: fs.guard(),
    patterns: () => patterns,
    options: () => options,
    folders: () => folders,
    asRelativePath: relativeTo(folders),
    gitRoots: () => folders,
  });
}

/**
 * The workspace beside the unreadable shapes in C:\\r: the volume junction that ends at a share
 * (J2), the same to `\\localhost\C$` (J3), a volume junction to a local folder (E7) and Node's UNC
 * junction (E9). `C:\\ws` keeps its readable links only.
 */
function unreadableWorkspace(): FakeWinFs {
  return workspace()
    .file('C:\\other\\x.txt')
    .file('C:\\vol\\victim\\v.txt')
    .file('C:\\r\\plain\\p.txt')
    .unsupported('C:\\r\\vol', '\\\\192.0.2.1\\x')
    .unsupported('C:\\r\\loop', '\\\\localhost\\C$\\Windows')
    .unsupported('C:\\r\\e7', 'C:\\vol\\victim')
    .nodeUncJunction('C:\\r\\e9', '192.0.2.9');
}
const UNREADABLE = ['C:\\r\\vol', 'C:\\r\\loop', 'C:\\r\\e7', 'C:\\r\\e9'];
const OUTSIDE_W010 = 'C:\\other\\x.txt';
/** The calls of the darwin and linux case at 7d1c98e (no listing, no readlink). */
const POSIX_CALLS: string[] = [
  'realpath /ws',
  'exists /r/vol/notes.txt',
  'realpath /r/vol/notes.txt',
  'realpath /ws',
  'exists /r/vol/notes.txt',
  'realpath /r/vol/notes.txt',
  'realpath /ws',
  'exists /r/vol/notes.txt',
  'realpath /r/vol/notes.txt',
  'realpath /r/vol/notes.txt',
  'stat /r/vol',
  'readdir /r/vol',
];

/** Calls on `entry` or below it, other than `readlink <entry>` (which never follows it). */
const onOrBelow = (calls: readonly string[], entry: string): string[] =>
  calls.filter((call) => {
    const path = call.slice(call.indexOf(' ') + 1).toLowerCase();
    if (call.toLowerCase() === `readlink ${entry}`.toLowerCase()) return false;
    return path === entry.toLowerCase() || path.startsWith(`${entry.toLowerCase()}\\`);
  });

/** One id-only attachment lookup over `folders`, counting the searches. */
async function lookupOf(
  fs: FakeWinFs,
  folders: readonly string[],
): Promise<{ names: ReadonlySet<string>; searches: number }> {
  let searches = 0;
  const names = await resolveAttachmentNames(['key', 'a.ts'], {
    folders: folders.map((fsPath) => ({ fsPath, followsSymlinks: true })),
    findFiles: () => {
      searches++;
      return Promise.resolve([]);
    },
    isExcludedPath: () => false,
    options: W,
    warn: () => {},
    fs: guardedFolderFs(fs),
  });
  return { names, searches };
}

describe('network: a reparse point readlink cannot read (WIN-010)', () => {
  it('as the workspace folder or a folder above it: never resolved, on a share, no search, no follow', async () => {
    for (const entry of UNREADABLE) {
      for (const root of [entry, `${entry}\\proj`]) {
        const fs = unreadableWorkspace();
        const oracle = guardedOracle(fs, W, [root]);
        const got = {
          kinds: (['attachment', 'diff', 'element'] as const).map((kind) =>
            oracle.isExcludedPath(OUTSIDE_W010, kind),
          ),
          matches: oracle.matches(OUTSIDE_W010),
          inline: oracle.inlineRealPath(OUTSIDE_W010),
          tool: oracle.toolDeps([root]).matches(OUTSIDE_W010),
          onShare: await folderOnShare(root, guardedFolderFs(fs), W),
          lookup: await lookupOf(fs, [WS, root]),
        };
        expect(report(fs.witness), root).toBe('clean');
        expect(got, root).toEqual({
          kinds: [false, false, false],
          matches: false,
          inline: OUTSIDE_W010,
          tool: false,
          onShare: true,
          lookup: { names: new Set(['key', 'a.ts'].map((name) => matchKey(name, W))), searches: 0 },
        });
        expect(onOrBelow(fs.calls, entry), root).toEqual([]);
        expect(fs.calls, root).toContain(`readlink ${entry}`);
      }
    }
  });

  it('as a chat-path component: excluded for each kind, unknown to the lookups, the document skipped', () => {
    for (const entry of UNREADABLE) {
      const fs = unreadableWorkspace();
      const oracle = guardedOracle(fs);
      const notes = `${entry}\\notes.txt`;
      const tools = oracle.toolDeps([WS]);
      const got = {
        kinds: (['attachment', 'diff', 'element'] as const).map((kind) =>
          oracle.isExcludedPath(notes, kind),
        ),
        realpath: oracle.realpath(notes),
        isDirectory: oracle.isDirectory(`${entry}\\sub`),
        readdir: oracle.readdir(entry),
        inline: oracle.inlineRealPath(notes),
        toolRealpath: tools.realpath(notes),
        toolIsDirectory: tools.isDirectory?.(entry),
        toolReaddir: tools.readdir?.(entry),
      };
      expect(report(fs.witness), entry).toBe('clean');
      expect(got, entry).toEqual({
        kinds: [true, true, true],
        realpath: UNKNOWN_REAL_PATH,
        isDirectory: false,
        readdir: undefined,
        inline: UNKNOWN_REAL_PATH,
        toolRealpath: UNKNOWN_REAL_PATH,
        toolIsDirectory: false,
        toolReaddir: undefined,
      });
      expect(onOrBelow(fs.calls, entry), entry).toEqual([]);
      expect(fs.calls, entry).toContain(`readlink ${entry}`);
    }
  });

  it.skipIf(sep !== '\\')('a glob through it is excluded with no follow', () => {
    for (const entry of UNREADABLE) {
      const fs = unreadableWorkspace();
      const check = toolInputChecker({
        ...guardedOracle(fs).toolDeps([WS]),
        excludedPaths: new Set(['C:\\ws\\.env', 'C:\\ws\\secrets\\key']),
        excludedPathsComplete: true,
      });
      const got = [check(`${entry}\\*`, false), check(`${entry}\\*.txt`, false)];
      expect(report(fs.witness), entry).toBe('clean');
      expect(got, entry).toEqual([true, true]);
      expect(onOrBelow(fs.calls, entry), entry).toEqual([]);
      expect(fs.calls, entry).toContain(`readlink ${entry}`);
    }
  });

  it('a listed link whose readlink throws ENOENT, EACCES, EPERM or UNKNOWN: excluded, unknown, no follow', () => {
    for (const code of ['ENOENT', 'EACCES', 'EPERM', 'UNKNOWN']) {
      const fs = unreadableWorkspace()
        .link('C:\\r\\l', 'C:\\ws\\src')
        .readlinkThrows('C:\\r\\l', code);
      const oracle = guardedOracle(fs);
      const got = [
        oracle.isExcludedPath('C:\\r\\l\\a.ts', 'attachment'),
        oracle.isExcludedPath('C:\\r\\l\\a.ts', 'element'),
        oracle.realpath('C:\\r\\l\\a.ts'),
        oracle.isDirectory('C:\\r\\l'),
      ];
      expect(report(fs.witness), code).toBe('clean');
      expect(got, code).toEqual([true, true, UNKNOWN_REAL_PATH, false]);
      expect(onOrBelow(fs.calls, 'C:\\r\\l'), code).toEqual([]);
      expect(fs.calls, code).toContain('readlink C:\\r\\l');
    }
  });

  it('a device entry: its readlink fails, so the paths below it are unknown', () => {
    const fs = unreadableWorkspace().device('C:\\r\\dev');
    const oracle = guardedOracle(fs);
    const got = [
      oracle.realpath('C:\\r\\dev\\x'),
      oracle.isExcludedPath('C:\\r\\dev\\x', 'attachment'),
    ];
    expect(report(fs.witness)).toBe('clean');
    expect(got).toEqual([UNKNOWN_REAL_PATH, true]);
    expect(onOrBelow(fs.calls, 'C:\\r\\dev')).toEqual([]);
    expect(fs.calls).toContain('readlink C:\\r\\dev');
  });

  it('a link to another drive letter: unknown, with no call on the target', () => {
    const fs = unreadableWorkspace().file('D:\\data\\x.txt').link('C:\\r\\d', 'D:\\data');
    const oracle = guardedOracle(fs);
    const got = [
      oracle.realpath('C:\\r\\d\\x.txt'),
      oracle.isExcludedPath('C:\\r\\d\\x.txt', 'attachment'),
    ];
    expect(report(fs.witness)).toBe('clean');
    expect(got).toEqual([UNKNOWN_REAL_PATH, true]);
    expect(fs.calls.filter((call) => /^\S+ D:/i.test(call))).toEqual([]);
    expect(fs.calls).toContain('readlink C:\\r\\d');
  });

  it('darwin and linux options: the calls of 7d1c98e, no listing and no readlink', async () => {
    for (const options of [MAC, platformExcludeOptions('linux')]) {
      const fs = unreadableWorkspace().file('/r/vol/notes.txt');
      const oracle = guardedOracle(fs, options, ['/ws']);
      for (const kind of ['attachment', 'diff', 'element'] as const) {
        oracle.isExcludedPath('/r/vol/notes.txt', kind);
      }
      oracle.realpath('/r/vol/notes.txt');
      oracle.isDirectory('/r/vol');
      oracle.readdir('/r/vol');
      const inline = oracle.inlineRealPath('/r/vol/notes.txt');
      const onShare = await folderOnShare('/r/vol', guardedFolderFs(fs), options);
      expect(report(fs.witness)).toBe('clean');
      expect({ inline, onShare }).toEqual({ inline: undefined, onShare: false });
      expect(fs.calls).toEqual(POSIX_CALLS);
    }
  });
});

describe('network: absent stops the caller (WIN-010)', () => {
  // Only `local` permits a further call on the path or below it (P13 round 9).
  it('a workspace folder that is gone is skipped by the folder loop with no real path', () => {
    const fs = unreadableWorkspace();
    const oracle = guardedOracle(fs, W, ['C:\\gone', WS]);
    const got = [oracle.isExcludedPath(OUTSIDE_W010, 'attachment'), oracle.matchPath(OUTSIDE_W010)];
    expect(report(fs.witness)).toBe('clean');
    expect(got).toEqual([false, OUTSIDE_W010]);
    // One probe per oracle call: each call takes its own memo (P13 round 9), and no real path.
    expect(
      fs.calls.filter((call) => /C:\\gone/i.test(call) && !/^entries C:\\$/.test(call)),
    ).toEqual(['readlink C:\\gone', 'readlink C:\\gone']);
  });

  it('isDirectory and readdir of an absent path: no real path, stat or listing of it', () => {
    for (const path of ['C:\\ws\\nope', 'C:\\ws\\nope\\x', 'C:\\ws\\src\\a.ts\\x']) {
      const fs = unreadableWorkspace();
      const tools = guardedOracle(fs).toolDeps([WS]);
      const got = [
        tools.isDirectory?.(path),
        tools.readdir?.(path),
        guardedOracle(fs).realpath(path),
      ];
      expect(report(fs.witness), path).toBe('clean');
      expect(got, path).toEqual([false, undefined, undefined]);
      expect(
        fs.calls.filter((call) => /^(realpath|realpathNative|stat|readdir|exists) /.test(call)),
        path,
      ).toEqual([]);
    }
  });

  it('folderOnShare: a folder that is gone counts as on a share, with no real path', async () => {
    const fs = unreadableWorkspace();
    const got = [
      await folderOnShare('C:\\gone', guardedFolderFs(fs), W),
      await folderOnShare('C:\\ws\\gone\\deeper', guardedFolderFs(fs), W),
    ];
    expect(report(fs.witness)).toBe('clean');
    expect(got).toEqual([true, true]);
    expect(fs.calls.filter((call) => call.startsWith('realpathNative '))).toEqual([]);
  });

  it('under the win32 options a path the walk does not read fails closed with no exists and no real path', () => {
    const fs = unreadableWorkspace();
    const oracle = guardedOracle(fs);
    // A root-relative path that the resolver gives back with no drive, and a drive-relative value.
    const got = {
      attachment: oracle.isExcludedPath('\\ws\\src\\a.ts', 'attachment'),
      element: oracle.isExcludedPath('\\ws\\src\\a.ts', 'element'),
      elementEnv: oracle.isExcludedPath('\\ws\\.env', 'element'),
      realpath: oracle.realpath('\\ws\\src\\a.ts'),
      driveRelative: oracle.realpath('C:src\\a.ts'),
      isDirectory: oracle.isDirectory('\\ws\\src'),
      readdir: oracle.readdir('\\ws\\src'),
    };
    expect(report(fs.witness)).toBe('clean');
    expect(fs.calls.filter((call) => call.startsWith('exists '))).toEqual([]);
    expect(
      fs.calls.filter((call) => /^(realpath|realpathNative|stat|readdir) (\\ws|C:src)/.test(call)),
    ).toEqual([]);
    expect(got).toEqual({
      attachment: true,
      element: false,
      elementEnv: true,
      realpath: UNKNOWN_REAL_PATH,
      driveRelative: UNKNOWN_REAL_PATH,
      isDirectory: false,
      readdir: undefined,
    });
  });

  it('under the win32 options a workspace folder the walk does not read is skipped by the folder loop, with no real path', () => {
    // A drive-relative folder (`C:ws`) names no drive path, so the walk does not read it.
    const fs = unreadableWorkspace();
    const oracle = guardedOracle(fs, W, ['C:ws']);
    const got = {
      match: oracle.matchPath('C:\\other\\x.txt'),
      attachment: oracle.isExcludedPath('C:\\other\\x.txt', 'attachment'),
    };
    expect(report(fs.witness)).toBe('clean');
    expect(got).toEqual({ match: 'C:\\other\\x.txt', attachment: false });
    expect(
      fs.calls.filter((call) =>
        /^(realpath|realpathNative|exists|stat|readdir|entries) C:ws/.test(call),
      ),
    ).toEqual([]);
  });

  it('folderOnShare: under the win32 options a folder the walk does not read counts as on a share, with no real path', async () => {
    const fs = unreadableWorkspace();
    expect(await folderOnShare('C:ws', guardedFolderFs(fs), W)).toBe(true);
    expect(report(fs.witness)).toBe('clean');
    expect(fs.calls).toEqual([]);
  });
});

describe('network: names that are not plain (WIN-010)', () => {
  it('positive control: a workspace path is listed folder by folder, then its native real path', () => {
    const fs = workspace();
    const real = guardedOracle(fs).realpath('C:\\ws\\src\\a.ts');
    expect(report(fs.witness)).toBe('clean');
    expect(real).toBe('C:\\ws\\src\\a.ts');
    expect(fs.calls).toEqual([
      'entries C:\\',
      'entries C:\\ws',
      'entries C:\\ws\\src',
      'realpathNative C:\\ws\\src\\a.ts',
    ]);
  });

  it('control (P6): an 8.3 name in a folder whose links are readable gives the long name', () => {
    const fs = workspace();
    const oracle = guardedOracle(fs);
    const real = oracle.realpath('C:\\ws\\ENV~1');
    const calls = [...fs.calls];
    const got = [
      real,
      oracle.isExcludedPath('C:\\ws\\SECRET~1\\key', 'attachment'),
      oracle.realpath('C:\\WS\\SRC\\a.ts'),
    ];
    expect(report(fs.witness)).toBe('clean');
    expect(calls).toEqual([
      'entries C:\\',
      'entries C:\\ws',
      'readlink C:\\ws\\ENV~1',
      'entries C:\\ws',
      'readlink C:\\ws\\alias.txt',
      'realpathNative C:\\ws\\ENV~1',
    ]);
    expect(got).toEqual(['C:\\ws\\.env', true, 'C:\\ws\\src\\a.ts']);
  });

  it('beside an unreadable reparse point an 8.3 name or another case is unknown, with no follow', () => {
    const fs = workspace().unsupported('C:\\ws\\vol', '\\\\192.0.2.1\\x');
    const oracle = guardedOracle(fs);
    const got = [
      oracle.realpath('C:\\ws\\ENV~1'),
      oracle.realpath('C:\\ws\\SRC\\a.ts'),
      oracle.isExcludedPath('C:\\ws\\SECRET~1\\key', 'attachment'),
      oracle.isExcludedPath('C:\\ws\\SRC\\a.ts', 'attachment'),
      // The exact name is listed: still the entry.
      oracle.realpath('C:\\ws\\src\\a.ts'),
    ];
    expect(report(fs.witness)).toBe('clean');
    expect(got).toEqual([UNKNOWN_REAL_PATH, UNKNOWN_REAL_PATH, true, true, 'C:\\ws\\src\\a.ts']);
    expect(onOrBelow(fs.calls, 'C:\\ws\\vol')).toEqual([]);
    expect(fs.calls).toContain('readlink C:\\ws\\vol');
  });

  it('a stream beside a readable link is unknown; in a folder with no link it is looked up', () => {
    const fs = workspace();
    const oracle = guardedOracle(fs);
    const beside = oracle.realpath('C:\\ws\\cert.pem::$DATA');
    const nativeBefore = fs.calls.filter((call) => call.startsWith('realpathNative '));
    oracle.realpath('C:\\ws\\src\\a.ts::$DATA');
    expect(report(fs.witness)).toBe('clean');
    expect(beside).toBe(UNKNOWN_REAL_PATH);
    expect(nativeBefore).toEqual([]);
    expect(fs.calls).toContain('realpathNative C:\\ws\\src\\a.ts::$DATA');
  });

  it('a missing name: absent, with the listing of its folder and one readlink', () => {
    const fs = workspace();
    const real = guardedOracle(fs).realpath('C:\\ws\\nope.ts');
    expect(report(fs.witness)).toBe('clean');
    expect(real).toBeUndefined();
    expect(fs.calls).toEqual(['entries C:\\', 'entries C:\\ws', 'readlink C:\\ws\\nope.ts']);
  });

  it('a name no entry can hold is absent with no call on it; as an element the patterns decide', () => {
    for (const name of ['a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'a\u0001b']) {
      const fs = workspace();
      const oracle = guardedOracle(fs);
      const got = [
        oracle.realpath(`C:\\ws\\${name}`),
        oracle.isExcludedPath(`C:\\ws\\${name}`, 'element'),
      ];
      expect(report(fs.witness), name).toBe('clean');
      expect(
        fs.calls.filter((call) => call.includes(name)),
        name,
      ).toEqual([]);
      expect(got, name).toEqual([undefined, false]);
    }
  });

  it('a lone surrogate, U+FFFD and .asar names are unknown with no call on them', () => {
    const fs = workspace().file('C:\\ws\\a\uFFFDb\\x.ts').file('C:\\ws\\x.asar\\y.ts');
    const oracle = guardedOracle(fs);
    const cases = [
      ['C:\\ws\\a\uD800b\\x.ts', 'a\uD800b'],
      ['C:\\ws\\a\uFFFDb\\x.ts', 'a\uFFFDb'],
      ['C:\\ws\\x.asar\\y.ts', 'x.asar'],
      ['C:\\ws\\X.Asar\\y.ts', 'X.Asar'],
    ] as const;
    const got = cases.map(([path]) => [
      oracle.realpath(path),
      oracle.isExcludedPath(path, 'attachment'),
    ]);
    expect(report(fs.witness)).toBe('clean');
    for (const [, name] of cases) {
      expect(
        fs.calls.filter((call) => call.includes(name)),
        name,
      ).toEqual([]);
    }
    expect(got).toEqual(cases.map(() => [UNKNOWN_REAL_PATH, true]));
  });
});

// P16 (step 7b, owner delegation 2026-11-14; rows A43, round 8 and round 9): with
// `search.followSymlinks` on, VS Code's search follows links, so Magipilot's own index build and
// id-only lookup could make it contact a share through a link in a workspace folder. On `win32`
// each such folder is scanned first (`scanFolderLinks`, through `searchRefused`). While any folder
// is refused, the id-only lookup searches no folder and counts every name as excluded, with a fixed
// event; the content index leaves the refused folder out (`indexSearchFolders`), counts it
// (`linkRefused`) and cuts the discovery. One scan, no variant and no `lstat` (round 9): the fake is
// guarded, so a call outside `FolderFs` and `ScanFs`, a follow or a contact fails the case.
//
// The call shapes these cases fix for commit 2:
// - `searchRefused(folder, fs | undefined, options, scan?)`: whether P16 refuses the folder;
// - `indexSearchFolders({ folders, fsPath, followsSymlinks, fs?, options, scan? })` gives
//   `{ folders, linkRefused, cut }`;
// - `resolveAttachmentNames` takes `scan?` in its lookup;
// - `scan` is the caps (`ScanConfig`), `SCAN_MAX_DIRS` and `SCAN_MAX_ENTRIES` when left out.
const LINUX = platformExcludeOptions('linux');
const LINK_WARN = 'binary attachments removed: a workspace folder holds a link out of it';
const EVERY_NAME = new Set(['key', 'a.ts'].map((name) => matchKey(name, W)));
const scanOf = (caps: Partial<ScanConfig> = {}): ScanConfig => ({
  maxDirs: Infinity,
  maxEntries: Infinity,
  // Round 16: the link analysis's bounds are part of the scan's required config.
  maxLinkNodes: Infinity,
  maxLinkEdges: Infinity,
  maxLinkChain: Infinity,
  ...caps,
});

/** C:\\ws (a secret, a source file, folders three deep) and folders beside it. */
function scanWorkspace(): ScanTree {
  return new ScanTree([
    'C:\\ws\\.env',
    'C:\\ws\\src\\a.ts',
    'C:\\ws\\secrets\\key',
    'C:\\ws\\a\\b\\c.ts',
    'C:\\other\\src\\o.ts',
    'C:\\outside\\o.txt',
    'C:\\elsewhere\\e.txt',
  ]);
}

/** A link's folder at depth 1 and at depth 3 of `C:\\ws`. */
const LINK_DEPTHS: readonly (readonly [number, string])[] = [
  [1, WS],
  [3, 'C:\\ws\\a\\b'],
];

/**
 * The targets out of the folder (A43). From depth 3 the literal `..\\..\\outside` names
 * `C:\\ws\\outside`, inside the folder, so there the relative target climbs one more folder.
 */
function targetsOut(depth: number): string[] {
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

/**
 * Each workspace with a link out of `C:\\ws` that A43 lists (round 8 and round 9). A43's
 * "as a directory link and as a file link": on the fakes the two kinds differ by entry name only.
 * The scan never asks a link's own type: it reads the listing, and A44a's check on the VM showed
 * the listing marking a directory symlink and a file symlink alike as a link (review log, "A43 case
 * shapes, one deviation" and A44a's table). The real-disk describe makes each kind with its type.
 */
function refusedWorkspaces(): { label: string; make: () => ScanTree; entry?: string }[] {
  const out: { label: string; make: () => ScanTree; entry?: string }[] = [];
  for (const [depth, folder] of LINK_DEPTHS) {
    for (const target of targetsOut(depth)) {
      for (const kind of ['dir', 'file'] as const) {
        const entry = win32.join(folder, `${kind}link`);
        out.push({
          label: `depth ${depth} ${kind} link to ${target}`,
          make: () => scanWorkspace().link(entry, target),
          entry,
        });
      }
    }
  }
  out.push({
    label: 'a link whose readlink throws',
    make: () => scanWorkspace().link('C:\\ws\\a\\l', 'C:\\ws\\src').unreadableLink('C:\\ws\\a\\l'),
    entry: 'C:\\ws\\a\\l',
  });
  out.push({
    label: 'a listing below the folder that throws EACCES',
    make: () => scanWorkspace().throws('entries', 'C:\\ws\\a\\b', 'EACCES'),
  });
  // Round 9: a listed link whose readlink throws, by code, and the unsupported fixture of A7.
  for (const code of ['EINVAL', 'ENOENT', 'EACCES', 'UNKNOWN']) {
    out.push({
      label: `a listed link whose readlink throws ${code}`,
      make: () => scanWorkspace().unsupported('C:\\ws\\a\\l', 'C:\\ws\\src', { code }),
      entry: 'C:\\ws\\a\\l',
    });
  }
  for (const [shape, target] of [
    ['a volume junction to a share', '\\\\192.0.2.1\\x'],
    ['a volume junction to \\\\localhost\\C$', '\\\\localhost\\C$\\Windows'],
    ['a volume junction to a local folder', 'C:\\outside'],
  ] as const) {
    out.push({
      label: shape,
      make: () => scanWorkspace().unsupported('C:\\ws\\a\\vol', target),
      entry: 'C:\\ws\\a\\vol',
    });
  }
  out.push({
    label: "Node's junction to a UNC target",
    make: () => scanWorkspace().nodeUncJunction('C:\\ws\\a\\unc', '192.0.2.9'),
    entry: 'C:\\ws\\a\\unc',
  });
  out.push({
    label: 'a device entry whose readlink throws',
    make: () => scanWorkspace().device('C:\\ws\\a\\dev'),
    entry: 'C:\\ws\\a\\dev',
  });
  out.push({
    label: 'an unknown-type entry whose readlink throws',
    make: () => scanWorkspace().file('C:\\ws\\a\\odd').listAs('C:\\ws\\a\\odd', 'unknown'),
    entry: 'C:\\ws\\a\\odd',
  });
  for (const [label, entry, make] of [
    ['a folder named with U+FFFD', 'C:\\ws\\a\uFFFDb', (t: ScanTree) => t.dir('C:\\ws\\a\uFFFDb')],
    ['a folder named x.asar', 'C:\\ws\\a\\x.asar', (t: ScanTree) => t.dir('C:\\ws\\a\\x.asar')],
    [
      'a link named y.asar',
      'C:\\ws\\y.asar',
      (t: ScanTree) => t.link('C:\\ws\\y.asar', 'C:\\ws\\src'),
    ],
  ] as const) {
    out.push({ label, make: () => make(scanWorkspace()), entry });
  }
  // The segment rule for relative targets (round 8): both normalise to C:\\ws\\x, inside.
  for (const target of ['..\\ws\\x', 'sub\\..\\x']) {
    out.push({
      label: `the segment rule: a depth-1 link to ${target}`,
      make: () => scanWorkspace().dir('C:\\ws\\sub').file('C:\\ws\\x').link('C:\\ws\\rel', target),
      entry: 'C:\\ws\\rel',
    });
  }
  return out;
}

/**
 * The calls of the scan: every call but the walk and the real path that `folderOnShare` makes
 * before it (the listing of the drive root and the folder's native real path).
 */
const scanPart = (calls: readonly string[]): string[] =>
  calls.filter(
    (call) => !/^entries [A-Za-z]:\\$/.test(call) && !call.startsWith('realpathNative '),
  );

/** Calls on `entry` or below it, other than its one `readlink`. */
const onOrBelowEntry = (calls: readonly string[], entry: string): string[] =>
  calls.filter((call) => {
    const path = call.slice(call.indexOf(' ') + 1);
    return call !== `readlink ${entry}` && (path === entry || path.startsWith(`${entry}\\`));
  });

/**
 * One id-only lookup: the folders searched, the names excluded, the events. The lookup object is
 * built before the call, so that its `scan` field (commit 2) type-checks before commit 2 too.
 */
async function p16Lookup(
  folders: readonly string[],
  options: ExcludeOptions,
  fs: FolderFs | undefined,
  scan: ScanConfig | undefined,
  followsSymlinks = true,
): Promise<{ searched: number[]; names: ReadonlySet<string>; warnings: string[] }> {
  const searched: number[] = [];
  const warnings: string[] = [];
  const lookup = {
    folders: folders.map((fsPath) => ({ fsPath, followsSymlinks })),
    findFiles: (folder: number) => {
      searched.push(folder);
      const root = folders[folder]!;
      const join = (...parts: string[]): string =>
        root.includes('\\') ? win32.join(root, ...parts) : [root, ...parts].join('/');
      return Promise.resolve([
        { scheme: 'file', fsPath: join('secrets', 'key') },
        { scheme: 'file', fsPath: join('src', 'a.ts') },
      ]);
    },
    isExcludedPath: (path: string) => path.includes('secrets'),
    options,
    warn: (event: string) => warnings.push(event),
    fs,
    // Left out, the lookup runs on the production caps.
    ...(scan !== undefined ? { scan } : {}),
  };
  const names = await resolveAttachmentNames(['key', 'a.ts'], lookup);
  return { searched: [...new Set(searched)], names, warnings };
}

/** One index choice over `folders` (each folder its own path); no `scan`: the production caps. */
const indexFull = (
  folders: readonly string[],
  fs: FolderFs | undefined,
  options: ExcludeOptions,
  scan: ScanConfig | undefined,
  followsSymlinks: (folder: string) => boolean = () => true,
) =>
  indexSearchFolders({
    folders,
    fsPath: (folder: string) => folder,
    followsSymlinks,
    ...(fs !== undefined ? { fs } : {}),
    options,
    ...(scan !== undefined ? { scan } : {}),
  });

/**
 * The fields of commit 2 (`folders`, `linkRefused`, `cut`), whose meaning stays (round 14). Commit
 * 2b adds the coverage words and the meta beside them (`reasons`, `refusedDepth`, `linkGraph`); the
 * cases of commit 2 compare only their own fields, the round 14 cases below the rest.
 */
const indexOf = async (
  ...args: Parameters<typeof indexFull>
): Promise<{ folders: string[]; linkRefused: number; cut: boolean }> => {
  const { folders, linkRefused, cut } = await indexFull(...args);
  return { folders, linkRefused, cut };
};

describe("network: a link that VS Code's search would follow (P16)", () => {
  it.each(refusedWorkspaces().map((one) => [one.label, one] as const))(
    'the lookup refuses: %s: no findFiles call, every name excluded, the fixed event, only scan calls in the folder',
    async (_label, { make, entry }) => {
      const tree = make();
      const result = await p16Lookup([WS], W, tree.guard(SEAM.folderScan), scanOf());
      expect(result.searched).toEqual([]);
      expect(result.names).toEqual(EVERY_NAME);
      expect(result.warnings).toEqual([LINK_WARN]);
      expect(report(tree.witness)).toBe('clean');
      expect(scanViolations(scanPart(tree.calls), tree, WS)).toEqual([]);
      // No call names a path outside the folder, other than the walk of the drive root.
      expect(
        tree.calls.filter(
          (call) =>
            !call.includes(`${WS}\\`) && !call.endsWith(` ${WS}`) && call !== 'entries C:\\',
        ),
      ).toEqual([]);
      if (entry !== undefined) expect(onOrBelowEntry(tree.calls, entry)).toEqual([]);
    },
  );

  it('searchRefused is true for each workspace of the lookup cases', async () => {
    const got: string[] = [];
    for (const { label, make } of refusedWorkspaces()) {
      const tree = make();
      if ((await searchRefused(WS, tree.guard(SEAM.folderScan), W, scanOf())) !== true) {
        got.push(label);
      }
      expect(report(tree.witness), label).toBe('clean');
      expect(scanViolations(scanPart(tree.calls), tree, WS), label).toEqual([]);
    }
    expect(got, 'not refused').toEqual([]);
  });

  it('the content index leaves a refused folder out, counts it in linkRefused and cuts the discovery', async () => {
    for (const { label, make } of refusedWorkspaces()) {
      const tree = make();
      const index = await indexOf([WS], tree.guard(SEAM.folderScan), W, scanOf());
      expect(index, label).toEqual({ folders: [], linkRefused: 1, cut: true });
      expect(report(tree.witness), label).toBe('clean');
      expect(scanViolations(scanPart(tree.calls), tree, WS), label).toEqual([]);
      const discovery = await indexDiscovery(
        [],
        { cut: false, workspaceFolders: 1, searchedFolders: index.folders.length },
        tree.guard(SEAM.folderScan),
        W,
      );
      expect(discovery.cut, label).toBe(true);
    }
  });

  it('two folders, one refused: the lookup searches neither folder', async () => {
    const tree = scanWorkspace().link('C:\\ws\\link', '\\\\host\\share\\x');
    const lookup = await p16Lookup([WS, 'C:\\other'], W, tree.guard(SEAM.folderScan), scanOf());
    expect(lookup.searched).toEqual([]);
    expect(lookup.names).toEqual(EVERY_NAME);
    expect(lookup.warnings).toEqual([LINK_WARN]);
    expect(report(tree.witness)).toBe('clean');
  });

  it('two folders, one refused: the index still searches the other folder', async () => {
    const tree = scanWorkspace().link('C:\\ws\\link', '\\\\host\\share\\x');
    const index = await indexOf([WS, 'C:\\other'], tree.guard(SEAM.folderScan), W, scanOf());
    expect(index).toEqual({ folders: ['C:\\other'], linkRefused: 1, cut: true });
    expect(report(tree.witness)).toBe('clean');
  });

  // The same two folders with the refused one second: every folder is scanned, not only the first.
  it('two folders, the refused one second: the lookup searches neither folder', async () => {
    const tree = scanWorkspace().link('C:\\ws\\link', '\\\\host\\share\\x');
    const lookup = await p16Lookup(['C:\\other', WS], W, tree.guard(SEAM.folderScan), scanOf());
    expect(lookup.searched).toEqual([]);
    expect(lookup.names).toEqual(EVERY_NAME);
    expect(lookup.warnings).toEqual([LINK_WARN]);
    expect(report(tree.witness)).toBe('clean');
  });

  it('two folders, the refused one second: the index still searches the first folder', async () => {
    const tree = scanWorkspace().link('C:\\ws\\link', '\\\\host\\share\\x');
    const index = await indexOf(['C:\\other', WS], tree.guard(SEAM.folderScan), W, scanOf());
    expect(index).toEqual({ folders: ['C:\\other'], linkRefused: 1, cut: true });
    expect(report(tree.witness)).toBe('clean');
  });

  /** A tree whose `Z:\\proj` is a mapped drive (its native real path is a share). */
  const withShare = (): ScanTree =>
    scanWorkspace()
      .file('Z:\\proj\\a.ts')
      .link('Z:\\proj\\link', '\\\\host\\share\\x')
      .nativeGives('Z:\\proj', '\\\\srv\\share\\proj');
  /** Calls that list or read anything in `folder` (its own walk and real path are allowed). */
  const scannedIn = (calls: readonly string[], folder: string): string[] =>
    calls.filter((call) => call.includes(`${folder}\\`) || call.startsWith(`entries ${folder}`));

  it('control: the lookup never scans a folder on a share (it is refused before any scan)', async () => {
    for (const folder of ['\\\\srv\\share\\ws', 'Z:\\proj']) {
      const tree = withShare();
      const lookup = await p16Lookup([WS, folder], W, tree.guard(SEAM.folderScan), scanOf());
      expect(lookup.searched, folder).toEqual([]);
      expect(lookup.names, folder).toEqual(EVERY_NAME);
      expect(scannedIn(tree.calls, folder), folder).toEqual([]);
      expect(report(tree.witness), folder).toBe('clean');
    }
  });

  it('the index never scans a folder on a share: left out, not counted as a link refusal', async () => {
    for (const folder of ['\\\\srv\\share\\ws', 'Z:\\proj']) {
      const tree = withShare();
      const index = await indexOf([WS, folder], tree.guard(SEAM.folderScan), W, scanOf());
      expect(index, folder).toEqual({ folders: [WS], linkRefused: 0, cut: true });
      expect(scannedIn(tree.calls, folder), folder).toEqual([]);
      expect(report(tree.witness), folder).toBe('clean');
    }
  });

  // (round 14) (owner delegation, 2026-11-15) Superseded in part: a folder with the setting off was
  // not scanned. On win32 it is now scanned for content coverage (the detection scan) and keeps its
  // search: the second build below lists it again, and its link out makes coverage incomplete with
  // `link`, while it stays in the searched folders and is not counted in `linkRefused`.
  it('the index: a folder with search.followSymlinks off keeps its search and is scanned for coverage (round 14), and the setting is read in each build', async () => {
    const tree = scanWorkspace().link('C:\\ws\\link', '\\\\host\\share\\x');
    let follows = true;
    let reads = 0;
    const reader = (): boolean => {
      reads++;
      return follows;
    };
    const fs = tree.guard(SEAM.folderScan);
    expect(await indexOf([WS], fs, W, scanOf(), reader)).toEqual({
      folders: [],
      linkRefused: 1,
      cut: true,
    });
    expect(reads).toBeGreaterThan(0);
    const first = reads;
    const scanned = tree.calls.filter((call) => call.startsWith(`entries ${WS}`)).length;
    // The reader's answer flips between the builds: the second build follows the new value. With
    // the setting off, findFiles follows no link there, so the folder keeps its search; on win32 it
    // is scanned again, for coverage only.
    follows = false;
    const off = await indexFull([WS], fs, W, scanOf(), reader);
    expect({ folders: off.folders, linkRefused: off.linkRefused, cut: off.cut }).toEqual({
      folders: [WS],
      linkRefused: 0,
      cut: false,
    });
    expect(reads).toBeGreaterThan(first);
    expect(tree.calls.filter((call) => call.startsWith(`entries ${WS}`)).length).toBeGreaterThan(
      scanned,
    );
    expect(off.reasons).toEqual(['link']);
    expect(report(tree.witness)).toBe('clean');
  });

  it('control: the lookup with search.followSymlinks off in any folder makes no scan call and excludes every name (FOLLOWUP-I005)', async () => {
    const tree = scanWorkspace().link('C:\\ws\\link', '\\\\host\\share\\x');
    const lookup = await p16Lookup([WS], W, tree.guard(SEAM.folderScan), scanOf(), false);
    expect(lookup.searched).toEqual([]);
    expect(lookup.names).toEqual(EVERY_NAME);
    expect(lookup.warnings).toEqual(['binary attachments removed: search.followSymlinks is off']);
    expect(scanPart(tree.calls)).toEqual([]);
    expect(report(tree.witness)).toBe('clean');
  });

  /**
   * A20's alias shape, a relative `.env.short`, a junction to a subfolder (A43's controls). P16's
   * fallback (c), provisional (trigger (c) fired at ce596f5, 2026-11-15; it goes to the plan
   * reviewer with the cases it flips): in the on mode only a link to a listed plain file passes, so
   * the junction to a subfolder refuses the folder (`link`); the two file links alone would pass.
   */
  const controls = (): ScanTree =>
    scanWorkspace()
      .link('C:\\ws\\alias.txt', 'C:\\ws\\secrets\\key')
      .link('C:\\ws\\.env.short', '.env')
      .link('C:\\ws\\a\\jn', 'C:\\ws\\a\\b');

  it('control: an alias inside, a relative .env.short and a junction to a subfolder: fallback (c) refuses the lookup (the junction leads to a folder); with the file links alone it searches', async () => {
    const tree = controls();
    const lookup = await p16Lookup([WS], W, tree.guard(SEAM.folderScan), scanOf());
    expect(lookup.searched).toEqual([]);
    expect(lookup.names).toEqual(EVERY_NAME);
    expect(lookup.warnings).toEqual([LINK_WARN]);
    expect(report(tree.witness)).toBe('clean');
    expect(scanViolations(scanPart(tree.calls), tree, WS)).toEqual([]);
    const files = scanWorkspace()
      .link('C:\\ws\\alias.txt', 'C:\\ws\\secrets\\key')
      .link('C:\\ws\\.env.short', '.env');
    const kept = await p16Lookup([WS], W, files.guard(SEAM.folderScan), scanOf());
    expect(kept.searched).toEqual([0]);
    expect(kept.names).toEqual(new Set([matchKey('key', W)]));
    expect(kept.warnings).toEqual([]);
    expect(report(files.witness)).toBe('clean');
    expect(scanViolations(scanPart(tree.calls), tree, WS)).toEqual([]);
  });

  it('control: fallback (c) refuses the same folder (searchRefused) and the index leaves it out, cut', async () => {
    expect(await searchRefused(WS, controls().guard(SEAM.folderScan), W, scanOf())).toBe(true);
    const tree = controls();
    expect(await indexOf([WS], tree.guard(SEAM.folderScan), W, scanOf())).toEqual({
      folders: [],
      linkRefused: 1,
      cut: true,
    });
    expect(report(tree.witness)).toBe('clean');
    // Fallback (c)'s meta (round 19, Codex Q2): exactly link, and the keys linkGraph and
    // refusedDepth absent from the index's answer. The file links alone keep the folder, no word.
    const full = await indexFull([WS], controls().guard(SEAM.folderScan), W, scanOf());
    expect(full.reasons).toEqual(['link']);
    expect(full).not.toHaveProperty('linkGraph');
    expect(full).not.toHaveProperty('refusedDepth');
    const files = scanWorkspace()
      .link('C:\\ws\\alias.txt', 'C:\\ws\\secrets\\key')
      .link('C:\\ws\\.env.short', '.env');
    const kept = await indexFull([WS], files.guard(SEAM.folderScan), W, scanOf());
    expect(kept).toMatchObject({ folders: [WS], linkRefused: 0, cut: false, reasons: [] });
    expect(kept).not.toHaveProperty('linkGraph');
    expect(kept).not.toHaveProperty('refusedDepth');
  });

  it.each([
    [
      'the segment rule: from a depth-3 link, ..\\x stays inside',
      () => scanWorkspace().file('C:\\ws\\a\\x').link('C:\\ws\\a\\b\\up', '..\\x'),
    ],
    [
      'a listing below the folder that throws ENOENT (the folder is gone)',
      () => scanWorkspace().throws('entries', 'C:\\ws\\a\\b', 'ENOENT'),
    ],
  ] as const)('control: %s: the lookup searches', async (_label, make) => {
    const tree = make();
    const lookup = await p16Lookup([WS], W, tree.guard(SEAM.folderScan), scanOf());
    expect(lookup.searched).toEqual([0]);
    expect(lookup.warnings).toEqual([]);
    expect(report(tree.witness)).toBe('clean');
  });

  /** C:\\ws, C:\\ws\\a and C:\\ws\\a\\b: three folders to read. */
  const three = (): ScanTree => new ScanTree(['C:\\ws\\a\\b\\c.ts']);

  it('an injected cap of 2 folders with 3 to read: the lookup is refused, with no findFiles call', async () => {
    const lookup = await p16Lookup([WS], W, three().guard(SEAM.folderScan), scanOf({ maxDirs: 2 }));
    expect(lookup.searched).toEqual([]);
    expect(lookup.names).toEqual(EVERY_NAME);
    expect(lookup.warnings).toEqual([LINK_WARN]);
  });

  it('control: a cap of 3 folders with 3 to read: the lookup searches', async () => {
    const lookup = await p16Lookup([WS], W, three().guard(SEAM.folderScan), scanOf({ maxDirs: 3 }));
    expect(lookup.searched).toEqual([0]);
  });

  it('an injected cap of 2 folders with 3 to read: searchRefused, and the index leaves the folder out', async () => {
    const capped = scanOf({ maxDirs: 2 });
    expect(await searchRefused(WS, three().guard(SEAM.folderScan), W, capped)).toBe(true);
    expect(await indexOf([WS], three().guard(SEAM.folderScan), W, capped)).toEqual({
      folders: [],
      linkRefused: 1,
      cut: true,
    });
  });

  it('the production caps: SCAN_MAX_DIRS 36000 and SCAN_MAX_ENTRIES 320000 (P16, round 8)', () => {
    expect({ SCAN_MAX_DIRS, SCAN_MAX_ENTRIES }).toEqual({
      SCAN_MAX_DIRS: 36_000,
      SCAN_MAX_ENTRIES: 320_000,
    });
  });

  /**
   * C:\\ws listing `dirs` empty plain folders and `files` plain files, built on demand: a ScanTree
   * this large would be slow, since each of its listings reads every path it holds. The drive root
   * lists `ws` as a folder (the walk of `folderOnShare`); no entry is a link.
   */
  function wideFs(dirs: number, files: number): FolderFs {
    const no = (): boolean => false;
    const yes = (): boolean => true;
    const wide = [
      ...Array.from({ length: dirs }, (_, i) => ({
        name: `d${i}`,
        isFile: no,
        isDirectory: yes,
        isSymbolicLink: no,
      })),
      ...Array.from({ length: files }, (_, i) => ({
        name: `f${i}`,
        isFile: yes,
        isDirectory: no,
        isSymbolicLink: no,
      })),
    ];
    return {
      entries: (path: string) => {
        if (path === 'C:\\') {
          return Promise.resolve([
            { name: 'ws', isFile: no, isDirectory: yes, isSymbolicLink: no },
          ]);
        }
        if (path === WS) return Promise.resolve(wide);
        if (path.startsWith(`${WS}\\`)) return Promise.resolve([]);
        return Promise.reject(Object.assign(new Error(`ENOENT ${path}`), { code: 'ENOENT' }));
      },
      readlink: (path: string) =>
        Promise.reject(Object.assign(new Error(`EINVAL ${path}`), { code: 'EINVAL' })),
      realpathNative: (path: string) => Promise.resolve(path),
      resolveRootRelative: (path: string) => path,
    };
  }

  // No `scan` passed: searchRefused, the lookup and the index run on SCAN_MAX_DIRS and
  // SCAN_MAX_ENTRIES (the path both production callers take). One folder or one entry more than a
  // cap refuses; the same tree with no caps does not.
  it.each([
    ['folders', SCAN_MAX_DIRS, 0],
    ['entries', 0, SCAN_MAX_ENTRIES + 1],
  ] as const)(
    'with no scan passed, one more than the production cap of %s refuses: searchRefused, the lookup and the index',
    async (_label, dirs, files) => {
      expect(await searchRefused(WS, wideFs(dirs, files), W)).toBe(true);
      const lookup = await p16Lookup([WS], W, wideFs(dirs, files), undefined);
      expect(lookup.searched).toEqual([]);
      expect(lookup.warnings).toEqual([LINK_WARN]);
      expect(await indexOf([WS], wideFs(dirs, files), W, undefined)).toEqual({
        folders: [],
        linkRefused: 1,
        cut: true,
      });
      // Control: the same tree with no caps is not refused.
      expect(await searchRefused(WS, wideFs(dirs, files), W, scanOf())).toBe(false);
    },
    60_000,
  );

  it.each([
    ['folders', SCAN_MAX_DIRS - 1, 0],
    ['entries', 0, SCAN_MAX_ENTRIES],
  ] as const)(
    'control: with no scan passed, a tree at the production cap of %s is searched',
    async (_label, dirs, files) => {
      expect(await searchRefused(WS, wideFs(dirs, files), W)).toBe(false);
      const lookup = await p16Lookup([WS], W, wideFs(dirs, files), undefined);
      expect(lookup.searched).toEqual([0]);
      expect(await indexOf([WS], wideFs(dirs, files), W, undefined)).toEqual({
        folders: [WS],
        linkRefused: 0,
        cut: false,
      });
    },
    60_000,
  );

  // With no fs the lookup refuses at the scan step, so with P16's event; the index counts the
  // folder in linkRefused before it reads the folder's setting. Both are readings of the build
  // (commit 2 build report, deviations) that A43's "A `win32` call with no `fs`: refused" allows.
  it('a win32 lookup with no fs is refused: no findFiles call, every name excluded, the fixed event', async () => {
    const lookup = await p16Lookup([WS], W, undefined, scanOf());
    expect(lookup.searched).toEqual([]);
    expect(lookup.names).toEqual(EVERY_NAME);
    expect(lookup.warnings).toEqual([LINK_WARN]);
  });

  it('a win32 call with no fs: searchRefused, and the index searches no folder and counts it in linkRefused', async () => {
    expect(await searchRefused(WS, undefined, W, scanOf())).toBe(true);
    expect(await indexOf([WS], undefined, W, scanOf())).toEqual({
      folders: [],
      linkRefused: 1,
      cut: true,
    });
  });

  it('a win32 index call with no fs refuses the folder before its search.followSymlinks is read', async () => {
    let reads = 0;
    const reader = (): boolean => {
      reads++;
      return false;
    };
    expect(await indexOf([WS], undefined, W, scanOf(), reader)).toEqual({
      folders: [],
      linkRefused: 1,
      cut: true,
    });
    expect(reads).toBe(0);
  });

  it('control: darwin and linux options: the lookup makes no scan call and searches as today', async () => {
    for (const options of [MAC, LINUX]) {
      const tree = new ScanTree(['/ws/a.ts']).link('/ws/l', '//host/share');
      const lookup = await p16Lookup(
        ['/ws'],
        options,
        tree.guard(SEAM.folderScan),
        scanOf({ maxDirs: 0 }),
      );
      expect(lookup.searched).toEqual([0]);
      expect(tree.calls.filter((call) => /^(entries|readdir|lstat|readlink) /.test(call))).toEqual(
        [],
      );
    }
  });

  it('darwin and linux options: searchRefused is false and the index keeps the folder, with no call', async () => {
    for (const options of [MAC, LINUX]) {
      const tree = new ScanTree(['/ws/a.ts']).link('/ws/l', '//host/share');
      const fs = tree.guard(SEAM.folderScan);
      expect(await searchRefused('/ws', fs, options, scanOf({ maxDirs: 0 }))).toBe(false);
      expect(await indexOf(['/ws'], fs, options, scanOf({ maxDirs: 0 }))).toEqual({
        folders: ['/ws'],
        linkRefused: 0,
        cut: false,
      });
      expect(tree.calls).toEqual([]);
    }
  });
});

// Round 14 (owner delegation, 2026-11-15; P16, "The followSymlinks-off gap"): on win32, in each
// index build, a folder whose `search.followSymlinks` is off is scanned by the same P16 scan, for
// content coverage only: the same calls, no `lstat`, no call on a target. It keeps its `findFiles`
// and watchers (it is not left out and not counted in `linkRefused`), and any refusal reason gives
// that word in `reasons`. Round 15 (LINKOUT-2): in this detection scan no link passes, one inside
// the folder included (`acceptInside: false`). The id-only lookup keeps its FOLLOWUP-I005 branch:
// no scan, every name excluded (the control "the lookup with search.followSymlinks off" above).
// `indexSearchFolders` gives, beside its commit 2 fields, `reasons` (the coverage words of its
// folders: P16's refusal words and `share`) and the meta of the first refusal (`refusedDepth`,
// `linkGraph`). The decision is coverage.ts's, looked up at run time (it does not exist at the red
// ref, ce596f5). Each case is red at ce596f5 on a value: the setting-off folder is not scanned there,
// and `reasons` does not exist.
describe('network: the followSymlinks-off detection scan (round 14)', () => {
  const COVERAGE_PATH = fileURLToPath(
    new URL('../../src/features/chat/coverage.ts', import.meta.url),
  );
  type Decide = (input: {
    enforced: boolean;
    patterns: readonly string[];
    guard: unknown;
    stable: boolean;
  }) => { refuse: boolean; reasons?: readonly string[] };
  /** coverage.ts's decision, or undefined while the module does not exist (the red ref). */
  const decision = async (): Promise<Decide | undefined> => {
    try {
      const mod = (await import(/* @vite-ignore */ COVERAGE_PATH)) as { coverageDecision?: Decide };
      return mod.coverageDecision;
    } catch {
      return undefined;
    }
  };
  const off = (): boolean => false;
  const on = (): boolean => true;
  const scanCalls = (calls: readonly string[]): string[] =>
    scanPart(calls).filter((call) => call.startsWith('entries ') || call.startsWith('readlink '));

  it('a folder with the setting off is scanned with the same calls as the on-mode scan; a link out gives link, and the folder keeps its search', async () => {
    const make = (): ScanTree => scanWorkspace().link('C:\\ws\\a\\link', '\\\\host\\share\\x');
    const offTree = make();
    const offIndex = await indexFull([WS], offTree.guard(SEAM.folderScan), W, scanOf(), off);
    const onTree = make();
    const onIndex = await indexFull([WS], onTree.guard(SEAM.folderScan), W, scanOf(), on);
    expect(report(offTree.witness)).toBe('clean');
    expect(scanViolations(scanPart(offTree.calls), offTree, WS)).toEqual([]);
    expect(scanCalls(offTree.calls)).toEqual(scanCalls(onTree.calls));
    expect(scanCalls(offTree.calls)).toContain('readlink C:\\ws\\a\\link');
    expect(offIndex).toMatchObject({
      folders: [WS],
      linkRefused: 0,
      cut: false,
      reasons: ['link'],
    });
    expect(onIndex).toMatchObject({ folders: [], linkRefused: 1, cut: true, reasons: ['link'] });
  });

  it('control: a folder with the setting off and no link is scanned, keeps its search, and gives no word', async () => {
    const tree = scanWorkspace();
    const index = await indexFull([WS], tree.guard(SEAM.folderScan), W, scanOf(), off);
    expect(report(tree.witness)).toBe('clean');
    expect(scanCalls(tree.calls)).toContain('entries C:\\ws\\a\\b');
    expect(index).toMatchObject({ folders: [WS], linkRefused: 0, cut: false, reasons: [] });
  });

  // LINKOUT-2 (round 15, Codex's example): `C:\ws\secrets` is a folder link to `C:\ws\src`, which
  // holds `key.txt`, and the pattern is `secrets/**`. With the setting off, `findFiles` does not
  // enter `secrets`, and `src\key.txt` matches no pattern, so the index holds none of its lines,
  // while the oracle matches the written alias path `secrets\key.txt` (pathOracle.ts:197).
  const aliasCases: readonly (readonly [string, () => ScanTree, string])[] = [
    [
      'a folder link C:\\ws\\secrets to C:\\ws\\src',
      () =>
        new ScanTree(['C:\\ws\\.env', 'C:\\ws\\src\\key.txt']).link(
          'C:\\ws\\secrets',
          'C:\\ws\\src',
        ),
      'C:\\ws\\secrets',
    ],
    [
      'a file link C:\\ws\\secrets.txt to C:\\ws\\src\\key.txt',
      () =>
        new ScanTree(['C:\\ws\\.env', 'C:\\ws\\src\\key.txt']).link(
          'C:\\ws\\secrets.txt',
          'C:\\ws\\src\\key.txt',
        ),
      'C:\\ws\\secrets.txt',
    ],
    [
      'a device entry C:\\ws\\secrets whose readlink gives C:\\ws\\src',
      () =>
        new ScanTree(['C:\\ws\\.env', 'C:\\ws\\src\\key.txt']).device(
          'C:\\ws\\secrets',
          'C:\\ws\\src',
        ),
      'C:\\ws\\secrets',
    ],
  ];

  it.each(aliasCases)(
    'LINKOUT-2: %s with the setting off: coverage incomplete with exactly link, at depth 1, and the decision refuses',
    async (_label, make, entry) => {
      expect(isExcluded('secrets/key.txt', ['secrets/**'], W)).toBe(true);
      expect(isExcluded('src/key.txt', ['secrets/**', 'secrets.txt'], W)).toBe(false);
      const tree = make();
      const index = await indexFull([WS], tree.guard(SEAM.folderScan), W, scanOf(), off);
      expect(report(tree.witness)).toBe('clean');
      expect(scanViolations(scanPart(tree.calls), tree, WS)).toEqual([]);
      expect(onOrBelowEntry(tree.calls, entry)).toEqual([]);
      expect(index).toMatchObject({ folders: [WS], linkRefused: 0, cut: false, reasons: ['link'] });
      expect(index.refusedDepth).toBe(1);
      const decide = await decision();
      expect(typeof decide, 'coverage.ts exports coverageDecision').toBe('function');
      expect(
        decide!({
          enforced: true,
          patterns: ['secrets/**'],
          guard: {
            lines: new Set(),
            names: new Set(),
            coverage: { complete: false, reasons: index.reasons },
            startedAt: 0,
          },
          stable: true,
        }),
      ).toEqual({ refuse: true, reasons: ['link'] });
    },
  );

  it.each(aliasCases)(
    'LINKOUT-2 control: %s with the setting on passes the target rules (findFiles follows it and finds the alias path); fallback (c) then refuses a folder target (link, no depth), and a file target passes',
    async (label, make) => {
      const tree = make();
      const index = await indexFull([WS], tree.guard(SEAM.folderScan), W, scanOf(), on);
      expect(report(tree.witness)).toBe('clean');
      if (label.startsWith('a file link')) {
        expect(index).toMatchObject({ folders: [WS], linkRefused: 0, cut: false, reasons: [] });
      } else {
        expect(index).toMatchObject({ folders: [], linkRefused: 1, cut: true, reasons: ['link'] });
      }
      // Fallback (c)'s meta (round 19, Codex Q2): the keys absent, not only undefined.
      expect(index).not.toHaveProperty('linkGraph');
      expect(index).not.toHaveProperty('refusedDepth');
    },
  );

  it('two folders, the one with the setting off holds an in-folder link: both are searched, and its word is link', async () => {
    const tree = scanWorkspace().link('C:\\ws\\alias', 'C:\\ws\\src');
    const index = await indexFull(
      [WS, 'C:\\other'],
      tree.guard(SEAM.folderScan),
      W,
      scanOf(),
      (folder) => folder !== WS,
    );
    expect(report(tree.witness)).toBe('clean');
    expect(index).toMatchObject({
      folders: [WS, 'C:\\other'],
      linkRefused: 0,
      cut: false,
      reasons: ['link'],
    });
  });

  it('the on-mode analysis meta reaches the index: a cycle of links in a folder with the setting on gives link and linkGraph cycle', async () => {
    const tree = new ScanTree(['C:\\ws\\x\\key.txt', 'C:\\ws\\y\\'])
      .link('C:\\ws\\x\\l1', 'C:\\ws\\y')
      .link('C:\\ws\\y\\l2', 'C:\\ws\\x');
    const index = await indexFull([WS], tree.guard(SEAM.folderScan), W, scanOf(), on);
    expect(report(tree.witness)).toBe('clean');
    expect(index).toMatchObject({ folders: [], linkRefused: 1, cut: true, reasons: ['link'] });
    expect(index.linkGraph).toBe('cycle');
    expect(index.refusedDepth).toBeUndefined();
  });

  it('a share folder gives share, and P16 words keep their own word, each once', async () => {
    const tree = scanWorkspace()
      .device('C:\\ws\\a\\dev')
      .file('Z:\\proj\\a.ts')
      .nativeGives('Z:\\proj', '\\\\srv\\share\\proj');
    const index = await indexFull(
      [WS, 'Z:\\proj', '\\\\srv\\share\\ws'],
      tree.guard(SEAM.folderScan),
      W,
      scanOf(),
      on,
    );
    expect(report(tree.witness)).toBe('clean');
    expect(index).toMatchObject({
      folders: [],
      linkRefused: 1,
      cut: true,
      reasons: ['kind', 'share'],
    });
  });

  it('darwin and linux options: a folder with the setting off is not scanned and gives no word (off win32 nothing changes)', async () => {
    for (const options of [MAC, LINUX]) {
      const tree = new ScanTree(['/ws/a.ts']).link('/ws/l', '//host/share');
      const index = await indexFull(['/ws'], tree.guard(SEAM.folderScan), options, scanOf(), off);
      expect(tree.calls).toEqual([]);
      expect(index).toMatchObject({ folders: ['/ws'], linkRefused: 0, cut: false, reasons: [] });
    }
  });

  // (stage 6 fixer) A folder left out by its written path alone (a UNC path) gives `share` by
  // itself: no other folder supplies the word, and the coverage decision refuses with exactly it.
  it('a workspace folder whose written path is a network path, alone, gives exactly share and refuses with share', async () => {
    const tree = scanWorkspace();
    const index = await indexFull(
      ['\\\\srv\\share\\ws'],
      tree.guard(SEAM.folderScan),
      W,
      scanOf(),
      on,
    );
    expect(tree.calls).toEqual([]);
    expect(index).toMatchObject({ folders: [], linkRefused: 0, cut: true, reasons: ['share'] });
    const decide = await decision();
    expect(decide, 'coverage.ts exports coverageDecision').not.toBeUndefined();
    expect(
      decide!({
        enforced: true,
        patterns: ['.env*'],
        guard: {
          lines: new Set(),
          names: new Set(),
          coverage: { complete: false, reasons: index.reasons },
          startedAt: 0,
        },
        stable: true,
      }),
    ).toEqual({ refuse: true, reasons: ['share'] });
  });

  // (stage 6 fixer) Under the win32 options with no fs, a folder not on a network path by its
  // written path gives `folder`, before its setting is read.
  it('win32 options with no fs: a drive folder gives exactly folder, and its setting is not read', async () => {
    let asked = 0;
    const index = await indexFull([WS], undefined, W, scanOf(), () => {
      asked++;
      return true;
    });
    expect(index).toMatchObject({ folders: [], linkRefused: 1, cut: true, reasons: ['folder'] });
    expect(asked).toBe(0);
  });

  // (stage 6 fixer) The meta is the first refusal's (A12: "first refusal", recorded): with two
  // refused folders, the first one's depth, and not the second one's link analysis word.
  it("the refusal meta is the first refused folder's: its depth, not a later folder's linkGraph", async () => {
    const tree = new ScanTree(['C:\\a\\f.txt', 'C:\\b\\x\\key.txt', 'C:\\b\\y\\'])
      .link('C:\\a\\out', 'C:\\elsewhere')
      .link('C:\\b\\x\\l1', 'C:\\b\\y')
      .link('C:\\b\\y\\l2', 'C:\\b\\x');
    const index = await indexFull(['C:\\a', 'C:\\b'], tree.guard(SEAM.folderScan), W, scanOf(), on);
    expect(report(tree.witness)).toBe('clean');
    expect(index).toMatchObject({ folders: [], linkRefused: 2, cut: true, reasons: ['link'] });
    expect(index.refusedDepth).toBe(1);
    expect(index.linkGraph).toBeUndefined();
    // The second folder alone gives its word: the scan itself is not the cause.
    const second = await indexFull(['C:\\b'], tree.guard(SEAM.folderScan), W, scanOf(), on);
    expect(second.linkGraph).toBe('cycle');
  });
});

// LINKOUT-6 (round 19, Codex; P16, "The followSymlinks-off gap"; A43). Both readers of
// `search.followSymlinks` go through one vscode-free classifier that accepts only the booleans:
// VS Code's search reads the setting by truthiness (`!search.followSymlinks`), so a value such as
// `0`, `""` or `null` let Magipilot's on-mode scan pass an excluded file-link alias that the search
// then left undiscovered. With an invalid value in any folder the id-only lookup searches no folder
// on every platform, every name excluded, with its own fixed event; on win32 the content index
// leaves that folder out before any scan, `findFiles` or watcher, counts it in `settingInvalid` and
// gives exactly `failed`. Off win32 the content index is unchanged (no scan, the setting not asked).
// Each case is red at the head before the fix.
describe('LINKOUT-6: a search.followSymlinks value that is not a boolean (round 19)', () => {
  type Classify = (value: unknown) => boolean | undefined;
  /** The classifier, or undefined while pathOracle.ts does not export it (the red ref). */
  const classify = (): Classify | undefined =>
    (pathOracleModule as Record<string, unknown>).followSymlinksSetting as Classify | undefined;
  /** Every value the plan names invalid; `undefined` too (the contributed default normally prevents it). */
  const INVALID: readonly (readonly [string, unknown])[] = [
    ['0', 0],
    ['1', 1],
    ['""', ''],
    ['null', null],
    ['undefined', undefined],
    ['"false"', 'false'],
    ['an object', {}],
  ];
  /** The values A43 runs through the index and the lookup with each set of options. */
  const READER_VALUES: readonly (readonly [string, unknown])[] = [
    ['0', 0],
    ['""', ''],
    ['null', null],
    ['1', 1],
    ['"false"', 'false'],
  ];
  const SETTING_WARN = 'binary attachments removed: search.followSymlinks is not true or false';
  const OFF_WARN = 'binary attachments removed: search.followSymlinks is off';

  /** One id-only lookup with a value per folder (each folder its own path). */
  async function lookupWith(
    entries: readonly (readonly [string, unknown])[],
    options: ExcludeOptions,
    fs: FolderFs | undefined,
  ): Promise<{ searched: number[]; names: ReadonlySet<string>; warnings: string[] }> {
    const searched: number[] = [];
    const warnings: string[] = [];
    const names = await resolveAttachmentNames(['key', 'a.ts'], {
      // The raw value as the reader gives it; typed as the head's boolean so the case compiles there.
      folders: entries.map(([fsPath, value]) => ({ fsPath, followsSymlinks: value as boolean })),
      findFiles: (folder: number) => {
        searched.push(folder);
        const root = entries[folder]![0];
        const join = (...parts: string[]): string =>
          root.includes('\\') ? win32.join(root, ...parts) : [root, ...parts].join('/');
        return Promise.resolve([
          { scheme: 'file', fsPath: join('secrets', 'key') },
          { scheme: 'file', fsPath: join('src', 'a.ts') },
        ]);
      },
      isExcludedPath: (path: string) => path.includes('secrets'),
      options,
      warn: (event: string) => warnings.push(event),
      ...(fs !== undefined ? { fs } : {}),
      scan: scanOf(),
    });
    return { searched: [...new Set(searched)], names, warnings };
  }

  it('the shared classifier accepts only the booleans true and false', () => {
    const fn = classify();
    expect(typeof fn, 'pathOracle.ts exports followSymlinksSetting').toBe('function');
    expect(fn!(true)).toBe(true);
    expect(fn!(false)).toBe(false);
    for (const [label, value] of INVALID) expect(fn!(value), label).toBeUndefined();
  });

  it.each(READER_VALUES)(
    'win32: the index leaves a folder whose value is %s out before any scan: in neither the watch() nor the findFiles list, settingInvalid 1, the discovery cut, coverage incomplete with exactly failed',
    async (_label, value) => {
      const tree = scanWorkspace();
      const index = await indexFull(
        [WS],
        tree.guard(SEAM.folderScan),
        W,
        scanOf(),
        () => value as boolean,
      );
      expect(report(tree.witness)).toBe('clean');
      // Only folderOnShare's walk and real path ran: no scan call in the folder.
      expect(scanPart(tree.calls)).toEqual([]);
      // excludedIndex.ts passes `folders` unchanged to watch() and to its findFiles calls.
      expect(index).toMatchObject({
        folders: [],
        linkRefused: 0,
        cut: true,
        reasons: ['failed'],
        settingInvalid: 1,
      });
      expect(index).not.toHaveProperty('linkGraph');
      expect(index).not.toHaveProperty('refusedDepth');
      const discovery = await indexDiscovery(
        [],
        { cut: false, workspaceFolders: 1, searchedFolders: index.folders.length },
        tree.guard(SEAM.folderScan),
        W,
      );
      expect(discovery.cut).toBe(true);
      expect(discovery.searchCut).toBe(false);
    },
  );

  it('win32: with two folders, only the one whose value is invalid is left out; the other is scanned and searched', async () => {
    const tree = new ScanTree(['C:\\ws\\a.ts', 'C:\\other\\o.ts']);
    const index = await indexFull(
      [WS, 'C:\\other'],
      tree.guard(SEAM.folderScan),
      W,
      scanOf(),
      (folder) => (folder === WS ? 0 : true) as boolean,
    );
    expect(report(tree.witness)).toBe('clean');
    expect(scanPart(tree.calls).some((call) => call.includes('C:\\ws'))).toBe(false);
    expect(scanPart(tree.calls)).toContain('entries C:\\other');
    expect(index).toMatchObject({
      folders: ['C:\\other'],
      linkRefused: 0,
      cut: true,
      reasons: ['failed'],
      settingInvalid: 1,
    });
  });

  it.each(READER_VALUES)(
    'darwin and linux options: a folder whose value is %s is unchanged: searched, not scanned, the setting not asked, settingInvalid 0',
    async (_label, value) => {
      for (const options of [MAC, LINUX]) {
        const tree = new ScanTree(['/ws/a.ts']).link('/ws/l', '//host/share');
        let asked = 0;
        const index = await indexFull(
          ['/ws'],
          tree.guard(SEAM.folderScan),
          options,
          scanOf(),
          () => {
            asked++;
            return value as boolean;
          },
        );
        expect(tree.calls).toEqual([]);
        expect(asked).toBe(0);
        expect(index).toMatchObject({ folders: ['/ws'], linkRefused: 0, cut: false, reasons: [] });
        expect((index as { settingInvalid?: number }).settingInvalid ?? 0).toBe(0);
      }
    },
  );

  it.each(READER_VALUES)(
    'win32: the lookup with %s in one of two folders searches no folder and returns every name, with its own event, before any scan',
    async (_label, value) => {
      const tree = new ScanTree(['C:\\ws\\secrets\\key', 'C:\\ws\\src\\a.ts', 'C:\\other\\o.ts']);
      const result = await lookupWith(
        [
          [WS, true],
          ['C:\\other', value],
        ],
        W,
        tree.guard(SEAM.folderScan),
      );
      expect(report(tree.witness)).toBe('clean');
      expect(result.searched).toEqual([]);
      expect(result.names).toEqual(EVERY_NAME);
      expect(result.warnings).toEqual([SETTING_WARN]);
      expect(scanPart(tree.calls)).toEqual([]);
    },
  );

  it.each(READER_VALUES)(
    'darwin and linux options: the lookup with %s in one of two folders searches no folder and returns every name, with its own event',
    async (_label, value) => {
      for (const options of [MAC, LINUX]) {
        const result = await lookupWith(
          [
            ['/ws', value],
            ['/other', true],
          ],
          options,
          undefined,
        );
        expect(result.searched).toEqual([]);
        expect(result.names).toEqual(
          new Set(['key', 'a.ts'].map((name) => matchKey(name, options))),
        );
        expect(result.warnings).toEqual([SETTING_WARN]);
      }
    },
  );

  it('controls: true searches every folder, false keeps the FOLLOWUP-I005 event, on win32 and off it', async () => {
    const tree = new ScanTree(['C:\\ws\\secrets\\key', 'C:\\ws\\src\\a.ts', 'C:\\other\\o.ts']);
    const on = await lookupWith(
      [
        [WS, true],
        ['C:\\other', true],
      ],
      W,
      tree.guard(SEAM.folderScan),
    );
    expect(on.searched).toEqual([0, 1]);
    expect(on.warnings).toEqual([]);
    for (const options of [W, MAC]) {
      const folders = options === W ? [WS, 'C:\\other'] : ['/ws', '/other'];
      const off = await lookupWith(
        [
          [folders[0]!, false],
          [folders[1]!, true],
        ],
        options,
        options === W
          ? new ScanTree(['C:\\ws\\a.ts', 'C:\\other\\o.ts']).guard(SEAM.folderScan)
          : undefined,
      );
      expect(off.searched).toEqual([]);
      expect(off.warnings).toEqual([OFF_WARN]);
    }
    const index = await indexFull(
      [WS],
      scanWorkspace().guard(SEAM.folderScan),
      W,
      scanOf(),
      () => false,
    );
    expect(index).toMatchObject({ folders: [WS], reasons: [], settingInvalid: 0 });
  });
});

// WIN-PERF-1 (round 19, Codex; A44b). The inline provider takes one listing memo per synchronous
// stretch: `inlineRealPaths()` gives a real-path function whose calls share one memo, and each call
// of it gives a fresh memo, never kept across an `await` or a request (the provider calls it at the
// start of each stretch). The shape is A44b's machine case: the clone at depth 2 (`C:\mp work\p16b2`),
// a document in a folder below it, and 10 tabs in `src\core\context`. With one memo per call, the 11
// calls list 64 folders (4 for the document, 6 for each tab); with one memo for the stretch, 7 (the
// document's 4, then `src`, `core` and `context` once). Red at the head (no `inlineRealPaths`).
describe('WIN-PERF-1: one listing memo per synchronous stretch of the inline provider (round 19)', () => {
  const CLONE = 'C:\\mp work\\p16b2';
  const TABS = Array.from({ length: 10 }, (_, i) => `${CLONE}\\src\\core\\context\\t${i}.ts`);
  const DOCUMENT = `${CLONE}\\.a44b-inline-x\\doc.ts`;
  type Stretch = () => (path: string) => string | undefined;
  /** The oracle's stretch entry point, or undefined while it does not exist (the red ref). */
  const stretchOf = (oracle: PathOracle): Stretch | undefined => {
    const given = (oracle as unknown as Record<string, unknown>).inlineRealPaths;
    return typeof given === 'function' ? (given.bind(oracle) as Stretch) : undefined;
  };
  const listings = (calls: readonly string[]): string[] =>
    calls.filter((call) => call.startsWith('entries '));
  const machineShape = (): { fs: FakeWinFs; oracle: PathOracle } => {
    const fs = new FakeWinFs([DOCUMENT, ...TABS]);
    return { fs, oracle: oracleOf(fs, W, [CLONE], PATTERNS) };
  };

  it('control: one memo per call lists 64 folders for the document and 10 tabs (A44b: 64 of its 71)', () => {
    const { fs, oracle } = machineShape();
    for (const path of [DOCUMENT, ...TABS])
      inlineExcluded(path, path, PATTERNS, W, (given) => oracle.inlineRealPath(given));
    expect(listings(fs.calls)).toHaveLength(64);
  });

  it('one memo for the stretch: the same 11 calls list 7 folders, each once, with the same answers', () => {
    const { fs, oracle } = machineShape();
    const stretch = stretchOf(oracle);
    expect(typeof stretch, 'pathOracle gives inlineRealPaths()').toBe('function');
    const realPath = stretch!();
    const answers = [DOCUMENT, ...TABS].map((path) => realPath(path));
    expect(listings(fs.calls)).toEqual([
      'entries C:\\',
      `entries C:\\mp work`,
      `entries ${CLONE}`,
      `entries ${CLONE}\\.a44b-inline-x`,
      `entries ${CLONE}\\src`,
      `entries ${CLONE}\\src\\core`,
      `entries ${CLONE}\\src\\core\\context`,
    ]);
    const control = machineShape();
    expect(answers).toEqual([DOCUMENT, ...TABS].map((path) => control.oracle.inlineRealPath(path)));
  });

  it('each stretch takes a fresh memo: a second stretch lists again, so a listing change between them is seen', () => {
    const { fs, oracle } = machineShape();
    const stretch = stretchOf(oracle);
    expect(typeof stretch, 'pathOracle gives inlineRealPaths()').toBe('function');
    const first = stretch!();
    // The real path as matchPath gives it: relative to the workspace folder (the clone).
    expect(first(TABS[0]!)).toBe('src\\core\\context\\t0.ts');
    const before = listings(fs.calls).length;
    // Between the stretches (an await, or the next request) the tab is replaced by a link to a share.
    fs.link(TABS[1]!, '\\\\host\\share\\t1.ts');
    const second = stretch!();
    expect(second(TABS[1]!)).toBe(UNKNOWN_REAL_PATH);
    expect(listings(fs.calls).slice(before)).toContain(`entries ${CLONE}\\src\\core\\context`);
  });
});
