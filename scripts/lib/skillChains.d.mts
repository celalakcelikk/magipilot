// Types for skillChains.mjs, which test/smoke-skills/index.ts bundles and the unit tests import.
export interface ChainRecord {
  calledTools?: string[];
  promptMarkers?: Record<string, boolean>;
  markers?: Record<string, boolean>;
  outcome?: string;
}
export function skillChain(records: readonly ChainRecord[]): { pass: boolean; reason?: string };
export function agentChain(records: readonly ChainRecord[]): { pass: boolean; reason?: string };
export function caseStep(state: {
  chainPass: boolean;
  calls: number;
  maxCalls: number;
  inFlight: number;
  elapsedMs: number;
  timeoutMs: number;
}): 'done' | 'wait' | 'ceiling' | 'timeout';
