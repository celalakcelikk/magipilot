// T10 (docs/plans/phase-5-windows.md): the integration tests ask whether they may create symbolic
// links. POSIX never probes; Windows probes, and a refusal is an error only when links are required.
import { describe, expect, it } from 'vitest';
import { SYMLINKS_REQUIRED, canSymlink, symlinksAllowed } from '../support/symlinks.mjs';

const refuse = (): never => {
  throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
};

describe('integration tests: symbolic links (T10)', () => {
  it('POSIX allows links without probing, even when links are required', () => {
    for (const platform of ['darwin', 'linux']) {
      const probe = (): boolean => expect.unreachable('probed');
      expect(symlinksAllowed({ platform, env: {}, probe })).toBe(true);
      expect(symlinksAllowed({ platform, env: { MAGIPILOT_REQUIRE_SYMLINKS: '1' }, probe })).toBe(
        true,
      );
    }
  });

  it('Windows follows the probe; a refusal throws only when links are required', () => {
    expect(symlinksAllowed({ platform: 'win32', env: {}, probe: () => true })).toBe(true);
    expect(symlinksAllowed({ platform: 'win32', env: {}, probe: () => false })).toBe(false);
    expect(() =>
      symlinksAllowed({
        platform: 'win32',
        env: { MAGIPILOT_REQUIRE_SYMLINKS: '1' },
        probe: () => false,
      }),
    ).toThrow(SYMLINKS_REQUIRED);
  });

  it('the probe creates a real link, reads EPERM as a refusal and throws anything else', () => {
    if (process.platform !== 'win32') expect(canSymlink()).toBe(true);
    expect(canSymlink(refuse)).toBe(false);
    expect(() =>
      canSymlink(() => {
        throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      }),
    ).toThrow('no space');
  });
});
