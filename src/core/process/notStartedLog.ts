// R6 (docs/plans/phase-5-windows.md §5.3): why a CLI was not started, as one log line of fixed
// words, the reason and claude, codex or other; never the path or the setting value (rule 7).
import type { CliRefusal } from './cliResolve';
import type { CliStartName } from './runner';

export const CLI_NOT_STARTED = 'cli not started';

/** The log the callback writes to (the extension's `Log`). */
export interface NotStartedLog {
  warn(event: string, meta: { reason: CliRefusal; name: CliStartName }): void;
}

/** The `onNotStarted` callback that extension.ts passes to its ProcessRegistry. */
export function cliNotStartedLog(
  log: NotStartedLog,
): (reason: CliRefusal, name: CliStartName) => void {
  return (reason, name) => log.warn(CLI_NOT_STARTED, { reason, name });
}
