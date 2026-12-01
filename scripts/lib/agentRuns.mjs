// The pass rule of one agent-mode run of smoke:agent (phase-6-codex-tools.md G3), apart from the
// script so that the unit tests can run it on recorded results. Also its leftover count
// (docs/plans/phase-5c-windows-tools.md §4.4), through procs.mjs with the same command-line
// patterns as the pgrep count it replaces: on POSIX matching() still runs `pgrep -f` (which leaves
// out its own ancestors, the smoke script among them), so the value is the same; on Windows one
// Win32_Process snapshot read with matching()'s rule (markedIn) serves both patterns.
//
// On win32 the patterns are their own (5c round 6, A17): the literal ones never match a real
// Windows command line, where Node writes the CLI's absolute .exe path, in quotes when it holds a
// space (`"C:\...\codex.exe" exec --json ...`). They are matched case-insensitively. POSIX keeps the
// literal patterns. Also here: the verdict of Z18's 5 s sampling on win32 (cliSamplingProblems).
import { markedIn, matching, snapshot, snapshotAsync } from './procs.mjs';

/** The command lines that smoke:agent counts on POSIX, before and after VS Code (as `pgrep -f` did). */
export const AGENT_CLI_PATTERNS = Object.freeze({
  claude: 'claude -p --tools',
  codex: 'codex exec --json',
});

/**
 * The win32 patterns, matched case-insensitively (AGENT_CLI_REGEXPS_WIN32). `.exe` and a closing
 * quote are optional; `.js` covers only a Codex that something other than Magipilot starts as
 * `node ...\codex.js exec --json`.
 */
export const AGENT_CLI_PATTERNS_WIN32 = Object.freeze({
  claude: 'claude(\\.exe)?"? -p --tools',
  codex: 'codex(\\.exe)?(\\.js)?"? exec --json',
});

/** AGENT_CLI_PATTERNS_WIN32 compiled with the `i` flag (no `g`: test() keeps no state). */
export const AGENT_CLI_REGEXPS_WIN32 = Object.freeze({
  claude: new RegExp(AGENT_CLI_PATTERNS_WIN32.claude, 'i'),
  codex: new RegExp(AGENT_CLI_PATTERNS_WIN32.codex, 'i'),
});

/**
 * Z18's sampler only (win32): the command lines of a model request, so that no probe satisfies
 * it. A Claude request (buildClaudeArgs) always has `--model` and a system prompt right after
 * `-p --tools ""`; the model discovery probe (buildClaudeModelProbeArgs() without a model) also
 * starts with `-p --tools ""`, so the leftover pattern matches it, but it has neither. No Codex
 * probe (`debug models`, `debug prompt-input`) runs `exec --json`, so Codex keeps its pattern.
 * The leftover count keeps the wider patterns.
 */
export const AGENT_CLI_REQUEST_REGEXPS_WIN32 = Object.freeze({
  claude: new RegExp(`${AGENT_CLI_PATTERNS_WIN32.claude} "" --model \\S+ --system-prompt`, 'i'),
  codex: AGENT_CLI_REGEXPS_WIN32.codex,
});

/**
 * The win32 rule on rows already taken: the pids other than `self` whose command line (or
 * executable path) matches each win32 pattern, case-insensitively.
 * @param {import('./procs.mjs').ProcRow[]} rows
 * @param {number} [self]
 * @returns {{ claude: number[], codex: number[] }}
 */
export function agentCliPidsIn(rows, self = process.pid) {
  return {
    claude: markedIn(rows, AGENT_CLI_REGEXPS_WIN32.claude, self),
    codex: markedIn(rows, AGENT_CLI_REGEXPS_WIN32.codex, self),
  };
}

/**
 * Z18's sampler on rows already taken: the pids other than `self` of a model request per CLI
 * (AGENT_CLI_REQUEST_REGEXPS_WIN32). A request pattern needs the arguments, so it is matched
 * against the command line only, never against the executable path alone.
 * @param {import('./procs.mjs').ProcRow[]} rows
 * @param {number} [self]
 * @returns {{ claude: number[], codex: number[] }}
 */
export function agentCliRequestPidsIn(rows, self = process.pid) {
  const lines = rows.map((row) => ({ ...row, exe: null }));
  return {
    claude: markedIn(lines, AGENT_CLI_REQUEST_REGEXPS_WIN32.claude, self),
    codex: markedIn(lines, AGENT_CLI_REQUEST_REGEXPS_WIN32.codex, self),
  };
}

/**
 * agentCliRequestPidsIn() on a fresh win32 snapshot, without blocking the event loop: the sample
 * of Z18's sampler while VS Code runs.
 * @param {import('./procs.mjs').ProcsIo} [io]
 * @param {number} [self]
 * @returns {Promise<{ claude: number[], codex: number[] }>}
 */
export async function agentCliRequestPidsAsync(io = {}, self = process.pid) {
  return agentCliRequestPidsIn(await snapshotAsync(io), self);
}

/**
 * The pids of the CLI processes that exist now, per CLI: `pgrep -f` with the literal patterns
 * through matching() on POSIX, one Win32_Process snapshot with the win32 patterns on Windows. A
 * failed query throws: it never counts as no process.
 * @param {import('./procs.mjs').ProcsIo} [io]
 * @param {number} [self]
 * @returns {{ claude: number[], codex: number[] }}
 */
export function agentCliPids(io = {}, self = process.pid) {
  if ((io.platform ?? process.platform) !== 'win32') {
    return {
      claude: matching(AGENT_CLI_PATTERNS.claude, io),
      codex: matching(AGENT_CLI_PATTERNS.codex, io),
    };
  }
  return agentCliPidsIn(snapshot(io), self);
}

/**
 * agentCliPids() on win32 without blocking the event loop, for the sampling while VS Code runs.
 * @param {import('./procs.mjs').ProcsIo} [io]
 * @param {number} [self]
 * @returns {Promise<{ claude: number[], codex: number[] }>}
 */
export async function agentCliPidsAsync(io = {}, self = process.pid) {
  if ((io.platform ?? process.platform) !== 'win32') return agentCliPids(io, self);
  return agentCliPidsIn(await snapshotAsync(io), self);
}

/**
 * Which CLI the run recorded a call to, from the results file of test/smoke-agent/index.ts: a
 * request record of an agent-mode run, or the inline chat record, of that CLI's model.
 * @param {any} inside
 * @returns {{ claude: boolean, codex: boolean }}
 */
export function cliCalledIn(inside) {
  const requested = (run) => Array.isArray(run?.requests) && run.requests.length > 0;
  const inline = (record) => typeof record?.modelId === 'string';
  const codexRuns = Array.isArray(inside?.agent?.codex) ? inside.agent.codex : [];
  return {
    claude: requested(inside?.agent?.claude) || inline(inside?.inlineChat),
    codex: codexRuns.some(requested) || inline(inside?.inlineChatCodex),
  };
}

/**
 * The tools that the run's recorded requests called (agent-mode runs and inline chat), each once,
 * in the order first seen: what the memory check of a --profile-dir run reads.
 * @param {any} inside
 * @returns {string[]}
 */
export function calledToolsIn(inside) {
  const records = [];
  const runs = [
    inside?.agent?.claude,
    ...(Array.isArray(inside?.agent?.codex) ? inside.agent.codex : []),
  ];
  for (const run of runs) if (Array.isArray(run?.requests)) records.push(...run.requests);
  records.push(inside?.inlineChat, inside?.inlineChatCodex);
  const names = new Set();
  for (const record of records) {
    if (Array.isArray(record?.calledTools)) for (const name of record.calledTools) names.add(name);
  }
  return [...names];
}

/**
 * Z18's sampling verdict (win32): a CLI the run recorded a call to, but that no sample ever
 * matched, is a failure. `tally` counts the samples taken after the readiness entry, the failed
 * ones, and the samples in which each CLI had a pid that was not there before VS Code started.
 * @param {{ samples: number, errors: number, claude: number, codex: number }} tally
 * @param {{ claude: boolean, codex: boolean }} called
 * @returns {string[]}
 */
export function cliSamplingProblems(tally, called) {
  const problems = [];
  for (const cli of /** @type {const} */ (['claude', 'codex'])) {
    if (called[cli] && tally[cli] === 0) {
      problems.push(
        `the run called the ${cli} CLI, but no 5 s sample matched it (${tally.samples} samples, ${tally.errors} failed)`,
      );
    }
  }
  return problems;
}

/**
 * The leftover verdict: as before, a CLI whose count grew failed; the failure names the pids that
 * were not there before. Undefined when no count grew.
 * @param {{ claude: number[], codex: number[] }} before
 * @param {{ claude: number[], codex: number[] }} after
 * @returns {{ message: string, pids: number[] } | undefined}
 */
export function leftoverProblem(before, after) {
  const parts = [];
  const pids = [];
  for (const cli of /** @type {const} */ (['claude', 'codex'])) {
    if (after[cli].length <= before[cli].length) continue;
    const added = after[cli].filter((pid) => !before[cli].includes(pid));
    pids.push(...added);
    parts.push(`${cli} pid ${added.length > 0 ? added.join(', ') : 'unknown'}`);
  }
  if (parts.length === 0) return undefined;
  return { message: `CLI processes left behind: ${parts.join('; ')}`, pids };
}

/**
 * What is wrong with a run, or undefined: Copilot's read tool must have run, and the final answer
 * must hold both markers. With `minPromptChars`, every request of the run must reach that size, so
 * a run at a smaller prompt never counts towards the large-prompt gate (inspection P6CT-I002).
 */
export function agentProblem(agent, minPromptChars = 0) {
  if (!agent) return 'agent mode not run';
  if (!agent.requests?.some((r) => r.calledTools?.includes('read_file'))) {
    return 'no read tool call reported';
  }
  if (agent.final?.outcome !== 'complete') return 'no final answer';
  if (agent.final?.markers?.['ORCHID-42'] !== true || agent.final?.markers?.add !== true) {
    return 'the final answer lacks the marker or the function name';
  }
  if (!agent.requests.every((r) => r.promptChars >= minPromptChars)) {
    return 'the prompt did not reach the large size';
  }
  return undefined;
}

/**
 * Gate G2 (phase-6-step-cost.md D5): whether Copilot's real text is stable between steps. The first
 * API call of the run's second request must read more from the cache than it writes or sends
 * uncached. A call's totals do not count: its later API calls read what its first one wrote.
 */
export function cacheProblem(agent) {
  const second = agent?.requests?.[1];
  if (!second) return 'no second request';
  const { firstCallInputTokens: input, firstCallCachedTokens: cached } = second;
  if (typeof input !== 'number' || typeof cached !== 'number') {
    return 'no numbers for the first API call';
  }
  if (cached <= input - cached) return 'the second step did not reuse the first one from the cache';
  return undefined;
}
