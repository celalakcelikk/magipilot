// The win32 leak control of smoke:agent (docs/plans/phase-5c-windows-tools.md §4.4, 5c round 6,
// A17): two copies of the fake CLI's Windows executable, named claude.exe and codex.exe, in a
// folder whose path holds a space, in the fake's sleeper mode, started with the argv of
// buildClaudeArgs and buildCodexArgs and the runner's win32 spawn options. Their command lines have
// the real shape, so the win32 patterns must find both. Also the sanitiser of their Win32_Process
// rows for the recorded pin (test/fixtures/smoke-agent/win32-plant-rows.json).
import { Buffer } from 'node:buffer';
import { join } from 'node:path';
import { windowsUserPaths } from './userPaths.mjs';

/** The plants' folder inside the temporary root: its name holds a space, so Node quotes the path. */
export const PLANT_FOLDER = 'leak plants';

/** How long a plant sleeps at most (FAKE_CLI_SLEEP_MS): it outlives the check, never the day. */
export const PLANT_SLEEP_MS = 60_000;

/** The placeholder of the temporary root in the recorded rows. */
export const TMP_PLACEHOLDER = '<tmp>';

/**
 * The argument builders of src/core/process/cliArgs.ts (no imports of its own), bundled in memory
 * with esbuild, since plain Node cannot import TypeScript.
 * @param {string} root the repository root
 * @returns {Promise<{ buildClaudeArgs: (options: object) => string[], buildCodexArgs: (options: object) => string[] }>}
 */
export async function loadCliArgs(root) {
  const esbuild = await import('esbuild');
  const result = await esbuild.build({
    entryPoints: [join(root, 'src', 'core', 'process', 'cliArgs.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    logLevel: 'silent',
  });
  const code = result.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
}

/**
 * The argv of the two plants: what the Claude backend's tool-mode turn (claudeStructuredArgs:
 * no partial messages, a JSON schema, a system prompt file) and the Codex backend (runCodexOnce:
 * lean profile, a catalog, an output schema) pass. Every path lies in `dir`.
 * @param {{ buildClaudeArgs: (options: object) => string[], buildCodexArgs: (options: object) => string[] }} cliArgs
 * @param {string} dir the plants' folder
 * @returns {{ claude: string[], codex: string[] }}
 */
export function plantArgv(cliArgs, dir) {
  return {
    claude: cliArgs.buildClaudeArgs({
      model: 'haiku',
      systemPrompt: { file: join(dir, 'system.md') },
      partialMessages: false,
      jsonSchema: JSON.stringify({ type: 'object', properties: { answer: { type: 'string' } } }),
    }),
    codex: cliArgs.buildCodexArgs({
      model: 'gpt-6-luna',
      effort: 'medium',
      cwd: dir,
      lastMessagePath: join(dir, 'last-message.txt'),
      outputSchemaPath: join(dir, 'output-schema.json'),
      catalogPath: join(dir, 'catalog.json'),
      profile: 'lean',
      ignoreUserConfig: true,
    }),
  };
}

/**
 * The runner's win32 spawn options (src/core/process/runner.ts: not detached, hidden, three pipes,
 * no shell key), with the fake's sleeper mode in the environment.
 * @param {string} dir
 * @param {NodeJS.ProcessEnv} [env]
 */
export function plantSpawnOptions(dir, env = process.env) {
  return {
    cwd: dir,
    env: { ...env, FAKE_CLI_SLEEP: '1', FAKE_CLI_SLEEP_MS: String(PLANT_SLEEP_MS) },
    detached: false,
    windowsHide: true,
    stdio: /** @type {['pipe', 'pipe', 'pipe']} */ (['pipe', 'pipe', 'pipe']),
  };
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The rows of the planted pids, with their pid, exe and command only, and every spelling of the
 * temporary root (as given, in any letter case, also with its backslashes doubled as JSON writes
 * them inside an argument) replaced by `<tmp>`. Throws, so that nothing is written, when a drive
 * path or a Windows home path is left, or a planted pid has no row.
 * @param {import('./procs.mjs').ProcRow[]} rows
 * @param {number[]} pids in the order to write
 * @param {string[]} roots the spellings of the temporary root (e.g. as made and as realpath gives it)
 * @returns {{ pid: number, exe: string | null, command: string | null }[]}
 */
export function sanitizePlantRows(rows, pids, roots) {
  const spellings = [...new Set(roots.filter(Boolean))]
    .flatMap((root) => [root, root.replaceAll('\\', '\\\\')])
    .sort((a, b) => b.length - a.length);
  const clean = (text) => {
    if (text === null) return null;
    let out = text;
    for (const spelling of spellings) {
      out = out.replace(new RegExp(escapeRegExp(spelling), 'gi'), TMP_PLACEHOLDER);
    }
    return out;
  };
  const picked = pids.map((pid) => {
    const row = rows.find((entry) => entry.pid === pid);
    if (!row) throw new Error(`no snapshot row for the planted pid ${pid}`);
    return { pid, exe: clean(row.exe), command: clean(row.command) };
  });
  const text = JSON.stringify(picked);
  if (/[A-Za-z]:\\/.test(text)) {
    throw new Error('a path outside the temporary root is left in the planted rows');
  }
  if (windowsUserPaths(text).length > 0) throw new Error('a Windows home path is left');
  return picked;
}
