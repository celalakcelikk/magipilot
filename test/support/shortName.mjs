// 8.3 short names for the Windows cases of docs/plans/phase-5-windows.md T11. The short name is
// the one `dir /x` shows; it is read with cmd.exe's `%~s` modifier (GetShortPathName). If the
// volume makes no short names, the cases are pending by name with that reason (T11).
import { execFileSync } from 'node:child_process';
import { basename, join } from 'node:path';

/** The fixed reason of a T11 case on a volume without 8.3 names. */
export const REASON_NO_SHORT_NAMES = 'no 8.3 short names on this volume';

/**
 * The 8.3 short name of the last component of `path` (an existing file or folder, win32 only), or
 * undefined when it has none (the name is already 8.3, or the volume makes no short names).
 * @param {string} path
 * @returns {string | undefined}
 */
export function shortNameOf(path) {
  if (process.platform !== 'win32') throw new Error('shortNameOf runs on win32 only');
  const cmd = join(/** @type {string} */ (process.env.SystemRoot), 'System32', 'cmd.exe');
  const out = execFileSync(cmd, ['/d', '/s', '/c', `"for %I in ("${path}") do @echo %~sI"`], {
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: true,
  }).trim();
  const short = basename(out);
  return short.toLowerCase() === basename(path).toLowerCase() ? undefined : short;
}

/**
 * Logs `skipped (no 8.3 short names on this volume): <full title>` and skips the test (mocha's
 * `this.skip()` throws, so nothing after this call runs).
 * @param {{ skip(): void; test?: { fullTitle(): string } }} context the test's `this`
 * @param {(line: string) => void} [log]
 */
export function skipWithoutShortNames(context, log = console.log) {
  log(`skipped (${REASON_NO_SHORT_NAMES}): ${context.test?.fullTitle() ?? '(unnamed test)'}`);
  context.skip();
}
