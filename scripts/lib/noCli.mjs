// `node scripts/smoke-processes.mjs --no-cli` (docs/plans/phase-5-windows.md T14, A26): the upgrade
// case of a user with a local backend only and default settings, on a machine where no CLI can be
// found. The VS Code it starts gets an environment whose Path and (on Windows) profile variables
// point at folders with no CLI, and a stub on 127.0.0.1:11434 answers Ollama's calls, so no Ollama install is needed.
// The stub keeps a log of meta only (method, path, whether a body held the .env text); no body is
// stored or printed.
import { existsSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

/** Ollama's default port; the extension's default `magipilot.ollama.url` points there. */
export const OLLAMA_STUB_PORT = 11434;

/** What the stub answers to a generate call (one chunk, then `done`). */
export const STUB_COMPLETION = 'a + b;';

/** File names that would let the resolver (or a shell) find a CLI in a folder. */
const CLI_NAMES = ['claude', 'codex'];
const WIN_EXTENSIONS = ['', '.exe', '.cmd', '.bat', '.ps1'];

/**
 * Starts the stub. `GET /api/tags` lists `model`; `POST /api/generate` streams `STUB_COMPLETION`
 * as Ollama's NDJSON; anything else is a 404. Rejects when the port cannot be bound (for example a
 * real Ollama already listens there): the caller must fail then, never fall through to it.
 * @param {{ model: string; marker: string; port?: number; host?: string }} options `marker` is a
 *   text of the workspace's .env file; the log records only whether a body contained it.
 */
export async function startOllamaStub({
  model,
  marker,
  port = OLLAMA_STUB_PORT,
  host = '127.0.0.1',
}) {
  /** @type {{ method: string; path: string; status: number; markerSeen: boolean }[]} */
  const log = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0];
      const method = req.method ?? '';
      let status = 404;
      if (method === 'GET' && path === '/api/tags') {
        status = 200;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: model, model }] }));
      } else if (method === 'POST' && path === '/api/generate') {
        status = 200;
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(`${JSON.stringify({ model, response: STUB_COMPLETION, done: false })}\n`);
        res.end(`${JSON.stringify({ model, response: '', done: true })}\n`);
      } else {
        res.writeHead(404);
        res.end();
      }
      log.push({ method, path, status, markerSeen: body.includes(marker) });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(undefined);
    });
  });
  const address = server.address();
  const bound = typeof address === 'object' && address ? address : undefined;
  return {
    log,
    port: bound ? bound.port : port,
    /** The address the stub listens on (loopback, T14). */
    address: bound ? bound.address : host,
    /** Stops the stub and its open connections. */
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve(undefined));
      }),
  };
}

/** The stub log's summary: counts and whether any body held the marker. */
export function stubSummary(log) {
  return {
    requests: log.length,
    tags: log.filter((e) => e.path === '/api/tags').length,
    generate: log.filter((e) => e.method === 'POST' && e.path === '/api/generate').length,
    other: log.filter((e) => e.status === 404).length,
    markerSeen: log.some((e) => e.markerSeen),
  };
}

/**
 * The environment overrides for VS Code: Path is `bin` (a new empty folder) and the system's own
 * folders. On win32 the profile variables, where the resolver's known folders are (R1), point at
 * empty folders under `home`, and the Path key keeps the spelling it has in `env` (`Path`):
 * test-electron copies `process.env` into a plain object, so a second key `PATH` would make Node
 * pick one of the two (docs/plans/phase-5-windows.md R9). Elsewhere only PATH changes: there the
 * extension starts a CLI by the configured name through PATH and reads no profile folder (R1), and
 * VS Code on macOS did not get as far as running the smoke step with HOME moved (step 6, observed).
 * @param {{ platform: string; env: NodeJS.ProcessEnv; bin: string; home: string }} options
 * @returns {{ env: Record<string, string>; folders: string[] }} the overrides and the Path folders
 */
export function noCliEnvironment({ platform, env, bin, home }) {
  if (platform === 'win32') {
    const root = env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows';
    const folders = [bin, `${root}\\System32`, root];
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'Path';
    return {
      folders,
      env: {
        [pathKey]: folders.join(';'),
        USERPROFILE: home,
        HOME: home,
        APPDATA: `${home}\\AppData\\Roaming`,
        LOCALAPPDATA: `${home}\\AppData\\Local`,
      },
    };
  }
  const folders = [bin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  return { folders, env: { PATH: folders.join(':') } };
}

/** Creates `bin` and the profile folders of `noCliEnvironment`, all empty. */
export function prepareNoCliFolders({ platform, bin, home }) {
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
  if (platform === 'win32') {
    mkdirSync(join(home, 'AppData', 'Roaming'), { recursive: true });
    mkdirSync(join(home, 'AppData', 'Local'), { recursive: true });
  }
}

/**
 * The CLI files found in the Path folders, and any entry in the (fresh) profile folders: both must
 * be empty, or the run does not test a machine without a CLI.
 * @param {{ platform: string; folders: string[]; home: string }} options
 * @returns {string[]}
 */
export function cliFilesIn({ platform, folders, home }) {
  const found = cliFilesOnPath({ platform, folders });
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else found.push(join(dir, entry.name));
    }
  };
  walk(home);
  return found;
}

/**
 * The CLI files in the given folders: `claude` and `codex` with no extension, and on win32 also
 * with `.exe`, `.cmd`, `.bat` and `.ps1`.
 * @param {{ platform: string; folders: string[] }} options
 * @returns {string[]}
 */
export function cliFilesOnPath({ platform, folders }) {
  const extensions = platform === 'win32' ? WIN_EXTENSIONS : [''];
  const found = [];
  for (const folder of folders) {
    for (const name of CLI_NAMES) {
      for (const extension of extensions) {
        const candidate = join(folder, `${name}${extension}`);
        if (existsSync(candidate)) found.push(candidate);
      }
    }
  }
  return found;
}

/**
 * The environment overrides for every VS Code the tests start with the fake CLI: the integration
 * suite (.vscode-test.mjs), the fake and Ollama modes of smoke-processes.mjs and smoke:vsix
 * (docs/plans/phase-5-windows.md step 7). Once the gates open, a setting left at its default name
 * (`codex`, and `claude` in some tests) would find a real, signed-in CLI on this machine through
 * Path or the installers' folders (R1), and the start-up probes would run it. So: Path keeps its
 * folders, in order, except every folder that holds a CLI file (`cliFilesOnPath`), so tools such
 * as git stay reachable; on win32 the profile variables, where the installers' folders are (R1),
 * point at empty folders under `home`, as in `noCliEnvironment`, and the Path key keeps its
 * spelling (R9). Elsewhere only PATH changes (HOME stays, as in `noCliEnvironment`), and `bin`, an
 * empty folder that holds only a `node` link to `execPath` for the fake's `#!/usr/bin/env node`
 * line, comes first. The key is the literal `PATH` there: POSIX keys are case-sensitive, so a
 * lowercase `path` must not take the override while PATH passes through unchanged (verifier
 * findings at fe0b440).
 * @param {{ platform: string; env: NodeJS.ProcessEnv; bin: string; home: string }} options
 * @returns {{ env: Record<string, string>; folders: string[]; dropped: string[] }} the overrides,
 *   the Path folders and the folders left out
 */
export function cliFreeEnvironment({ platform, env, bin, home }) {
  const win = platform === 'win32';
  const pathKey = win
    ? (Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'Path')
    : 'PATH';
  const separator = win ? ';' : ':';
  const kept = [];
  const dropped = [];
  for (const folder of (env[pathKey] ?? '').split(separator)) {
    if (folder === '') continue;
    if (cliFilesOnPath({ platform, folders: [folder] }).length > 0) dropped.push(folder);
    else kept.push(folder);
  }
  if (!win) {
    const folders = [bin, ...kept];
    return { folders, dropped, env: { [pathKey]: folders.join(separator) } };
  }
  return {
    folders: kept,
    dropped,
    env: {
      [pathKey]: kept.join(separator),
      USERPROFILE: home,
      HOME: home,
      APPDATA: `${home}\\AppData\\Roaming`,
      LOCALAPPDATA: `${home}\\AppData\\Local`,
    },
  };
}

/**
 * Makes the folders of `cliFreeEnvironment` under `root` (on POSIX `bin` with its `node` link to
 * `execPath`) and returns its overrides. Throws when a CLI is still reachable on the new Path or
 * anything is in the profile folder: the launcher must not start VS Code then.
 * @param {{ platform: string; env: NodeJS.ProcessEnv; root: string; execPath: string }} options
 * @returns {{ env: Record<string, string>; folders: string[]; dropped: string[] }}
 */
export function prepareCliFreeEnvironment({ platform, env, root, execPath }) {
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  prepareNoCliFolders({ platform, bin, home });
  if (platform !== 'win32') symlinkSync(execPath, join(bin, 'node'));
  const free = cliFreeEnvironment({ platform, env, bin, home });
  const found = cliFilesIn({ platform, folders: free.folders, home });
  if (found.length > 0) throw new Error(`a CLI is reachable (${found.join(', ')})`);
  return free;
}
