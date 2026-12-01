// The offered-tool gate of smoke:agent --profile-dir (docs/plans/phase-5c-windows-tools.md O-3,
// WIN5C-009): every CLI request offered a tool that reads earlier runs is refused before the
// backend is asked. Test mode only.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { forbiddenOfferedTools } from '../../src/features/chat/testToolGate';

const FORBID = JSON.stringify(['memory', 'resolve_memory_file_uri', 'session_store_sql']);

describe('forbiddenOfferedTools (WIN5C-009)', () => {
  it('names the forbidden tools a request was offered', () => {
    const env = { MAGIPILOT_TEST: '1', MAGIPILOT_TEST_FORBID_TOOLS: FORBID };
    expect(forbiddenOfferedTools(['read_file', 'run_in_terminal'], env)).toEqual([]);
    expect(forbiddenOfferedTools(['read_file', 'session_store_sql'], env)).toEqual([
      'session_store_sql',
    ]);
    expect(forbiddenOfferedTools(['memory', 'read_file', 'memory'], env)).toEqual(['memory']);
    expect(forbiddenOfferedTools([], env)).toEqual([]);
  });

  it('is off outside test mode and without the list', () => {
    expect(forbiddenOfferedTools(['memory'], { MAGIPILOT_TEST_FORBID_TOOLS: FORBID })).toEqual([]);
    expect(
      forbiddenOfferedTools(['memory'], {
        MAGIPILOT_TEST: '0',
        MAGIPILOT_TEST_FORBID_TOOLS: FORBID,
      }),
    ).toEqual([]);
    expect(forbiddenOfferedTools(['memory'], { MAGIPILOT_TEST: '1' })).toEqual([]);
    expect(
      forbiddenOfferedTools(['memory'], { MAGIPILOT_TEST: '1', MAGIPILOT_TEST_FORBID_TOOLS: '' }),
    ).toEqual([]);
  });

  it('fails closed on an unreadable list', () => {
    for (const raw of ['memory', '{"memory":true}', '[1]', 'null']) {
      expect(
        forbiddenOfferedTools(['read_file'], {
          MAGIPILOT_TEST: '1',
          MAGIPILOT_TEST_FORBID_TOOLS: raw,
        }),
        raw,
      ).toEqual(['MAGIPILOT_TEST_FORBID_TOOLS is not a list of names']);
    }
  });

  it('the provider checks every CLI request before it counts or starts a CLI call', () => {
    const provider = readFileSync(
      new URL('../../src/features/chat/provider.ts', import.meta.url),
      'utf8',
    );
    const gate = provider.indexOf(
      'const forbidden = forbiddenOfferedTools((options.tools ?? []).map((tool) => tool.name));',
    );
    expect(gate).toBeGreaterThan(-1);
    // One call site, inside the request's try, before the budget, the count and both backends.
    expect(provider.split('forbiddenOfferedTools(').length - 1).toBe(1);
    for (const later of [
      'process.env.MAGIPILOT_TEST_MAX_CLI_CALLS',
      'this.cliStarts++;',
      // compat-check wraps the call in withTestRequest, so `await` is no longer next to it.
      'backend.runStructured(promptParts,',
      'backend.run(prompt,',
    ]) {
      expect(provider.indexOf(later), later).toBeGreaterThan(gate);
    }
    expect(provider.lastIndexOf('    try {\n', gate)).toBeGreaterThan(
      provider.lastIndexOf('this.running.add(controller);', gate),
    );
  });
});
