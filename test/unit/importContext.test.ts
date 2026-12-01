import { spawnSync } from 'node:child_process';
import { join, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { platformExcludeOptions } from '../../src/core/context/exclude';
import {
  ImportContext,
  DEFAULT_IMPORT_OPTIONS,
  type FileState,
  type ImportContextInput,
  type ImportFs,
  type OpenDocument,
} from '../../src/core/context/importContext';
import { candidatePaths, parseImports } from '../../src/core/context/imports';
import { extractDeclarations, renderDeclarations } from '../../src/core/context/signatures';
import { maskCode as maskSource } from '../../src/core/context/mask';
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

/**
 * Windows paths (docs/plans/phase-5-windows.md T7): with "\" as the separator (on Windows, and in
 * `npm run test:win32paths`) the workspace folder is `C:\w`. The tests write paths POSIX-style.
 */
const WIN = sep === '\\';
/** `test:win32paths` on POSIX: `node:path` is `path.win32`, but the disk is not Windows. */
const MAPPED = WIN && process.platform !== 'win32';

/**
 * A test path in the platform's form: `/w/x` is `C:\w\x` on Windows, `D:/x` another drive, and
 * `//srv/x` the share `\\srv\x`.
 */
function P(path: string): string {
  if (!WIN) return path;
  const drive = path.startsWith('/') && !path.startsWith('//') ? 'C:' : '';
  return `${drive}${path}`.replaceAll('/', '\\');
}

/** The POSIX-style key MemFs stores a path under (the inverse of `P`). */
function key(path: string): string {
  if (!WIN) return path;
  const slashed = path.replaceAll('\\', '/');
  return /^[cC]:\//.test(slashed) ? slashed.slice(2) : slashed;
}

/**
 * An in-memory file system with symlinks, open documents and an optional delay. Keys are
 * POSIX-style; paths come in and go out in the platform's form (`P`, `key`).
 *
 * WIN-010 (A7 round 9): `entries` is the typed listing of a folder. `unsupported(key, target)` is
 * a reparse point that `readlink` cannot read: listed as a link, its `readlink` throws `EINVAL`
 * (or the code given), and any call that crosses it (`realpath`, `stat`, `readFile`, `entries`, a
 * `readlink` below it, and the recorded `lstat`, which libuv's fallback makes follow) records
 * `FOLLOW <path>` and, for a network target, `CONTACT <host>` in `witness`, then answers as the
 * target would. `lstat` stays a recorded member, outside `ImportFs` after WIN-010: `guard()` hands
 * production a proxy that records it as a violation. `log` holds every call in order, reads too.
 */
class MemFs implements ImportFs {
  files = new Map<string, { text: string; mtimeMs: number }>();
  links = new Map<string, string>();
  open = new Map<string, OpenDocument>();
  reads: string[] = [];
  /** `realpath`, `stat`, `entries`, `readlink` (and `lstat`) `<path>` for every call. */
  calls: string[] = [];
  /** Every call in order, `readFile <path>` included (WIN-010). */
  log: string[] = [];
  /** FOLLOW, CONTACT, violations and errors without a code (WIN-010). */
  readonly witness: Witness = newWitness();
  /** POSIX-style keys of reparse points that `readlink` cannot read. */
  unsupportedAt = new Map<
    string,
    { target: string; code: string; contact: boolean; answer?: string }
  >();
  /** POSIX-style keys whose realpath throws, with the code it throws (`EACCES`, `EPERM`, `ENOENT`). */
  failRealpath = new Map<string, string>();
  /** POSIX-style keys of folders whose listing fails with EACCES. */
  entriesErrors = new Set<string>();
  /**
   * A folder's real path seen by `realpath` only, not as a link (a mapped drive: `Z:` names a share
   * that no `lstat` shows): POSIX-style key → real path, applied to the paths below it too.
   */
  realpathGives = new Map<string, string>();
  delayMs = 0;
  /** A root-relative path as a host without a current drive gives it back: unchanged. */
  resolveRootRelative = (path: string): string => path;

  constructor(files: Record<string, string> = {}) {
    for (const [path, text] of Object.entries(files)) this.files.set(path, { text, mtimeMs: 1 });
  }

  /** This fake as `ImportContext` gets it (`ImportFs` after WIN-010). */
  guard(): MemFs {
    return guarded(this, SEAM.import, this.witness);
  }

  /** A reparse point that `readlink` cannot read at `link` (a POSIX-style key), leading to `target`. */
  unsupported(
    link: string,
    target: string,
    options: { code?: string; contact?: boolean; answer?: string } = {},
  ): this {
    this.unsupportedAt.set(link, {
      target,
      code: options.code ?? 'EINVAL',
      contact: options.contact ?? shareHost(target) !== undefined,
      ...(options.answer !== undefined ? { answer: options.answer } : {}),
    });
    return this;
  }

  /** Node's junction to `\\??\\UNC\\host\\x`: unreadable; Windows answers ENOENT, no contact. */
  nodeUncJunction(link: string, host: string): this {
    return this.unsupported(link, `\\??\\UNC\\${host}\\x`, { contact: false, answer: 'ENOENT' });
  }

  private async pause(): Promise<void> {
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
  }

  private note(call: string, path: string): void {
    this.calls.push(`${call} ${path}`);
    this.log.push(`${call} ${path}`);
  }

  /**
   * Follows symlinks of the path and of its parent directories. Crossing an unreadable reparse
   * point records the follow and answers as its target (a POSIX-style key, or a share that fails).
   */
  private resolve(path: string, call = 'resolve'): string {
    let current = path;
    for (let hops = 0; hops < 10; hops++) {
      let changed = false;
      for (const [link, entry] of this.unsupportedAt) {
        if (current === link || current.startsWith(`${link}/`)) {
          this.witness.follow.push(`FOLLOW ${P(link)}`);
          const host = shareHost(entry.target);
          if (entry.contact && host !== undefined) this.witness.contact.push(`CONTACT ${host}`);
          if (entry.answer !== undefined) throw errnoError(entry.answer, call, path);
          if (host !== undefined) throw errnoError('ECONNRESET', call, path);
          current = entry.target + current.slice(link.length);
          changed = true;
        }
      }
      for (const [link, target] of this.links) {
        if (current === link || current.startsWith(`${link}/`)) {
          current = target + current.slice(link.length);
          changed = true;
        }
      }
      if (!changed) return current;
    }
    throw errnoError('ELOOP', call, path);
  }

  private isDir(k: string): boolean {
    return (
      k === '/' ||
      [...this.files.keys(), ...this.links.keys(), ...this.unsupportedAt.keys()].some((f) =>
        f.startsWith(`${k}/`),
      )
    );
  }

  async realpath(path: string): Promise<string> {
    await this.pause();
    this.note('realpath', path);
    const failure = this.failRealpath.get(key(path));
    if (failure !== undefined) throw errnoError(failure, 'realpath', path);
    for (const [folder, real] of this.realpathGives) {
      const k = key(path);
      if (k === folder || k.startsWith(`${folder}/`)) return P(real + k.slice(folder.length));
    }
    const real = this.resolve(key(path), 'realpath');
    const isDir = [...this.files.keys()].some((f) => f.startsWith(`${real}/`));
    if (!this.files.has(real) && !isDir) throw errnoError('ENOENT', 'realpath', path);
    return P(real);
  }

  async stat(path: string): Promise<FileState> {
    await this.pause();
    this.note('stat', path);
    const file = this.files.get(this.resolve(key(path), 'stat'));
    if (!file) throw errnoError('ENOENT', 'stat', path);
    return { size: Buffer.byteLength(file.text), mtimeMs: file.mtimeMs, isFile: true };
  }

  async readFile(path: string): Promise<string> {
    await this.pause();
    this.reads.push(path);
    this.log.push(`readFile ${path}`);
    const file = this.files.get(this.resolve(key(path), 'open'));
    if (!file) throw errnoError('ENOENT', 'open', path);
    return file.text;
  }

  /** A link of the path itself (its folders resolved first), else an entry that exists. */
  async lstat(path: string): Promise<{ isSymbolicLink(): boolean }> {
    await this.pause();
    this.note('lstat', path);
    const k = key(path);
    const slash = k.lastIndexOf('/');
    const own = slash > 0 ? `${this.resolve(k.slice(0, slash), 'lstat')}${k.slice(slash)}` : k;
    if (this.links.has(own)) return { isSymbolicLink: () => true };
    // libuv's fallback opens an unreadable reparse point and reports its target.
    const real = this.resolve(own, 'lstat');
    // A folder holds a file or a link (a link's folder exists, as on a real disk).
    const isDir = [...this.files.keys(), ...this.links.keys()].some((f) =>
      f.startsWith(`${real}/`),
    );
    if (!this.files.has(real) && !isDir) throw errnoError('ENOENT', 'lstat', path);
    return { isSymbolicLink: () => false };
  }

  async readlink(path: string): Promise<string> {
    await this.pause();
    this.note('readlink', path);
    const k = key(path);
    const slash = k.lastIndexOf('/');
    const own = slash > 0 ? `${this.resolve(k.slice(0, slash), 'readlink')}${k.slice(slash)}` : k;
    const unsupported = this.unsupportedAt.get(own);
    if (unsupported !== undefined) throw errnoError(unsupported.code, 'readlink', path);
    const target = this.links.get(own);
    if (target !== undefined) return P(target);
    if (this.files.has(own) || this.isDir(own)) throw errnoError('EINVAL', 'readlink', path);
    throw errnoError('ENOENT', 'readlink', path);
  }

  /** The typed listing of a folder (WIN-010): links, folders and files below it. */
  async entries(path: string): Promise<FakeEntry[]> {
    await this.pause();
    this.note('entries', path);
    if (this.entriesErrors.has(key(path))) throw errnoError('EACCES', 'scandir', path);
    const k = this.resolve(key(path), 'scandir');
    if (this.files.has(k)) throw errnoError('ENOTDIR', 'scandir', path);
    if (!this.isDir(k)) throw errnoError('ENOENT', 'scandir', path);
    const prefix = k === '/' ? '/' : `${k}/`;
    const listed = new Map<string, FakeEntry>();
    for (const at of [...this.links.keys(), ...this.unsupportedAt.keys()]) {
      if (!at.startsWith(prefix) || at.slice(prefix.length).includes('/')) continue;
      listed.set(at, entryOf(at.slice(prefix.length), 'link'));
    }
    for (const at of [...this.files.keys(), ...this.links.keys(), ...this.unsupportedAt.keys()]) {
      if (!at.startsWith(prefix)) continue;
      const name = at.slice(prefix.length).split('/')[0]!;
      const child = `${prefix}${name}`;
      if (name === '' || listed.has(child)) continue;
      listed.set(child, entryOf(name, this.files.has(child) ? 'file' : 'dir'));
    }
    return [...listed.values()];
  }

  openDocument(path: string): OpenDocument | undefined {
    return this.open.get(key(path));
  }
}

const D_TS =
  'export function add(a: number, b: number): number {\n  return a + b; // BODY\n}\nexport function sub(a: number, b: number): number {\n  return a - b;\n}\n';

function input(text: string, overrides: Partial<ImportContextInput> = {}): ImportContextInput {
  return {
    languageId: 'typescript',
    documentText: text,
    documentPath: P('/w/src/c.ts'),
    folderPath: P('/w'),
    exclude: ['.env*', '*.pem', 'secrets/**'],
    // Production's options of the platform the paths follow (T8): Windows matching under "\\".
    excludeOptions: WIN ? platformExcludeOptions('win32') : { caseInsensitive: false },
    ...overrides,
  };
}

describe('parseImports', () => {
  it('reads local TS/JS imports with their names, in source order', () => {
    const text = [
      "import a from './a';",
      'import { b, c as d, type E } from "../lib/b.js";',
      "import * as ns from './ns';",
      "import def, { x } from './mixed';",
      "import 'side-effect';",
      "import z from 'react';",
      "const { r1, r2: alias } = require('./req');",
      "const whole = require('./whole');",
      "// import { no } from './commented';",
      "/* import { no2 } from './commented2'; */",
    ].join('\n');
    expect(parseImports(text, 'ts', 20)).toEqual([
      { specifier: './a', wanted: { names: [], default: true } },
      { specifier: '../lib/b.js', wanted: { names: ['b', 'c', 'E'] } },
      { specifier: './ns', wanted: {} },
      { specifier: './mixed', wanted: { names: ['x'], default: true } },
      { specifier: './req', wanted: { names: ['r1', 'r2'] } },
      { specifier: './whole', wanted: {} },
    ]);
  });

  it('reads Python relative and module imports', () => {
    const text = [
      'from .util import add, sub as s',
      'from ..pkg.mod import (',
      '  A,',
      '  B,',
      ')',
      'from . import helpers',
      'import os.path, pkg.tools as t',
      'from .star import *',
      '# from .no import x',
    ].join('\n');
    expect(parseImports(text, 'python', 20)).toEqual([
      { specifier: '.util', wanted: { names: ['add', 'sub'] } },
      { specifier: '..pkg.mod', wanted: { names: ['A', 'B'] } },
      { specifier: '.helpers', wanted: {} },
      { specifier: '.', wanted: { names: ['helpers'] } },
      { specifier: 'os.path', wanted: {} },
      { specifier: 'pkg.tools', wanted: {} },
      { specifier: '.star', wanted: {} },
    ]);
  });

  it('looks at no more than maxImports statements', () => {
    const text = Array.from({ length: 30 }, (_, i) => `import { f${i} } from './m${i}';`).join(
      '\n',
    );
    expect(parseImports(text, 'ts', 20)).toHaveLength(20);
  });
});

describe('candidatePaths', () => {
  it('resolves TS/JS specifiers with extensions, index files and .js → .ts', () => {
    const plain = candidatePaths('ts', './b', 'src');
    expect(plain.slice(0, 3)).toEqual(['src/b.ts', 'src/b.tsx', 'src/b.d.ts']);
    expect(plain).toContain('src/b/index.ts');
    expect(candidatePaths('ts', '../lib/b.js', 'src/x')).toEqual([
      'src/lib/b.ts',
      'src/lib/b.tsx',
      'src/lib/b.js',
    ]);
  });

  it('resolves Python relative and absolute modules', () => {
    expect(candidatePaths('python', '.util', 'pkg')).toEqual([
      'pkg/util.py',
      'pkg/util/__init__.py',
    ]);
    expect(candidatePaths('python', '..pkg.mod', 'a/b')).toEqual([
      'a/pkg/mod.py',
      'a/pkg/mod/__init__.py',
    ]);
    expect(candidatePaths('python', 'pkg.tools', 'app')).toEqual([
      'app/pkg/tools.py',
      'app/pkg/tools/__init__.py',
      'pkg/tools.py',
      'pkg/tools/__init__.py',
    ]);
    expect(candidatePaths('python', '.', 'pkg')).toEqual(['pkg/__init__.py']);
  });

  it('never returns a path that leaves the workspace folder', () => {
    expect(candidatePaths('ts', '../../x', 'src')).toEqual([]);
    expect(candidatePaths('python', '...x', 'a')).toEqual([]);
  });
});

describe('extractDeclarations (TS/JS)', () => {
  const source = [
    '// a { brace in a comment',
    "import { x } from './x';",
    'export interface Point { x: number; y: number }',
    'export type Id = string | number;',
    'export const LIMIT = 10;',
    'export const add = (a: number, b: number): number => a + b;',
    'export const run = async (s: string) => {',
    '  return s;',
    '};',
    'export const conf: Config = { a: 1 };',
    'export function sum(values: number[]): { total: number } {',
    '  const s = "}{";',
    '  return { total: values.length };',
    '}',
    'export async function fetchJson<T>(url: string): Promise<T> {',
    '  return (await fetch(url)).json() as T;',
    '}',
    'export default class Store<T> extends Base<T> {',
    '  private secret = 1;',
    '  #hidden = 2;',
    '  readonly name: string;',
    '  static count = 0;',
    '  constructor(private readonly items: T[]) {',
    '    super();',
    '  }',
    '  get size(): number { return this.items.length; }',
    '  add(item: T): void {',
    '    this.items.push(item);',
    '  }',
    '}',
    'export enum Color { Red, Green }',
    'function local() {}',
  ].join('\n');

  it('keeps exported declarations without their bodies', () => {
    expect(extractDeclarations('ts', source).map((d) => [d.name, d.isDefault, d.text])).toEqual([
      ['Point', false, 'export interface Point { x: number; y: number }'],
      ['Id', false, 'export type Id = string | number;'],
      ['LIMIT', false, 'export const LIMIT = …;'],
      ['add', false, 'export const add = (a: number, b: number): number => …;'],
      ['run', false, 'export const run = async (s: string) => …;'],
      ['conf', false, 'export const conf: Config;'],
      ['sum', false, 'export function sum(values: number[]): { total: number };'],
      ['fetchJson', false, 'export async function fetchJson<T>(url: string): Promise<T>;'],
      [
        'Store',
        true,
        [
          'export default class Store<T> extends Base<T> {',
          '  readonly name: string;',
          '  static count;',
          '  constructor(private readonly items: T[]);',
          '  get size(): number;',
          '  add(item: T): void;',
          '}',
        ].join('\n'),
      ],
      ['Color', false, 'export enum Color { Red, Green }'],
    ]);
  });

  it('takes top-level functions and classes of a file without ES exports (CommonJS)', () => {
    const cjs =
      'function helper(a, b) {\n  return a;\n}\nclass Box {\n  open() {}\n}\nmodule.exports = { helper, Box };\n';
    expect(extractDeclarations('ts', cjs).map((d) => d.text)).toEqual([
      'function helper(a, b);',
      'class Box {\n  open();\n}',
    ]);
  });

  it('reads past a regular expression that holds quotes and unbalanced brackets', () => {
    const text = [
      "const LIMIT = /\\b(?:you['’]ve hit|\\(open)\\b/i;",
      'const half = total / 2 / count;',
      'export function after(a: number): number {',
      '  return a;',
      '}',
    ].join('\n');
    expect(extractDeclarations('ts', text).map((d) => d.text)).toEqual([
      'export function after(a: number): number;',
    ]);
  });

  it('masks comments and strings without moving any character', () => {
    const text = 'const a = "{"; // }\n/* { */ const b = `x${1}`;';
    const masked = maskSource(text, 'ts');
    expect(masked).toHaveLength(text.length);
    expect(masked).not.toMatch(/[{}]/);
  });
});

describe('extractDeclarations (Python)', () => {
  const source = [
    '"""Doc with def fake(): and class Fake:"""',
    'from dataclasses import dataclass',
    '',
    '@dataclass',
    'class Money:',
    '    """Money."""',
    '    amount: int',
    '    currency: str = "EUR"',
    '',
    '    def __init__(self, amount: int, currency: str = "EUR") -> None:',
    '        self.amount = amount',
    '',
    '    @property',
    '    def label(self) -> str:',
    '        return f"{self.amount}"',
    '',
    '    def _private(self):',
    '        pass',
    '',
    'def add(a: int,',
    '        b: int) -> int:',
    '    # comment: not a header',
    '    return a + b',
    '',
    'async def fetch(url: str) -> dict[str, int]:',
    '    return {}',
    '',
    'def _hidden():',
    '    pass',
  ].join('\n');

  it('keeps functions and classes with fields and public methods, bodies as ...', () => {
    expect(extractDeclarations('python', source).map((d) => [d.name, d.text])).toEqual([
      [
        'Money',
        [
          '@dataclass',
          'class Money:',
          '    amount: int',
          '    currency: str',
          '    def __init__(self, amount: int, currency: str = "EUR") -> None: ...',
          '    @property',
          '    def label(self) -> str: ...',
        ].join('\n'),
      ],
      ['add', 'def add(a: int,\n        b: int) -> int: ...'],
      ['fetch', 'async def fetch(url: str) -> dict[str, int]: ...'],
      ['_hidden', 'def _hidden(): ...'],
    ]);
  });

  it('renders only public names unless they are imported by name', () => {
    const declarations = extractDeclarations('python', source);
    expect(renderDeclarations(declarations, {}, 'python', 600)).not.toContain('_hidden');
    expect(renderDeclarations(declarations, { names: ['_hidden'] }, 'python', 600)).toBe(
      'def _hidden(): ...',
    );
  });
});

describe('renderDeclarations', () => {
  const declarations = extractDeclarations(
    'ts',
    D_TS + 'export default function main(): void {}\n',
  );

  it('keeps named imports, the default export, or everything', () => {
    expect(renderDeclarations(declarations, { names: ['sub'] }, 'ts', 600)).toBe(
      'export function sub(a: number, b: number): number;',
    );
    expect(renderDeclarations(declarations, { names: [], default: true }, 'ts', 600)).toBe(
      'export default function main(): void;',
    );
    expect(renderDeclarations(declarations, {}, 'ts', 600).split('\n')).toHaveLength(3);
  });

  it('cuts at a line end within maxChars', () => {
    const text = renderDeclarations(declarations, {}, 'ts', 60);
    expect(text).toBe('export function add(a: number, b: number): number;');
  });
});

describe('ImportContext.collect', () => {
  const C_TS = "import { add } from './d';\n\nexport const x = add(1, 2);\n";

  it('returns the signatures of an imported file, not its body, with its dependency state', async () => {
    const fs = new MemFs({ '/w/src/c.ts': C_TS, '/w/src/d.ts': D_TS });
    const result = await new ImportContext(fs).collect(input(C_TS));
    expect(result.outcome).toBe('ok');
    expect(result.snippets).toEqual([
      { path: 'src/d.ts', text: 'export function add(a: number, b: number): number;' },
    ]);
    expect(result.snippets[0]!.text).not.toContain('BODY');
    expect(result.dependencies).toEqual([
      {
        kind: 'file',
        path: P('/w/src/d.ts'),
        realPath: P('/w/src/d.ts'),
        size: Buffer.byteLength(D_TS),
        mtimeMs: 1,
        // Under Windows paths the dependency is walked for links before it is checked again.
        ...(WIN ? { checkLinks: true } : {}),
      },
    ]);
  });

  it('never reads a file excluded by its relative path', async () => {
    const text = "import { mulKey } from '../secrets/keys';\n";
    const fs = new MemFs({
      '/w/src/c.ts': text,
      '/w/secrets/keys.ts': "export const mulKey = 'x';\n",
    });
    const result = await new ImportContext(fs).collect(input(text));
    expect(result.snippets).toEqual([]);
    expect(fs.reads).toEqual([]);
  });

  it('never reads a symlink whose real path is excluded or outside the folder', async () => {
    const text = "import * as env from './link';\nimport * as out from './out';\n";
    const fs = new MemFs({
      '/w/src/c.ts': text,
      '/w/.env': 'export const KEY = 1;\n',
      '/elsewhere/x.ts': 'export function leak(): void {}\n',
    });
    fs.links.set('/w/src/link.ts', '/w/.env');
    fs.links.set('/w/src/out.ts', '/elsewhere/x.ts');
    const result = await new ImportContext(fs).collect(input(text));
    expect(result.snippets).toEqual([]);
    expect(fs.reads).toEqual([]);
  });

  it.skipIf(!WIN)('never reads a symlink to another drive (Windows)', async () => {
    const text = "import * as out from './out';\n";
    const fs = new MemFs({
      '/w/src/c.ts': text,
      'D:/elsewhere/x.ts': 'export function leak(): void {}\n',
    });
    fs.links.set('/w/src/out.ts', 'D:/elsewhere/x.ts');
    expect(await fs.realpath(P('/w/src/out.ts'))).toBe('D:\\elsewhere\\x.ts');
    const result = await new ImportContext(fs).collect(input(text));
    expect(result.snippets).toEqual([]);
    expect(fs.reads).toEqual([]);
  });

  it('skips a file whose realpath fails', async () => {
    const fs = new MemFs({ '/w/src/c.ts': C_TS, '/w/src/d.ts': D_TS });
    fs.failRealpath.set('/w/src/d.ts', 'EACCES');
    expect((await new ImportContext(fs).collect(input(C_TS))).snippets).toEqual([]);
    expect(fs.reads).toEqual([]);
  });

  it('reads nothing when the folder has no realpath', async () => {
    const fs = new MemFs({ '/w/src/c.ts': C_TS, '/w/src/d.ts': D_TS });
    fs.failRealpath.set('/w', 'EACCES');
    expect((await new ImportContext(fs).collect(input(C_TS))).snippets).toEqual([]);
  });

  it('works when the workspace folder itself is reached through a symlink', async () => {
    const fs = new MemFs({ '/real/w/src/c.ts': C_TS, '/real/w/src/d.ts': D_TS });
    fs.links.set('/w', '/real/w');
    const result = await new ImportContext(fs).collect(input(C_TS));
    expect(result.snippets.map((s) => s.path)).toEqual(['src/d.ts']);
  });

  it('takes the first existing candidate only: an excluded one is not replaced by the next', async () => {
    const text = "import * as d from './d';\n";
    const fs = new MemFs({ '/w/src/c.ts': text, '/w/src/d.ts': D_TS, '/w/src/d/index.ts': D_TS });
    const result = await new ImportContext(fs).collect(input(text, { exclude: ['src/d.ts'] }));
    expect(result.snippets).toEqual([]);
  });

  it('skips a file over the size cap without reading it', async () => {
    const text = "import * as big from './big';\n";
    const fs = new MemFs({
      '/w/src/c.ts': text,
      '/w/src/big.ts': `export const big = 1;${' '.repeat(300 * 1024)}`,
    });
    expect((await new ImportContext(fs).collect(input(text))).snippets).toEqual([]);
    expect(fs.reads).toEqual([]);
  });

  it('stops at the file cap, in import order', async () => {
    const names = ['a', 'b', 'e', 'f'];
    const text = names.map((m) => `import * as ${m} from './${m}';`).join('\n');
    const files: Record<string, string> = { '/w/src/c.ts': text };
    for (const m of names) files[`/w/src/${m}.ts`] = `export function ${m}Fn(): void {}\n`;
    const result = await new ImportContext(new MemFs(files)).collect(input(text));
    expect(result.snippets.map((s) => s.path)).toEqual(['src/a.ts', 'src/b.ts', 'src/e.ts']);
    expect(result.dependencies).toHaveLength(3);
  });

  it('merges the names of two imports of the same file, and skips the document itself', async () => {
    const text =
      "import { add } from './d';\nimport { sub } from './d.js';\nimport * as self from './c';\n";
    const fs = new MemFs({ '/w/src/c.ts': text, '/w/src/d.ts': D_TS });
    const result = await new ImportContext(fs).collect(input(text));
    expect(result.snippets).toEqual([
      {
        path: 'src/d.ts',
        text: 'export function add(a: number, b: number): number;\nexport function sub(a: number, b: number): number;',
      },
    ]);
  });

  it("prefers an open document's unsaved text and records its version", async () => {
    const fs = new MemFs({ '/w/src/c.ts': C_TS, '/w/src/d.ts': D_TS });
    fs.open.set('/w/src/d.ts', {
      uri: 'file:///w/src/d.ts',
      version: 7,
      text: 'export function add(a: string): string {\n  return a;\n}\n',
      isDirty: true,
    });
    const result = await new ImportContext(fs).collect(input(C_TS));
    expect(result.snippets[0]!.text).toBe('export function add(a: string): string;');
    expect(result.dependencies[0]).toMatchObject({ kind: 'document', version: 7 });
    expect(fs.reads).toEqual([]);
  });

  it('reads an open document without unsaved edits from disk, and checks it there', async () => {
    const fs = new MemFs({ '/w/src/c.ts': C_TS, '/w/src/d.ts': D_TS });
    fs.open.set('/w/src/d.ts', {
      uri: 'file:///w/src/d.ts',
      version: 2,
      text: 'export function stale(): void {}\n',
      isDirty: false,
    });
    const context = new ImportContext(fs);
    const result = await context.collect(input(C_TS));
    expect(result.snippets[0]!.text).toBe('export function add(a: number, b: number): number;');
    expect(result.dependencies[0]).toMatchObject({ kind: 'file' });
    fs.files.set('/w/src/d.ts', { text: D_TS, mtimeMs: 9 });
    expect(await context.dependenciesCurrent(result.dependencies, undefined, 50)).toBe('stale');
  });

  it('reuses extracted declarations while the file is unchanged', async () => {
    const fs = new MemFs({ '/w/src/c.ts': C_TS, '/w/src/d.ts': D_TS });
    const context = new ImportContext(fs);
    await context.collect(input(C_TS));
    await context.collect(input(C_TS));
    expect(fs.reads).toHaveLength(1);
    fs.files.set('/w/src/d.ts', { text: D_TS.replace('add', 'plus'), mtimeMs: 2 });
    await context.collect(input(C_TS));
    expect(fs.reads).toHaveLength(2);
  });

  it('gives up at the deadline with no signatures', async () => {
    const fs = new MemFs({ '/w/src/c.ts': C_TS, '/w/src/d.ts': D_TS });
    fs.delayMs = 60;
    const context = new ImportContext(fs, { ...DEFAULT_IMPORT_OPTIONS, deadlineMs: 100 });
    const started = Date.now();
    const result = await context.collect(input(C_TS));
    expect(result).toEqual({ snippets: [], dependencies: [], outcome: 'deadline' });
    expect(Date.now() - started).toBeLessThan(250);
  });

  it('ends at once when the signal aborts', async () => {
    const fs = new MemFs({ '/w/src/c.ts': C_TS, '/w/src/d.ts': D_TS });
    fs.delayMs = 50;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const result = await new ImportContext(fs).collect(input(C_TS, { signal: controller.signal }));
    expect(result.outcome).toBe('aborted');
  });

  it('reads Python relative imports', async () => {
    const main = 'from .util import add\n\nprint(add(1, 2))\n';
    const fs = new MemFs({
      '/w/pkg/main.py': main,
      '/w/pkg/util.py':
        'def add(a: int, b: int) -> int:\n    return a + b\n\ndef mul(a, b):\n    return a * b\n',
    });
    const result = await new ImportContext(fs).collect(
      input(main, { languageId: 'python', documentPath: P('/w/pkg/main.py') }),
    );
    expect(result.snippets).toEqual([
      { path: 'pkg/util.py', text: 'def add(a: int, b: int) -> int: ...' },
    ]);
  });

  it('does nothing for other languages', async () => {
    const fs = new MemFs({ '/w/src/c.go': 'import "./d"' });
    const result = await new ImportContext(fs).collect(input('import "./d"', { languageId: 'go' }));
    expect(result.snippets).toEqual([]);
  });
});

describe('ImportContext.dependenciesCurrent', () => {
  async function collected(fs: MemFs) {
    const context = new ImportContext(fs);
    const text = "import { add } from './d';\n";
    const result = await context.collect(input(text));
    return { context, dependencies: result.dependencies };
  }

  it('is current while the file is unchanged, and stale after a change', async () => {
    const fs = new MemFs({ '/w/src/d.ts': D_TS });
    const { context, dependencies } = await collected(fs);
    expect(await context.dependenciesCurrent(dependencies, undefined, 50)).toBe('current');
    fs.files.set('/w/src/d.ts', { text: D_TS, mtimeMs: 2 });
    expect(await context.dependenciesCurrent(dependencies, undefined, 50)).toBe('stale');
  });

  it('is stale when the file is open with unsaved edits, or deleted', async () => {
    const fs = new MemFs({ '/w/src/d.ts': D_TS });
    const { context, dependencies } = await collected(fs);
    fs.open.set('/w/src/d.ts', { uri: 'file:///w/src/d.ts', version: 2, text: '', isDirty: true });
    expect(await context.dependenciesCurrent(dependencies, undefined, 50)).toBe('stale');
    fs.open.clear();
    fs.files.delete('/w/src/d.ts');
    expect(await context.dependenciesCurrent(dependencies, undefined, 50)).toBe('stale');
  });

  it('is stale when a symlink now points elsewhere, whatever the target extension', async () => {
    const fs = new MemFs({ '/w/data/one.source': D_TS, '/w/data/two.source': D_TS });
    fs.links.set('/w/src/d.ts', '/w/data/one.source');
    const { context, dependencies } = await collected(fs);
    expect(dependencies[0]).toMatchObject({ realPath: P('/w/data/one.source') });
    expect(await context.dependenciesCurrent(dependencies, undefined, 50)).toBe('current');
    fs.files.set('/w/data/one.source', { text: D_TS, mtimeMs: 5 });
    expect(await context.dependenciesCurrent(dependencies, undefined, 50)).toBe('stale');
    fs.files.set('/w/data/one.source', { text: D_TS, mtimeMs: 1 });
    fs.links.set('/w/src/d.ts', '/w/data/two.source');
    expect(await context.dependenciesCurrent(dependencies, undefined, 50)).toBe('stale');
  });

  it('follows the version of a document read with unsaved edits', async () => {
    const fs = new MemFs({ '/w/src/d.ts': D_TS });
    fs.open.set('/w/src/d.ts', {
      uri: 'file:///w/src/d.ts',
      version: 3,
      text: D_TS,
      isDirty: true,
    });
    const { context, dependencies } = await collected(fs);
    expect(await context.dependenciesCurrent(dependencies, undefined, 50)).toBe('current');
    fs.open.set('/w/src/d.ts', {
      uri: 'file:///w/src/d.ts',
      version: 4,
      text: D_TS,
      isDirty: true,
    });
    expect(await context.dependenciesCurrent(dependencies, undefined, 50)).toBe('stale');
    fs.open.clear();
    expect(await context.dependenciesCurrent(dependencies, undefined, 50)).toBe('stale');
  });

  it('reports the deadline and an abort instead of blocking', async () => {
    const fs = new MemFs({ '/w/src/d.ts': D_TS });
    const { context, dependencies } = await collected(fs);
    fs.delayMs = 200;
    expect(await context.dependenciesCurrent(dependencies, undefined, 50)).toBe('deadline');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    expect(await context.dependenciesCurrent(dependencies, controller.signal, 500)).toBe('aborted');
  });
});

describe('inspection fixes (phase-3-context round 1)', () => {
  it('keeps offsets right after characters outside the BMP (CTX-I001)', () => {
    expect(
      extractDeclarations('ts', '// 😀😀\nexport function add(): number {\n  return 1;\n}\n').map(
        (d) => d.text,
      ),
    ).toEqual(['export function add(): number;']);
    expect(parseImports("// 😀\nconst s = '😀';\nimport { a } from './a';\n", 'ts', 20)).toEqual([
      { specifier: './a', wanted: { names: ['a'] } },
    ]);
    expect(
      extractDeclarations('python', '# 😀\ndef add(a: int) -> int:\n    return a\n').map(
        (d) => d.text,
      ),
    ).toEqual(['def add(a: int) -> int: ...']);
  });

  it('finds no import inside strings, template literals or docstrings (CTX-I002)', () => {
    const ts = [
      "const doc = `import { add } from './d';`;",
      'const s = "import { b } from \'./b\'";',
      "import { real } from './real';",
    ].join('\n');
    expect(parseImports(ts, 'ts', 20)).toEqual([
      { specifier: './real', wanted: { names: ['real'] } },
    ]);
    const py = ['"""', 'from .util import add', '"""', 'from .real import x'].join('\n');
    expect(parseImports(py, 'python', 20)).toEqual([
      { specifier: '.real', wanted: { names: ['x'] } },
    ]);
  });

  it('resolves local export lists, aliases and `export default name` (CTX-I003)', () => {
    const text = [
      'function add(a: number): number {',
      '  return a;',
      '}',
      'const sub = (a: number): number => -a;',
      'function main(): void {}',
      'function hidden(): void {}',
      'export { add, sub as minus };',
      "export { other } from './other';",
      'export default main;',
    ].join('\n');
    const declarations = extractDeclarations('ts', text);
    expect(renderDeclarations(declarations, { names: ['add'] }, 'ts', 600)).toBe(
      'function add(a: number): number;',
    );
    expect(renderDeclarations(declarations, { names: ['minus'] }, 'ts', 600)).toBe(
      'const sub = (a: number): number => …;\nexport { sub as minus };',
    );
    expect(renderDeclarations(declarations, { names: [], default: true }, 'ts', 600)).toBe(
      'function main(): void;\nexport default main;',
    );
    expect(renderDeclarations(declarations, {}, 'ts', 600)).not.toContain('hidden');
    expect(renderDeclarations(declarations, { names: ['other'] }, 'ts', 600)).toBe('');
  });

  it('is stale when an editor gets unsaved edits while the file system is awaited (CTX-I005)', async () => {
    const fs = new MemFs({ '/w/src/d.ts': D_TS });
    const context = new ImportContext(fs);
    const result = await context.collect(input("import { add } from './d';\n"));
    fs.delayMs = 40;
    const pending = context.dependenciesCurrent(result.dependencies, undefined, 1000);
    setTimeout(() => {
      fs.open.set('/w/src/d.ts', {
        uri: 'file:///w/src/d.ts',
        version: 2,
        text: '',
        isDirty: true,
      });
    }, 50);
    expect(await pending).toBe('stale');
  });

  it('stays fast on inputs built to defeat the heuristics (security review S1)', () => {
    const MiB = 1024 * 1024;
    const cases: [string, () => unknown][] = [
      ['ts imports', () => parseImports('import a '.repeat(MiB / 9), 'ts', 20)],
      ['ts require', () => parseImports('const a '.repeat(MiB / 8), 'ts', 20)],
      ['python from', () => parseImports('from .a import (b\n'.repeat(MiB / 18), 'python', 20)],
      ['ts exports', () => extractDeclarations('ts', 'export function f(\n'.repeat(13_000))],
      [
        'ts members',
        () => extractDeclarations('ts', `export class C {\n${'  a(\n'.repeat(50_000)}`),
      ],
      [
        'ts statements',
        () => extractDeclarations('ts', `export type T =\n${'| A\n'.repeat(60_000)}`),
      ],
      ['python defs', () => extractDeclarations('python', 'def f(\n'.repeat(37_000))],
    ];
    for (const [label, run] of cases) {
      const started = performance.now();
      run();
      expect(performance.now() - started, label).toBeLessThan(1000);
    }
  });
});

describe('inspection fixes (phase-3-context round 2)', () => {
  it('stays linear on whitespace-heavy incomplete statements and unclosed regular expressions (CTX-I007)', () => {
    const KiB = 1024;
    const cases: [string, () => unknown][] = [
      ['import + spaces', () => parseImports(`import${' '.repeat(60 * KiB)}`, 'ts', 20)],
      [
        'import + spaces, repeated',
        () => parseImports(`import ${' '.repeat(500)}`.repeat(120), 'ts', 20),
      ],
      ['const + spaces', () => parseImports(`const${' '.repeat(60 * KiB)}`, 'ts', 20)],
      ['require + spaces', () => parseImports(`x = require${' '.repeat(60 * KiB)}`, 'ts', 20)],
      ['python dots', () => parseImports(`from ${'.'.repeat(60 * KiB)}`, 'python', 20)],
      ['python spaces', () => parseImports(`from ${' '.repeat(60 * KiB)}`, 'python', 20)],
      ['unclosed regex', () => maskSource('=/['.repeat((256 * KiB) / 3), 'ts')],
      ['open clauses', () => parseImports('import {'.repeat((64 * KiB) / 8), 'ts', 20)],
    ];
    for (const [label, run] of cases) {
      const started = performance.now();
      run();
      expect(performance.now() - started, label).toBeLessThan(1000);
    }
  });

  it('still reads every import form with the scanner', () => {
    const text = [
      "import{a}from'./compact';",
      "import type from './type-default';",
      "import { from } from './named-from';",
      "import type { T } from './types';",
      "const lazy = import('./dynamic');",
      "import './side-effect';",
      "const { r } = require('./req');",
      "const whole =\n  require('./multiline');",
      "if (x == require('./compare')) {}",
    ].join('\n');
    expect(parseImports(text, 'ts', 20)).toEqual([
      { specifier: './compact', wanted: { names: ['a'] } },
      { specifier: './type-default', wanted: { names: [], default: true } },
      { specifier: './named-from', wanted: { names: ['from'] } },
      { specifier: './types', wanted: { names: ['T'] } },
      { specifier: './req', wanted: { names: ['r'] } },
      { specifier: './multiline', wanted: {} },
    ]);
  });

  it('sees unsaved edits in either editor of a symlinked file (CTX-I008)', async () => {
    const text = "import { add } from './link';\n";
    const fs = new MemFs({ '/w/lib/d.ts': D_TS });
    fs.links.set('/w/src/link.ts', '/w/lib/d.ts');
    // A clean editor on the symlink, a dirty one on its target.
    fs.open.set('/w/src/link.ts', {
      uri: 'file:///w/src/link.ts',
      version: 1,
      text: D_TS,
      isDirty: false,
    });
    fs.open.set('/w/lib/d.ts', {
      uri: 'file:///w/lib/d.ts',
      version: 5,
      text: 'export function add(x: string): string {\n  return x;\n}\n',
      isDirty: true,
    });
    const context = new ImportContext(fs);
    const result = await context.collect(input(text));
    expect(result.snippets[0]!.text).toBe('export function add(x: string): string;');
    expect(result.dependencies[0]).toMatchObject({ kind: 'document', uri: 'file:///w/lib/d.ts' });
    expect(await context.dependenciesCurrent(result.dependencies, undefined, 50)).toBe('current');
    // The clean alias gets unsaved edits too: the recorded text may no longer be the one in use.
    fs.open.set('/w/src/link.ts', {
      uri: 'file:///w/src/link.ts',
      version: 2,
      text: '',
      isDirty: true,
    });
    expect(await context.dependenciesCurrent(result.dependencies, undefined, 50)).toBe('stale');

    // A file read from disk is stale once any of its editors has unsaved edits.
    const disk = new MemFs({ '/w/lib/d.ts': D_TS });
    disk.links.set('/w/src/link.ts', '/w/lib/d.ts');
    disk.open.set('/w/src/link.ts', {
      uri: 'file:///w/src/link.ts',
      version: 1,
      text: D_TS,
      isDirty: false,
    });
    const fromDisk = new ImportContext(disk);
    const read = await fromDisk.collect(input(text));
    expect(read.dependencies[0]).toMatchObject({ kind: 'file' });
    disk.open.set('/w/lib/d.ts', {
      uri: 'file:///w/lib/d.ts',
      version: 3,
      text: '',
      isDirty: true,
    });
    expect(await fromDisk.dependenciesCurrent(read.dependencies, undefined, 50)).toBe('stale');
  });

  it('resolves export lists and defaults that name an exported declaration (CTX-I009)', () => {
    const text = [
      'export function add(a: number): number {',
      '  return a;',
      '}',
      'export { add as sum };',
      'export default add;',
    ].join('\n');
    const declarations = extractDeclarations('ts', text);
    expect(renderDeclarations(declarations, { names: [], default: true }, 'ts', 600)).toBe(
      'export function add(a: number): number;\nexport default add;',
    );
    expect(renderDeclarations(declarations, { names: ['sum'] }, 'ts', 600)).toBe(
      'export function add(a: number): number;\nexport { add as sum };',
    );
    expect(renderDeclarations(declarations, { names: ['add'] }, 'ts', 600)).toBe(
      'export function add(a: number): number;',
    );
  });
});

describe('extra inspection fix (phase-3-context, outside the bounds)', () => {
  // A synchronous endless loop would hang vitest itself, so the parser runs in a child process
  // with a hard timeout (CTX-I010).
  // Under `test:win32paths` the child's folder cannot be built with `path.win32` on POSIX.
  it.skipIf(MAPPED)(
    'ends on a keyword prefix at the start of the binding window (CTX-I010)',
    () => {
      const script = [
        "const { parseImports } = await import('./src/core/context/imports.ts');",
        'const cases = [',
        '  "constant = require(\'./x\');",',
        '  "variable = require(\'./x\');",',
        '  "letter = require(\'./x\');",',
        "  \"x = 1; constant = require('./y'); const z = require('./z');\",",
        '];',
        "process.stdout.write(JSON.stringify(cases.map((c) => parseImports(c, 'ts', 20))));",
      ].join('\n');
      const child = spawnSync(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script],
        { cwd: join(__dirname, '..', '..'), timeout: 20_000, encoding: 'utf8' },
      );
      expect(child.error, 'the parser must not hang').toBeUndefined();
      expect(child.status, child.stderr).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual([[], [], [], [{ specifier: './z', wanted: {} }]]);
    },
    // T12 (docs/plans/phase-5-windows.md): a test that starts a process gets 10 s.
    10_000,
  );
});

describe('failures inside the heuristics', () => {
  it('gives no signatures and a stale check instead of failing the request', async () => {
    const fs = new MemFs({ '/w/src/c.ts': "import { add } from './d';\n", '/w/src/d.ts': D_TS });
    const context = new ImportContext(fs);
    const read = await context.collect(input("import { add } from './d';\n"));
    const broken = new ImportContext({
      ...fs,
      realpath: (path: string) => fs.realpath(path),
      stat: (path: string) => fs.stat(path),
      readFile: (path: string) => fs.readFile(path),
      entries: (path: string) => fs.entries(path),
      readlink: (path: string) => fs.readlink(path),
      openDocument: () => {
        throw new Error('broken editor lookup');
      },
    });
    expect(await broken.collect(input("import { add } from './d';\n"))).toEqual({
      snippets: [],
      dependencies: [],
      outcome: 'error',
    });
    expect(await broken.dependenciesCurrent(read.dependencies, undefined, 50)).toBe('stale');
  });
});

describe('network', () => {
  // docs/plans/phase-5-windows.md P9 and O4: with the win32 options a workspace folder on a network
  // path gets no import context, and nothing on it is resolved or read.
  const W = platformExcludeOptions('win32');
  const text = "import { add } from './d';\nimport { up } from '../x';\n";
  const share = (path: string): string => (WIN ? path.replaceAll('/', '\\') : path);

  it('a workspace folder on a share: no realpath and no stat', async () => {
    for (const root of ['//srv/share/ws', '//wsl.localhost/Ubuntu/home/u/ws', '//?/UNC/srv/s/ws']) {
      const fs = new MemFs({ [`${root}/src/c.ts`]: text, [`${root}/src/d.ts`]: D_TS });
      const result = await new ImportContext(fs).collect(
        input(text, {
          documentPath: share(`${root}/src/c.ts`),
          folderPath: share(root),
          excludeOptions: W,
        }),
      );
      expect(result.snippets, root).toEqual([]);
      expect(fs.calls, root).toEqual([]);
    }
  });
});

describe('a mapped drive (docs/plans/phase-5-windows.md P6, P9)', () => {
  // A folder whose real path is a network path (a drive mapped to a share): nothing under it is
  // read or checked on the share.
  const W = platformExcludeOptions('win32');

  it('reads nothing when the folder real path or a file real path is on a share', async () => {
    const text = "import { add } from './d';\n";
    const folder = new MemFs({ '/w/src/c.ts': text, '/w/src/d.ts': D_TS });
    folder.realpathGives.set('/w', '//srv/share/ws');
    const viaFolder = await new ImportContext(folder).collect(input(text, { excludeOptions: W }));
    expect(viaFolder.snippets).toEqual([]);
    expect(folder.reads).toEqual([]);
    // The folder's own real path is the only call after its walk (which sees no link): nothing
    // after it reaches the share, not even the document's real path (review of step 3, WIN-005).
    // Off `test:win32paths` the test paths name no drive: under the win32 options a folder the walk
    // does not read fails closed, with no call at all (round 9).
    expect(folder.calls).toEqual(WIN ? [`entries ${P('/')}`, `realpath ${P('/w')}`] : []);

    const file = new MemFs({ '/w/src/c.ts': text, '//srv/share/d.ts': D_TS });
    file.links.set('/w/src/d.ts', '//srv/share/d.ts');
    const viaFile = await new ImportContext(file).collect(input(text, { excludeOptions: W }));
    expect(viaFile.snippets).toEqual([]);
    expect(file.reads).toEqual([]);
  });
});

describe.skipIf(!WIN)('network: a link from the folder to a share (review of step 3)', () => {
  const W = platformExcludeOptions('win32');
  /** Calls other than readlink that name the linked file or something below the link. */
  const followed = (fs: MemFs, name: RegExp): string[] =>
    fs.calls.filter((call) => !/^readlink /.test(call) && name.test(call));

  it('an import through a link to a share is read with readlink only', async () => {
    for (const [specifier, link, target] of [
      ['./d', '/w/src/d.ts', '//srv/share/d.ts'],
      ['./link/mod', '/w/src/link', '//srv/share'],
      ['./rel/mod', '/w/src/rel', 'link'],
      ['./chain/mod', '/w/src/chain', '/w/hop/inner'],
    ] as const) {
      const text = `import { add } from '${specifier}';\n`;
      const fs = new MemFs({
        '/w/src/c.ts': text,
        '/w/hop/x.ts': D_TS,
        '//srv/share/d.ts': D_TS,
        '//srv/share/mod.ts': D_TS,
        '//srv/share/inner/mod.ts': D_TS,
      });
      fs.links.set('/w/src/link', '//srv/share');
      fs.links.set('/w/hop', '//srv/share');
      fs.links.set(link, target);
      const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
      expect(result.snippets, specifier).toEqual([]);
      expect(fs.reads, specifier).toEqual([]);
      expect(followed(fs, /d\.ts|[\\/](link|rel|chain)[\\/]/), specifier).toEqual([]);
      expect(
        fs.calls.some((call) => call.startsWith('readlink ')),
        specifier,
      ).toBe(true);
    }
  });

  it('a link beside a folder with the same JS lower case is still read (round 6)', async () => {
    // NTFS keeps `Kc` (U+212A) apart from `kc`, and a case-sensitive folder keeps `LC` apart from
    // `lc`. After the import from `kc` was walked, the link beside it is still read with readlink,
    // and nothing below the link is looked up. MemFs compares names exactly.
    for (const [plain, link] of [
      ['kc', 'Kc'],
      ['lc', 'LC'],
    ] as const) {
      const text = `import { add } from './${plain}/a';\nimport { sub } from './${link}/b';\n`;
      const fs = new MemFs({
        '/w/src/c.ts': text,
        [`/w/src/${plain}/a.ts`]: D_TS,
        '//srv/share/b.ts': D_TS,
      });
      fs.links.set(`/w/src/${link}`, '//srv/share');
      const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
      expect(
        result.snippets.map((snippet) => snippet.path),
        link,
      ).toEqual([`src/${plain}/a.ts`]);
      expect(fs.calls, link).toContain(`readlink ${P(`/w/src/${link}`)}`);
      expect(followed(fs, new RegExp(`[\\\\/]${link}[\\\\/]`)), link).toEqual([]);
      expect(
        fs.calls.filter((call) => /^(entries|lstat) /.test(call) && call.includes(`${link}\\`)),
        link,
      ).toEqual([]);
    }
  });

  it('a local import is still read, and a dependency later linked to a share is stale', async () => {
    const text = "import { add } from './d';\n";
    const fs = new MemFs({ '/w/src/c.ts': text, '/w/src/d.ts': D_TS, '//srv/share/d.ts': D_TS });
    const context = new ImportContext(fs);
    const result = await context.collect(input(text, { excludeOptions: W }));
    expect(result.snippets.map((snippet) => snippet.path)).toEqual(['src/d.ts']);
    // The folder is walked before its real path (WIN-005); each folder is listed once under the
    // request's memo (its listing cache), so the import's walk reads no folder again. C7's re-walk
    // after the read (D-k) lists each folder once more, with a fresh memo by design.
    expect(fs.calls.filter((call) => call === `entries ${P('/')}`)).toHaveLength(2);
    expect(fs.calls.filter((call) => call === `entries ${P('/w')}`)).toHaveLength(2);
    expect(fs.calls.filter((call) => call === `entries ${P('/w/src')}`)).toHaveLength(2);
    expect(await context.dependenciesCurrent(result.dependencies, undefined, 50)).toBe('current');
    fs.links.set('/w/src/d.ts', '//srv/share/d.ts');
    fs.calls.length = 0;
    expect(await context.dependenciesCurrent(result.dependencies, undefined, 50)).toBe('stale');
    expect(followed(fs, /d\.ts/)).toEqual([]);
  });
});

describe.skipIf(!WIN)(
  'network: a workspace folder or a document reached through a link (WIN-005)',
  () => {
    // The walk of docs/plans/phase-5-windows.md P13 comes before the realpath of the workspace folder
    // and of the document: neither is resolved when it lies at or below a link to a share.
    const W = platformExcludeOptions('win32');
    const text = "import { add } from './d';\n";
    /** Calls other than readlink that match `name`. */
    const followed = (fs: MemFs, name: RegExp): string[] =>
      fs.calls.filter((call) => !/^readlink /.test(call) && name.test(call));

    it('the workspace folder itself is a link to a share: nothing is resolved', async () => {
      const fs = new MemFs({ '//srv/share/ws/src/c.ts': text, '//srv/share/ws/src/d.ts': D_TS });
      fs.links.set('/w', '//srv/share/ws');
      const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
      expect(result.snippets).toEqual([]);
      expect(fs.reads).toEqual([]);
      expect(fs.calls).toEqual([`entries ${P('/')}`, `readlink ${P('/w')}`]);
    });

    it('a folder above the workspace folder is a link to a share: nothing is resolved', async () => {
      const fs = new MemFs({ '//srv/share/p/w/src/c.ts': text, '//srv/share/p/w/src/d.ts': D_TS });
      fs.links.set('/p', '//srv/share/p');
      const result = await new ImportContext(fs).collect(
        input(text, { documentPath: P('/p/w/src/c.ts'), folderPath: P('/p/w'), excludeOptions: W }),
      );
      expect(result.snippets).toEqual([]);
      expect(fs.reads).toEqual([]);
      expect(fs.calls).toEqual([`entries ${P('/')}`, `readlink ${P('/p')}`]);
    });

    it('a document below a linked folder: it is not resolved, and nothing is read', async () => {
      const doc = "import { add } from '../src/d';\n";
      const fs = new MemFs({ '/w/src/d.ts': D_TS, '//srv/share/c.ts': doc });
      fs.links.set('/w/linked', '//srv/share');
      const result = await new ImportContext(fs).collect(
        input(doc, { documentPath: P('/w/linked/c.ts'), excludeOptions: W }),
      );
      expect(result.snippets).toEqual([]);
      expect(fs.reads).toEqual([]);
      expect(followed(fs, /linked/)).toEqual([]);
      expect(fs.calls).toContain(`readlink ${P('/w/linked')}`);
    });

    it('a walk of the folder that cannot be read fails closed', async () => {
      const fs = new MemFs({ '/w/src/c.ts': text, '/w/src/d.ts': D_TS });
      fs.entriesErrors.add('/');
      const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
      expect(result.snippets).toEqual([]);
      expect(fs.calls).toEqual([`entries ${P('/')}`]);
    });

    it('a walk of the document that cannot be read fails closed', async () => {
      // The folder's walk and real path succeed; the document's walk cannot list C:\w\src.
      const fs = new MemFs({ '/w/src/c.ts': text, '/w/src/d.ts': D_TS });
      fs.entriesErrors.add('/w/src');
      const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
      expect(result.snippets).toEqual([]);
      expect(fs.reads).toEqual([]);
      expect(fs.calls).toContain(`entries ${P('/w/src')}`);
      expect(fs.calls).not.toContain(`realpath ${P('/w/src/c.ts')}`);
    });

    // libuv's readlink gives an NT target back raw (`\??\GLOBALROOT\Device\Mup\srv\share\ws`,
    // `\??\Global\UNC\srv\share\ws`); Windows follows it to the share (round 5). MemFs follows the
    // link to //srv/share as Windows does, while readlink gives the NT form.
    const NT_FORMS = [
      '\\??\\GLOBALROOT\\Device\\Mup\\srv\\share',
      '\\??\\Global\\UNC\\srv\\share',
      '\\Device\\Mup\\srv\\share',
    ];
    /** A MemFs whose readlink of `link` gives `target` as written, with no `P()`. */
    const ntReadlink = (fs: MemFs, link: string, target: string): void => {
      const readlink = fs.readlink.bind(fs);
      fs.readlink = async (path: string): Promise<string> => {
        if (path !== P(link)) return readlink(path);
        fs.calls.push(`readlink ${path}`);
        return target;
      };
    };

    it('the workspace folder is a link with an NT target: nothing is resolved', async () => {
      for (const form of NT_FORMS) {
        const fs = new MemFs({ '//srv/share/ws/src/c.ts': text, '//srv/share/ws/src/d.ts': D_TS });
        fs.links.set('/w', '//srv/share/ws');
        ntReadlink(fs, '/w', `${form}\\ws`);
        const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
        expect(result.snippets, form).toEqual([]);
        expect(fs.reads, form).toEqual([]);
        expect(fs.calls, form).toEqual([`entries ${P('/')}`, `readlink ${P('/w')}`]);
      }
    });

    it('a document below a link with an NT target: it is not resolved', async () => {
      for (const form of NT_FORMS) {
        const doc = "import { add } from '../src/d';\n";
        const fs = new MemFs({ '/w/src/d.ts': D_TS, '//srv/share/c.ts': doc });
        fs.links.set('/w/linked', '//srv/share');
        ntReadlink(fs, '/w/linked', form);
        const result = await new ImportContext(fs).collect(
          input(doc, { documentPath: P('/w/linked/c.ts'), excludeOptions: W }),
        );
        expect(result.snippets, form).toEqual([]);
        expect(fs.reads, form).toEqual([]);
        expect(followed(fs, /linked|\?\?/), form).toEqual([]);
        expect(
          fs.calls.filter((call) => call.includes('??')),
          form,
        ).toEqual([]);
        expect(fs.calls, form).toContain(`readlink ${P('/w/linked')}`);
      }
    });

    it('positive control: a local folder and document are walked once, then resolved', async () => {
      const fs = new MemFs({ '/w/src/c.ts': text, '/w/src/d.ts': D_TS });
      const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
      expect(result.snippets.map((snippet) => snippet.path)).toEqual(['src/d.ts']);
      // Once by the walks under the request's memo, once by C7's re-walk after the read (D-k).
      expect(fs.calls.filter((call) => call === `entries ${P('/')}`)).toHaveLength(2);
      expect(fs.calls.filter((call) => call === `entries ${P('/w')}`)).toHaveLength(2);
      const at = (call: string): number => fs.calls.indexOf(call);
      expect(at(`entries ${P('/')}`)).toBeLessThan(at(`realpath ${P('/w')}`));
      expect(at(`entries ${P('/w/src')}`)).toBeGreaterThan(at(`realpath ${P('/w')}`));
      expect(at(`entries ${P('/w/src')}`)).toBeLessThan(at(`realpath ${P('/w/src/c.ts')}`));
    });
  },
);

describe('the walk before the folder and document realpaths makes no call off Windows (WIN-005)', () => {
  it('POSIX options: no listing, no lstat and no readlink', async () => {
    const text = "import { add } from './d';\n";
    const fs = new MemFs({ '/w/src/c.ts': text, '/w/src/d.ts': D_TS });
    fs.links.set('/w/linked', '/w/src');
    const result = await new ImportContext(fs).collect(
      input(text, { excludeOptions: platformExcludeOptions('darwin') }),
    );
    expect(result.snippets.map((snippet) => snippet.path)).toEqual(['src/d.ts']);
    expect(fs.calls.filter((call) => /^(entries|lstat|readlink) /.test(call))).toEqual([]);
    expect(fs.calls[0]).toBe(`realpath ${P('/w')}`);
  });

  it('darwin and linux options: the calls of collect and dependenciesCurrent are those of 7d1c98e (A7 round 9)', async () => {
    // Recorded at 7d1c98e with this same fixture, under both vitest configurations.
    const NOPE = ['ts', 'tsx', 'd.ts', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts'];
    const COLLECT = [
      `realpath ${P('/w')}`,
      `realpath ${P('/w/src/c.ts')}`,
      `stat ${P('/w/src/d.ts')}`,
      `realpath ${P('/w/src/d.ts')}`,
      ...NOPE.map((ext) => `stat ${P(`/w/src/nope.${ext}`)}`),
      ...NOPE.map((ext) => `stat ${P(`/w/src/nope/index.${ext}`)}`),
    ];
    const CHECK = [`realpath ${P('/w/src/d.ts')}`, `stat ${P('/w/src/d.ts')}`];
    for (const platform of ['darwin', 'linux'] as const) {
      const text = "import { add } from './d';\nimport { sub } from './nope';\n";
      const fs = new MemFs({ '/w/src/c.ts': text, '/w/src/d.ts': D_TS });
      fs.links.set('/w/linked', '/w/src');
      const context = new ImportContext(fs.guard());
      const result = await context.collect(
        input(text, { excludeOptions: platformExcludeOptions(platform) }),
      );
      expect(
        result.snippets.map((snippet) => snippet.path),
        platform,
      ).toEqual(['src/d.ts']);
      expect(fs.calls, platform).toEqual(COLLECT);
      fs.calls.length = 0;
      expect(await context.dependenciesCurrent(result.dependencies, undefined, 50), platform).toBe(
        'current',
      );
      expect(fs.calls, platform).toEqual(CHECK);
      expect(report(fs.witness), platform).toBe('clean');
    }
  });
});

describe('network: a real path that cannot be read in ImportContext (round 7)', () => {
  // On Windows a real path that cannot be read is unknown (`GetFinalPathNameByHandle` can fail on
  // a file that still opens and reads): the path may lie on a share behind a link to a mapped drive
  // letter, so nothing is stat()ed or read after it. MemFs's `stat` and `readFile` would succeed.
  const W = platformExcludeOptions('win32');
  const text = "import { add } from './d';\n";
  const files = (): MemFs => new MemFs({ '/w/src/c.ts': text, '/w/src/d.ts': D_TS });
  const statsOrReads = (fs: MemFs): string[] => [
    ...fs.calls.filter((call) => call.startsWith('stat ')),
    ...fs.reads,
  ];

  it('the document: no import is looked up or read after its real path fails', async () => {
    for (const code of ['EACCES', 'EPERM']) {
      const fs = files();
      fs.failRealpath.set('/w/src/c.ts', code);
      const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
      expect(result.snippets, code).toEqual([]);
      expect(statsOrReads(fs), code).toEqual([]);
      // Off `test:win32paths` the test paths name no drive: under the win32 options a path the walk does
      // not read fails closed, with no call at all (round 9).
      if (WIN) expect(fs.calls.at(-1), code).toBe(`realpath ${P('/w/src/c.ts')}`);
      else expect(fs.calls, code).toEqual([]);
    }
  });

  // An `ENOENT` from the native real path of a document the walk has read does not mean absent
  // (libuv maps `GetFinalPathNameByHandle`'s `ERROR_PATH_NOT_FOUND` to it). Windows-shaped: off
  // `test:win32paths` and the VM the test paths name no drive, so the walk does not read them and
  // the error code decides, as it should.
  it.skipIf(!WIN)(
    'the document: none either when its real path fails with ENOENT after a walk that read it',
    async () => {
      const fs = files();
      fs.failRealpath.set('/w/src/c.ts', 'ENOENT');
      const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
      expect(result.snippets).toEqual([]);
      expect(statsOrReads(fs)).toEqual([]);
      expect(fs.calls).toContain(`entries ${P('/w/src')}`);
      expect(fs.calls.at(-1)).toBe(`realpath ${P('/w/src/c.ts')}`);
    },
  );

  it.skipIf(!WIN)(
    'a candidate: none either when its real path fails with ENOENT after a walk that read it',
    async () => {
      const fs = files();
      fs.files.set('/w/src/d/index.ts', { text: D_TS, mtimeMs: 1 });
      fs.failRealpath.set('/w/src/d.ts', 'ENOENT');
      const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
      expect(result.snippets).toEqual([]);
      expect(fs.reads).toEqual([]);
      const failed = fs.calls.indexOf(`realpath ${P('/w/src/d.ts')}`);
      expect(failed).toBeGreaterThan(0);
      expect(fs.calls.slice(failed + 1)).toEqual([]);
    },
  );

  it('the document: none either when its real path is on a share', async () => {
    const fs = files();
    fs.realpathGives.set('/w/src/c.ts', '//srv/share/c.ts');
    const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
    expect(result.snippets).toEqual([]);
    expect(statsOrReads(fs)).toEqual([]);
  });

  it('the document: one that is not on disk still gets its imports (positive control)', async () => {
    const fs = new MemFs({ '/w/src/d.ts': D_TS });
    const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
    // Off `test:win32paths` the test paths name no drive: under the win32 options a path the walk does
    // not read fails closed, with no call at all (round 9).
    expect(result.snippets.map((snippet) => snippet.path)).toEqual(WIN ? ['src/d.ts'] : []);
    if (!WIN) expect(fs.calls).toEqual([]);
  });

  it.skipIf(WIN)(
    'the document off Windows: a failed real path changes nothing, as before',
    async () => {
      const fs = files();
      fs.failRealpath.set('/w/src/c.ts', 'EACCES');
      const result = await new ImportContext(fs).collect(input(text));
      expect(result.snippets.map((snippet) => snippet.path)).toEqual(['src/d.ts']);
    },
  );

  it('the folder: nothing after its failed real path', async () => {
    const fs = files();
    fs.failRealpath.set('/w', 'EACCES');
    const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
    expect(result.snippets).toEqual([]);
    // Off `test:win32paths` the test paths name no drive: under the win32 options a path the walk does
    // not read fails closed, with no call at all (round 9).
    if (WIN) expect(fs.calls.at(-1)).toBe(`realpath ${P('/w')}`);
    else expect(fs.calls).toEqual([]);
    expect(statsOrReads(fs)).toEqual([]);
  });

  it('a candidate: not read, and no other candidate looked up, after its failed real path', async () => {
    const fs = files();
    fs.files.set('/w/src/d/index.ts', { text: D_TS, mtimeMs: 1 });
    fs.failRealpath.set('/w/src/d.ts', 'EACCES');
    const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
    expect(result.snippets).toEqual([]);
    expect(fs.reads).toEqual([]);
    // Off `test:win32paths` the test paths name no drive: under the win32 options a path the walk does
    // not read fails closed, with no call at all (round 9).
    if (!WIN) {
      expect(fs.calls).toEqual([]);
      return;
    }
    const failed = fs.calls.indexOf(`realpath ${P('/w/src/d.ts')}`);
    expect(failed).toBeGreaterThan(0);
    expect(fs.calls.slice(failed + 1)).toEqual([]);
  });

  // Windows-shaped: off `test:win32paths` the test paths name no drive, so under the win32
  // options the folder fails closed and there is no dependency to check (round 9).
  it.skipIf(!WIN)('a dependency: stale, with no stat, after its failed real path', async () => {
    const fs = files();
    const context = new ImportContext(fs);
    const { dependencies } = await context.collect(input(text, { excludeOptions: W }));
    expect(dependencies).toHaveLength(1);
    fs.failRealpath.set('/w/src/d.ts', 'EACCES');
    fs.calls.length = 0;
    expect(await context.dependenciesCurrent(dependencies, undefined, 50)).toBe('stale');
    expect(fs.calls.filter((call) => call.startsWith('stat '))).toEqual([]);
  });
});

// On Windows a candidate is `stat`ed only after the walk has read it and its native real path
// shows it is local (§9): through a link to a mapped drive letter (`C:\w\src\lib` → `Z:\shared`)
// the `stat` would follow the link onto the share. A candidate the walk reports absent is not
// `stat`ed at all. Windows-shaped: off `test:win32paths` and the VM the walk does not read the
// test paths (they name no drive), and the candidate is `stat`ed first, as before.
describe.skipIf(!WIN)(
  'network: a candidate is not stat()ed before its native real path (round 7)',
  () => {
    const W = platformExcludeOptions('win32');
    const stats = (fs: MemFs): string[] => fs.calls.filter((call) => call.startsWith('stat '));

    it('a candidate whose real path is on a share: no stat, no read', async () => {
      const text = "import { add } from './lib/d';\n";
      const fs = new MemFs({ '/w/src/c.ts': text, '/w/src/lib/d.ts': D_TS });
      // The mapped drive: `realpath` sees the share, no listing does.
      fs.realpathGives.set('/w/src/lib', '//srv/share');
      const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
      expect(result.snippets).toEqual([]);
      expect(fs.reads).toEqual([]);
      expect(stats(fs)).toEqual([]);
      expect(fs.calls).toContain(`realpath ${P('/w/src/lib/d.ts')}`);
    });

    it('a candidate the walk reports absent is not stat()ed', async () => {
      const text = "import { add } from './d';\n";
      const fs = new MemFs({ '/w/src/c.ts': text, '/w/src/d/index.ts': D_TS });
      const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
      expect(result.snippets.map((snippet) => snippet.path)).toEqual(['src/d/index.ts']);
      expect(stats(fs)).toEqual([`stat ${P('/w/src/d/index.ts')}`]);
      // Nor is its real path taken: the walk has shown there is none.
      expect(fs.calls).not.toContain(`realpath ${P('/w/src/d.ts')}`);
      expect(fs.calls).toContain(`readlink ${P('/w/src/d.ts')}`);
    });

    it('positive control: a local candidate is walked, then its real path, then its stat', async () => {
      const text = "import { add } from './d';\n";
      const fs = new MemFs({ '/w/src/c.ts': text, '/w/src/d.ts': D_TS });
      const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
      expect(result.snippets.map((snippet) => snippet.path)).toEqual(['src/d.ts']);
      const at = (call: string): number => fs.calls.indexOf(call);
      const d = P('/w/src/d.ts');
      // Its folder's listing (shared with the document's walk) comes before its real path.
      expect(at(`entries ${P('/w/src')}`)).toBeGreaterThan(-1);
      expect(at(`entries ${P('/w/src')}`)).toBeLessThan(at(`realpath ${d}`));
      expect(at(`realpath ${d}`)).toBeLessThan(at(`stat ${d}`));
    });
  },
);

describe('Windows separators in an import (docs/plans/phase-5-windows.md P9)', () => {
  const W = platformExcludeOptions('win32');

  it('skips a candidate with "\\" or ":" before any stat', async () => {
    for (const specifier of ['./x\\..\\..\\outside\\o', './C:o', './d\\..\\d']) {
      const text = `import { o } from '${specifier}';\n`;
      const fs = new MemFs({ '/w/src/c.ts': text, '/w/src/d.ts': D_TS, '/outside/o.ts': D_TS });
      const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
      expect(result.snippets, specifier).toEqual([]);
      expect(
        fs.calls.filter((call) => call.startsWith('stat ')),
        specifier,
      ).toEqual([]);
    }
  });

  it('keeps POSIX imports as they are', async () => {
    const text = "import { add } from './d';\n";
    const fs = new MemFs({ '/w/src/c.ts': text, '/w/src/d.ts': D_TS });
    const result = await new ImportContext(fs).collect(input(text, { excludeOptions: W }));
    // Off `test:win32paths` the test paths name no drive: under the win32 options a folder the walk
    // does not read fails closed (round 9). The same import under the platform's own options:
    expect(result.snippets.map((snippet) => snippet.path)).toEqual(WIN ? ['src/d.ts'] : []);
    const own = await new ImportContext(
      new MemFs({ '/w/src/c.ts': text, '/w/src/d.ts': D_TS }),
    ).collect(input(text));
    expect(own.snippets.map((snippet) => snippet.path)).toEqual(['src/d.ts']);
  });
});

// WIN-010 (plan review round 9, docs/plans/phase-5-windows.md P13 round 9, A7 round 9): libuv's
// Windows `lstat` follows a reparse point that its `readlink` cannot read and opens what it leads
// to. ImportContext walks each path it calls on by its folder's listing and `readlink` instead.
// MemFs records FOLLOW (and CONTACT for a share) for any call that crosses an `unsupported` entry,
// and production gets it through a proxy that records `lstat` (outside `ImportFs` after WIN-010)
// as a violation. Windows-shaped: these run on Windows and under `npm run test:win32paths`.

/**
 * The unreadable shapes, as POSIX-style keys below `at`: the volume junction that ends at a share
 * (J2), the same to `\\localhost\C$` (J3), a volume junction to a local folder (E7, whose target
 * holds a copy of the workspace) and Node's UNC junction (E9).
 */
const SHAPES = ['volume', 'loopback', 'local', 'node-unc'] as const;
type Shape = (typeof SHAPES)[number];

function unreadable(fs: MemFs, at: string, shape: Shape): MemFs {
  if (shape === 'volume') return fs.unsupported(at, '//192.0.2.1/x');
  if (shape === 'loopback') return fs.unsupported(at, '//localhost/C$/Windows');
  if (shape === 'local') return fs.unsupported(at, '/vol/victim');
  return fs.nodeUncJunction(at, '192.0.2.9');
}

/** A workspace whose files also lie in the local shape's target, so a follow there finds them. */
function memWorkspace(text: string, extra: Record<string, string> = {}): MemFs {
  return new MemFs({
    '/w/src/c.ts': text,
    '/w/src/d.ts': D_TS,
    '/w/lib/d.ts': D_TS,
    '/vol/victim/src/c.ts': text,
    '/vol/victim/x.ts': D_TS,
    '/vol/victim/d.ts': D_TS,
    '/vol/victim/proj/src/c.ts': text,
    ...extra,
  });
}

/** Calls on `entry` (a POSIX-style key) or below it, other than its one `readlink`. */
const onOrBelowKey = (fs: MemFs, entry: string): string[] =>
  fs.log.filter((call) => {
    const path = call.slice(call.indexOf(' ') + 1);
    if (call === `readlink ${P(entry)}`) return false;
    return path === P(entry) || path.startsWith(`${P(entry)}\\`);
  });

describe.skipIf(!WIN)('network: a reparse point readlink cannot read (WIN-010)', () => {
  const W = platformExcludeOptions('win32');
  const IMPORT_D = "import { add } from './d';\n";

  it('as the workspace folder or a folder above it: no import context, no follow', async () => {
    for (const shape of SHAPES) {
      for (const folder of ['/r/ws', '/r/ws/proj']) {
        const fs = unreadable(memWorkspace(IMPORT_D), '/r/ws', shape);
        const result = await new ImportContext(fs.guard()).collect(
          input(IMPORT_D, {
            folderPath: P(folder),
            documentPath: P(`${folder}/src/c.ts`),
            excludeOptions: W,
          }),
        );
        const label = `${shape} ${folder}`;
        expect(report(fs.witness), label).toBe('clean');
        expect(result, label).toEqual({ snippets: [], dependencies: [], outcome: 'ok' });
        expect(fs.reads, label).toEqual([]);
        expect(onOrBelowKey(fs, '/r/ws'), label).toEqual([]);
        expect(fs.log, label).toContain(`readlink ${P('/r/ws')}`);
      }
    }
  });

  it('as the folder of the document: no import context, no follow', async () => {
    for (const shape of SHAPES) {
      const fs = unreadable(memWorkspace(IMPORT_D), '/w/docs', shape);
      const result = await new ImportContext(fs.guard()).collect(
        input(IMPORT_D, { documentPath: P('/w/docs/c.ts'), excludeOptions: W }),
      );
      expect(report(fs.witness), shape).toBe('clean');
      expect(result.outcome, shape).toBe('ok');
      expect(result.snippets, shape).toEqual([]);
      expect(fs.reads, shape).toEqual([]);
      expect(onOrBelowKey(fs, '/w/docs'), shape).toEqual([]);
      expect(fs.log, shape).toContain(`readlink ${P('/w/docs')}`);
    }
  });

  it("as an import candidate's folder: that import is not looked up, the next one is", async () => {
    const text = "import { x } from './vol/x';\nimport { add } from './d';\n";
    for (const shape of SHAPES) {
      const fs = unreadable(memWorkspace(text), '/w/src/vol', shape);
      const result = await new ImportContext(fs.guard()).collect(
        input(text, { excludeOptions: W }),
      );
      expect(report(fs.witness), shape).toBe('clean');
      expect(
        result.snippets.map((snippet) => snippet.path),
        shape,
      ).toEqual(['src/d.ts']);
      expect(onOrBelowKey(fs, '/w/src/vol'), shape).toEqual([]);
      expect(fs.log, shape).toContain(`readlink ${P('/w/src/vol')}`);
    }
  });

  it('a listed link whose readlink throws ENOENT, EACCES, EPERM or UNKNOWN: not looked up, no follow', async () => {
    const text = "import { x } from './l/x';\n";
    for (const code of ['ENOENT', 'EACCES', 'EPERM', 'UNKNOWN']) {
      const fs = memWorkspace(text, { '/w/src/real/x.ts': D_TS }).unsupported(
        '/w/src/l',
        '/w/src/real',
        { code },
      );
      const result = await new ImportContext(fs.guard()).collect(
        input(text, { excludeOptions: W }),
      );
      expect(report(fs.witness), code).toBe('clean');
      expect(result.outcome, code).toBe('ok');
      expect(result.snippets, code).toEqual([]);
      expect(onOrBelowKey(fs, '/w/src/l'), code).toEqual([]);
      expect(fs.log, code).toContain(`readlink ${P('/w/src/l')}`);
    }
  });

  it('as the folder of a dependency, swapped in after the first collect: stale, no follow', async () => {
    const text = "import { add } from '../lib/d';\n";
    for (const shape of SHAPES) {
      const fs = memWorkspace(text);
      const context = new ImportContext(fs.guard());
      const result = await context.collect(input(text, { excludeOptions: W }));
      expect(
        result.snippets.map((snippet) => snippet.path),
        shape,
      ).toEqual(['lib/d.ts']);
      unreadable(fs, '/w/lib', shape);
      fs.log.length = 0;
      expect(await context.dependenciesCurrent(result.dependencies, undefined, 50), shape).toBe(
        'stale',
      );
      expect(report(fs.witness), shape).toBe('clean');
      expect(onOrBelowKey(fs, '/w/lib'), shape).toEqual([]);
      expect(fs.log, shape).toContain(`readlink ${P('/w/lib')}`);
    }
  });
});

describe.skipIf(!WIN)('network: absent stops the caller (WIN-010)', () => {
  const W = platformExcludeOptions('win32');
  const IMPORT_D = "import { add } from './d';\n";

  it('a workspace folder that is gone: no import context and no real path of it', async () => {
    const fs = memWorkspace(IMPORT_D);
    const result = await new ImportContext(fs.guard()).collect(
      input(IMPORT_D, {
        folderPath: P('/gone'),
        documentPath: P('/gone/src/c.ts'),
        excludeOptions: W,
      }),
    );
    expect(report(fs.witness)).toBe('clean');
    expect(result).toEqual({ snippets: [], dependencies: [], outcome: 'ok' });
    expect(fs.log.filter((call) => /^(realpath|stat|readFile) /.test(call))).toEqual([]);
    expect(fs.log).toContain(`readlink ${P('/gone')}`);
  });

  it('a document not on disk still gets import context, with no call on its own path', async () => {
    const fs = memWorkspace(IMPORT_D);
    const result = await new ImportContext(fs.guard()).collect(
      input(IMPORT_D, { documentPath: P('/w/src/new.ts'), excludeOptions: W }),
    );
    expect(report(fs.witness)).toBe('clean');
    expect(result.snippets.map((snippet) => snippet.path)).toEqual(['src/d.ts']);
    expect(
      fs.log.filter((call) => /^(realpath|stat|readFile) /.test(call) && call.includes('new.ts')),
    ).toEqual([]);
  });

  it('a dependency that is gone: stale, with no real path or stat of it', async () => {
    const fs = memWorkspace(IMPORT_D);
    const context = new ImportContext(fs.guard());
    const result = await context.collect(input(IMPORT_D, { excludeOptions: W }));
    expect(result.snippets.map((snippet) => snippet.path)).toEqual(['src/d.ts']);
    fs.files.delete('/w/src/d.ts');
    fs.log.length = 0;
    expect(await context.dependenciesCurrent(result.dependencies, undefined, 50)).toBe('stale');
    expect(report(fs.witness)).toBe('clean');
    expect(fs.log.filter((call) => /^(realpath|stat|readFile) /.test(call))).toEqual([]);
    expect(fs.log).toContain(`readlink ${P('/w/src/d.ts')}`);
  });

  it('a missing candidate: the listing of its folder and one readlink, then the next candidate', async () => {
    const text = "import { add } from './nope';\nimport { sub } from './d';\n";
    const fs = memWorkspace(text);
    const result = await new ImportContext(fs.guard()).collect(input(text, { excludeOptions: W }));
    expect(report(fs.witness)).toBe('clean');
    expect(result.snippets.map((snippet) => snippet.path)).toEqual(['src/d.ts']);
    // No stat and no real path of any `nope` candidate; each is probed once.
    expect(
      fs.log.filter((call) => /^(realpath|stat|readFile) /.test(call) && call.includes('nope')),
    ).toEqual([]);
    expect(
      fs.log.filter((call) => call.startsWith('readlink ') && call.includes('nope')).length,
    ).toBeGreaterThan(0);
    // Once under the request's memo, once by C7's re-walk after `d.ts` is read (D-k).
    expect(fs.log.filter((call) => call === `entries ${P('/w/src')}`)).toHaveLength(2);
  });

  it('the candidate as written and each real path are walked before they are called on (F9)', async () => {
    // The folder is a readable link to its real folder, so the candidate as written (`C:\w\…`)
    // and its real path (`C:\real\…`) differ; each is walked before its real path, stat or read.
    const fs = new MemFs({ '/real/src/c.ts': IMPORT_D, '/real/src/d.ts': D_TS });
    fs.links.set('/w', '/real');
    const result = await new ImportContext(fs.guard()).collect(
      input(IMPORT_D, { excludeOptions: W }),
    );
    expect(report(fs.witness)).toBe('clean');
    expect(result.snippets.map((snippet) => snippet.path)).toEqual(['src/d.ts']);
    const unwalked: string[] = [];
    fs.log.forEach((call, i) => {
      if (!/^(realpath|stat|readFile) /.test(call)) return;
      const path = call.slice(call.indexOf(' ') + 1);
      const parent = path.slice(0, path.lastIndexOf('\\'));
      const before = fs.log.slice(0, i);
      // A real path holds no link: its own folder was listed. A path as written was walked
      // through its link (the link's readlink) or listed folder by folder.
      const listed = before.includes(`entries ${parent}`);
      const throughLink = path.startsWith(P('/w')) && before.includes(`readlink ${P('/w')}`);
      if (!listed && !throughLink) unwalked.push(call);
    });
    expect(unwalked).toEqual([]);
    expect(fs.log.filter((call) => call.startsWith('readFile '))).toEqual([
      `readFile ${P('/real/src/d.ts')}`,
    ]);
  });

  /** No `stat`, `readFile` or snippet, and no follow or contact (the F9 cases below). */
  const nothingRead = (fs: MemFs, result: { snippets: unknown[] }, label: string): void => {
    expect(report(fs.witness), label).toBe('clean');
    expect(result.snippets, label).toEqual([]);
    expect(
      fs.log.filter((call) => /^(stat|readFile) /.test(call)),
      label,
    ).toEqual([]);
  };

  it("F9: the candidate as written is walked even when the path below the folder's real path is local", async () => {
    // The folder's real path is `C:\real\w` (seen by its real path only: a SUBST-style prefix,
    // which C7's confirmReal accepts, D-k (c)), where `src\d.ts` is plain; as written, `C:\w\src`
    // is an unreadable reparse point. Only the walk of `absolute` sees it.
    const text = "import { add } from './src/d';\n";
    const fs = new MemFs({ '/w/c.ts': text, '/real/w/src/d.ts': D_TS, '/vol/w-src/d.ts': D_TS });
    fs.realpathGives.set('/w', '/real/w');
    fs.unsupported('/w/src', '/vol/w-src');
    const result = await new ImportContext(fs.guard()).collect(
      input(text, { documentPath: P('/w/c.ts'), excludeOptions: W }),
    );
    nothingRead(fs, result, 'absolute');
    expect(fs.log).toContain(`readlink ${P('/w/src')}`);
    expect(fs.log.filter((call) => call.startsWith(`realpath ${P('/w/src')}`))).toEqual([]);
  });

  it("F9: a candidate's real path is walked before its stat and read", async () => {
    // The candidate `C:\w\src\d.ts` is plain, but its real path (seen by `realpath` only, behind a
    // SUBST-style prefix that C7's confirmReal accepts, D-k (c)) lies below the unreadable reparse
    // point `C:\w\lib\u`.
    const fs = memWorkspace(IMPORT_D, { '/vol/u/d.ts': D_TS });
    fs.realpathGives.set('/w/src/d.ts', '/w/lib/u/w/src/d.ts');
    fs.unsupported('/w/lib/u', '//192.0.2.1/x');
    const result = await new ImportContext(fs.guard()).collect(
      input(IMPORT_D, { excludeOptions: W }),
    );
    nothingRead(fs, result, 'real path');
    expect(fs.log).toContain(`readlink ${P('/w/lib/u')}`);
  });

  it("F9: a dependency's real path is walked before its stat (swapped in after the first collect)", async () => {
    // The real path carries a SUBST-style prefix that C7's confirmReal accepts (D-k (c)).
    const fs = memWorkspace(IMPORT_D, { '/w/lib/u/w/src/d.ts': D_TS });
    fs.realpathGives.set('/w/src/d.ts', '/w/lib/u/w/src/d.ts');
    const context = new ImportContext(fs.guard());
    const result = await context.collect(input(IMPORT_D, { excludeOptions: W }));
    expect(result.snippets.map((snippet) => snippet.path)).toEqual(['src/d.ts']);
    expect(result.dependencies.map((dependency) => dependency.realPath)).toEqual([
      P('/w/lib/u/w/src/d.ts'),
    ]);
    fs.files.delete('/w/lib/u/w/src/d.ts');
    fs.unsupported('/w/lib/u', '//192.0.2.1/x');
    fs.log.length = 0;
    expect(await context.dependenciesCurrent(result.dependencies, undefined, 50)).toBe('stale');
    expect(report(fs.witness)).toBe('clean');
    expect(fs.log.filter((call) => /^(stat|readFile) /.test(call))).toEqual([]);
    expect(fs.log).toContain(`readlink ${P('/w/lib/u')}`);
  });

  it("the folder's real path is walked like any path: its components are not taken as listed (rememberReal removed)", async () => {
    // The folder `C:\w` has the real path `C:\real\w` (seen by `realpath` only: a SUBST-style
    // prefix, which C7's confirmReal accepts, D-k (c)), and `C:\real` is an unreadable reparse
    // point. Nothing marks the components of that real path as plain folders.
    const fs = new MemFs({
      '/w/c.ts': IMPORT_D,
      '/w/src/d.ts': D_TS,
      '/vol/real/w/src/d.ts': D_TS,
    });
    fs.realpathGives.set('/w', '/real/w');
    fs.unsupported('/real', '/vol/real');
    const result = await new ImportContext(fs.guard()).collect(
      input("import { add } from './src/d';\n", { documentPath: P('/w/c.ts'), excludeOptions: W }),
    );
    nothingRead(fs, result, 'rememberReal');
    expect(fs.log).toContain(`readlink ${P('/real')}`);
    expect(fs.log.filter((call) => call.startsWith(`entries ${P('/real')}`))).toEqual([]);
  });

  it('under the win32 options a document the walk does not read gets no import context, with no call on it', async () => {
    // A drive-relative document (`C:src\c.ts`) names no drive path. The folder is the current
    // folder of drive C: as Node resolves it, so the document lies inside it.
    const folder = resolve('C:');
    const at = key(folder) === '/' ? '' : key(folder);
    const fs = new MemFs({ [`${at}/src/c.ts`]: IMPORT_D, [`${at}/src/d.ts`]: D_TS });
    const result = await new ImportContext(fs.guard()).collect(
      input(IMPORT_D, { folderPath: folder, documentPath: 'C:src\\c.ts', excludeOptions: W }),
    );
    expect(report(fs.witness)).toBe('clean');
    expect(result).toEqual({ snippets: [], dependencies: [], outcome: 'ok' });
    expect(fs.log.filter((call) => call.includes('C:src'))).toEqual([]);
    expect(fs.log.filter((call) => /^(realpath|stat|readFile) /.test(call))).toEqual([
      `realpath ${folder}`,
    ]);
  });
});

// Target: test/unit/importContext.test.ts. Append this block at the end of that file. It uses that
// file's `MemFs`, `P`, `WIN`, `D_TS`, `input`, `ImportContext`, `platformExcludeOptions` and
// `report`, which are already in scope there, so it adds no import.
//
// C7's import case (docs/plans/phase-5c-windows-tools.md D-k, Z25): `ImportContext.read` re-walks
// the file after `readFile` and drops the text when the walk now ends elsewhere (no snippet), and
// `dependenciesCurrent` confirms the native real path against the walk's real path and gives
// `stale` on a mismatch. The describe title holds no "5c C7", so Z25's `-t "5c C7"` filter of
// `toolInputWindows.test.ts` does not match it; it is selected by its own title.
//
// Kinds: [leak] the R0 result differs from the asserted one (red at the red ref); [regression] the
// asserted result holds at R0 and at the head. All [c]: read from code (D-k marks the import case
// [c]); each R0 result was run at R0 in a scratch copy (c5/s1/c7m/run-r0.out).
//
// AMBIGUOUS: D-k words the case as one swap: "the same swap after `readFile`: no snippet, and
// `dependenciesCurrent` gives `stale` (R0 keeps the text)". With no snippet the request returns no
// dependency, and `dependenciesCurrent([])` is `current`, so the two halves cannot be asserted on
// one result. They are two cases: C7-I1 swaps after the read; C7-I3 collects without a swap and then
// changes the disk under the recorded dependency. A plain retarget after the collect is already
// `stale` at R0 (the native real path moves with it; "is stale when a symlink now points
// elsewhere" above, and C7-I4 below), so C7-I3's red case keeps the native answer on the old path
// while the walk follows the new link: the mismatch `confirmReal` exists to catch.
describe.skipIf(!WIN)(
  'import context under carry-over C7: a path that changes across its read (phase 5c)',
  () => {
    const W = platformExcludeOptions('win32');
    const text = "import { add } from '../lib/d';\n";

    /** MemFs with an action that runs once, right after the first `readFile` returns. */
    class SwapAfterRead extends MemFs {
      afterRead: (() => void) | undefined;

      override async readFile(path: string): Promise<string> {
        const read = await super.readFile(path);
        const action = this.afterRead;
        this.afterRead = undefined;
        action?.();
        return read;
      }
    }

    /** The document `src/c.ts` imports `lib/d.ts`; `other/d.ts` is where the swap leads. */
    const files = (): SwapAfterRead =>
      new SwapAfterRead({ '/w/src/c.ts': text, '/w/lib/d.ts': D_TS, '/w/other/d.ts': D_TS });

    /** Z4 for the import fake: no call names a network path, and the witness is clean. */
    const noNetwork = (fs: MemFs): void => {
      expect(fs.calls.filter((call) => /^\S+ [\\/]{2}/.test(call))).toEqual([]);
      expect(report(fs.witness)).toBe('clean');
    };

    it('C7-I1 [leak][c] lib turned into a link to other right after readFile: no snippet and no dependency', async () => {
      const fs = files();
      fs.afterRead = () => fs.links.set('/w/lib', '/w/other');
      const result = await new ImportContext(fs.guard()).collect(
        input(text, { excludeOptions: W }),
      );
      // The read happened: the case is about what is done with its text.
      expect(fs.reads).toEqual([P('/w/lib/d.ts')]);
      // R0 keeps the text: one snippet for `lib/d.ts` and its dependency.
      expect(result.snippets).toEqual([]);
      expect(result.dependencies).toEqual([]);
      noNetwork(fs);
    });

    it('C7-I2 [regression][c] the control without the swap: one snippet for lib/d.ts', async () => {
      const fs = files();
      const result = await new ImportContext(fs.guard()).collect(
        input(text, { excludeOptions: W }),
      );
      expect(result.snippets.map((snippet) => snippet.path)).toEqual(['lib/d.ts']);
      expect(result.dependencies).toHaveLength(1);
      noNetwork(fs);
    });

    it('C7-I3 [leak][c] dependenciesCurrent: the walk now follows a link to other while the native real path still names lib: stale', async () => {
      const fs = files();
      const context = new ImportContext(fs.guard());
      const result = await context.collect(input(text, { excludeOptions: W }));
      expect(result.dependencies).toEqual([
        expect.objectContaining({ path: P('/w/lib/d.ts'), realPath: P('/w/lib/d.ts') }),
      ]);
      expect(await context.dependenciesCurrent(result.dependencies, undefined, 50)).toBe('current');
      // The swap: `lib` is now a link to `other` (same text, size and mtime), and the native real
      // path still answers `C:\w\lib\…`. R0 gives `current`.
      fs.links.set('/w/lib', '/w/other');
      fs.realpathGives.set('/w/lib', '/w/lib');
      expect(await context.dependenciesCurrent(result.dependencies, undefined, 50)).toBe('stale');
      noNetwork(fs);
    });

    it('C7-I4 [regression][c] dependenciesCurrent: the same link with a native real path that follows it: stale', async () => {
      const fs = files();
      const context = new ImportContext(fs.guard());
      const result = await context.collect(input(text, { excludeOptions: W }));
      fs.links.set('/w/lib', '/w/other');
      expect(await context.dependenciesCurrent(result.dependencies, undefined, 50)).toBe('stale');
      noNetwork(fs);
    });
  },
);
