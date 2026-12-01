// A44b (docs/plans/phase-5-windows.md, step 7b (v), round 14): the inline request's listings per
// request are asserted exactly, 71, and that count depends on the clone's depth, not on its name
// (test/machine/scanCost.machine.test.ts, header). Step 7b close-out: the assertion holds the clone
// at depth 2, the depth of `C:\mp work\p16b2` where 71 was fixed, so it runs in any fresh clone at
// that depth (the 2b run's `C:\mp work\p16c2b` failed on the name alone) and fails at another. The
// depth rule is vscode-free and runs here; the machine file runs only on the Windows VM.
import { describe, expect, it } from 'vitest';
import { A44B_CLONE_DEPTH, driveDepth } from '../machine/cloneDepth';

describe('A44b: the clone depth of the listing count (step 7b close-out)', () => {
  it('the depth is the count of components below the drive root', () => {
    expect(driveDepth('C:\\mp work\\p16b2')).toBe(2);
    expect(driveDepth('C:\\mp work\\p16c2b')).toBe(2);
    expect(driveDepth('d:\\one\\two')).toBe(2);
    expect(driveDepth('C:\\')).toBe(0);
    expect(driveDepth('C:\\mp work')).toBe(1);
    expect(driveDepth('C:\\mp work\\p16c2b\\inner')).toBe(3);
  });

  it('anything but a drive path with no trailing separator has no depth', () => {
    for (const path of [
      '',
      'C:',
      'C:mp work\\p16b2',
      'mp work\\p16b2',
      'C:\\mp work\\p16b2\\',
      'C:\\mp work\\\\p16b2',
      'C:/mp work/p16b2',
      'C:\\mp work\\.\\p16b2',
      'C:\\mp work\\..\\p16b2',
      '\\\\server\\share\\p16b2',
      '\\\\?\\C:\\mp work\\p16b2',
    ]) {
      expect(driveDepth(path), path).toBeUndefined();
    }
  });

  it('the asserted depth is that of the clone where 71 was fixed (C:\\mp work\\p16b2)', () => {
    expect(A44B_CLONE_DEPTH).toBe(2);
    expect(driveDepth('C:\\mp work\\p16b2')).toBe(A44B_CLONE_DEPTH);
  });
});
