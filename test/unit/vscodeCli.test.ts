import { describe, expect, it } from 'vitest';
import { NO_CLI_SCRIPT, windowsCliCommand } from '../../scripts/lib/vscodeCli.mjs';

const exe = 'C:\\vsc\\VSCode-win32-arm64-1.140.0\\Code.exe';
const fake = (files: string[], folders: string[] = []) => ({
  exists: (path: string) => files.includes(path),
  folders: () => folders,
});

describe('VS Code CLI on Windows without a shell (I4)', () => {
  it('runs Code.exe on the CLI script next to it, with ELECTRON_RUN_AS_NODE', () => {
    const script = 'C:\\vsc\\VSCode-win32-arm64-1.140.0\\resources\\app\\out\\cli.js';
    expect(windowsCliCommand(exe, fake([script]))).toEqual({
      command: exe,
      args: [script],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    });
  });

  it('finds the script one folder below Code.exe', () => {
    const script = 'C:\\vsc\\VSCode-win32-arm64-1.140.0\\a1b2c3d4e5\\resources\\app\\out\\cli.js';
    expect(windowsCliCommand(exe, fake([script], ['a1b2c3d4e5', 'bin'])).args).toEqual([script]);
  });

  it('a missing or ambiguous script is the fixed error', () => {
    expect(() => windowsCliCommand(exe, fake([], ['bin']))).toThrow(NO_CLI_SCRIPT);
    const both = ['a', 'b'].map(
      (f) => `C:\\vsc\\VSCode-win32-arm64-1.140.0\\${f}\\resources\\app\\out\\cli.js`,
    );
    expect(() => windowsCliCommand(exe, fake(both, ['a', 'b']))).toThrow(NO_CLI_SCRIPT);
  });
});
