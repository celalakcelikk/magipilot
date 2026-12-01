// The pass rule of smoke:agent's runs, also on the recorded runs of 2026-11-04
// (docs/plans/phase-6-codex-tools.md G3, inspection P6CT-I002).
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AGENT_CLI_PATTERNS,
  AGENT_CLI_PATTERNS_WIN32,
  AGENT_CLI_REGEXPS_WIN32,
  AGENT_CLI_REQUEST_REGEXPS_WIN32,
  agentCliPids,
  agentCliPidsIn,
  agentCliRequestPidsIn,
  agentProblem,
  cacheProblem,
  calledToolsIn,
  cliCalledIn,
  cliSamplingProblems,
  leftoverProblem,
  type AgentRun,
} from '../../scripts/lib/agentRuns.mjs';
import {
  PLANT_FOLDER,
  PLANT_SLEEP_MS,
  loadCliArgs,
  plantArgv,
  plantSpawnOptions,
  sanitizePlantRows,
} from '../../scripts/lib/leakPlants.mjs';
import { markedIn, parsePsOutput, type ProcRow, type ProcsIo } from '../../scripts/lib/procs.mjs';
import { windowsUserPaths } from '../../scripts/lib/userPaths.mjs';
import {
  buildClaudeArgs,
  buildClaudeModelProbeArgs,
  buildCodexArgs,
  buildCodexModelProbeArgs,
  buildCodexPromptInputArgs,
} from '../../src/core/process/cliArgs';

const LARGE = 190_000;
const MARKERS = { 'ORCHID-42': true, add: true };

function run(promptChars: number[]): AgentRun {
  return {
    requests: promptChars.map((chars, i) => ({
      promptChars: chars,
      calledTools: i === 0 ? ['read_file'] : undefined,
    })),
    final: { outcome: 'complete', markers: MARKERS },
  };
}

const recorded = JSON.parse(
  readFileSync(
    new URL('../fixtures/bench-data/tools-codex-2026-11-04.json', import.meta.url),
    'utf8',
  ),
) as Record<'g3' | 'g3LargePrompt', { agent: { codex: AgentRun[] } }>;

describe('agentProblem', () => {
  it('passes a run with the read tool and both markers', () => {
    expect(agentProblem(run([72_000, 72_500]))).toBeUndefined();
  });

  it('names what is missing', () => {
    expect(agentProblem(undefined)).toBe('agent mode not run');
    expect(agentProblem({ ...run([72_000]), requests: [{ promptChars: 72_000 }] })).toBe(
      'no read tool call reported',
    );
    expect(agentProblem({ ...run([72_000]), final: { outcome: 'error' } })).toBe('no final answer');
    expect(
      agentProblem({
        ...run([72_000]),
        final: { outcome: 'complete', markers: { 'ORCHID-42': false, add: true } },
      }),
    ).toBe('the final answer lacks the marker or the function name');
  });

  it('counts a run towards the large gate only if every request reached the size', () => {
    expect(agentProblem(run([207_418, 207_970]), LARGE)).toBeUndefined();
    expect(agentProblem(run([207_418, 72_000]), LARGE)).toBe(
      'the prompt did not reach the large size',
    );
    expect(agentProblem(run([72_142]), LARGE)).toBe('the prompt did not reach the large size');
  });

  it('judges cache reuse on the first API call of the second request (phase-6-step-cost.md D5)', () => {
    const second = (input?: number, cached?: number): AgentRun => ({
      requests: [
        {},
        {
          ...(input !== undefined ? { firstCallInputTokens: input } : {}),
          ...(cached !== undefined ? { firstCallCachedTokens: cached } : {}),
        },
      ],
    });
    expect(cacheProblem(second(26_197, 24_444))).toBeUndefined();
    expect(cacheProblem(second(26_178, 736))).toBe(
      'the second step did not reuse the first one from the cache',
    );
    expect(cacheProblem(second(100, 50))).toBe(
      'the second step did not reuse the first one from the cache',
    );
    expect(cacheProblem(second())).toBe('no numbers for the first API call');
    expect(cacheProblem({ requests: [{}] })).toBe('no second request');
    expect(cacheProblem(undefined)).toBe('no second request');
  });

  it('judges the recorded runs of both smoke runs', () => {
    expect(recorded.g3.agent.codex).toHaveLength(4);
    expect(recorded.g3LargePrompt.agent.codex).toHaveLength(4);
    for (const codexRun of recorded.g3.agent.codex) {
      expect(agentProblem(codexRun)).toBeUndefined();
      expect(agentProblem(codexRun, LARGE)).toBe('the prompt did not reach the large size');
    }
    for (const codexRun of recorded.g3LargePrompt.agent.codex) {
      expect(agentProblem(codexRun, LARGE)).toBeUndefined();
    }
  });
});

// docs/plans/phase-5c-windows-tools.md §4.4: smoke:agent's leftover count goes through procs.mjs.
// On POSIX it is the old `pgrep -f` count (pgrep leaves out its own ancestors, so a snapshot of
// `ps` could count more); on Windows matching()'s rule on one snapshot gives the pgrep count on the
// same rows, shown on recorded `ps` output.
describe('smoke:agent leftover count (5c §4.4)', () => {
  /** The old count of scripts/smoke-agent.mjs before 5c, with the pids it counted. */
  function pgrepPids(pattern: string): number[] {
    try {
      return execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8' })
        .split('\n')
        .filter(Boolean)
        .map(Number);
    } catch {
      return [];
    }
  }

  /** `ps -A -ww -o pid=,ppid=,pgid=,lstart=,command=` as recorded, synthetic command lines. */
  const RECORDED_PS = [
    '    1     0     1 Thu Nov 12 07:34:06 2026     /sbin/launchd',
    '  900     1   900 Tue Nov 17 10:00:00 2026 claude -p --tools  --model haiku --system-prompt-file /tmp/s.md --output-format stream-json --verbose',
    '  901     1   901 Tue Nov 17 10:00:01 2026 claude -p --tools  --model haiku --system-prompt-file /tmp/s.md',
    '// a raw newline inside the system prompt',
    '  902     1   902 Tue Nov 17 10:00:02 2026 codex exec --json --ephemeral -s read-only -m gpt-6-luna -',
    '  903     1   903 Tue Nov 17 10:00:03 2026 claude --version',
    '  904     1   904 Tue Nov 17 10:00:04 2026 codex exec -m gpt-6-luna -',
    '  905     1   905 Tue Nov 17 10:00:05 2026 /bin/zsh -c claude -p --tools',
    '',
  ].join('\n');
  /** What `pgrep -f` printed for each pattern on the machine of RECORDED_PS. */
  const RECORDED_PGREP: Record<string, string> = {
    'claude -p --tools': '900\n901\n905\n',
    'codex exec --json': '902\n',
  };

  it('keeps the patterns of the pgrep count', () => {
    expect(AGENT_CLI_PATTERNS).toEqual({ claude: 'claude -p --tools', codex: 'codex exec --json' });
  });

  it('POSIX: runs pgrep -f on each pattern, as the old count did, and reads its pids', () => {
    const calls: [string, string[]][] = [];
    const io: ProcsIo = {
      platform: 'darwin',
      run: (command, args) => {
        calls.push([command, args]);
        return { status: 0, signal: null, stdout: RECORDED_PGREP[args[1]!] ?? '' };
      },
    };
    expect(agentCliPids(io)).toEqual({ claude: [900, 901, 905], codex: [902] });
    expect(calls).toEqual([
      ['pgrep', ['-f', 'claude -p --tools']],
      ['pgrep', ['-f', 'codex exec --json']],
    ]);
    // pgrep's "no match" is an empty list.
    const none: ProcsIo = {
      platform: 'darwin',
      run: () => ({ status: 1, signal: null, stdout: '' }),
    };
    expect(agentCliPids(none)).toEqual({ claude: [], codex: [] });
  });

  it("matching()'s rule (markedIn) gives the pgrep count on the same rows: anywhere in the line", () => {
    // markedIn with a string pattern, on recorded ps rows. On win32 agentCliPids now applies the
    // win32 patterns instead (5c round 6, A17; the describe below).
    const rows = parsePsOutput(RECORDED_PS);
    for (const pattern of Object.values(AGENT_CLI_PATTERNS)) {
      const pgrep = RECORDED_PGREP[pattern]!.split('\n').filter(Boolean).map(Number);
      expect(markedIn(rows, pattern, 1), pattern).toEqual(pgrep);
    }
    // The running process itself is never counted.
    expect(markedIn(rows, AGENT_CLI_PATTERNS.claude, 901)).toEqual([900, 905]);
  });

  it('a failed query throws instead of counting nothing (F12)', () => {
    const failing: ProcsIo = {
      platform: 'darwin',
      run: () => ({ status: 2, signal: null, stdout: '' }),
    };
    expect(() => agentCliPids(failing)).toThrow('pgrep failed with status 2');
  });

  it('fails when a count grew, naming the new pids; as before, a same count passes', () => {
    expect(leftoverProblem({ claude: [], codex: [] }, { claude: [], codex: [] })).toBeUndefined();
    expect(leftoverProblem({ claude: [7], codex: [8] }, { claude: [7], codex: [8, 4242] })).toEqual(
      { message: 'CLI processes left behind: codex pid 4242', pids: [4242] },
    );
    expect(leftoverProblem({ claude: [], codex: [] }, { claude: [11, 12], codex: [13] })).toEqual({
      message: 'CLI processes left behind: claude pid 11, 12; codex pid 13',
      pids: [11, 12, 13],
    });
    // One gone and one new: the count did not grow, as the pgrep comparison read it.
    expect(leftoverProblem({ claude: [5], codex: [] }, { claude: [6], codex: [] })).toBeUndefined();
  });

  const planted: ChildProcess[] = [];
  afterEach(() => {
    for (const child of planted.splice(0)) child.kill('SIGKILL');
  });

  it.skipIf(process.platform === 'win32')(
    'live on POSIX: the new count equals the pgrep count, planted processes included',
    async () => {
      const plant = (...words: string[]): number => {
        const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', ...words], {
          stdio: 'ignore',
        });
        planted.push(child);
        return child.pid!;
      };
      const claude = plant('claude', '-p', '--tools', 'x');
      const codex = plant('codex', 'exec', '--json');
      await new Promise((r) => setTimeout(r, 500));
      // Other test runs on this machine may start and end fake CLIs while the three reads run.
      // So the new read sits between two reads of the old count: it holds every pid that both
      // hold, and no pid that neither holds. With nothing else running, that is the same count.
      for (const cli of ['claude', 'codex'] as const) {
        const first = pgrepPids(AGENT_CLI_PATTERNS[cli]);
        const now = agentCliPids()[cli];
        const second = pgrepPids(AGENT_CLI_PATTERNS[cli]);
        const stable = first.filter((pid) => second.includes(pid));
        expect(stable).toContain(cli === 'claude' ? claude : codex);
        for (const pid of stable) expect(now, `${cli} ${pid}`).toContain(pid);
        for (const pid of now) expect([...first, ...second], `${cli} ${pid}`).toContain(pid);
      }
    },
    10_000,
  );
});

// 5c round 6, A17 (docs/plans/phase-5c-windows-tools.md §4.4): the win32 patterns, the leak
// control's plants, and Z18's sampling verdict.
describe('smoke:agent on win32 (5c round 6, A17)', () => {
  /**
   * The two planted processes' rows from one Win32_Process snapshot on the test VM, at zero quota
   * (`node scripts/smoke-agent.mjs --leak-control --plant-rows`, c5-smoke 89a2ca4, 2026-11-18):
   * pid, exe and command only, the temporary root as `<tmp>`. No other row of the VM is saved.
   */
  const RECORDED = JSON.parse(
    readFileSync(new URL('../fixtures/smoke-agent/win32-plant-rows.json', import.meta.url), 'utf8'),
  ) as { rows: { pid: number; exe: string; command: string }[] };
  const row = (pid: number, command: string | null, exe: string | null = null): ProcRow => ({
    pid,
    ppid: 1,
    pgid: null,
    start: null,
    exe,
    command,
  });
  const recordedRows = RECORDED.rows.map((r) => row(r.pid, r.command, r.exe));
  const [claudeRow, codexRow] = RECORDED.rows;

  /** Lines that hold no CLI call (VS Code, Copilot, node, git, PowerShell) and near misses. */
  const NEGATIVE = [
    '"C:\\Program Files\\Microsoft VS Code\\Code.exe" --type=renderer --user-data-dir="<tmp>\\user-data" --lang=en-US',
    '"C:\\Users\\USER\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe" --type=utility --utility-sub-type=node.mojom.NodeService --lang=en-US --service-sandbox-type=none --inspect-port=0 --dns-result-order=ipv4first',
    '"<vs>\\Code.exe" <vs>\\resources\\app\\extensions\\copilot\\dist\\extension.js --clientProcessId=4242',
    '"C:\\Program Files\\nodejs\\node.exe" "<tmp>\\workspace\\node_modules\\.bin\\..\\vite\\bin\\vite.js" --port 5173',
    'node C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js --version',
    '"C:\\Program Files\\Git\\cmd\\git.exe" -c core.quotepath=false status --porcelain',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand JABFAHIAcgBvAHIA',
    '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "Get-Process claude"',
    '"C:\\Users\\USER\\.local\\bin\\claude.exe" --version',
    '"C:\\Users\\USER\\.local\\bin\\claude.exe" -p --model haiku',
    '"C:\\npm\\codex.exe" exec -m gpt-6-luna -',
    '"C:\\npm\\codex.exe" debug prompt-input -c model="gpt-6-luna"',
    'claudette.exe -p --tools ""',
  ].map((command, i) => row(100 + i, command, null));

  it('pins the win32 patterns; POSIX keeps the literal ones', () => {
    expect(AGENT_CLI_PATTERNS_WIN32).toEqual({
      claude: 'claude(\\.exe)?"? -p --tools',
      codex: 'codex(\\.exe)?(\\.js)?"? exec --json',
    });
    expect(AGENT_CLI_REGEXPS_WIN32.claude.flags).toBe('i');
    expect(AGENT_CLI_REGEXPS_WIN32.codex.flags).toBe('i');
    expect(AGENT_CLI_REGEXPS_WIN32.claude.source).toBe(AGENT_CLI_PATTERNS_WIN32.claude);
    expect(AGENT_CLI_REGEXPS_WIN32.codex.source).toBe(AGENT_CLI_PATTERNS_WIN32.codex);
  });

  it('the recorded rows: the win32 patterns match both, the literal patterns neither', () => {
    expect(RECORDED.rows).toHaveLength(2);
    for (const r of RECORDED.rows) expect(Object.keys(r).sort()).toEqual(['command', 'exe', 'pid']);
    expect(claudeRow!.exe).toBe('<tmp>\\leak plants\\claude.exe');
    expect(codexRow!.exe).toBe('<tmp>\\leak plants\\codex.exe');
    // The path holds a space, so Node quoted it: the shape the literal patterns can never match.
    expect(claudeRow!.command.startsWith('"<tmp>\\leak plants\\claude.exe" -p --tools "" ')).toBe(
      true,
    );
    expect(codexRow!.command.startsWith('"<tmp>\\leak plants\\codex.exe" exec --json ')).toBe(true);
    expect(agentCliPidsIn(recordedRows, 1)).toEqual({
      claude: [claudeRow!.pid],
      codex: [codexRow!.pid],
    });
    expect(markedIn(recordedRows, AGENT_CLI_PATTERNS.claude, 1)).toEqual([]);
    expect(markedIn(recordedRows, AGENT_CLI_PATTERNS.codex, 1)).toEqual([]);
    expect(windowsUserPaths(JSON.stringify(RECORDED))).toEqual([]);
    expect(JSON.stringify(RECORDED)).not.toMatch(/[A-Za-z]:\\\\/);
  });

  it('the win32 patterns match no row of the negative set', () => {
    expect(agentCliPidsIn(NEGATIVE, 1)).toEqual({ claude: [], codex: [] });
  });

  it('matches in any letter case, without quotes, and a Codex started as node codex.js', () => {
    const rows = [
      row(1, '"C:\\Tools\\CLAUDE.EXE" -P --TOOLS "" --model haiku'),
      row(2, 'C:\\Tools\\Claude.Exe -p --tools "" --model haiku'),
      row(3, '"C:\\npm\\CODEX.EXE" EXEC --JSON --ephemeral -'),
      row(4, 'node C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js exec --json -'),
    ];
    expect(agentCliPidsIn(rows, 0)).toEqual({ claude: [1, 2], codex: [3, 4] });
    // The literal patterns are case sensitive and miss every one of them.
    expect(markedIn(rows, AGENT_CLI_PATTERNS.claude, 0)).toEqual([]);
    expect(markedIn(rows, AGENT_CLI_PATTERNS.codex, 0)).toEqual([]);
    // The running process itself is never counted.
    expect(agentCliPidsIn(rows, 2).claude).toEqual([1]);
  });

  it('markedIn: a string stays case sensitive; a stateful RegExp is refused', () => {
    const rows = [row(1, 'CLAUDE -p --tools'), row(2, 'claude -p --tools')];
    expect(markedIn(rows, 'claude -p --tools', 0)).toEqual([2]);
    expect(markedIn(rows, /claude -p --tools/i, 0)).toEqual([1, 2]);
    expect(() => markedIn(rows, /claude/g, 0)).toThrow('a stateful pattern');
  });

  it('the plants get the argv of buildClaudeArgs and buildCodexArgs, every path in their folder', async () => {
    const dir = 'C:\\T\\magipilot-smoke-agent-x\\leak plants';
    const expected = {
      claude: buildClaudeArgs({
        model: 'haiku',
        systemPrompt: { file: join(dir, 'system.md') },
        partialMessages: false,
        jsonSchema: JSON.stringify({ type: 'object', properties: { answer: { type: 'string' } } }),
      }),
      codex: buildCodexArgs({
        model: 'gpt-6-luna',
        effort: 'medium',
        cwd: dir,
        lastMessagePath: join(dir, 'last-message.txt'),
        outputSchemaPath: join(dir, 'output-schema.json'),
        catalogPath: join(dir, 'catalog.json'),
        profile: 'lean',
        ignoreUserConfig: true,
      }),
    };
    // The bundle that smoke-agent.mjs loads is the TypeScript module itself.
    const loaded = await loadCliArgs(fileURLToPath(new URL('../..', import.meta.url)));
    const argv = plantArgv(loaded, dir);
    expect(argv).toEqual(expected);
    expect(argv.claude.slice(0, 3)).toEqual(['-p', '--tools', '']);
    expect(argv.codex.slice(0, 2)).toEqual(['exec', '--json']);
    expect(PLANT_FOLDER).toContain(' ');
  }, 20_000);

  it("the plants' spawn options are the runner's win32 ones, in the fake's bounded sleeper mode", () => {
    const options = plantSpawnOptions('D', { PATH: 'p' });
    expect(options).toEqual({
      cwd: 'D',
      env: { PATH: 'p', FAKE_CLI_SLEEP: '1', FAKE_CLI_SLEEP_MS: String(PLANT_SLEEP_MS) },
      detached: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    expect(options).not.toHaveProperty('shell');
    expect(PLANT_SLEEP_MS).toBeLessThanOrEqual(60_000);
  });

  it('sanitises the planted rows: every spelling of the root, or nothing is written', () => {
    const root = 'C:\\Users\\USER\\AppData\\Local\\Temp\\magipilot-smoke-agent-ab12';
    const rows = [
      row(
        7,
        `"${root}\\leak plants\\codex.exe" exec --json -c "model_catalog_json=\\"${root.replaceAll('\\', '\\\\')}\\\\leak plants\\\\catalog.json\\""`,
        `${root.toUpperCase()}\\leak plants\\codex.exe`,
      ),
      row(8, 'other', null),
    ];
    expect(sanitizePlantRows(rows, [7], [root])).toEqual([
      {
        pid: 7,
        exe: '<tmp>\\leak plants\\codex.exe',
        command:
          '"<tmp>\\leak plants\\codex.exe" exec --json -c "model_catalog_json=\\"<tmp>\\\\leak plants\\\\catalog.json\\""',
      },
    ]);
    expect(() => sanitizePlantRows(rows, [7, 9], [root])).toThrow('no snapshot row');
    expect(() => sanitizePlantRows([row(7, 'x', 'D:\\other\\codex.exe')], [7], [root])).toThrow(
      'outside the temporary root',
    );
  });

  it('Z18 sampling counts model requests only: no probe or discovery line', () => {
    /** The command line Node writes on win32: an empty or spaced argument in quotes. */
    const line = (exe: string, args: string[]): string =>
      [exe, ...args].map((a) => (a === '' || /[\s"]/.test(a) ? `"${a}"` : a)).join(' ');
    const claude = 'C:\\Users\\USER\\My Tools\\claude.exe';
    const codex = 'C:\\npm\\node_modules\\@openai\\codex\\vendor\\codex.exe';
    const requests = [
      // The recorded plants: a Claude tool-mode turn and a Codex call.
      ...recordedRows,
      // A Claude turn with the system prompt as text.
      row(
        11,
        line(
          claude,
          buildClaudeArgs({ model: 'haiku', systemPrompt: 'You are a helper.', effort: 'low' }),
        ),
      ),
    ];
    const probes = [
      // The model discovery probe (no model) matches the leftover pattern, never the sampler's.
      row(21, line(claude, buildClaudeModelProbeArgs())),
      // The window probe of one model matches neither.
      row(22, line(claude, buildClaudeModelProbeArgs('haiku'))),
      row(23, line(codex, buildCodexModelProbeArgs())),
      row(
        24,
        line(codex, buildCodexPromptInputArgs('gpt-6-luna', 'medium', 'C:\\T\\catalog.json')),
      ),
    ];
    expect(agentCliPidsIn([...requests, ...probes], 1)).toEqual({
      claude: [claudeRow!.pid, 11, 21],
      codex: [codexRow!.pid],
    });
    expect(agentCliRequestPidsIn([...requests, ...probes], 1)).toEqual({
      claude: [claudeRow!.pid, 11],
      codex: [codexRow!.pid],
    });
    expect(agentCliRequestPidsIn(NEGATIVE, 1)).toEqual({ claude: [], codex: [] });
    // An executable path alone is no request.
    expect(agentCliRequestPidsIn([row(31, null, 'C:\\Tools\\claude.exe')], 1).claude).toEqual([]);
    expect(AGENT_CLI_REQUEST_REGEXPS_WIN32.claude.flags).toBe('i');
    expect(AGENT_CLI_REQUEST_REGEXPS_WIN32.codex).toBe(AGENT_CLI_REGEXPS_WIN32.codex);
  });

  it('collects the tools every recorded request called, for the memory check', () => {
    const inside = {
      agent: {
        claude: { requests: [{ calledTools: ['read_file'] }, {}] },
        codex: [
          { skipped: 'call budget spent' },
          { requests: [{ calledTools: ['memory', 'read_file'] }] },
        ],
      },
      inlineChat: { modelId: 'claude-cli.haiku', calledTools: ['replace_string_in_file'] },
      inlineChatCodex: { reached: false },
    };
    expect(calledToolsIn(inside)).toEqual(['read_file', 'memory', 'replace_string_in_file']);
    expect(calledToolsIn(undefined)).toEqual([]);
  });

  it('smoke-agent.mjs samples with the request patterns, and counts leftovers with the wider ones', () => {
    const script = readFileSync(new URL('../../scripts/smoke-agent.mjs', import.meta.url), 'utf8');
    expect(script).toContain('const now = await agentCliRequestPidsAsync();');
    expect(script).not.toContain('await agentCliPidsAsync()');
  });

  it('Z18 sampling: a CLI the run called but no sample matched fails; counts only', () => {
    const inside = {
      agent: { claude: { requests: [{}] }, codex: [{ skipped: 'x' }, { requests: [{}, {}] }] },
      inlineChat: { modelId: 'claude-cli.haiku' },
    };
    expect(cliCalledIn(inside)).toEqual({ claude: true, codex: true });
    expect(cliCalledIn({ agent: { codex: [{ skipped: 'call budget spent' }] } })).toEqual({
      claude: false,
      codex: false,
    });
    expect(cliCalledIn({ inlineChatCodex: { modelId: 'codex-cli.gpt-6-luna' } })).toEqual({
      claude: false,
      codex: true,
    });
    expect(cliCalledIn(undefined)).toEqual({ claude: false, codex: false });
    const called = { claude: true, codex: true };
    expect(cliSamplingProblems({ samples: 40, errors: 0, claude: 2, codex: 9 }, called)).toEqual(
      [],
    );
    expect(cliSamplingProblems({ samples: 40, errors: 1, claude: 0, codex: 9 }, called)).toEqual([
      'the run called the claude CLI, but no 5 s sample matched it (40 samples, 1 failed)',
    ]);
    expect(
      cliSamplingProblems({ samples: 0, errors: 3, claude: 0, codex: 0 }, called),
    ).toHaveLength(2);
    expect(
      cliSamplingProblems(
        { samples: 3, errors: 0, claude: 0, codex: 0 },
        { claude: false, codex: false },
      ),
    ).toEqual([]);
  });
});
