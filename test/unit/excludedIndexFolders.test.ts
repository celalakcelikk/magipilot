// WIN-INTEGRATION-COVERAGE-1 (Codex round 21, review log D38; docs/plans/phase-5-windows.md P16 and
// A43): the content index passes only the folders that `indexSearchFolders` chose to `findFiles`
// and to the watchers. A folder that P16 refuses (a link out of it while its
// `search.followSymlinks` is on), a folder on a share and a folder whose setting is not a boolean
// get neither a search nor a watcher. Until now this was checked on `indexSearchFolders`'s fakes
// only, and the A20 suite could not see the wiring (mutant `c2-g1-head`, which hands every
// workspace folder to the index, survived on the VM).
//
// Here the real `ExcludedContentIndex` runs with a fake `vscode` module that records the folder of
// every `RelativePattern` given to `findFiles` and to `createFileSystemWatcher`, the win32 exclusion
// options, and the folder calls (`NODE_FOLDER_FS`) on a guarded recording fake Windows tree. The
// workspace is mixed: each kind of folder once, in both root orders. Off win32 the index refuses
// no folder (`indexSearchFolders` searches every folder there), so these cases are the Mac's check
// of the wiring; the VM runs them too, beside A20's win32 case on a real link.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discoveryGlobs } from '../../src/core/context/discovery';
import { platformExcludeOptions } from '../../src/core/context/exclude';
import type { Log } from '../../src/ui/log';
import { ExcludedContentIndex } from '../../src/features/chat/excludedIndex';
import { report, SEAM } from './helpers/fsWitness';
import { ScanTree } from './helpers/scanTree';

interface FakeFolder {
  uri: { fsPath: string; scheme: string; toString(): string };
  name: string;
  index: number;
}

const state = vi.hoisted(() => ({
  folders: [] as FakeFolder[],
  /** `search.followSymlinks` per folder path, as the configuration gives it (raw). */
  followSymlinks: new Map<string, unknown>(),
  /** The folder of each `findFiles` call, in call order. */
  searched: [] as string[],
  /** The folder of each `createFileSystemWatcher` call, in call order. */
  watched: [] as string[],
  /** The folder calls of the build (`NODE_FOLDER_FS`); set per case. */
  fs: undefined as
    | undefined
    | {
        entries(path: string): Promise<unknown>;
        readlink(path: string): Promise<string>;
        realpathNative(path: string): Promise<string>;
        resolveRootRelative(path: string): string;
      },
}));

vi.mock('vscode', () => {
  class RelativePattern {
    constructor(
      readonly base: { uri: { fsPath: string } },
      readonly pattern: string,
    ) {}
  }
  const disposable = { dispose: (): void => undefined };
  return {
    RelativePattern,
    workspace: {
      get workspaceFolders() {
        return state.folders;
      },
      getConfiguration: (section: string, scope?: { fsPath: string }) => ({
        get: (key: string) =>
          section === 'search' && key === 'followSymlinks' && scope !== undefined
            ? state.followSymlinks.get(scope.fsPath)
            : undefined,
      }),
      findFiles: (pattern: RelativePattern) => {
        state.searched.push(pattern.base.uri.fsPath);
        return Promise.resolve([]);
      },
      createFileSystemWatcher: (pattern: RelativePattern) => {
        state.watched.push(pattern.base.uri.fsPath);
        return {
          onDidCreate: () => disposable,
          onDidChange: () => disposable,
          onDidDelete: () => disposable,
          dispose: (): void => undefined,
        };
      },
      asRelativePath: (uri: { fsPath: string }) => uri.fsPath,
    },
  };
});

// The production folder calls, delegated to the case's fake tree.
vi.mock('../../src/core/context/nodeLinkFs', () => ({
  NODE_FOLDER_FS: {
    entries: (path: string) => state.fs!.entries(path),
    readlink: (path: string) => state.fs!.readlink(path),
    realpathNative: (path: string) => state.fs!.realpathNative(path),
    resolveRootRelative: (path: string) => state.fs!.resolveRootRelative(path),
  },
}));

const W = platformExcludeOptions('win32');
const PATTERNS = ['secrets/**'];
const CLEAN = 'C:\\clean';
const LINKED = 'C:\\linked';
const OFF = 'C:\\off';
const SHARE = '\\\\host\\share\\ws';
const BAD = 'C:\\bad';

/** One workspace folder of each kind (P16, P11, LINKOUT-6). */
const KINDS: readonly (readonly [string, unknown])[] = [
  [CLEAN, true], // no link: searched
  [LINKED, true], // a link out, the setting on: refused (linkRefused)
  [OFF, false], // a link out, the setting off: searched (its coverage says `link`)
  [SHARE, true], // on a share: left out, never listed
  [BAD, 1], // a setting that is not a boolean: left out (settingInvalid)
];

function tree(): ScanTree {
  return new ScanTree([
    'C:\\clean\\secrets\\key',
    'C:\\clean\\src\\a.ts',
    'C:\\linked\\src\\b.ts',
    'C:\\off\\src\\c.ts',
    'C:\\bad\\src\\d.ts',
    'D:\\outside\\o.txt',
  ])
    .link('C:\\linked\\out', 'D:\\outside')
    .link('C:\\off\\out', 'D:\\outside');
}

function folderOf(fsPath: string, index: number): FakeFolder {
  return {
    uri: { fsPath, scheme: 'file', toString: () => `file:///${fsPath}` },
    name: fsPath,
    index,
  };
}

const quietLog = { info: () => undefined, warn: () => undefined } as unknown as Log;

/** One build of the real index over `kinds`, in that root order. */
async function build(kinds: readonly (readonly [string, unknown])[]) {
  const recording = tree();
  // Production gets the guarded view; the case reads the witness off the tree itself.
  state.fs = recording.guard(SEAM.folderScan);
  state.folders = kinds.map(([path], index) => folderOf(path, index));
  state.followSymlinks = new Map(kinds.map(([path, value]) => [path, value]));
  state.searched = [];
  state.watched = [];
  const lines: Readonly<Record<string, unknown>>[] = [];
  const index = new ExcludedContentIndex({
    patterns: () => PATTERNS,
    options: () => W,
    log: quietLog,
    onIndexLine: (meta) => void lines.push(meta),
  });
  try {
    await index.get();
  } finally {
    index.dispose();
  }
  return { lines, witness: recording.witness };
}

/** `folders`, each repeated once per discovery glob, in order (the index's two loops). */
const perGlob = (folders: readonly string[]): string[] => {
  const globs = discoveryGlobs(PATTERNS, W);
  return folders.flatMap((folder) => globs.map(() => folder));
};

afterEach(() => {
  state.fs = undefined;
  state.folders = [];
});

describe('excluded index: only the chosen folders are searched and watched (WIN-INTEGRATION-COVERAGE-1)', () => {
  it.each([
    ['root order as listed', KINDS, [CLEAN, OFF]],
    ['root order reversed', [...KINDS].reverse(), [OFF, CLEAN]],
  ] as const)(
    'mixed-root workspace (%s): findFiles and the watchers get only the folders indexSearchFolders kept',
    async (_label, kinds, kept) => {
      // Premise: the discovery has globs, so a kept folder is searched and watched at all.
      expect(discoveryGlobs(PATTERNS, W).length).toBeGreaterThan(0);
      const { lines, witness } = await build(kinds);
      // The intended assertions: the folder of every findFiles call and every watcher.
      expect(state.searched, 'folders passed to findFiles').toEqual(perGlob(kept));
      expect(state.watched, 'folders passed to createFileSystemWatcher').toEqual(perGlob(kept));
      // Premises of the choice itself (indexSearchFolders): one folder refused for its link, one
      // left out for its setting, and the share never listed.
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ linkRefused: 1, settingInvalid: 1, discoveryCut: true });
      expect(report(witness)).toBe('clean');
    },
  );
});
