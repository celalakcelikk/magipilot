// A17 (a) (docs/plans/compat-copilot-chat.md D11): the source fingerprint `srcHash`.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as esbuild from 'esbuild';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lastCheckedUpdate } from '../../scripts/lib/compatVerdict.mjs';
import {
  buildFromSnapshot,
  fingerprint,
  headInputs,
  headSrcHash,
  listInputs,
  srcHash,
} from '../../scripts/lib/srcFingerprint.mjs';

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('fingerprint (pure)', () => {
  it('gives the same hash for the same entries in any order', () => {
    const a = { path: 'src/a.ts', bytes: enc('a') };
    const b = { path: 'src/b.ts', bytes: enc('b') };
    expect(fingerprint([a, b])).toBe(fingerprint([b, a]));
    expect(fingerprint([a, b])).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes with one byte, and with a path', () => {
    const base = fingerprint([{ path: 'src/a.ts', bytes: enc('abc') }]);
    expect(fingerprint([{ path: 'src/a.ts', bytes: enc('abd') }])).not.toBe(base);
    expect(fingerprint([{ path: 'src/b.ts', bytes: enc('abc') }])).not.toBe(base);
  });
});

describe('listInputs and srcHash (a git checkout)', () => {
  let root: string;
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const pkg = (extra: Record<string, unknown> = {}): string =>
    JSON.stringify(
      {
        name: 'x',
        version: '1.0.0',
        main: './dist/extension.js',
        engines: { vscode: '^1.140.0' },
        activationEvents: ['onStartupFinished'],
        contributes: { configuration: { properties: { 'x.exclude': { default: ['.env*'] } } } },
        scripts: { test: 'vitest run' },
        devDependencies: { vitest: '^5.0.0' },
        ...extra,
      },
      null,
      2,
    );

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mp-srchash-'));
    git('init', '-q');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'test');
    write('src/extension.ts', 'export function isExcludedPath() { return true; }\n');
    write('src/features/chat/provider.ts', 'export const p = 1;\n');
    write('esbuild.mjs', 'export default 1;\n');
    write('tsconfig.json', '{}\n');
    write('package.json', pkg());
    write('docs/notes.md', 'notes\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('lists the tracked src files, esbuild.mjs, tsconfig.json and the package.json fields', () => {
    expect(listInputs(root).map((entry) => entry.path)).toEqual([
      'esbuild.mjs',
      'package.json#fields',
      'src/extension.ts',
      'src/features/chat/provider.ts',
      'tsconfig.json',
    ]);
  });

  it('equals the hash of the same inputs at HEAD when nothing changed', () => {
    expect(srcHash(root)).toBe(fingerprint(headInputs(root)));
  });

  it('changes with a byte of a src file outside src/features/chat/ (the existence rule)', () => {
    const before = srcHash(root);
    write('src/extension.ts', 'export function isExcludedPath() { return false; }\n');
    expect(srcHash(root)).not.toBe(before);
    expect(srcHash(root)).not.toBe(fingerprint(headInputs(root)));
  });

  it('changes with a contributes default, esbuild.mjs or tsconfig.json', () => {
    const before = srcHash(root);
    write(
      'package.json',
      pkg({
        contributes: { configuration: { properties: { 'x.exclude': { default: ['.env'] } } } },
      }),
    );
    expect(srcHash(root)).not.toBe(before);
    git('checkout', '--', 'package.json');
    write('esbuild.mjs', 'export default 2;\n');
    expect(srcHash(root)).not.toBe(before);
    git('checkout', '--', 'esbuild.mjs');
    write('tsconfig.json', '{ "compilerOptions": {} }\n');
    expect(srcHash(root)).not.toBe(before);
  });

  it('does not change with package.json version, scripts, a docs file or an untracked src file', () => {
    const before = srcHash(root);
    write('package.json', pkg({ version: '2.0.0', scripts: { test: 'other' } }));
    write('docs/notes.md', 'other notes\n');
    write('src/.DS_Store', 'junk');
    write('src/untracked.ts', 'export const u = 1;\n');
    expect(srcHash(root)).toBe(before);
    expect(srcHash(root)).toBe(fingerprint(headInputs(root)));
  });

  it('does not depend on the key order of package.json', () => {
    const before = srcHash(root);
    const reordered = JSON.parse(pkg()) as Record<string, unknown>;
    const reversed = Object.fromEntries(Object.entries(reordered).reverse());
    write('package.json', JSON.stringify(reversed));
    expect(srcHash(root)).toBe(before);
  });

  // COMPAT-F1 (final inspection 1 and its verifier): the bundle VS Code loads is built from a
  // copy of the tracked files, and the fingerprint is that of the copied bytes, so no file in the
  // checkout (an untracked shadow, a revert during the build, a later rebuild of dist/) can change
  // what ran.
  const snapshots: string[] = [];
  afterEach(() => {
    for (const dir of snapshots.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const snapshot = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'mp-snap-'));
    snapshots.push(dir);
    return join(dir, 'extension');
  };
  /** The esbuild bundle of `<dir>/src/extension.ts`, as text. */
  const bundle = (dir: string): string =>
    esbuild.buildSync({
      entryPoints: [join(dir, 'src', 'extension.ts')],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      logLevel: 'silent',
    }).outputFiles[0]!.text;
  const withRunner = (): void => {
    write('src/extension.ts', "import { run } from './core/runner';\nexport const out = run();\n");
    write('src/core/runner.ts', "export const run = (): string => 'TRACKED_RUNNER';\n");
    git('add', '-A');
    git('commit', '-q', '-m', 'runner');
  };

  it('buildFromSnapshot builds a copy of the tracked files and returns their srcHash', () => {
    const dest = snapshot();
    let builtIn = '';
    const built = buildFromSnapshot(root, dest, (dir) => {
      builtIn = dir;
    });
    expect(builtIn).toBe(dest);
    expect(built).toBe(srcHash(root));
    expect(readFileSync(join(dest, 'src', 'extension.ts'), 'utf8')).toBe(
      readFileSync(join(root, 'src', 'extension.ts'), 'utf8'),
    );
    expect(readFileSync(join(dest, 'package.json'), 'utf8')).toBe(pkg());
    expect(existsSync(join(dest, 'docs', 'notes.md'))).toBe(true);
    expect(existsSync(join(dest, '.git'))).toBe(false);
  });

  it('buildFromSnapshot leaves out an untracked file that would shadow a tracked one', () => {
    withRunner();
    // esbuild tries .tsx before .ts, so this untracked file wins in the checkout itself.
    write('src/core/runner.tsx', "export const run = (): string => 'UNTRACKED_SHADOW';\n");
    expect(bundle(root)).toContain('UNTRACKED_SHADOW');
    const dest = snapshot();
    let text = '';
    const built = buildFromSnapshot(root, dest, (dir) => {
      text = bundle(dir);
    });
    expect(existsSync(join(dest, 'src', 'core', 'runner.tsx'))).toBe(false);
    expect(text).toContain('TRACKED_RUNNER');
    expect(text).not.toContain('UNTRACKED_SHADOW');
    expect(built).toBe(headSrcHash(root));
  });

  it('buildFromSnapshot is not fooled by an edit that is reverted during the build', () => {
    withRunner();
    const before = srcHash(root);
    const original = readFileSync(join(root, 'src', 'core', 'runner.ts'), 'utf8');
    const dest = snapshot();
    let text = '';
    const built = buildFromSnapshot(root, dest, (dir) => {
      write('src/core/runner.ts', "export const run = (): string => 'EDIT_DURING_BUILD';\n");
      text = bundle(dir);
      write('src/core/runner.ts', original);
    });
    expect(srcHash(root)).toBe(before);
    expect(built).toBe(before);
    expect(text).toContain('TRACKED_RUNNER');
    expect(text).not.toContain('EDIT_DURING_BUILD');
  });

  it('buildFromSnapshot output does not change when the checkout is rebuilt after the build', () => {
    const dest = snapshot();
    buildFromSnapshot(root, dest, (dir) => {
      mkdirSync(join(dir, 'dist'), { recursive: true });
      writeFileSync(join(dir, 'dist', 'extension.js'), 'BUILT_A\n');
    });
    // The checkout's dist/ is rebuilt and its package.json changed while VS Code starts.
    write('dist/extension.js', 'BUILT_B\n');
    write(
      'package.json',
      pkg({ contributes: { configuration: { properties: { 'x.exclude': { default: [] } } } } }),
    );
    expect(readFileSync(join(dest, 'dist', 'extension.js'), 'utf8')).toBe('BUILT_A\n');
    expect(readFileSync(join(dest, 'package.json'), 'utf8')).toBe(pkg());
  });

  it('buildFromSnapshot skips a tracked file deleted on disk, as srcHash does', () => {
    rmSync(join(root, 'src', 'features', 'chat', 'provider.ts'));
    const dest = snapshot();
    expect(buildFromSnapshot(root, dest, () => {})).toBe(srcHash(root));
    expect(existsSync(join(dest, 'src', 'features', 'chat', 'provider.ts'))).toBe(false);
  });

  it('an edit or a commit during the run leaves lastChecked alone', () => {
    const built = buildFromSnapshot(root, snapshot(), () => {});
    const judge = (): ReturnType<typeof lastCheckedUpdate> =>
      lastCheckedUpdate({
        verdict: 'PASS',
        requested: 'stable',
        channel: 'stable',
        current: { vscode: '1.146.0', commit: 'c1', copilotChat: '0.74.0', srcHash: srcHash(root) },
        builtSrcHash: built,
        headSrcHash: headSrcHash(root),
        stored: undefined,
        date: '2026-11-16',
      });
    expect(judge()).toMatchObject({ write: true, value: { srcHash: built } });
    // Source B is edited while VS Code runs the bundle of source A.
    write('src/features/chat/provider.ts', 'export const p = 2;\n');
    expect(judge()).toMatchObject({ write: false, reason: 'source changed during the run' });
    // ... and committed, so the working tree and HEAD both name B.
    git('commit', '-q', '-am', 'during the run');
    expect(srcHash(root)).toBe(headSrcHash(root));
    expect(judge()).toMatchObject({ write: false, reason: 'source changed during the run' });
  });
});
