// Types for noCli.mjs (smoke-processes.mjs --no-cli, docs/plans/phase-5-windows.md T14).
export const OLLAMA_STUB_PORT: number;
export const STUB_COMPLETION: string;

export interface StubEntry {
  method: string;
  path: string;
  status: number;
  markerSeen: boolean;
}

export function startOllamaStub(options: {
  model: string;
  marker: string;
  port?: number;
  host?: string;
}): Promise<{ log: StubEntry[]; port: number; address: string; close(): Promise<void> }>;

export function stubSummary(log: readonly StubEntry[]): {
  requests: number;
  tags: number;
  generate: number;
  other: number;
  markerSeen: boolean;
};

export function noCliEnvironment(options: {
  platform: string;
  env: NodeJS.ProcessEnv;
  bin: string;
  home: string;
}): { env: Record<string, string>; folders: string[] };

export function prepareNoCliFolders(options: { platform: string; bin: string; home: string }): void;

export function cliFilesIn(options: {
  platform: string;
  folders: string[];
  home: string;
}): string[];

export function cliFilesOnPath(options: { platform: string; folders: string[] }): string[];

export function cliFreeEnvironment(options: {
  platform: string;
  env: NodeJS.ProcessEnv;
  bin: string;
  home: string;
}): { env: Record<string, string>; folders: string[]; dropped: string[] };

export function prepareCliFreeEnvironment(options: {
  platform: string;
  env: NodeJS.ProcessEnv;
  root: string;
  execPath: string;
}): { env: Record<string, string>; folders: string[]; dropped: string[] };
