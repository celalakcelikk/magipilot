// Types for leftovers.mjs, which plain Node runs from scripts/smoke-processes.mjs.
export interface Leftovers {
  pids: number[];
  groups: number[];
  /** win32: descendants of a dead leader with no exit time; reported, never killed. */
  unbounded?: number[];
}

export function leaderOwned(
  rows: { pid: number; ppid: number; start: number | null }[],
  leaders: { pid: number; lo: number; hi: number; exitedAt?: number }[],
): { owned: number[]; unbounded: number[] };

export function classifyLeftovers(input: {
  markerPids: number[];
  leaderPids?: number[];
  recordedGroups: number[];
  groupAlive: (pgid: number) => boolean;
  pgidOf?: (pid: number) => number | undefined;
}): Leftovers;

export function isClean(leftovers: Leftovers): boolean;

export function killOwned(
  leftovers: Leftovers,
  kill: (pid: number, signal: string) => void,
  killTree?: (pid: number) => void,
): void;

export function ownSleepers(
  rows: { pid: number; exe?: string | null }[],
  logged: number[],
  exe: string,
): number[];

export function loggedGrandchildren(text: string): number[];

export interface ByLeaderAttribution {
  leaders: {
    n: number;
    pid: number;
    call: string;
    exitedBeforeResults: boolean;
    folder: string | null;
    folderLeft: boolean;
    grandchild: number | null;
    grandchildReported: 'pids' | 'unbounded' | 'no' | null;
    grandchildAlive: boolean | null;
  }[];
  folders: { name: string; leader: number | null; call: string | null }[];
  counts: {
    leaders: number;
    leadersByCall: Record<string, number>;
    foldersLeft: number;
    foldersLeftByCall: Record<string, number>;
    grandchildrenReported: Record<string, number>;
  };
}

export function byLeaderAttribution(run: {
  logged: Record<string, unknown>[];
  leaders: { pid: number; lo: number; hi: number; exitedAt?: number }[];
  leftovers: { pids: number[]; unbounded?: number[] };
  folders: readonly string[];
  alive: (pid: number) => boolean;
}): ByLeaderAttribution;

export function attributionRecord(
  head: Record<string, unknown>,
  build: () => object,
): Record<string, unknown>;

export function stopPlanted(io: {
  owned: () => { pids: number[]; groups: number[] };
  kill: (leftovers: { pids: number[]; groups: number[] }) => void;
  alive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  limitMs?: number;
  pollMs?: number;
  now?: () => number;
}): Promise<{
  stopped: boolean;
  found: { pids: number[]; groups: number[] };
  left: { pids: number[]; groups: number[] };
  error?: string;
}>;

export function liveLeaders(
  rows: {
    pid: number;
    start: number | null;
    command?: string | null;
    exe?: string | null;
  }[],
  leaders: { pid: number; lo: number; hi: number; exitedAt?: number }[],
  match?: (command: string) => boolean,
): number[];

export function requestStillRunning(
  leaders: { pid: number; lo: number; hi: number; exitedAt?: number }[],
  request: { pid: number; lo: number } | undefined,
  isAlive: (pid: number) => boolean,
): boolean;

export function smokeOwnership(run: {
  platform: NodeJS.Platform;
  realCli: boolean;
  unmarked: boolean;
}): 'leader' | 'marker';
