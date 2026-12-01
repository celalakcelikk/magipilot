// Finding the CLI to start, without a shell (docs/plans/phase-5-windows.md R1, R2, D1, D2).
// On POSIX the configured string is the command, unchanged. On Windows `spawn('claude')` cannot
// start anything (no PATHEXT search, and a `.cmd` needs a shell since CVE-2024-27980), so the
// configured value is resolved here to an absolute `.exe`:
// - a bare name: the drive-letter folders of `PATH` in order (the WindowsApps alias folder
//   skipped), `<name>.exe` first, then npm's `<name>.cmd`; then the installers' known folders;
// - an explicit setting: an absolute drive-letter path to an `.exe` or to npm's `.cmd`.
// A `.cmd` is never run: it is read as data (at most MAX_SHIM_BYTES) and accepted only when it
// equals one of npm's two shim templates byte for byte (D1, M15). An `.exe` must start with `MZ`.
// No other file is opened, and a network path (`\\host\…`, `//host/…`, `\\?\…`) reaches no
// file-system call (AGENTS rule 5, O4). vscode-free; the Windows rules use `path.win32`.
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { win32 } from 'node:path';

/** Where an accepted command was found (Windows only). */
export type CliSource = 'path' | 'path-shim' | 'known-location' | 'setting';

/** Why a configured value was not accepted. Fixed words: they reach the log (rule 7). */
export type CliRefusal =
  | 'not-found'
  | 'relative-path'
  | 'network-path'
  | 'unsupported-type'
  | 'unsupported-launcher'
  | 'not-executable';

/** On POSIX the ok result carries no `source`: the command is the configured string. */
export type CliResolution =
  { ok: true; command: string; source?: CliSource } | { ok: false; reason: CliRefusal };

/** The only file-system calls the resolver makes. */
export interface CliFs {
  /** undefined when the path is absent or cannot be read. */
  stat(path: string): { isFile: boolean } | undefined;
  /** At most `maxBytes` from the start of the file; undefined when it cannot be read. */
  read(path: string, maxBytes: number): Uint8Array | undefined;
}

export interface ResolveDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  arch: string;
  fs: CliFs;
}

/** The read bound of a `.cmd` (D1). A read that fills it is refused: more may follow. */
export const MAX_SHIM_BYTES = 4096;
const EXE_MAGIC_BYTES = 2;

/** The production adapter: one `stat`, and one bounded read from offset 0. */
export const nodeCliFs: CliFs = {
  stat(path) {
    try {
      const stats = statSync(path, { throwIfNoEntry: false });
      return stats === undefined ? undefined : { isFile: stats.isFile() };
    } catch {
      return undefined;
    }
  },
  read(path, maxBytes) {
    const size = Math.max(0, Math.min(maxBytes, MAX_SHIM_BYTES));
    let fd: number | undefined;
    try {
      fd = openSync(path, 'r');
      const buffer = Buffer.alloc(size);
      const length = readSync(fd, buffer, 0, size, 0);
      return buffer.subarray(0, length);
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* already closed */
        }
      }
    }
  },
};

// --- npm's shim templates (cmd-shim 7.0.0 as npm 10.9.9 ships it; step 0, M15) --------------------

const SHIM_HEAD =
  '@ECHO off\r\n' +
  'GOTO start\r\n' +
  ':find_dp0\r\n' +
  'SET dp0=%~dp0\r\n' +
  'EXIT /b\r\n' +
  ':start\r\n' +
  'SETLOCAL\r\n' +
  'CALL :find_dp0\r\n';

/** The short form: npm's shim for a target with no shebang; it starts `<target>` directly. */
function shortShimText(target: string): string {
  return `${SHIM_HEAD}"%dp0%\\${target}"   %*\r\n`;
}

/** The node form: npm's shim for `#!/usr/bin/env node` with no arguments and no variables. */
function nodeShimText(target: string): string {
  return (
    SHIM_HEAD +
    '\r\n' +
    'IF EXIST "%dp0%\\node.exe" (\r\n' +
    '  SET "_prog=%dp0%\\node.exe"\r\n' +
    ') ELSE (\r\n' +
    '  SET "_prog=node"\r\n' +
    '  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n' +
    ')\r\n' +
    '\r\n' +
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*\r\n`
  );
}

/**
 * A shim's target, relative to the shim's folder: `..\` from a project's `node_modules\.bin`,
 * `node_modules\` from a global prefix (M15), then plain segments only: printable ASCII with no
 * quote, `%`, `:`, wildcard or redirection character, and no `.` or `..` segment.
 */
const SHIM_TARGET =
  /^(?:\.\.\\|node_modules\\)(?:[!#$&'()+,\-;=@[\]^_`{}~0-9A-Za-z][ !#$&'()+,\-.;=@[\]^_`{}~0-9A-Za-z]*\\)*[!#$&'()+,\-;=@[\]^_`{}~0-9A-Za-z][ !#$&'()+,\-.;=@[\]^_`{}~0-9A-Za-z]*$/;
const SHORT_LINE = /^"%dp0%\\([^"\r\n]*)" {3}%\*\r\n$/;
const NODE_LAST_LINE =
  /^endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%" {2}"%dp0%\\([^"\r\n]*)" %\*\r\n$/;
/** Codex's launcher in its package, the only node-form target with a known exe layout. */
const CODEX_LAUNCHER = '@openai\\codex\\bin\\codex.js';

type Shim =
  { form: 'short'; exe: string } | { form: 'codex'; packageFolder: string; nodeModules: string };

/**
 * The shim at `shimPath`, read as data: undefined unless its bytes equal a template exactly. The
 * fields are taken from the text and the template is rendered again from them, so one comparison
 * covers every byte, the CRLF line ends included.
 */
function parseShim(shimPath: string, fs: CliFs): Shim | undefined {
  const bytes = fs.read(shimPath, MAX_SHIM_BYTES);
  if (bytes === undefined || bytes.length >= MAX_SHIM_BYTES) return undefined;
  const text = Buffer.from(bytes).toString('latin1');
  if (!text.startsWith(SHIM_HEAD)) return undefined;
  const tail = text.slice(SHIM_HEAD.length);
  const folder = win32.dirname(shimPath);

  const short = SHORT_LINE.exec(tail);
  if (short) {
    const target = short[1]!;
    if (text !== shortShimText(target) || !SHIM_TARGET.test(target)) return undefined;
    if (!target.toLowerCase().endsWith('.exe')) return undefined;
    return { form: 'short', exe: win32.join(folder, target) };
  }

  const lastLineStart = text.lastIndexOf('endLocal & ');
  if (lastLineStart < 0) return undefined;
  const node = NODE_LAST_LINE.exec(text.slice(lastLineStart));
  if (!node) return undefined;
  const target = node[1]!;
  if (text !== nodeShimText(target) || !SHIM_TARGET.test(target)) return undefined;
  const prefix = target.startsWith('..\\') ? '..\\' : 'node_modules\\';
  if (target !== prefix + CODEX_LAUNCHER) return undefined;
  const nodeModules =
    prefix === '..\\' ? win32.dirname(folder) : win32.join(folder, 'node_modules');
  return {
    form: 'codex',
    packageFolder: win32.join(nodeModules, '@openai', 'codex'),
    nodeModules,
  };
}

/** Codex's platform package and target triple for this architecture (codex.js 0.167.2). */
function codexVendor(arch: string): { pkg: string; triple: string } | undefined {
  if (arch === 'arm64') return { pkg: 'codex-win32-arm64', triple: 'aarch64-pc-windows-msvc' };
  if (arch === 'x64') return { pkg: 'codex-win32-x64', triple: 'x86_64-pc-windows-msvc' };
  return undefined;
}

/**
 * The exe that npm's Codex launcher would start, from its known layout, never from running it:
 * the platform package nested in Codex's own `node_modules` (seen on the VM), hoisted beside it,
 * or the vendor folder inside Codex's package (codex.js's fallback); all from codex.js 0.167.2.
 */
function codexExeCandidates(shim: { packageFolder: string; nodeModules: string }, arch: string) {
  const vendor = codexVendor(arch);
  if (vendor === undefined) return [];
  const exeIn = (packageFolder: string): string =>
    win32.join(packageFolder, 'vendor', vendor.triple, 'bin', 'codex.exe');
  return [
    exeIn(win32.join(shim.packageFolder, 'node_modules', '@openai', vendor.pkg)),
    exeIn(win32.join(shim.nodeModules, '@openai', vendor.pkg)),
    exeIn(shim.packageFolder),
  ];
}

// --- the rules --------------------------------------------------------------------------------------

const DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const NETWORK_FORM = /^[\\/]{2}|^file:\/\/[^/]/i;
/** Characters no Windows file name holds, beyond the drive's colon (control characters too). */
const WILDCARD_OR_QUOTE = /[*?"<>|]/;
function hasForbiddenCharacter(name: string): boolean {
  return WILDCARD_OR_QUOTE.test(name) || [...name].some((char) => char.charCodeAt(0) < 0x20);
}

/** An environment variable read case-insensitively, as Windows does. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper) return env[key];
  }
  return undefined;
}

/** A root taken from the environment: only a drive-letter path counts, so a share gets no call. */
function driveRoot(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = envValue(env, name);
  return value !== undefined && DRIVE_PATH.test(value) ? win32.normalize(value) : undefined;
}

/** The drive-letter folders of PATH, in order; the WindowsApps alias folder is left out. */
function pathFolders(env: NodeJS.ProcessEnv): string[] {
  const folders: string[] = [];
  for (const entry of (envValue(env, 'PATH') ?? '').split(';')) {
    if (!DRIVE_PATH.test(entry)) continue;
    const folder = win32.normalize(entry);
    const trimmed = folder.replace(/[\\]+$/, '').toLowerCase();
    if (trimmed.endsWith('\\microsoft\\windowsapps')) continue;
    folders.push(folder);
  }
  return folders;
}

type Kind = 'exe' | 'cmd';
type Found = { ok: true; command: string } | { ok: false; reason: CliRefusal };

/** An `.exe` that exists and starts with `MZ` (the 500-byte placeholder of M6 does not). */
function checkExe(path: string, fs: CliFs): Found {
  if (!fs.stat(path)?.isFile) return { ok: false, reason: 'not-found' };
  const head = fs.read(path, EXE_MAGIC_BYTES);
  if (head === undefined || head.length < 2 || head[0] !== 0x4d || head[1] !== 0x5a) {
    return { ok: false, reason: 'not-executable' };
  }
  return { ok: true, command: path };
}

/** npm's `.cmd`, already known to be a file: the exe it leads to, or a refusal. */
function checkShim(path: string, fs: CliFs, arch: string): Found {
  const shim = parseShim(path, fs);
  if (shim === undefined) return { ok: false, reason: 'unsupported-launcher' };
  if (shim.form === 'short') return checkExe(shim.exe, fs);
  for (const exe of codexExeCandidates(shim, arch)) {
    const found = checkExe(exe, fs);
    if (found.ok || found.reason !== 'not-found') return found;
  }
  return { ok: false, reason: 'not-found' };
}

/**
 * One candidate file: undefined when it does not exist (the search goes on); otherwise the
 * verdict, which ends the search, so a refused file is never passed over for a later one.
 */
function tryCandidate(path: string, kind: Kind, deps: ResolveDeps): Found | undefined {
  if (kind === 'exe') {
    const found = checkExe(path, deps.fs);
    return !found.ok && found.reason === 'not-found' ? undefined : found;
  }
  if (!deps.fs.stat(path)?.isFile) return undefined;
  return checkShim(path, deps.fs, deps.arch);
}

interface KnownLocation {
  root: 'USERPROFILE' | 'APPDATA' | 'LOCALAPPDATA';
  path: string;
  kind: Kind;
}

/**
 * The installers' folders, after PATH. Seen on the VM: Claude's native installer and npm's Codex
 * shim with its nested vendor exe. From source, not run: npm's Claude shim and package exe in the
 * global prefix, and Codex's standalone installer folder.
 */
const KNOWN_LOCATIONS: Record<'claude' | 'codex', KnownLocation[]> = {
  claude: [
    { root: 'USERPROFILE', path: '.local\\bin\\claude.exe', kind: 'exe' },
    { root: 'APPDATA', path: 'npm\\claude.cmd', kind: 'cmd' },
    {
      root: 'APPDATA',
      path: 'npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe',
      kind: 'exe',
    },
  ],
  codex: [
    { root: 'LOCALAPPDATA', path: 'Programs\\OpenAI\\Codex\\bin\\codex.exe', kind: 'exe' },
    { root: 'APPDATA', path: 'npm\\codex.cmd', kind: 'cmd' },
  ],
};

function resolveBareName(name: string, deps: ResolveDeps): CliResolution {
  const extension = win32.extname(name).toLowerCase();
  const base = extension === '' ? name : name.slice(0, -extension.length);
  let kinds: Kind[];
  if (extension === '') kinds = ['exe', 'cmd'];
  else if (extension === '.exe') kinds = ['exe'];
  else if (extension === '.cmd') kinds = ['cmd'];
  else return { ok: false, reason: 'unsupported-type' };
  if (base === '' || base === '.' || base === '..' || hasForbiddenCharacter(base)) {
    return { ok: false, reason: 'unsupported-type' };
  }

  for (const folder of pathFolders(deps.env)) {
    for (const kind of kinds) {
      const found = tryCandidate(win32.join(folder, `${base}.${kind}`), kind, deps);
      if (found === undefined) continue;
      return found.ok ? { ...found, source: kind === 'exe' ? 'path' : 'path-shim' } : found;
    }
  }

  const known = base.toLowerCase();
  if (known === 'claude' || known === 'codex') {
    for (const location of KNOWN_LOCATIONS[known]) {
      if (!kinds.includes(location.kind)) continue;
      const root = driveRoot(deps.env, location.root);
      if (root === undefined) continue;
      const found = tryCandidate(win32.join(root, location.path), location.kind, deps);
      if (found === undefined) continue;
      return found.ok ? { ...found, source: 'known-location' } : found;
    }
  }
  return { ok: false, reason: 'not-found' };
}

function resolveSetting(configured: string, deps: ResolveDeps): CliResolution {
  if (NETWORK_FORM.test(configured)) return { ok: false, reason: 'network-path' };
  if (!DRIVE_PATH.test(configured)) return { ok: false, reason: 'relative-path' };
  const path = win32.normalize(configured);
  if (path.indexOf(':', 2) >= 0 || hasForbiddenCharacter(path)) {
    return { ok: false, reason: 'unsupported-type' };
  }
  const extension = win32.extname(path).toLowerCase();
  let found: Found | undefined;
  if (extension === '.exe') found = tryCandidate(path, 'exe', deps);
  else if (extension === '.cmd') found = tryCandidate(path, 'cmd', deps);
  else return { ok: false, reason: 'unsupported-type' };
  if (found === undefined) return { ok: false, reason: 'not-found' };
  return found.ok ? { ...found, source: 'setting' } : found;
}

/**
 * The command to start for a configured value (R1). Not `win32`: the value itself, as the first
 * statement, with no file-system call and no environment read.
 */
export function resolveCliCommand(configured: string, deps: ResolveDeps): CliResolution {
  if (deps.platform !== 'win32') return { ok: true, command: configured };
  const bare = !/[\\/:]/.test(configured);
  return bare ? resolveBareName(configured, deps) : resolveSetting(configured, deps);
}

export interface CliResolverDeps {
  platform?: () => NodeJS.Platform;
  env?: () => NodeJS.ProcessEnv;
  arch?: () => string;
  fs?: CliFs;
}

/**
 * R2: the resolver of a ProcessRegistry. It reads the host's own environment (not the child's),
 * keeps positive results keyed by the configured value and the PATH value, and checks a kept
 * result with one `stat` before it is used again. Only the found path is kept, never a real path
 * (M13: an update replaces the file behind the same path). Misses are not kept, so installing the
 * CLI or changing the setting needs no reload; the 60 s availability caches bound the repeat cost.
 */
export class CliResolver {
  private readonly hits = new Map<
    string,
    { configured: string; command: string; source?: CliSource }
  >();
  private readonly platform: () => NodeJS.Platform;
  private readonly env: () => NodeJS.ProcessEnv;
  private readonly arch: () => string;
  private readonly fs: CliFs;

  constructor(deps: CliResolverDeps = {}) {
    this.platform = deps.platform ?? (() => process.platform);
    this.env = deps.env ?? (() => process.env);
    this.arch = deps.arch ?? (() => process.arch);
    this.fs = deps.fs ?? nodeCliFs;
  }

  resolve(configured: string): CliResolution {
    const platform = this.platform();
    if (platform !== 'win32') {
      return resolveCliCommand(configured, { platform, env: {}, arch: '', fs: this.fs });
    }
    const env = this.env();
    const key = `${configured}\u0000${envValue(env, 'PATH') ?? ''}`;
    const hit = this.hits.get(key);
    if (hit !== undefined) {
      if (this.fs.stat(hit.command)?.isFile) {
        return { ok: true, command: hit.command, ...(hit.source ? { source: hit.source } : {}) };
      }
      this.hits.delete(key);
    }
    const result = resolveCliCommand(configured, { platform, env, arch: this.arch(), fs: this.fs });
    if (result.ok)
      this.hits.set(key, { configured, command: result.command, source: result.source });
    return result;
  }

  /** Drops every kept result of this configured value (a start of it failed). */
  forget(configured: string): void {
    for (const [key, hit] of this.hits) {
      if (hit.configured === configured) this.hits.delete(key);
    }
  }
}
