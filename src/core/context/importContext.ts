// Signatures of the files a document imports (docs/plans/phase-3-context.md AC1–AC3b, C5). Pure:
// the file system comes in through `ImportFs`, so the safety rules run under unit tests.
// - A file is read only if its folder-relative path and its real path (relative to the folder's
//   real path) are both inside the workspace folder and both pass `magipilot.exclude`; if a
//   `realpath` fails the file is skipped (AGENTS rule 6, fail closed).
// - With "\" as a separator (win32): a workspace folder on a network path gets no import context,
//   and a candidate with "\" or ":" is skipped before any lookup (docs/plans/phase-5-windows.md
//   P9; `inside()` of imports.ts reads only "/"). Each path is walked before any call on it (review
//   of step 3; WIN-010, round 9): each component is read from its folder's typed listing, and only
//   an entry the listing does not show as a plain folder or file, or a name it does not hold
//   exactly, gets a `readlink`; no call asks for an entry's type by its own path, since Windows
//   would follow a reparse point that `readlink` cannot read. Only a walk that ends `local` permits
//   a further call. The workspace folder is walked before its real path (WIN-005): one whose walk is
//   not `local` gets no import context. So is the document: a network walk gives no import context,
//   an absent document still gets it with no call on its own path. A document that exists but whose
//   real path cannot be read, or is a network path, gets none (round 7, fail closed): its imports
//   would be looked up beside it, perhaps on a share behind a link to a mapped drive letter. A
//   candidate is walked as written and below the folder's real path: an absent one is not `stat`ed
//   and the next is tried; an existing one's real path is taken and walked before its `stat`
//   (round 7 verifiers, critic F9), and a network real path, or one that fails, ends the lookup. A
//   dependency's path and real path are walked again before they are looked up.
// - C7 (docs/plans/phase-5c-windows-tools.md D-k): on Windows each real path taken after a walk is
//   confirmed against the walk's real path (`confirmReal`), and a file is walked again with a fresh
//   memo after it is read (`rewalk`); a change reads nothing more, drops the text, or is `stale`.
// - Caps: import statements, files, file size, characters; a deadline; the caller's abort signal.
// - The state each file was read in is returned, so a cached completion can check it is current.
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { isExcluded, isNetworkPath, type ExcludeOptions } from './exclude';
import {
  confirmReal,
  mayFollow,
  rewalk,
  walkLinks,
  type LinkMemo,
  type ListEntry,
  type WalkReal,
} from './networkLinks';
import {
  candidatePaths,
  importLanguage,
  parseImports,
  type ImportLanguage,
  type Wanted,
} from './imports';
import { extractDeclarations, renderDeclarations, type Declaration } from './signatures';

export interface FileState {
  size: number;
  mtimeMs: number;
  isFile: boolean;
}

export interface OpenDocument {
  uri: string;
  version: number;
  text: string;
  isDirty: boolean;
}

/** Absolute OS paths throughout. */
export interface ImportFs {
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<FileState>;
  readFile(path: string): Promise<string>;
  /** The folder's entries with their types; never opens an entry. Asked on Windows only. */
  entries(path: string): Promise<readonly ListEntry[]>;
  /** A link's target, not followed; asked on Windows only. */
  readlink(path: string): Promise<string>;
  /** A root-relative path (`\x`) on the current drive (`resolveOnCurrentDrive`); Windows only. */
  resolveRootRelative(path: string): string;
  /** An open editor's document for this path (unsaved edits included), if any. */
  openDocument(path: string): OpenDocument | undefined;
}

/** How a dependency was read, to tell later whether it is still the same. */
export type DependencyState =
  | { kind: 'document'; path: string; realPath: string; uri: string; version: number }
  | {
      kind: 'file';
      path: string;
      realPath: string;
      size: number;
      mtimeMs: number;
      /** Windows: walk the path for a link to a share before it is looked up again. */
      checkLinks?: boolean;
    };

export interface ImportSnippet {
  /** Folder-relative POSIX path, as the document imports it. */
  path: string;
  text: string;
}

export interface ImportContextInput {
  languageId: string;
  documentText: string;
  /** Absolute paths of the document and of its workspace folder. */
  documentPath: string;
  folderPath: string;
  exclude: readonly string[];
  excludeOptions: ExcludeOptions;
  signal?: AbortSignal;
}

export interface ImportContextOptions {
  maxImports: number;
  maxFiles: number;
  maxCharsPerFile: number;
  maxFileBytes: number;
  deadlineMs: number;
  /** Deadline for checking a cached completion's dependencies (CTX-R004). */
  dependencyCheckMs: number;
  /** Extracted declarations kept between requests. */
  cacheEntries: number;
}

export const DEFAULT_IMPORT_OPTIONS: ImportContextOptions = {
  maxImports: 20,
  maxFiles: 3,
  maxCharsPerFile: 600,
  maxFileBytes: 256 * 1024,
  deadlineMs: 100,
  dependencyCheckMs: 50,
  cacheEntries: 50,
};

export interface ImportContextResult {
  snippets: ImportSnippet[];
  dependencies: DependencyState[];
  /** `error`: an unexpected failure while gathering; the request goes on without signatures. */
  outcome: 'ok' | 'deadline' | 'aborted' | 'error';
}

export type DependencyCheck = 'current' | 'stale' | 'deadline' | 'aborted';

const EMPTY: ImportContextResult = { snippets: [], dependencies: [], outcome: 'ok' };

/** A folder-relative POSIX path, or undefined when `path` is not inside `folder`. */
function folderRelative(folder: string, path: string): string | undefined {
  const rel = relative(folder, path);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return rel.split(sep).join('/');
}

/** A directory relative to the folder ('' for the folder itself), or undefined outside it. */
function folderDirectory(folder: string, dir: string): string | undefined {
  return relative(folder, dir) === '' ? '' : folderRelative(folder, dir);
}

/** Resolves when `signal` aborts, or never. */
function aborted(signal: AbortSignal | undefined): Promise<'aborted'> {
  return new Promise((resolve) => {
    if (!signal) return;
    if (signal.aborted) resolve('aborted');
    else signal.addEventListener('abort', () => resolve('aborted'), { once: true });
  });
}

/**
 * Runs `work` until it ends, the deadline passes or the signal aborts. `work` receives a check
 * that tells it to stop early once the outcome is decided.
 */
async function bounded<T>(
  work: (stopped: () => boolean) => Promise<T>,
  deadlineMs: number,
  signal: AbortSignal | undefined,
): Promise<T | 'deadline' | 'aborted'> {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'deadline'>((resolve) => {
    timer = setTimeout(() => resolve('deadline'), deadlineMs);
  });
  try {
    return await Promise.race([
      work(() => done || signal?.aborted === true),
      deadline,
      aborted(signal),
    ]);
  } finally {
    done = true;
    clearTimeout(timer);
  }
}

function mergeWanted(a: Wanted, b: Wanted): Wanted {
  if (a.names === undefined || b.names === undefined) return {};
  return {
    names: [...new Set([...a.names, ...b.names])],
    default: a.default === true || b.default === true,
  };
}

interface Resolved {
  path: string;
  absolute: string;
  realPath: string;
  state: FileState;
  wanted: Wanted;
  /** Windows: the real path the walk of `realPath` ended on, for C7's re-walk after the read. */
  walked?: string;
}

export class ImportContext {
  /** Declarations per file state (real path and size/mtime, or URI and version). */
  private readonly declarations = new Map<string, Declaration[]>();

  constructor(
    private readonly fs: ImportFs,
    private readonly options: ImportContextOptions = DEFAULT_IMPORT_OPTIONS,
  ) {}

  async collect(input: ImportContextInput): Promise<ImportContextResult> {
    const language = importLanguage(input.languageId);
    if (!language) return EMPTY;
    const result = await bounded(
      // A bug in the heuristics must never fail the inline request: no signatures instead.
      (stopped) =>
        this.gather(input, language, stopped).catch((): ImportContextResult => ({
          snippets: [],
          dependencies: [],
          outcome: 'error',
        })),
      this.options.deadlineMs,
      input.signal,
    );
    if (result === 'deadline' || result === 'aborted') {
      return { snippets: [], dependencies: [], outcome: result };
    }
    return result;
  }

  private async gather(
    input: ImportContextInput,
    language: ImportLanguage,
    stopped: () => boolean,
  ): Promise<ImportContextResult> {
    const fromDir = folderDirectory(input.folderPath, dirname(input.documentPath));
    if (fromDir === undefined) return EMPTY;
    // Nothing on a network path is resolved or read (AGENTS rule 5, O4).
    if (isNetworkPath(input.folderPath, input.excludeOptions)) return EMPTY;
    // The memo of every walk of this request: the listings read once.
    const links: LinkMemo = new Set();
    // A folder whose walk is not `local` (through a link to a share, unreadable, or gone): its real
    // path is not taken (P13, WIN-005, round 9).
    const folderWalk: WalkReal = { path: '', alias: [] };
    const folderOutcome = await walkLinks(
      input.folderPath,
      this.fs,
      input.excludeOptions,
      links,
      folderWalk,
    );
    if (!mayFollow(folderOutcome, input.excludeOptions)) return EMPTY;
    let folderReal: string;
    try {
      folderReal = await this.fs.realpath(input.folderPath);
    } catch {
      return EMPTY; // no real folder to compare with: read nothing
    }
    // A folder whose real path is on a share (a mapped drive): nothing on it is read, not even the
    // document's real path (P6, O4).
    if (isNetworkPath(folderReal, input.excludeOptions)) return EMPTY;
    const windows = input.excludeOptions.backslashIsSeparator === true;
    // C7: a folder real path that is not where the walk ended reads nothing.
    if (windows && !confirmReal(folderReal, folderWalk, input.excludeOptions)) return EMPTY;
    // A document at or below a link to a share is on the share: no real path, no import context.
    const documentFound: WalkReal = { path: '', alias: [] };
    const documentWalk = await walkLinks(
      input.documentPath,
      this.fs,
      input.excludeOptions,
      links,
      documentFound,
    );
    if (documentWalk === 'network') return EMPTY;
    // Under the win32 options a document the walk does not read fails closed (round 9).
    if (windows && documentWalk === 'unwalked') return EMPTY;
    let documentReal: string | undefined;
    // A document not on disk still gets import context, with no call on its own path (round 9).
    if (documentWalk !== 'absent') {
      try {
        documentReal = await this.fs.realpath(input.documentPath);
      } catch {
        // On Windows a document that exists (its walk read each component) but whose real path
        // cannot be read is unknown: it may lie on a share behind a link to a mapped drive letter,
        // and its imports would be looked up beside it (round 7). Off win32 a document not on disk
        // still gets import context.
        if (windows) return EMPTY;
      }
    }
    // A document whose real path is on a share (a mapped drive): nothing beside it is read (O4).
    // Nor one whose real path is not where its walk ended (C7).
    if (
      windows &&
      documentReal !== undefined &&
      !confirmReal(documentReal, documentFound, input.excludeOptions)
    )
      return EMPTY;
    const refs = parseImports(input.documentText, language, this.options.maxImports);
    const byReal = new Map<string, Resolved>();
    for (const ref of refs) {
      if (stopped()) return EMPTY;
      const resolved = await this.resolve(
        ref.specifier,
        language,
        fromDir,
        input,
        folderReal,
        links,
      );
      if (!resolved || resolved.realPath === documentReal) continue;
      const known = byReal.get(resolved.realPath);
      if (known) known.wanted = mergeWanted(known.wanted, ref.wanted);
      else byReal.set(resolved.realPath, { ...resolved, wanted: ref.wanted });
    }
    const snippets: ImportSnippet[] = [];
    const dependencies: DependencyState[] = [];
    for (const file of byReal.values()) {
      if (snippets.length >= this.options.maxFiles || stopped()) break;
      const read = await this.read(file, language, input.excludeOptions);
      if (!read) continue;
      const text = renderDeclarations(
        read.declarations,
        file.wanted,
        language,
        this.options.maxCharsPerFile,
      );
      if (text === '') continue;
      snippets.push({ path: file.path, text });
      dependencies.push(read.state);
    }
    return { snippets, dependencies, outcome: 'ok' };
  }

  /** The first existing candidate of a specifier, if it passes every rule; otherwise undefined. */
  private async resolve(
    specifier: string,
    language: ImportLanguage,
    fromDir: string,
    input: ImportContextInput,
    folderReal: string,
    links: LinkMemo,
  ): Promise<Omit<Resolved, 'wanted'> | undefined> {
    for (const path of candidatePaths(language, specifier, fromDir)) {
      const options = input.excludeOptions;
      if (options.backslashIsSeparator === true && /[\\:]/.test(path)) continue;
      // Through a link to a share the import names a network file: it is not looked up (O4). The
      // candidate is walked below the folder's real path and as written (`absolute`), which is the
      // path the calls below name (round 9, critic F9).
      const below = join(folderReal, ...path.split('/'));
      const absolute = join(input.folderPath, ...path.split('/'));
      const found: WalkReal = { path: '', alias: [] };
      let walked = await walkLinks(below, this.fs, options, links, found);
      if (walked === 'local' && absolute !== below) {
        walked = await walkLinks(absolute, this.fs, options, links, found);
      }
      // On Windows the walk has read each component: an absent candidate is not `stat`ed, and an
      // existing one's real path comes before its `stat`, which through a link to a mapped drive
      // letter would reach the share (round 7 verifiers). A real path that fails or is a network
      // path ends the lookup, with no fallback to another candidate. Under the win32 options a
      // candidate the walk does not read ends it too.
      if (walked === 'absent') continue;
      if (!mayFollow(walked, options)) return undefined;
      let realPath: string | undefined;
      let realWalk: WalkReal | undefined;
      if (walked === 'local') {
        realPath = await this.fs.realpath(absolute).catch(() => undefined);
        // C7: a real path that is not where the walk ended (or a network one) ends the lookup.
        if (realPath === undefined || !confirmReal(realPath, found, options)) return undefined;
        // The real path is walked before its `stat` and its read (critic F9).
        realWalk = { path: '', alias: [] };
        if (!mayFollow(await walkLinks(realPath, this.fs, options, links, realWalk), options)) {
          return undefined;
        }
      }
      const state = await this.fs.stat(absolute).catch(() => undefined);
      if (!state) continue;
      // The first existing candidate is what the import names: no fallback to another file.
      if (!state.isFile || state.size > this.options.maxFileBytes) return undefined;
      if (isExcluded(path, input.exclude, input.excludeOptions)) return undefined;
      realPath ??= await this.fs.realpath(absolute).catch(() => undefined);
      if (realPath === undefined || isNetworkPath(realPath, input.excludeOptions)) return undefined;
      const realRelative = folderRelative(folderReal, realPath);
      if (realRelative === undefined) return undefined;
      if (isExcluded(realRelative, input.exclude, input.excludeOptions)) return undefined;
      return { path, absolute, realPath, state, ...(realWalk ? { walked: realWalk.path } : {}) };
    }
    return undefined;
  }

  private async read(
    file: Resolved,
    language: ImportLanguage,
    options: ExcludeOptions,
  ): Promise<{ declarations: Declaration[]; state: DependencyState } | undefined> {
    // Unsaved edits are read from the editor (of either path, CTX-I008); otherwise the disk is
    // the truth, also for an open document (a hidden editor model may lag behind the disk).
    const open = this.editors(file.absolute, file.realPath).find((editor) => editor.isDirty);
    if (open) {
      if (Buffer.byteLength(open.text, 'utf8') > this.options.maxFileBytes) return undefined;
      const key = `doc\u0000${open.uri}\u0000${open.version}\u0000${language}`;
      return {
        declarations: this.extract(key, language, () => open.text),
        state: {
          kind: 'document',
          path: file.absolute,
          realPath: file.realPath,
          uri: open.uri,
          version: open.version,
        },
      };
    }
    const key = `file\u0000${file.realPath}\u0000${file.state.size}\u0000${file.state.mtimeMs}\u0000${language}`;
    let text: string | undefined;
    if (!this.declarations.has(key)) {
      text = await this.fs.readFile(file.realPath).catch(() => undefined);
      if (text === undefined) return undefined;
      // C7: walked again with a fresh memo after the read; elsewhere now, the text is dropped.
      if (
        file.walked !== undefined &&
        (await rewalk(file.realPath, this.fs, options)) !== file.walked
      )
        return undefined;
    }
    return {
      declarations: this.extract(key, language, () => text!),
      state: {
        kind: 'file',
        path: file.absolute,
        realPath: file.realPath,
        size: file.state.size,
        mtimeMs: file.state.mtimeMs,
        ...(options.backslashIsSeparator === true ? { checkLinks: true } : {}),
      },
    };
  }

  private extract(key: string, language: ImportLanguage, text: () => string): Declaration[] {
    const known = this.declarations.get(key);
    if (known) {
      this.declarations.delete(key);
      this.declarations.set(key, known);
      return known;
    }
    const declarations = extractDeclarations(language, text());
    this.declarations.set(key, declarations);
    while (this.declarations.size > this.options.cacheEntries) {
      this.declarations.delete(this.declarations.keys().next().value as string);
    }
    return declarations;
  }

  /** The open documents of a file under its path and its real path (a symlink and its target). */
  private editors(path: string, realPath: string): OpenDocument[] {
    const found = [this.fs.openDocument(path), this.fs.openDocument(realPath)].filter(
      (editor): editor is OpenDocument => editor !== undefined,
    );
    return found.filter((editor, i) => found.findIndex((e) => e.uri === editor.uri) === i);
  }

  /**
   * Synchronous: the editors of a dependency are as they were. A document read with unsaved edits
   * is still open in the same version, and no other editor of the file has unsaved edits; a file
   * read from disk has no editor with unsaved edits (CTX-I005, CTX-I008).
   */
  private editorsCurrent(dependency: DependencyState): boolean {
    const editors = this.editors(dependency.path, dependency.realPath);
    if (dependency.kind === 'document') {
      return (
        editors.some((e) => e.uri === dependency.uri && e.version === dependency.version) &&
        !editors.some((e) => e.uri !== dependency.uri && e.isDirty)
      );
    }
    return !editors.some((e) => e.isDirty);
  }

  /**
   * Whether every dependency is still in the state it was read in (CTX-R002–R004): a document
   * read with unsaved edits still open with the same version; or a file that is not open with
   * unsaved edits, still resolves to the same real path and has the same size and mtime.
   * Asynchronous, under a deadline.
   */
  async dependenciesCurrent(
    dependencies: readonly DependencyState[],
    signal?: AbortSignal,
    deadlineMs = this.options.dependencyCheckMs,
  ): Promise<DependencyCheck> {
    if (dependencies.length === 0) return 'current';
    const result = await bounded(
      async (stopped) => {
        // One memo for this check (round 9): its walks share the listings.
        const links: LinkMemo = new Set();
        const windows: ExcludeOptions = { backslashIsSeparator: true };
        for (const dependency of dependencies) {
          if (stopped()) return 'stale' as const;
          if (!this.editorsCurrent(dependency)) return 'stale';
          if (dependency.kind === 'document') continue;
          // A link to a share put on the path since it was read is not followed (O4); nor is a
          // path whose walk is not `local` (round 9: an absent one gets no real path or stat).
          const checkLinks = dependency.checkLinks === true;
          const found: WalkReal = { path: '', alias: [] };
          if (
            checkLinks &&
            (await walkLinks(dependency.path, this.fs, windows, links, found)) !== 'local'
          ) {
            return 'stale';
          }
          const realPath = await this.fs.realpath(dependency.path).catch(() => undefined);
          if (realPath !== dependency.realPath) return 'stale';
          // C7: a real path that is not where the walk ended.
          if (checkLinks && !confirmReal(realPath, found, windows)) return 'stale';
          // The real path is walked before its `stat` (critic F9).
          if (checkLinks && (await walkLinks(realPath, this.fs, windows, links)) !== 'local')
            return 'stale';
          const state = await this.fs.stat(dependency.realPath).catch(() => undefined);
          if (!state || state.size !== dependency.size || state.mtimeMs !== dependency.mtimeMs)
            return 'stale';
        }
        // An editor may have changed while the file system was awaited (CTX-I005).
        return dependencies.every((d) => this.editorsCurrent(d))
          ? ('current' as const)
          : ('stale' as const);
      },
      deadlineMs,
      signal,
    ).catch(() => 'stale' as const);
    return result;
  }
}
