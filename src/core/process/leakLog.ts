// L9 (docs/plans/phase-5-windows.md §5.4): a CLI tree that could not be shown clean, as one log
// line of fixed words: the leader's pid and the reason word; never a path or a command (rule 7).
// L7 (round 22, WIN-DISPOSE-BUDGET-1): the folders `dispose()` could not remove within its bound,
// as one line of numbers; never a path.
import type { FoldersLeftReport, LeakReport } from './runner';

export const CLI_LEAK = 'cli leak';
export const CLI_FOLDERS_LEFT = 'cli folders left';

/** The log the callback writes to (the extension's `Log`). */
export interface LeakLog {
  warn(event: string, meta: { pid: number; reason: LeakReport['reason'] }): void;
}

/** The `onLeak` callback that extension.ts passes to its ProcessRegistry. */
export function cliLeakLog(log: LeakLog): (leak: LeakReport) => void {
  return ({ pid, reason }) => log.warn(CLI_LEAK, { pid, reason });
}

/** The log the folder callback writes to (the extension's `Log`). */
export interface FoldersLeftLog {
  warn(event: string, meta: { count: number; cut: boolean }): void;
}

/** The `onFoldersLeft` callback that extension.ts passes to its ProcessRegistry. */
export function cliFoldersLeftLog(log: FoldersLeftLog): (left: FoldersLeftReport) => void {
  return ({ count, cut }) => log.warn(CLI_FOLDERS_LEFT, { count, cut });
}
