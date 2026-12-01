// The named platform skips of the integration tests (docs/plans/phase-5-windows.md T15, §8): a case
// that cannot apply to the platform running it is pending by name, with a fixed reason in one log
// line. Mocha's `this.skip()` takes no reason, so the reason is the log line. Phase 5c removed T15's
// `5c` skips (docs/plans/phase-5c-windows-tools.md §4.3); the file keeps its name.

/** The reason of a case that applies to win32 only (T15's own, then phase 5c's step 5 cases). */
export const REASON_WIN32_ONLY = 'win32 only';

/**
 * The reason of a case that applies off win32 only (round 14: "content coverage off win32 is
 * unchanged", the recorded limits of §9 that policy Y does not change on macOS and Linux).
 */
export const REASON_OFF_WIN32 = 'off win32 only';

/**
 * The full title of the running test, or a placeholder.
 * @param {{ test?: { fullTitle(): string } }} context
 */
function titleOf(context) {
  return context.test?.fullTitle() ?? '(unnamed test)';
}

/**
 * A named platform skip everywhere but win32, with the line `skipped (win32 only): <full title>`.
 * @param {{ skip(): void; test?: { fullTitle(): string } }} context the test's `this`
 * @param {string} [platform]
 * @param {(line: string) => void} [log]
 * @returns {boolean}
 */
export function skipUnlessWin32(context, platform = process.platform, log = console.log) {
  if (platform === 'win32') return false;
  log(`skipped (${REASON_WIN32_ONLY}): ${titleOf(context)}`);
  context.skip();
  return true;
}

/**
 * A named platform skip on win32 only, with the line `skipped (off win32 only): <full title>`: the
 * round 14 cases of behaviour that policy Y leaves unchanged off win32.
 * @param {{ skip(): void; test?: { fullTitle(): string } }} context the test's `this`
 * @param {string} [platform]
 * @param {(line: string) => void} [log]
 * @returns {boolean}
 */
export function skipOnWin32(context, platform = process.platform, log = console.log) {
  if (platform !== 'win32') return false;
  log(`skipped (${REASON_OFF_WIN32}): ${titleOf(context)}`);
  context.skip();
  return true;
}
