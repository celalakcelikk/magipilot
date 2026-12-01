// The scripts that do not run on Windows (docs/plans/phase-5-windows.md I8): the bench scripts,
// whose leak count would check nothing there, and the smokes that drive Copilot Chat, except
// smoke-agent, which runs there since Faz 5c (docs/plans/phase-5c-windows-tools.md §4.4). Each imports
// one of the two side-effect modules next to this file as its first import, so on Windows it
// prints one fixed line and exits 1 before any other module or line of it runs.

/** The line of bench.ts, bench-typing.ts and bench-tools.ts. */
export const BENCH_REFUSAL = 'Magipilot: the bench scripts do not run on Windows.';
/** The line of smoke-chat.mjs and smoke-skills.mjs. */
export const SMOKE_REFUSAL = 'Magipilot: this smoke does not run on Windows yet.';

/**
 * On Windows prints `line` and exits 1; elsewhere does nothing and returns false.
 * @param {string} line
 * @param {string} [platform]
 * @param {{ print: (text: string) => void, exit: (code: number) => void }} [io]
 * @returns {boolean}
 */
export function refuseOnWindows(
  line,
  platform = process.platform,
  io = { print: (text) => console.error(text), exit: (code) => process.exit(code) },
) {
  if (platform !== 'win32') return false;
  io.print(line);
  io.exit(1);
  return true;
}

/** The line of record-demo.mjs, which stays macOS only (docs/plans/phase-5-windows.md §7). */
export const DEMO_REFUSAL = 'Magipilot: record-demo runs on macOS only.';

/**
 * Off macOS prints `line` and exits 1; on macOS does nothing and returns false. record-demo's chat
 * and commit scenes call the real Claude CLI by design (verifier findings at fe0b440).
 * @param {string} line
 * @param {string} [platform]
 * @param {{ print: (text: string) => void, exit: (code: number) => void }} [io]
 * @returns {boolean}
 */
export function refuseUnlessMacOS(
  line,
  platform = process.platform,
  io = { print: (text) => console.error(text), exit: (code) => process.exit(code) },
) {
  if (platform === 'darwin') return false;
  io.print(line);
  io.exit(1);
  return true;
}
