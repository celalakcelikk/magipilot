// Types for procs.mjs, which plain Node runs from the smoke scripts.
export interface ProcRow {
  pid: number;
  ppid: number;
  /** The process group (POSIX); null on Windows. */
  pgid: number | null;
  /** Start time in Unix milliseconds (1 s precision on POSIX); null when unknown. */
  start: number | null;
  /** The executable path (Windows); null on POSIX or when it cannot be read. */
  exe: string | null;
  /** The command line; null on Windows when it cannot be read. */
  command: string | null;
}

/** What a tool run gives back: the fields of `spawnSync`'s result that procs.mjs reads. */
export interface ToolResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  error?: Error & { code?: string };
}

/**
 * The test seam: `run` stands in for `spawnSync` for the POSIX tools and taskkill, `platform` for
 * `process.platform`, `env` for `process.env`. The scripts pass nothing.
 */
export interface ProcsIo {
  run?: (
    command: string,
    args: string[],
    options: import('node:child_process').SpawnSyncOptionsWithStringEncoding,
  ) => ToolResult;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export const WINDOWS_SNAPSHOT_SCRIPT: string;

export function systemPath(rest: string[], env?: NodeJS.ProcessEnv): string;

export function windowsSnapshotCommand(env?: NodeJS.ProcessEnv): [string, string[]];

export function parseWindowsSnapshot(text: string): ProcRow[];

export function parsePsOutput(text: string): ProcRow[];

export function snapshot(io?: ProcsIo): ProcRow[];

export function matching(pattern: string, io?: ProcsIo): number[];

export function snapshotAsync(io?: ProcsIo): Promise<ProcRow[]>;

export function markedIn(rows: ProcRow[], pattern: string | RegExp, self?: number): number[];

export function descendantsOf(
  pid: number,
  rows: ProcRow[],
  root?: { start?: number | null },
): number[];

export function alive(pid: number): boolean;

export function groupAlive(pgid: number): boolean;

export function groupOf(pid: number, io?: ProcsIo): number | undefined;

export function commandOf(pid: number, io?: ProcsIo): string;

export function taskkillCommand(pid: number, env?: NodeJS.ProcessEnv): [string, string[]];

export function killTree(pid: number, io?: ProcsIo): void;
