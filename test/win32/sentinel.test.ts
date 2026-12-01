// The first test of `npm run test:win32paths` (docs/plans/phase-5-windows.md T8): the run cannot be
// green with the mapping off.
import { isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('test:win32paths mapping', () => {
  it('maps node:path to path.win32 and node:url to Windows file URLs', () => {
    expect(sep).toBe('\\');
    expect(join('C:\\ws', 'src/a.ts')).toBe('C:\\ws\\src\\a.ts');
    expect(isAbsolute('C:\\ws')).toBe(true);
    expect(fileURLToPath('file://server/share/x')).toBe('\\\\server\\share\\x');
  });
});
