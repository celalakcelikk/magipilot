// The credential-isolated environment of `cli:verify --only auth` (docs/plans/phase-3-errors.md
// §3 step 1, P3E-R001; Windows: docs/plans/phase-5-windows.md I7). An allowlist, so no inherited
// key, token or provider setting reaches a CLI, with the CLIs' home folders pointing at one empty
// folder.
//
// POSIX: PATH, LANG, TMPDIR and HOME. Both CLIs find their state under HOME, so the empty HOME is
// the isolation.
// Windows: the CLIs ignore HOME there. Measured on the test VM: Codex ignores USERPROFILE,
// APPDATA, LOCALAPPDATA and HOME, and only CODEX_HOME isolates it; Claude is isolated by the
// profile variables together with CLAUDE_CONFIG_DIR. So the allowlist is SystemRoot, Path, TEMP
// and TMP (each under the key the parent process has), and USERPROFILE, APPDATA, LOCALAPPDATA,
// HOME, CLAUDE_CONFIG_DIR and CODEX_HOME all name the empty folder.

const WINDOWS_PASSED = ['SystemRoot', 'Path', 'TEMP', 'TMP'] as const;
const WINDOWS_EMPTY = [
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
] as const;

/** The isolated environment for a CLI call whose home folders are the empty folder `home`. */
export function isolatedEnv(
  home: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (platform !== 'win32') {
    return {
      PATH: env.PATH ?? '',
      LANG: env.LANG ?? 'en_US.UTF-8',
      TMPDIR: env.TMPDIR ?? '/tmp',
      HOME: home,
    };
  }
  const result: NodeJS.ProcessEnv = {};
  for (const name of WINDOWS_PASSED) {
    // Windows names are case-insensitive; keep the parent's spelling (`Path`), add no second key.
    const key = Object.keys(env).find(
      (candidate) => candidate.toUpperCase() === name.toUpperCase(),
    );
    const value = key === undefined ? undefined : env[key];
    if (key !== undefined && value !== undefined) result[key] = value;
  }
  for (const name of WINDOWS_EMPTY) result[name] = home;
  return result;
}
