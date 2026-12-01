// Types for vscodeCli.mjs, which plain Node runs from scripts/smoke-vsix.mjs.
export const NO_CLI_SCRIPT: string;

export function windowsCliCommand(
  codeExe: string,
  fs?: { exists?: (path: string) => boolean; folders?: (path: string) => string[] },
): { command: string; args: string[]; env: Record<string, string> };
