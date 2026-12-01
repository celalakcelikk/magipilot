// R6 (docs/plans/phase-5-windows.md §5.3) and rule 7: the production log line of a CLI value that
// `start` refused. The line cannot be reached end to end at this step: on win32 the gate throws
// before the resolver (A28), and on POSIX the resolver never refuses (R1). So the callback that
// extension.ts passes is tested here through a registry with the test seam, and the wiring is
// checked as text.
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import type { CliResolution } from '../../src/core/process/cliResolve';
import { CLI_NOT_STARTED, cliNotStartedLog } from '../../src/core/process/notStartedLog';
import { ProcessRegistry, type CommandResolver } from '../../src/core/process/runner';
import { formatLogLine } from '../../src/ui/logFormat';

const PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform')!;
afterEach(() => {
  Object.defineProperty(process, 'platform', PLATFORM);
});

describe('cli not started: the R6 log line (rule 7)', () => {
  it('a refused value logs exactly "cli not started reason=<word> name=<claude|codex|other>"', async () => {
    Object.defineProperty(process, 'platform', { ...PLATFORM, value: 'win32' });
    const answers: Record<string, CliResolution> = {
      claude: { ok: false, reason: 'not-found' },
      'C:\\Users\\USER\\secret\\codex.cmd': { ok: false, reason: 'unsupported-launcher' },
      '\\\\evil\\share\\claude.exe': { ok: false, reason: 'network-path' },
    };
    const resolver: CommandResolver = {
      resolve: (configured) => answers[configured]!,
      forget: () => undefined,
    };
    const lines: string[] = [];
    const warnings: unknown[][] = [];
    const log = {
      warn: (event: string, meta: Record<string, string>) => {
        warnings.push([event, meta]);
        lines.push(formatLogLine(event, meta));
      },
    };
    const registry = new ProcessRegistry({
      watchdog: false,
      resolver,
      onNotStarted: cliNotStartedLog(log),
    });
    try {
      for (const value of Object.keys(answers)) {
        await registry.start(value, [], { cwd: tmpdir() }).done;
      }
    } finally {
      registry.dispose();
    }
    expect(lines).toEqual([
      'cli not started reason=not-found name=claude',
      'cli not started reason=unsupported-launcher name=other',
      'cli not started reason=network-path name=other',
    ]);
    for (const [event, meta] of warnings) {
      expect(event).toBe(CLI_NOT_STARTED);
      expect(Object.keys(meta as object)).toEqual(['reason', 'name']);
    }
    expect(lines.join('\n')).not.toMatch(/USER|secret|evil|\\|codex\.cmd/);
  });

  // Round 22 (L7, WIN-DISPOSE-BUDGET-1): the one registry also gets the folder report.
  it('extension.ts passes exactly this callback to its one ProcessRegistry', () => {
    const source = readFileSync(new URL('../../src/extension.ts', import.meta.url), 'utf8');
    const constructions = [...source.matchAll(/new ProcessRegistry\(([\s\S]*?)\);/g)].map((match) =>
      match[1]!.replace(/\s+/g, ' ').trim(),
    );
    expect(constructions).toEqual([
      '{ onNotStarted: cliNotStartedLog(log), onLeak: cliLeakLog(log), onFoldersLeft: cliFoldersLeftLog(log), }',
    ]);
  });
});
