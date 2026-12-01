// test/support/removeTree.mjs (docs/plans/phase-5-windows.md step 7, second triage): the
// integration tests' clean-up makes read-only files writable before `rmSync`, because Node 24 (the
// extension host) fails with EPERM on them on Windows. Under Node 22 `rmSync` removes them anyway,
// so these cases check the modes, which every OS reports.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  chmodSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeWritable, removeTree } from '../support/removeTree.mjs';

// removeTree.mjs imports `rmSync` by name, so a spy on the module object would not reach it; the
// mock passes every call through unless a test sets `failRm`.
const fsMock = vi.hoisted(() => ({ failRm: undefined as NodeJS.ErrnoException | undefined }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    rmSync: (...args: Parameters<typeof fs.rmSync>) => {
      if (fsMock.failRm) throw fsMock.failRm;
      return fs.rmSync(...args);
    },
  };
});

const writable = (path: string): boolean => (statSync(path).mode & 0o200) !== 0;

describe('removeTree (integration clean-up, step 7)', () => {
  const made: string[] = [];
  const temp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    made.push(dir);
    return dir;
  };

  afterEach(() => {
    fsMock.failRm = undefined;
    for (const dir of made.splice(0)) {
      makeWritable(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('makes every read-only file below the path writable, and follows no link', () => {
    const root = temp('mp-rmtree-');
    const outside = temp('mp-rmtree-out-');
    mkdirSync(join(root, '.git', 'objects', 'ab'), { recursive: true });
    const object = join(root, '.git', 'objects', 'ab', 'cdef');
    const top = join(root, 'top.txt');
    const plain = join(root, 'plain.txt');
    const kept = join(outside, 'kept.txt');
    for (const path of [object, top, plain, kept]) writeFileSync(path, 'x\n');
    for (const path of [object, top, kept]) chmodSync(path, 0o444);
    // A directory link (a junction on Windows, which needs no privilege) to a read-only file's folder.
    symlinkSync(outside, join(root, 'link'), 'junction');
    expect([object, top, kept].map(writable)).toEqual([false, false, false]);

    makeWritable(root);

    expect([object, top, plain].map(writable)).toEqual([true, true, true]);
    expect(writable(kept)).toBe(false);
  });

  it('removes a tree with read-only files and leaves what a link points to; a missing path is fine', () => {
    const root = temp('mp-rmtree-');
    const outside = temp('mp-rmtree-out-');
    mkdirSync(join(root, 'sub'), { recursive: true });
    writeFileSync(join(root, 'sub', 'ro.txt'), 'x\n');
    chmodSync(join(root, 'sub', 'ro.txt'), 0o444);
    writeFileSync(join(outside, 'kept.txt'), 'x\n');
    symlinkSync(outside, join(root, 'link'), 'junction');

    removeTree(root);

    expect(existsSync(root)).toBe(false);
    expect(existsSync(join(outside, 'kept.txt'))).toBe(true);
    expect(() => removeTree(root)).not.toThrow();
  });

  it('removes a directory link (a junction on Windows) itself, not what it points to', () => {
    const root = temp('mp-rmtree-');
    const target = join(root, 'secrets');
    mkdirSync(target);
    writeFileSync(join(target, 'key.txt'), 'x\n');
    const link = join(root, 'linked');
    symlinkSync(target, link, 'junction');

    removeTree(link);

    expect(existsSync(link)).toBe(false);
    expect(existsSync(join(target, 'key.txt'))).toBe(true);
  });

  // The header's promise (verifier findings at fe0b440): any other error still throws, so a folder
  // that a process holds fails the test that left it instead of staying behind unnoticed.
  it('throws an error of rmSync itself, such as a folder still held (EBUSY)', () => {
    const root = temp('mp-rmtree-');
    writeFileSync(join(root, 'held.txt'), 'x\n');
    const busy: NodeJS.ErrnoException = Object.assign(new Error('EBUSY: resource busy'), {
      code: 'EBUSY',
    });
    fsMock.failRm = busy;
    let thrown: unknown;
    try {
      removeTree(root);
    } catch (err) {
      thrown = err;
    }
    fsMock.failRm = undefined;
    expect(thrown).toBe(busy);
    expect(existsSync(join(root, 'held.txt'))).toBe(true);
  });
});
