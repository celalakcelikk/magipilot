// The fake Windows file system's optional host drive (docs/plans/phase-5c-windows-tools.md §6
// step 1): unset, a root-relative path comes back unchanged, as before; set, `/n` and `\n` resolve
// on that drive, as Node's `path.win32.resolve` does with the current folder's drive.
import { describe, expect, it } from 'vitest';
import { platformExcludeOptions } from '../../src/core/context/exclude';
import { walkLinksSync } from '../../src/core/context/networkLinks';
import { FakeWinFs } from './helpers/fakeWinFs';

const W = platformExcludeOptions('win32');

describe('FakeWinFs host drive (5c step 1)', () => {
  it('gives a root-relative path back unchanged without a host drive', () => {
    const fs = new FakeWinFs();
    expect(fs.resolveRootRelative('/n')).toBe('/n');
    expect(fs.resolveRootRelative('\\n')).toBe('\\n');
    expect(fs.resolveRootRelative('\\ws\\a.ts')).toBe('\\ws\\a.ts');
  });

  it('resolves a root-relative path on the host drive', () => {
    const fs = new FakeWinFs([], { hostDrive: 'C:' });
    expect(fs.resolveRootRelative('/n')).toBe('C:\\n');
    expect(fs.resolveRootRelative('\\n')).toBe('C:\\n');
    expect(fs.resolveRootRelative('/ws/a.ts')).toBe('C:\\ws\\a.ts');
    expect(new FakeWinFs([], { hostDrive: 'd:' }).resolveRootRelative('\\n')).toBe('d:\\n');
  });

  it('gives every other path back unchanged with a host drive', () => {
    const fs = new FakeWinFs([], { hostDrive: 'C:' });
    for (const path of ['\\\\host\\share\\x', '//host/share/x', 'C:\\x', 'D:\\x', 'C:x', 'x', '']) {
      expect(fs.resolveRootRelative(path)).toBe(path);
    }
  });

  it('takes a drive only', () => {
    for (const drive of ['C', 'C:\\', '\\\\host', 'CD:', '']) {
      expect(() => new FakeWinFs([], { hostDrive: drive })).toThrow(/hostDrive/);
    }
  });

  it('lets the walk read a root-relative path only with a host drive', () => {
    const plain = new FakeWinFs(['C:\\ws\\a.ts']).link('C:\\ws\\share', '\\\\host\\share');
    expect(walkLinksSync('\\ws\\share\\x', plain, W)).toBe('unwalked');
    expect(walkLinksSync('/ws/a.ts', plain, W)).toBe('unwalked');
    expect(plain.calls).toEqual([]);

    const onC = new FakeWinFs(['C:\\ws\\a.ts'], { hostDrive: 'C:' }).link(
      'C:\\ws\\share',
      '\\\\host\\share',
    );
    expect(walkLinksSync('\\ws\\share\\x', onC, W)).toBe('network');
    expect(walkLinksSync('/ws/a.ts', onC, W)).toBe('local');
    expect(onC.calls.some((call) => call.startsWith('entries C:\\'))).toBe(true);
  });
});
