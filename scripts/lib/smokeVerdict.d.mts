// Types for smokeVerdict.mjs, which plain Node runs from scripts/smoke-processes.mjs.
export function lmFailures(
  inside: Record<string, unknown> | undefined,
  recordedGroups: number,
): string[];
export function noCliFailures(
  inside: Record<string, unknown> | undefined,
  stub: { log: readonly import('./noCli.mjs').StubEntry[] } | undefined,
  leftovers: { pids: number[]; groups: number[]; unbounded?: number[] },
): string[];
export function inlineFailures(
  inside: Record<string, unknown>,
  mode: { realCli: boolean; real: boolean; codex: boolean; ownership: 'leader' | 'marker' },
  selfExited?: readonly number[],
): string[];
export function treeKillFailures(
  counts: { mode: string; sync: number; async: number },
  forced: boolean,
): string[];
export const RUN_FOLDER_PREFIXES: readonly string[];
export function tempResidue(
  before: readonly string[],
  after: readonly string[],
  crashed: boolean,
): { left: string[]; accepted: string[]; failures: string[] };
export function negativeControlResidue(
  mode: 'by-leader' | 'crash-no-watchdog',
  residue: { left: readonly string[]; accepted: readonly string[] },
): string[];
/** Plan (f): a folder the run made, with the canonical paths taken when it was made. */
export interface FolderIdentity {
  dir: string;
  parent: string;
  real?: string;
  parentReal?: string;
}
/** Plan (f): the file calls of a guarded removal, for fakes of the disk. */
export interface RemovalDisk {
  rmSync(path: string, options: object): void;
  readdirSync(path: string): string[];
  existsSync(path: string): boolean;
  realpathSync(path: string): string;
  lstatSync(path: string): { isSymbolicLink(): boolean; isDirectory(): boolean };
}
export function negativeControlTemp(options: {
  platform: string;
  env: NodeJS.ProcessEnv;
  temp: string;
}): FolderIdentity & { env: Record<string, string>; own: boolean };
export function negativeControlFolders(
  run: {
    mode: 'by-leader' | 'crash-no-watchdog';
    crashed: boolean;
    temp: string;
    tempBefore: readonly string[];
    hostTemp: string;
  },
  fs?: Partial<Pick<RemovalDisk, 'readdirSync' | 'realpathSync'>>,
): {
  residue: { left: string[]; accepted: string[]; failures: string[] };
  failures: string[];
  removal: { dir: string; names: string[] };
};
export function folderIdentity(
  dir: string,
  parent: string,
  fs?: Partial<Pick<RemovalDisk, 'realpathSync'>>,
): FolderIdentity;
export function removeOwnFolder(
  folder: unknown,
  prefix: string,
  fs?: Partial<RemovalDisk>,
): { removed: boolean; kept?: string };
export function removeHostTemp(hostTemp: unknown, fs?: Partial<RemovalDisk>): string[];
export function removeResidue(
  folder: unknown,
  names: readonly string[],
  fs?: Partial<RemovalDisk>,
): string[];
