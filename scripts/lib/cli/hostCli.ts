// R8 (docs/plans/phase-5-windows.md §5.3): the command for the two places in cli-verify that start
// a CLI without the registry (`execFileSync` for `--version`/`--help`, and `codex login status`).
// On POSIX the name itself; on Windows the exe that the production resolver finds for the bare
// name, read from the host's own environment, never through a shell.
import {
  nodeCliFs,
  resolveCliCommand,
  type ResolveDeps,
} from '../../../src/core/process/cliResolve';

export function hostCliCommand(name: 'claude' | 'codex', deps: Partial<ResolveDeps> = {}): string {
  const result = resolveCliCommand(name, {
    platform: deps.platform ?? process.platform,
    env: deps.env ?? process.env,
    arch: deps.arch ?? process.arch,
    fs: deps.fs ?? nodeCliFs,
  });
  if (result.ok) return result.command;
  throw new Error(`cli-verify: the ${name} CLI was not found on this machine (${result.reason}).`);
}
