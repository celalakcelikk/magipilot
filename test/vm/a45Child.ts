// A45's child process (docs/plans/phase-5-windows.md, row A45): one entry point, or one raw call of
// a positive control, in a process of its own, so that the contact driver can tell which call made
// a contact and the parent can kill a call that hangs (60 s cap, tree kill). `networkLinks.test.ts`
// bundles this file with esbuild into the run's fixture folder and starts it with the runtime that
// runs the tests (`node.exe`, or VS Code's `Code.exe` with ELECTRON_RUN_AS_NODE=1).
//
// The entry points use the production adapters, each wrapped in a call recorder: `NODE_ORACLE_FS`
// through `createPathOracle`, `NODE_FOLDER_FS`, and an `ImportFs` made by spreading
// `NODE_FOLDER_FS` with Node's `realpath`, `stat` and `readFile`. No adapter method is called by
// name, and only entry points whose signatures are the same at `7d1c98e` and after commit 1b are
// driven (`indexSearchFolders` is looked up at run time; it exists from commit 2), so this file
// runs on both sides of the change.
import { lstatSync, promises, readFileSync, renameSync, statSync } from 'node:fs';
import { platformExcludeOptions } from '../../src/core/context/exclude';
import {
  DEFAULT_IMPORT_OPTIONS,
  ImportContext,
  type ImportFs,
} from '../../src/core/context/importContext';
import {
  indexDiscovery,
  scanFolderLinks,
  walkLinks,
  type ScanConfig,
} from '../../src/core/context/networkLinks';
import { NODE_FOLDER_FS, NODE_ORACLE_FS } from '../../src/core/context/nodeLinkFs';
import * as oracleModule from '../../src/core/context/pathOracle';
import type { A45ChildResult, A45ChildSpec } from './a45Cases';

const W = platformExcludeOptions('win32');
const PATTERNS = ['.env*', '*.pem', 'secrets/**'];
/** Deadlines long enough that a call that follows a link runs to its end and shows its time. */
const IMPORT_OPTIONS = { ...DEFAULT_IMPORT_OPTIONS, deadlineMs: 30_000, dependencyCheckMs: 30_000 };
/** When the measured call started (reset after the first collect of `dependenciesCurrent`). */
let startedAt = 0;

/** Code.exe runs this only as Node: no window, no Electron process type (the round 9 guard). */
function guard(): void {
  if (process.versions.electron === undefined) return;
  const type = (process as { type?: string }).type;
  if (type !== undefined || process.env.ELECTRON_RUN_AS_NODE !== '1') {
    process.stdout.write(`a45-child: ABORT, Code.exe is not running as Node (type ${type})\n`);
    process.exit(3);
  }
}

/** Each function member of an adapter, logged as `<member> <path>` (the root-relative rule is no call). */
function recorded<T extends object>(fs: T, calls: string[]): T {
  const out: Record<string, unknown> = {};
  for (const [name, member] of Object.entries(fs)) {
    if (typeof member !== 'function' || name === 'resolveRootRelative') {
      out[name] = member;
      continue;
    }
    const call = member as (path: string, ...rest: unknown[]) => unknown;
    out[name] = (path: string, ...rest: unknown[]) => {
      calls.push(`${name} ${path}`);
      return call(path, ...rest);
    };
  }
  return out as T;
}

/** An answer made plain for JSON (sets as sorted arrays). */
function plain(value: unknown): unknown {
  if (value instanceof Set) return [...(value as Set<unknown>)].map(String).sort();
  return value;
}

async function run(
  spec: A45ChildSpec,
  calls: string[],
): Promise<{ value?: unknown; missing?: string }> {
  const oracleFs = recorded(NODE_ORACLE_FS, calls);
  const folderFs = recorded(NODE_FOLDER_FS, calls);
  const importFs: ImportFs = {
    ...recorded(NODE_FOLDER_FS, calls),
    ...recorded(
      {
        realpath: (path: string) => promises.realpath(path),
        stat: async (path: string) => {
          const stats = await promises.stat(path);
          return { size: stats.size, mtimeMs: stats.mtimeMs, isFile: stats.isFile() };
        },
        readFile: (path: string) => promises.readFile(path, 'utf8'),
      },
      calls,
    ),
    openDocument: () => undefined,
  };
  const folder = spec.folder;
  const oracle = oracleModule.createPathOracle({
    fs: oracleFs,
    patterns: () => PATTERNS,
    options: () => W,
    folders: () => [folder],
    asRelativePath: (path) =>
      path.toLowerCase().startsWith(`${folder.toLowerCase()}\\`)
        ? path.slice(folder.length + 1)
        : path,
    gitRoots: () => [folder],
  });
  const collect = (context: ImportContext) =>
    context.collect({
      languageId: 'typescript',
      documentText: spec.documentText ?? '',
      documentPath: spec.document ?? spec.path,
      folderPath: folder,
      exclude: PATTERNS,
      excludeOptions: W,
    });
  switch (spec.entry) {
    case 'isExcludedPath attachment':
      return { value: oracle.isExcludedPath(spec.path, 'attachment') };
    case 'isExcludedPath diff':
      return { value: oracle.isExcludedPath(spec.path, 'diff') };
    case 'isExcludedPath element':
      return { value: oracle.isExcludedPath(spec.path, 'element') };
    case 'realpath':
      return { value: oracle.realpath(spec.path) ?? null };
    case 'isDirectory':
      return { value: oracle.isDirectory(spec.path) };
    case 'readdir':
      return { value: oracle.readdir(spec.path) ?? null };
    case 'inlineRealPath':
      return { value: oracle.inlineRealPath(spec.path) ?? null };
    case 'toolDeps matches':
      return { value: oracle.toolDeps([folder]).matches(spec.path) };
    case 'folderOnShare':
      return { value: await oracleModule.folderOnShare(folder, folderFs, W) };
    case 'resolveAttachmentNames': {
      let searches = 0;
      const names = await oracleModule.resolveAttachmentNames(['key', 'a.ts'], {
        folders: [{ fsPath: folder, followsSymlinks: true }],
        findFiles: () => {
          searches++;
          return Promise.resolve([]);
        },
        isExcludedPath: () => false,
        options: W,
        warn: () => {},
        fs: folderFs,
      });
      return { value: { names: plain(names), searches } };
    }
    case 'indexSearchFolders': {
      // P16, commit 2: chooses the folders that the content index may search, in P16's order
      // (`folderOnShare`, then the `search.followSymlinks` reader, then the scan). The call shape is
      // the one `pathOracle.test.ts` fixes (A43): `{ folders, fsPath, followsSymlinks, fs, options,
      // scan? }`; with no `scan` the production caps apply. Looked up at run time, so that this file
      // still builds and runs where it does not exist (it is a named skip there).
      const choose = (oracleModule as Record<string, unknown>)['indexSearchFolders'];
      if (typeof choose !== 'function') return { missing: 'indexSearchFolders (commit 2)' };
      const chosen: unknown = await (choose as (input: unknown) => unknown)({
        folders: [folder],
        fsPath: (one: string) => one,
        followsSymlinks: () => true,
        fs: folderFs,
        options: W,
      });
      return { value: chosen };
    }
    case 'indexDiscovery':
      return {
        value: await indexDiscovery(
          spec.found ?? [spec.path],
          { cut: false, workspaceFolders: 1, searchedFolders: 1 },
          folderFs,
          W,
        ),
      };
    case 'ImportContext.collect': {
      const result = await collect(new ImportContext(importFs, IMPORT_OPTIONS));
      return { value: { outcome: result.outcome, snippets: result.snippets.map((s) => s.path) } };
    }
    case 'dependenciesCurrent': {
      const context = new ImportContext(importFs, IMPORT_OPTIONS);
      const first = await collect(context);
      if (first.dependencies.length === 0) return { value: { first: 'no dependency' } };
      if (spec.swap === undefined) throw new Error('dependenciesCurrent needs a swap');
      // The swap is the test's own work, outside the recorder: a rename never follows a link.
      renameSync(spec.swap.from, spec.swap.aside);
      renameSync(spec.swap.fixture, spec.swap.from);
      calls.length = 0;
      startedAt = performance.now();
      return { value: await context.dependenciesCurrent(first.dependencies, undefined, 30_000) };
    }
    case 'scanFolderLinks': {
      // The scan-root alias cases (round 12): the written root is validated through
      // `folderOnShare` before any scan, as P16's order has it; a root on a share is never scanned.
      if (spec.validateRoot === true) {
        const onShare = await oracleModule.folderOnShare(folder, folderFs, W);
        if (onShare) return { value: { onShare: true, scanned: false } };
      }
      // At 7d1c98e this was a cast, so that it also checked against that commit's `ScanConfig`.
      // Commit 2b (rounds 15 and 16): no link-analysis bound, and the followSymlinks-on mode, the
      // scan that runs before `findFiles` (the mode is required, with no default).
      const config: ScanConfig = {
        maxDirs: Infinity,
        maxEntries: Infinity,
        maxLinkNodes: Infinity,
        maxLinkEdges: Infinity,
        maxLinkChain: Infinity,
      };
      const scan = await scanFolderLinks(folder, folderFs, W, config, { acceptInside: true });
      return {
        value: {
          ...(spec.validateRoot === true ? { onShare: false } : {}),
          refused: scan.refused,
          reason: scan.reason ?? null,
        },
      };
    }
    case 'raw stat': {
      // A positive control: a raw call that must reach the network.
      try {
        statSync(spec.path);
        return { value: 'ok' };
      } catch (err) {
        return { value: (err as NodeJS.ErrnoException).code ?? 'error' };
      }
    }
    case 'raw lstat': {
      try {
        const stats = lstatSync(spec.path);
        return { value: stats.isSymbolicLink() ? 'link' : stats.isDirectory() ? 'dir' : 'file' };
      } catch (err) {
        return { value: (err as NodeJS.ErrnoException).code ?? 'error' };
      }
    }
  }
}

async function main(): Promise<void> {
  guard();
  const spec = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as A45ChildSpec;
  const calls: string[] = [];
  const result: A45ChildResult = {
    marker: 'a45-child',
    id: spec.id,
    uv: process.versions.uv ?? '',
    node: process.versions.node,
    electron: process.versions.electron ?? null,
    ok: true,
    ms: 0,
    calls,
  };
  startedAt = performance.now();
  try {
    const answer = await run(spec, calls);
    if (answer.missing !== undefined) result.missing = answer.missing;
    else result.value = answer.value;
  } catch (err) {
    result.ok = false;
    result.error = `${(err as NodeJS.ErrnoException).code ?? ''} ${String((err as Error).message).slice(0, 200)}`;
  }
  // The wall time and the call count are the entry point's own, taken before the walk below.
  result.ms = Math.round(performance.now() - startedAt);
  result.entryCalls = calls.length;
  if (spec.walkPath !== undefined) {
    // E9 and E10 (row A45: `network`, never `absent`): the production walk once more, on the path
    // through the fixture, with the same recorder, so that the case records its class directly.
    try {
      result.walkClass = await walkLinks(spec.walkPath, recorded(NODE_FOLDER_FS, calls), W);
    } catch (err) {
      result.walkClass = `threw ${(err as NodeJS.ErrnoException).code ?? String(err)}`;
    }
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  // A call still pending in the thread pool (a follow that hangs on the network) must not keep
  // the process alive: the answer is written, so the process ends now.
  process.exit(0);
}

void main();
