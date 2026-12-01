// Target: a new file, test/unit/excludedIndexReread.test.ts, beside excludedIndexFolders.test.ts and
// in its style. It cannot be appended to that file: `readHead` opens files through
// `node:fs/promises` directly, with no seam, so this case mocks that module, and its `findFiles`
// must return a found file, while that file's file-scoped `vi.mock`s return none. It runs under
// `npm test` on every OS (the win32 exclusion options are passed explicitly, as in that file).
//
// Carry-over C7 for the content index (docs/plans/phase-5c-windows-tools.md D-k, Z25): after a
// file's head is read, the found path is walked again with a fresh memo; when the walk now ends
// elsewhere the head is dropped and the path counts as unreadable (`excludedIndex.ts:173` at R0),
// which adds the coverage word `read` (`coverage.ts:72`), so on Windows policy Y refuses the
// request. R0 keeps the head.
//
// Here the real `ExcludedContentIndex` runs with a fake `vscode` module whose `findFiles` finds
// `C:\ws\secrets\key`, the folder calls (`NODE_FOLDER_FS`) on a recording fake Windows tree, and a
// fake `open`/`stat` of `node:fs/promises` for that one file. The read itself makes the swap: right
// after the head's bytes are read, `C:\ws\secrets` becomes a link to `C:\elsewhere`, which holds a
// file `key` too. Kinds: [leak] the R0 result differs from the asserted one; [regression] the
// asserted result holds at R0 and at the head. Both [c] (D-k marks the index case [c]); each R0
// result was run at R0 in a scratch copy (c5/s1/c7m/run-r0.out). The describe title holds no
// "5c C7", so Z25's `-t "5c C7"` filter of `toolInputWindows.test.ts` does not match it.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { platformExcludeOptions } from '../../src/core/context/exclude';
import { ExcludedContentIndex } from '../../src/features/chat/excludedIndex';
import type { Log } from '../../src/ui/log';
import { report, SEAM } from './helpers/fsWitness';
import { ScanTree } from './helpers/scanTree';

interface FakeFolder {
  uri: { fsPath: string; scheme: string; toString(): string };
  name: string;
  index: number;
}

const state = vi.hoisted(() => ({
  folders: [] as FakeFolder[],
  /** The found files `findFiles` returns (fsPath), for every glob. */
  found: [] as string[],
  /** File contents that the fake `open` and `stat` serve, by path. */
  contents: new Map<string, string>(),
  /** Runs once, right after the first head read of a served file returns its bytes. */
  afterRead: undefined as undefined | ((path: string) => void),
  /** The fake `open`'s paths, in call order. */
  opened: [] as string[],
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
  const uriOf = (fsPath: string) => ({
    fsPath,
    scheme: 'file',
    toString: () => `file:///${fsPath}`,
  });
  return {
    RelativePattern,
    workspace: {
      get workspaceFolders() {
        return state.folders;
      },
      // search.followSymlinks off: the folder keeps its search (P16).
      getConfiguration: () => ({ get: () => false }),
      findFiles: () => Promise.resolve(state.found.map(uriOf)),
      createFileSystemWatcher: () => ({
        onDidCreate: () => disposable,
        onDidChange: () => disposable,
        onDidDelete: () => disposable,
        dispose: (): void => undefined,
      }),
      // Workspace-relative with "/", as VS Code gives it for a file inside the folder.
      asRelativePath: (uri: { fsPath: string }) => {
        for (const folder of state.folders) {
          const prefix = `${folder.uri.fsPath}\\`;
          if (uri.fsPath.startsWith(prefix)) {
            return uri.fsPath.slice(prefix.length).replaceAll('\\', '/');
          }
        }
        return uri.fsPath;
      },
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

// The index's `stat` and `open` for the served files only; every other path goes to Node.
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const served = (path: unknown): string | undefined =>
    typeof path === 'string' ? state.contents.get(path) : undefined;
  return {
    ...real,
    stat: (path: string, ...rest: unknown[]) => {
      const text = served(path);
      if (text === undefined) return (real.stat as (...a: unknown[]) => unknown)(path, ...rest);
      return Promise.resolve({ isFile: () => true, size: Buffer.byteLength(text) });
    },
    open: (path: string, ...rest: unknown[]) => {
      const text = served(path);
      if (text === undefined) return (real.open as (...a: unknown[]) => unknown)(path, ...rest);
      state.opened.push(path);
      const bytes = Buffer.from(text);
      return Promise.resolve({
        stat: () => Promise.resolve({ isFile: () => true, size: bytes.length }),
        read: (buffer: Buffer, offset: number, length: number, position: number) => {
          const n = bytes.copy(buffer, offset, position, position + length);
          const action = state.afterRead;
          state.afterRead = undefined;
          action?.(path);
          return Promise.resolve({ bytesRead: n, buffer });
        },
        close: () => Promise.resolve(),
      });
    },
  };
});

const W = platformExcludeOptions('win32');
const PATTERNS = ['secrets/**'];
const WS = 'C:\\ws';
const KEY = 'C:\\ws\\secrets\\key';
const SECRET = 'SECRET_LINE_ONE=1\n';

function tree(): ScanTree {
  return new ScanTree([KEY, 'C:\\ws\\src\\app.ts', 'C:\\elsewhere\\key']);
}

const quietLog = { info: () => undefined, warn: () => undefined } as unknown as Log;

/** One build of the real index over `C:\ws`, with an optional action right after the head read. */
async function build(afterRead?: (recording: ScanTree) => void) {
  const recording = tree();
  // Production gets the guarded view; the case reads the witness and the calls off the tree.
  state.fs = recording.guard(SEAM.folderScan);
  state.folders = [
    { uri: { fsPath: WS, scheme: 'file', toString: () => `file:///${WS}` }, name: WS, index: 0 },
  ];
  state.found = [KEY];
  state.contents = new Map([[KEY, SECRET]]);
  state.opened = [];
  state.afterRead = afterRead === undefined ? undefined : () => afterRead(recording);
  const lines: Readonly<Record<string, unknown>>[] = [];
  const index = new ExcludedContentIndex({
    patterns: () => PATTERNS,
    options: () => W,
    log: quietLog,
    onIndexLine: (meta) => void lines.push(meta),
  });
  try {
    const content = await index.get();
    return { content, lines, recording };
  } finally {
    index.dispose();
  }
}

/** Z4 for the index: no folder call names a network path, and the witness is clean. */
function noNetwork(recording: ScanTree): void {
  expect(recording.calls.filter((call) => /^\S+ [\\/]{2}/.test(call))).toEqual([]);
  expect(report(recording.witness)).toBe('clean');
}

afterEach(() => {
  state.fs = undefined;
  state.folders = [];
  state.found = [];
  state.contents = new Map();
  state.afterRead = undefined;
});

describe('excluded index under carry-over C7: a head read whose folder becomes a link (phase 5c)', () => {
  it('C7-X1 [leak][c] the head is dropped, the path counts as unreadable and the coverage has the word read', async () => {
    const { content, lines, recording } = await build((fs) => {
      fs.link('C:\\ws\\secrets', 'C:\\elsewhere');
    });
    // The head was read: the case is about what is done with it.
    expect(state.opened).toEqual([KEY]);
    // R0 keeps the head: `unreadable` 0, its line indexed, the coverage complete.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ unreadable: 1 });
    expect(lines[0]!['reasons']).toContain('read');
    expect(content.lines.size).toBe(0);
    expect(content.coverage?.complete).toBe(false);
    expect(content.coverage?.reasons).toContain('read');
    noNetwork(recording);
  });

  it('C7-X2 [regression][c] the control without the swap: the head is kept and the coverage is complete', async () => {
    const { content, lines, recording } = await build();
    expect(state.opened).toEqual([KEY]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ unreadable: 0, reasons: [] });
    expect(content.lines.size).toBeGreaterThan(0);
    expect(content.coverage?.complete).toBe(true);
    noNetwork(recording);
  });
});
