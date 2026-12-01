// Symbolic links in the integration tests (docs/plans/phase-5-windows.md T10). On Windows a link
// needs Developer Mode or an elevated process, so the tests ask first: a refused link makes the
// tests that need one pending, by name, and with MAGIPILOT_REQUIRE_SYMLINKS=1 a refused link is an
// error. Elsewhere nothing is probed and nothing is caught: a failed link stays an error.
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The error when MAGIPILOT_REQUIRE_SYMLINKS=1 and this session cannot create a link. */
export const SYMLINKS_REQUIRED =
  'MAGIPILOT_REQUIRE_SYMLINKS=1, but this session cannot create symbolic links (turn on Developer Mode)';

/**
 * Tries one file link in a fresh temporary folder: true when it was created, false when Windows
 * refused it (EPERM). Any other error is thrown.
 * @param {(target: string, path: string) => void} [link]
 * @returns {boolean}
 */
export function canSymlink(link = symlinkSync) {
  const dir = mkdtempSync(join(tmpdir(), 'mp-link-probe-'));
  try {
    const target = join(dir, 'target.txt');
    writeFileSync(target, 'x\n');
    try {
      link(target, join(dir, 'link.txt'));
      return true;
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM') return false;
      throw err;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * Whether the tests may create symbolic links: always on POSIX (no probe); on Windows the answer
 * of the probe, and a throw when links are refused but required.
 * @param {{ platform?: string, env?: NodeJS.ProcessEnv, probe?: () => boolean }} [options]
 * @returns {boolean}
 */
export function symlinksAllowed(options = {}) {
  const { platform = process.platform, env = process.env, probe = () => canSymlink() } = options;
  if (platform !== 'win32') return true;
  if (probe()) return true;
  if (env.MAGIPILOT_REQUIRE_SYMLINKS === '1') throw new Error(SYMLINKS_REQUIRED);
  return false;
}
