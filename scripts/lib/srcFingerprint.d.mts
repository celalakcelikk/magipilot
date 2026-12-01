// Types for srcFingerprint.mjs, which plain Node runs from scripts/compat-*.mjs.
export interface FingerprintEntry {
  path: string;
  bytes: Uint8Array;
}
export const PACKAGE_FIELDS: readonly string[];
export function fingerprint(entries: readonly FingerprintEntry[]): string;
export function listInputs(root: string): FingerprintEntry[];
export function headInputs(root: string): FingerprintEntry[];
export function srcHash(root: string): string;
export function headSrcHash(root: string): string;
export function buildFromSnapshot(root: string, dest: string, build: (dir: string) => void): string;
