// Types for smokeProfile.mjs, which plain Node runs from scripts/smoke-agent.mjs.
import type { Stats } from 'node:fs';
import type path from 'node:path';

export const MEMORY_SETTINGS: Readonly<Record<string, boolean>>;
export const MEMORY_TOOL_IDS: readonly string[];
export const MEMORY_TOOL_NAMES: readonly string[];
export const SESSION_STORE_SETTINGS: Readonly<Record<string, boolean>>;
export const SESSION_STORE_TOOL_IDS: readonly string[];
export const SESSION_STORE_TOOL_NAMES: readonly string[];
export const PROFILE_EXCLUDED_TOOL_REFS: readonly string[];
export const PROFILE_EXCLUDED_TOOL_IDS: readonly string[];
export const PROFILE_FORBIDDEN_TOOL_NAMES: readonly string[];
export const APPROVAL_SETTINGS: Readonly<Record<string, unknown>>;
export function smokeSettings(options: { large: boolean }): Record<string, unknown>;
export function sessionStoreSettingProblem(
  effective: Record<string, unknown> | undefined,
): string | undefined;
export function approvalSettingsProblem(
  effective: Record<string, unknown> | undefined,
): string | undefined;
export function profileDirProblem(
  dir: string | undefined,
  places: { repo: string[]; tempRoot: string },
): string | undefined;
export function toolNamesProblem(first: string[] | undefined, now: string[]): string | undefined;
export interface ProfileBaseline {
  profileDir: string;
  createdByFirstLaunch: true;
  owner: string;
  toolNames: string[];
}
export function profileBaseline(
  profileDir: string,
  owner: string,
  toolNames: string[],
): ProfileBaseline;
export function profileBaselineProblem(
  baseline: unknown,
  profileDir: string,
  now?: string[],
): string | undefined;
export function probeToolNames(text: string): { requests: number; toolNames: string[] };
export function priorRunToolProblem(tools: {
  offered: string[];
  called: string[];
}): string | undefined;
export function toolGateProblem(
  gate: { expect?: string[]; forbid: readonly string[] },
  offered: string[],
): string | undefined;
export const OWNER_FOLDER: string;
export const OWNER_FILE: string;
export interface ProfileHomes {
  appData?: string;
  userProfile?: string;
  home?: string;
  tmp?: string;
  testBuild?: string[];
}
type PathApi = typeof path.win32 | typeof path.posix;
export function vscodeDataLocations(
  homes: ProfileHomes,
  p: PathApi,
): { base: string; prefix: string; label: string }[];
export function vscodeDataProblem(dir: string, homes: ProfileHomes, p: PathApi): string | undefined;
export function win32NameProblem(dir: string, p: PathApi): string | undefined;
export interface ProfileFs {
  lstatSync(file: string): Stats;
  realpathSync(file: string): string;
  mkdirSync(file: string, options?: { recursive?: boolean }): unknown;
  writeFileSync(file: string, text: string, options?: { flag?: string }): void;
  readFileSync(file: string, encoding: 'utf8'): string;
}
export function prepareProfileFolder(options: {
  dir: string;
  echoOnly: boolean;
  record: unknown;
  settingsText: string;
  homes: ProfileHomes;
  fs: ProfileFs;
  path: PathApi;
  newOwner: () => string;
}): { problem: string } | { fresh: boolean; owner: string };
