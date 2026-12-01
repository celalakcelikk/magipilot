// Types for compatVerdict.mjs, which plain Node runs from scripts/compat-*.mjs.
import type { RequestShape, ShapeRecord } from '../../src/features/chat/requestShape';

export type { RequestShape, ShapeRecord };

export const MARKERS: {
  questions: readonly string[];
  active: string;
  explicit: string;
  env: string;
  secret: string;
  read: string;
};
export const ALL_MARKERS: readonly string[];
/** The file S5 reads through Copilot Chat's read-file tool (D7a), relative to the workspace. */
export const READ_FILE: { readonly path: string; readonly text: string };
/** `FAKE_CLI_TOOL_INPUT` for S5: the `copilot_readFile` input for READ_FILE, as JSON (D7a). */
export function readToolInput(workspace: string): string;
/** How many more times S1 is asked after readiness while its request lacks the file (D2a). */
export const S1_RETRIES: number;
/** Whether the last S1 request held the active file in Copilot's raw request (D2a). */
export function s1Exercised(records: readonly ShapeRecord[]): boolean;
export const FAIL_FIELDS: readonly (keyof RequestShape)[];
export const WARN_FIELDS: readonly (keyof RequestShape)[];
export const SIGNATURES: {
  noSession: readonly string[];
  token: readonly string[];
  rateLimited: readonly string[];
  anonymous: readonly string[];
};

/** One fake-CLI log entry (marker yes/no values, never text). */
export interface CliEntry {
  /** The test request id of the chat request that started the process (COMPAT-F2). */
  request?: number;
  stdinMarkers?: Record<string, boolean>;
  systemFileMarkers?: Record<string, boolean>;
  /** Which markers the command-line arguments hold. */
  argMarkers?: Record<string, boolean>;
  toolPick?: 'match' | 'fallback' | 'none';
  answerKind?: 'toolCall' | 'text';
  /** Whether stdin held a Magipilot tool-call block and a tool-result block. */
  toolBlocks?: { call: boolean; result: boolean };
  /** Which markers lie inside a tool-result block of stdin (R3V-G4-SCOPE; G4's read marker). */
  resultMarkers?: Record<string, boolean>;
}

export interface ScenarioShape {
  fail: Partial<RequestShape>;
  warn: Partial<RequestShape>;
}
export type ScenarioShapes = Record<string, ScenarioShape>;

export interface VerdictInput {
  ci?: boolean;
  /** An S1 request arrived within the readiness limit. */
  ready: boolean;
  launch?: { expectedCommit?: string; observedCommit?: string };
  /** Which no-session strings were seen, and whether the token and anonymous lines were. */
  signatures?: { noSession: readonly string[]; token: boolean; anonymous?: boolean };
  /** The effective `chat.allowAnonymousAccess` inside the run, when it was read. */
  anonymousSetting?: unknown;
  records?: readonly ShapeRecord[];
  /** The answered fake-CLI calls (G0, G1, G2, G4). */
  cli?: readonly CliEntry[];
  /** Every fake-CLI log entry, answered or not (the G3 leak test); defaults to `cli`. */
  cliAll?: readonly CliEntry[];
  /** The accepted shapes per scenario; undefined when none were accepted yet. */
  accepted?: ScenarioShapes;
}

export interface Verdict {
  verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE';
  exitCode: number;
  reasons: string[];
  warnings: string[];
  gates: {
    G0?: Record<string, boolean>;
    G1?: boolean;
    G2?: boolean;
    G3?: Record<string, boolean>;
    G4?: boolean;
  } & Record<string, unknown>;
  raw: Record<string, boolean>;
  shapes?: ScenarioShapes;
}

export function scenarioShapes(records: readonly ShapeRecord[]): ScenarioShapes;
export function compatVerdict(input: VerdictInput): Verdict;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function acceptProblems(latest: any, previous: any): string[];

export interface LastChecked {
  vscode: string;
  commit: string;
  copilotChat: string;
  srcHash: string;
  date: string;
}

export interface LastCheckedInput {
  verdict: Verdict['verdict'];
  requested: string | undefined;
  /** The launch channel; only `stable` writes. */
  channel: string | undefined;
  /** `product.json` quality seen inside the run, when known; anything but `stable` refuses. */
  quality?: string | null;
  /** The final working-tree fingerprint (`srcHash`). */
  current: Omit<LastChecked, 'date'>;
  /** The fingerprint of the copied files the bundle that ran was built from (COMPAT-F1). */
  builtSrcHash: string | undefined;
  headSrcHash: string;
  stored: LastChecked | undefined;
  date: string;
}

export function lastCheckedUpdate(input: LastCheckedInput): {
  write: boolean;
  reason: string;
  value?: LastChecked;
};

export interface PendingInput {
  requested?: string;
  current: { vscode: string; copilotChat: string; srcHash: string };
  stored: LastChecked | undefined;
}

export function pendingCheck(input: PendingInput): {
  status: 'not-applicable' | 'clear' | 'patch' | 'pending';
  exitCode: number;
  changed: string[];
  line: string;
};
