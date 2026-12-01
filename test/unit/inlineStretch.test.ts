// WIN-PERF-1 (round 19, Codex; docs/plans/phase-5-windows.md P16 and A44b): the inline provider
// takes one listing memo per synchronous stretch. The calls of one request between two `await`s
// share it (`realPaths()`, called at the start of the stretch), and it is never kept across an
// `await` or a request. The provider runs here with a fake `vscode` module and the production
// oracle over a recording fake Windows file system (the folders are listed by the walk, never by a
// path's own type): the document is `C:\ws\doc.ts`, and 10 open tabs of the same language live in
// `C:\ws\t`. Stretch 1 is the skip check before the first `await`; stretch 2 runs after the import
// signatures (`imports.collect`, an `await`) up to the backend call: the skip check again, the
// imports, and the open tabs. Each case is red at the head, where each call took its own memo
// (`C:\ws` and `C:\ws\t` listed once per call); the fresh-memo halves (a folder listed again after
// the `await` and in the next request) hold at the head and kill a memo kept across the `await` or
// the request (scratch mutants, review log).
import { describe, expect, it, vi } from 'vitest';
import { platformExcludeOptions } from '../../src/core/context/exclude';
import { createPathOracle } from '../../src/core/context/pathOracle';
import type { InlineDeps } from '../../src/features/inline/provider';
import { FakeWinFs } from './helpers/fakeWinFs';

const state = vi.hoisted(() => ({
  tabs: [] as unknown[],
  documents: [] as unknown[],
}));

vi.mock('vscode', () => {
  class TabInputText {
    constructor(readonly uri: unknown) {}
  }
  class Range {
    constructor(
      readonly start: unknown,
      readonly end: unknown,
    ) {}
  }
  class InlineCompletionItem {
    constructor(
      readonly insertText: string,
      readonly range: unknown,
      readonly command: unknown,
    ) {}
  }
  const relative = (uri: { fsPath: string }): string =>
    uri.fsPath.startsWith('C:\\ws\\') ? uri.fsPath.slice('C:\\ws\\'.length) : uri.fsPath;
  return {
    TabInputText,
    Range,
    InlineCompletionItem,
    InlineCompletionTriggerKind: { Invoke: 0, Automatic: 1 },
    window: {
      activeTextEditor: undefined,
      tabGroups: {
        get all() {
          return [{ tabs: state.tabs }];
        },
      },
    },
    workspace: {
      asRelativePath: relative,
      getWorkspaceFolder: () => ({ uri: { scheme: 'file', fsPath: 'C:\\ws' } }),
      get textDocuments() {
        return state.documents;
      },
    },
  };
});

const { InlineProvider } = await import('../../src/features/inline/provider');
const vscode = await import('vscode');

const W = platformExcludeOptions('win32');
const DOC = 'C:\\ws\\doc.ts';
const TABS = Array.from({ length: 10 }, (_, i) => `C:\\ws\\t\\t${i}.ts`);

/** A text document as the provider reads it. */
function documentAt(fsPath: string): {
  uri: { scheme: string; fsPath: string; toString(): string };
  languageId: string;
  getText(): string;
  offsetAt(): number;
} {
  return {
    uri: { scheme: 'file', fsPath, toString: () => `file:///${fsPath.replace(/\\/g, '/')}` },
    languageId: 'typescript',
    getText: () => 'export const a = 1;\n',
    offsetAt: () => 0,
  };
}

/**
 * One provider over the fake file system, with the production oracle's stretch entry point as its
 * `realPaths`. `boundaries` holds the number of file-system calls when each `imports.collect` began
 * (the `await` that ends stretch 1 of each request).
 */
function setup(): {
  fs: FakeWinFs;
  provider: InstanceType<typeof InlineProvider>;
  boundaries: number[];
  request: () => Promise<unknown>;
} {
  const fs = new FakeWinFs([DOC, ...TABS]);
  const oracle = createPathOracle({
    fs,
    patterns: () => ['secrets/**'],
    options: () => W,
    folders: () => ['C:\\ws'],
    asRelativePath: (path) => (path.startsWith('C:\\ws\\') ? path.slice(6) : path),
    gitRoots: () => ['C:\\ws'],
  });
  state.documents = TABS.map(documentAt);
  state.tabs = TABS.map((path) => ({
    input: new vscode.TabInputText(documentAt(path).uri as never),
  }));
  const boundaries: number[] = [];
  const backend = {
    id: 'ollama',
    kind: 'local',
    isAvailable: () => Promise.resolve(true),
    complete: () => Promise.resolve('x'),
  };
  const deps = {
    registry: { generation: 0, inlineCandidates: () => [{ id: 'ollama', backend }] },
    cache: {
      lookup: () => undefined,
      store: () => undefined,
      drop: () => undefined,
      dropWithDependencies: () => undefined,
    },
    metrics: { recordRequest: () => undefined, recordShown: () => undefined },
    log: {
      info: () => undefined,
      content: () => undefined,
      error: () => undefined,
      warn: () => undefined,
    },
    status: { set: () => undefined },
    imports: {
      collect: async () => {
        boundaries.push(fs.calls.length);
        await Promise.resolve();
        return { snippets: [], dependencies: [], outcome: 'ok' };
      },
      dependenciesCurrent: () => Promise.resolve('current'),
    },
    settings: () => ({
      enabled: true,
      mode: 'auto',
      debounceMs: 0,
      maxPrefixChars: 2000,
      maxSuffixChars: 2000,
      maxLines: 10,
      maxFileSizeKb: 100,
      importSignatures: true,
      exclude: ['secrets/**'],
      disabledLanguages: [],
    }),
    // As extension.ts gives it: one real-path function, with one memo, per call. Looked up by name,
    // so the case compiles at the head; there the provider takes `realPath` (one memo per call).
    realPaths: () =>
      (
        oracle as unknown as { inlineRealPaths(): (fsPath: string) => string | undefined }
      ).inlineRealPaths(),
    realPath: (fsPath: string) => oracle.inlineRealPath(fsPath),
  };
  const provider = new InlineProvider(deps as unknown as InlineDeps);
  const request = (): Promise<unknown> =>
    provider.provideInlineCompletionItems(
      documentAt(DOC) as never,
      { line: 0, character: 0 } as never,
      { triggerKind: 0 } as never,
      {
        isCancellationRequested: false,
        onCancellationRequested: () => ({ dispose() {} }),
      },
    );
  return { fs, provider, boundaries, request };
}

const listingsOf = (calls: readonly string[], folder: string): number =>
  calls.filter((call) => call === `entries ${folder}`).length;

describe('WIN-PERF-1: the inline provider takes one listing memo per synchronous stretch (round 19)', () => {
  it('stretch 2 lists the tabs folder once for the document, the imports and the 10 open tabs', async () => {
    const { fs, boundaries, request } = setup();
    await request();
    expect(boundaries).toHaveLength(1);
    const second = fs.calls.slice(boundaries[0]);
    // Every tab was asked: its walk reached the listing of C:\ws\t (shared after the first).
    expect(listingsOf(second, 'C:\\ws\\t')).toBe(1);
    expect(listingsOf(second, 'C:\\ws')).toBe(1);
    expect(second.filter((call) => call.startsWith('realpathNative C:\\ws\\t\\'))).toHaveLength(10);
  });

  it('the memo does not survive the await: stretch 2 lists again what stretch 1 listed', async () => {
    const { fs, boundaries, request } = setup();
    await request();
    const first = fs.calls.slice(0, boundaries[0]);
    const second = fs.calls.slice(boundaries[0]);
    expect(listingsOf(first, 'C:\\ws')).toBe(1);
    expect(listingsOf(second, 'C:\\ws')).toBe(1);
    expect(listingsOf(second, 'C:\\')).toBe(1);
  });

  it('the memo is fresh per request: a second request lists again in each stretch', async () => {
    const { fs, boundaries, request } = setup();
    await request();
    const afterFirst = fs.calls.length;
    await request();
    expect(boundaries).toHaveLength(2);
    const stretch1 = fs.calls.slice(afterFirst, boundaries[1]);
    const stretch2 = fs.calls.slice(boundaries[1]);
    expect(listingsOf(stretch1, 'C:\\ws')).toBe(1);
    expect(listingsOf(stretch2, 'C:\\ws')).toBe(1);
    expect(listingsOf(stretch2, 'C:\\ws\\t')).toBe(1);
  });
});
