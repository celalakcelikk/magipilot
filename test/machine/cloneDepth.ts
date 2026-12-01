// A44b's clone depth (docs/plans/phase-5-windows.md, step 7b (v), round 14; step 7b close-out). The
// inline request's listings per request (71; 14 since round 19's stretch memo, WIN-PERF-1) depend on
// the clone's depth, not on its name, so
// test/machine/scanCost.machine.test.ts asserts the depth of `MAGIPILOT_SCAN_ROOT` before the
// count. vscode-free and not a test file (vitest.machine.config.mts collects `*.test.ts` only);
// test/unit/cloneDepth.test.ts runs it on every platform. A run that takes the machine file into a
// checkout of `7d1c98e` takes this file beside it.

/**
 * The clone depth at which A44b asserts its listings per request (71, then 14 since round 19's
 * stretch memo): that of `C:\mp work\p16b2`.
 */
export const A44B_CLONE_DEPTH = 2;

/**
 * The depth of a Windows drive path: its components below the drive root (`C:\` is 0,
 * `C:\mp work\p16b2` is 2). None for anything but a drive path with backslashes and no trailing
 * separator, empty, `.` or `..` component (a UNC or `\\?\` path, a relative or drive-relative one).
 */
export function driveDepth(path: string): number | undefined {
  const match = /^[A-Za-z]:\\(.*)$/.exec(path);
  if (match === null) return undefined;
  const rest = match[1]!;
  if (rest === '') return 0;
  const parts = rest.split('\\');
  if (parts.some((part) => part === '' || part === '.' || part === '..' || part.includes('/'))) {
    return undefined;
  }
  return parts.length;
}
