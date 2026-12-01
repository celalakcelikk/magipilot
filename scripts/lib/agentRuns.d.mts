// Types for agentRuns.mjs, which scripts/smoke-agent.mjs uses and the unit tests import.
export interface AgentRequest {
  promptChars?: number;
  calledTools?: string[] | null;
  firstCallInputTokens?: number;
  firstCallCachedTokens?: number;
}
export interface AgentRun {
  requests?: readonly AgentRequest[];
  final?: { outcome?: string; markers?: Record<string, boolean> };
}
export function agentProblem(agent?: AgentRun, minPromptChars?: number): string | undefined;
export function cacheProblem(agent?: AgentRun): string | undefined;
export const AGENT_CLI_PATTERNS: Readonly<{ claude: string; codex: string }>;
export interface AgentCliPids {
  claude: number[];
  codex: number[];
}
export function agentCliPids(io?: import('./procs.mjs').ProcsIo, self?: number): AgentCliPids;
export const AGENT_CLI_PATTERNS_WIN32: Readonly<{ claude: string; codex: string }>;
export const AGENT_CLI_REGEXPS_WIN32: Readonly<{ claude: RegExp; codex: RegExp }>;
export function agentCliPidsIn(rows: import('./procs.mjs').ProcRow[], self?: number): AgentCliPids;
export const AGENT_CLI_REQUEST_REGEXPS_WIN32: Readonly<{ claude: RegExp; codex: RegExp }>;
export function agentCliRequestPidsIn(
  rows: import('./procs.mjs').ProcRow[],
  self?: number,
): AgentCliPids;
export function agentCliRequestPidsAsync(
  io?: import('./procs.mjs').ProcsIo,
  self?: number,
): Promise<AgentCliPids>;
export function agentCliPidsAsync(
  io?: import('./procs.mjs').ProcsIo,
  self?: number,
): Promise<AgentCliPids>;
export function cliCalledIn(inside: unknown): { claude: boolean; codex: boolean };
export function calledToolsIn(inside: unknown): string[];
export interface CliSamplingTally {
  samples: number;
  errors: number;
  claude: number;
  codex: number;
}
export function cliSamplingProblems(
  tally: CliSamplingTally,
  called: { claude: boolean; codex: boolean },
): string[];
export function leftoverProblem(
  before: AgentCliPids,
  after: AgentCliPids,
): { message: string; pids: number[] } | undefined;
