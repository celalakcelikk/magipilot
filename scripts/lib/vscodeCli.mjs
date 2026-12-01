// VS Code's command line on Windows without a shell (npm run smoke:vsix). There `bin\code.cmd` is
// a batch file, and Node starts one only through a shell. The batch file itself runs `Code.exe`
// with ELECTRON_RUN_AS_NODE=1 on VS Code's CLI script, so the smoke does the same directly. The
// script is looked for next to Code.exe and one folder below it (a versioned install folder); a
// missing or ambiguous script is a fixed error, never a guess. Not run on the Windows VM yet.
import { existsSync, readdirSync } from 'node:fs';
import { win32 } from 'node:path';

/** The fixed error when VS Code's CLI script cannot be found next to Code.exe. */
export const NO_CLI_SCRIPT =
  "smoke:vsix: VS Code's CLI script (resources\\app\\out\\cli.js) was not found next to Code.exe";

const SCRIPT = ['resources', 'app', 'out', 'cli.js'];

/**
 * The command and leading arguments that run VS Code's CLI on Windows, and the variable it needs.
 * @param {string} codeExe the downloaded Code.exe
 * @param {{ exists?: (path: string) => boolean, folders?: (path: string) => string[] }} [fs]
 * @returns {{ command: string, args: string[], env: Record<string, string> }}
 */
export function windowsCliCommand(codeExe, fs = {}) {
  const exists = fs.exists ?? existsSync;
  const folders =
    fs.folders ??
    ((path) =>
      readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name));
  const base = win32.dirname(codeExe);
  const candidates = [
    win32.join(base, ...SCRIPT),
    ...folders(base).map((folder) => win32.join(base, folder, ...SCRIPT)),
  ].filter((path) => exists(path));
  if (candidates.length !== 1) throw new Error(NO_CLI_SCRIPT);
  return { command: codeExe, args: [candidates[0]], env: { ELECTRON_RUN_AS_NODE: '1' } };
}
