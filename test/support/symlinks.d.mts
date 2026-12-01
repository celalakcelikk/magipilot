// Types for symlinks.mjs, which .vscode-test.mjs (plain Node) and the integration tests use.
export const SYMLINKS_REQUIRED: string;

export function canSymlink(link?: (target: string, path: string) => void): boolean;

export function symlinksAllowed(options?: {
  platform?: string;
  env?: NodeJS.ProcessEnv;
  probe?: () => boolean;
}): boolean;
