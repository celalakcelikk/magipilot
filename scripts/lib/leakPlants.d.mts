// Types for leakPlants.mjs, which plain Node runs from scripts/smoke-agent.mjs.
export const PLANT_FOLDER: string;
export const PLANT_SLEEP_MS: number;
export const TMP_PLACEHOLDER: string;
export interface CliArgsModule {
  buildClaudeArgs: (options: object) => string[];
  buildCodexArgs: (options: object) => string[];
}
export function loadCliArgs(root: string): Promise<CliArgsModule>;
export function plantArgv(
  cliArgs: CliArgsModule,
  dir: string,
): { claude: string[]; codex: string[] };
export function plantSpawnOptions(
  dir: string,
  env?: NodeJS.ProcessEnv,
): {
  cwd: string;
  env: NodeJS.ProcessEnv;
  detached: false;
  windowsHide: true;
  stdio: ['pipe', 'pipe', 'pipe'];
};
export interface PlantRow {
  pid: number;
  exe: string | null;
  command: string | null;
}
export function sanitizePlantRows(
  rows: import('./procs.mjs').ProcRow[],
  pids: number[],
  roots: string[],
): PlantRow[];
