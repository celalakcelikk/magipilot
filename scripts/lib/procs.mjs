// The process helper of the scripts and the smoke step inside VS Code (docs/plans/phase-5-windows.md
// I5). One place asks the system which processes exist, so a missing tool is an error and never
// "nothing found": `pgrep` exits 1 when nothing matches and `ps -p` exits 1 when the pid is gone;
// every other failure throws.
//
// POSIX: `pgrep -f` and `ps`, as the scripts used them before. Windows: one hidden, bounded Windows
// PowerShell call by absolute path (Get-CimInstance Win32_Process), ASCII JSON on stdout (every
// character above 0x7E as a \uXXXX escape, see WINDOWS_SNAPSHOT_SCRIPT), start
// times as Unix milliseconds, a missing command line accepted; tree kills through taskkill.exe by
// absolute path. No shell anywhere. This parser is not shared with src/ (the extension has its
// own, src/core/process/winTree.ts, with stricter rules).
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { Buffer } from 'node:buffer';

/** How long one system query may take (a Windows snapshot costs about 2 s on the test VM). */
const QUERY_TIMEOUT_MS = 20_000;
/** How long one taskkill call may take. */
const KILL_TIMEOUT_MS = 10_000;

/**
 * @typedef {{
 *   pid: number,
 *   ppid: number,
 *   pgid: number | null,
 *   start: number | null,
 *   exe: string | null,
 *   command: string | null,
 * }} ProcRow
 */

/**
 * What a tool run gives back: the fields of `spawnSync`'s result that this module reads.
 * @typedef {{
 *   status: number | null,
 *   signal: NodeJS.Signals | null,
 *   stdout: string,
 *   error?: Error & { code?: string },
 * }} ToolResult
 */

/**
 * The test seam (docs/plans/phase-5-windows.md E-c): `run` stands in for `spawnSync` for the
 * POSIX tools and taskkill, `platform` for `process.platform`, `env` for `process.env`. The
 * scripts pass nothing. The Windows snapshot itself is not routed through `run`.
 * @typedef {{
 *   run?: (command: string, args: string[], options: import('node:child_process').SpawnSyncOptionsWithStringEncoding) => ToolResult,
 *   platform?: NodeJS.Platform,
 *   env?: NodeJS.ProcessEnv,
 * }} ProcsIo
 */

/**
 * The Windows snapshot: one constant command, no interpolated value.
 *
 * (after step 7, M7) It runs under Constrained Language Mode, as src/core/process/winTree.ts's
 * does (the same rows, error handling and start-time sum, see there). Without an output encoding, which that mode
 * cannot set, Windows PowerShell writes the console code page and loses characters it lacks, so
 * every character above 0x7E in the JSON (only possible inside a string; ConvertTo-Json escapes
 * control characters itself) is written as a `\uXXXX` escape, one UTF-16 unit at a time; the loop
 * runs only when such a character is there. The match is case-sensitive (`-cmatch`, `-csplit`): a
 * case-insensitive class also takes the lowercase of each character, so `İ` (lowercase `i`) and
 * the Kelvin sign (`k`) would pass as ASCII and reach the console code page (seen on the VM).
 */
export const WINDOWS_SNAPSHOT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$rows = @(Get-CimInstance -ClassName Win32_Process | ForEach-Object { ' +
    '$p = [int64]$_.ProcessId; ' +
    '$pp = [int64]$_.ParentProcessId; ' +
    '$st = $null; ' +
    'if ($_.CreationDate) { $u = [int64]$_.CreationDate.ToUniversalTime().Ticks; $st = ($u - $u % 10000) / 10000 - 62135596800000 }; ' +
    '$e = $_.ExecutablePath; ' +
    '$c = $_.CommandLine; ' +
    "'' | Select-Object @{ Name = 'pid'; Expression = { $p } }, @{ Name = 'ppid'; Expression = { $pp } }, " +
    "@{ Name = 'start'; Expression = { $st } }, @{ Name = 'exe'; Expression = { $e } }, @{ Name = 'command'; Expression = { $c } } })",
  '$json = ConvertTo-Json -InputObject $rows -Compress -Depth 2',
  "if ($json -cmatch '[^\\x00-\\x7e]') { $json = -join $(foreach ($part in ($json -csplit '([^\\x00-\\x7e])')) { " +
    "if ($part.Length -eq 1 -and $part -cmatch '[^\\x00-\\x7e]') { '\\u{0:x4}' -f [int][char]$part } else { $part } }) }",
  '$json',
].join('; ');

/**
 * `%SystemRoot%\System32\<rest>`, or a throw when SystemRoot is not a drive path.
 * @param {string[]} rest
 * @param {NodeJS.ProcessEnv} [env]
 */
export function systemPath(rest, env = process.env) {
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? '';
  if (!/^[A-Za-z]:\\/.test(root)) throw new Error('procs: SystemRoot is not a drive path');
  return [root.replace(/\\+$/, ''), 'System32', ...rest].join('\\');
}

/**
 * The argv of the Windows snapshot: Windows PowerShell 5.1 by absolute path, the constant script
 * as -EncodedCommand (UTF-16LE base64), so no quoting rule can change it.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {[string, string[]]}
 */
export function windowsSnapshotCommand(env = process.env) {
  return [
    systemPath(['WindowsPowerShell', 'v1.0', 'powershell.exe'], env),
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(WINDOWS_SNAPSHOT_SCRIPT, 'utf16le').toString('base64'),
    ],
  ];
}

/**
 * Parses the Windows snapshot's JSON. Every row must have an integer pid and ppid; the start time
 * is a number or null, the executable path and command line a string or null.
 * @param {string} text
 * @returns {ProcRow[]}
 */
export function parseWindowsSnapshot(text) {
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (trimmed === '') throw new Error('procs: the Windows snapshot printed nothing');
  const parsed = JSON.parse(trimmed);
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.map((row) => {
    if (typeof row !== 'object' || row === null)
      throw new Error('procs: a snapshot row is not an object');
    const { pid, ppid, start, exe, command } = row;
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid)) {
      throw new Error('procs: a snapshot row has no integer pid');
    }
    const str = (value) => (typeof value === 'string' ? value : null);
    return {
      pid,
      ppid,
      pgid: null,
      start: typeof start === 'number' && Number.isFinite(start) ? start : null,
      exe: str(exe),
      command: str(command),
    };
  });
}

const PS_LINE =
  /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2}\s+\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s?(.*)$/;

/**
 * Parses `ps -A -ww -o pid=,ppid=,pgid=,lstart=,command=` (C locale). A first line that does not
 * have that shape throws, so a changed tool cannot pass as an empty list. A later line without it
 * continues the previous command line (an argument that holds a newline, where ps prints it raw).
 * @param {string} text
 * @returns {ProcRow[]}
 */
export function parsePsOutput(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const match = PS_LINE.exec(line);
    if (!match) {
      const last = rows.at(-1);
      if (!last) throw new Error('procs: unexpected ps output');
      last.command = `${last.command}\n${line}`;
      continue;
    }
    const start = Date.parse(match[4]);
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      start: Number.isFinite(start) ? start : null,
      exe: null,
      command: match[5].trim(),
    });
  }
  return rows;
}

/**
 * Runs a POSIX tool. Exit 0 gives its stdout; exit 1 gives undefined (pgrep: no match; ps -p: no
 * such process); anything else throws.
 * @param {string} command
 * @param {string[]} args
 * @param {ProcsIo} [io]
 * @returns {string | undefined}
 */
function posixTool(command, args, io = {}) {
  const run = (io.run ?? spawnSync)(command, args, {
    encoding: 'utf8',
    timeout: QUERY_TIMEOUT_MS,
    env: { ...(io.env ?? process.env), LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (run.error) throw new Error(`procs: ${command} could not run (${run.error.code ?? 'error'})`);
  if (run.status === 0) return run.stdout;
  if (run.status === 1) return undefined;
  throw new Error(`procs: ${command} failed with status ${run.status ?? run.signal}`);
}

/**
 * Every process on the machine.
 * @param {ProcsIo} [io]
 * @returns {ProcRow[]}
 */
export function snapshot(io = {}) {
  if ((io.platform ?? process.platform) === 'win32') {
    const [exe, args] = windowsSnapshotCommand(io.env);
    // A PowerShell 7 module path breaks Windows PowerShell's own modules; it rebuilds its default
    // path when the variable is absent (measured as M7 on the VM).
    const env = { ...(io.env ?? process.env) };
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'PSMODULEPATH') delete env[key];
    const out = execFileSync(exe, args, {
      encoding: 'utf8',
      timeout: QUERY_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    return parseWindowsSnapshot(out);
  }
  const out = posixTool('ps', ['-A', '-ww', '-o', 'pid=,ppid=,pgid=,lstart=,command='], io);
  if (out === undefined) throw new Error('procs: ps listed no process');
  return parsePsOutput(out);
}

/**
 * snapshot() without blocking the event loop (a Windows snapshot costs about 2 s): the same
 * constant command, environment and parser on win32, through execFile. On POSIX it is snapshot()
 * itself. Used by smoke:agent's sampling while VS Code runs (phase-5c-windows-tools.md §4.4).
 * @param {ProcsIo} [io]
 * @returns {Promise<ProcRow[]>}
 */
export function snapshotAsync(io = {}) {
  if ((io.platform ?? process.platform) !== 'win32') {
    return new Promise((resolve, reject) => {
      try {
        resolve(snapshot(io));
      } catch (err) {
        reject(err);
      }
    });
  }
  const [exe, args] = windowsSnapshotCommand(io.env);
  const env = { ...(io.env ?? process.env) };
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'PSMODULEPATH') delete env[key];
  return new Promise((resolve, reject) => {
    const child = execFile(
      exe,
      args,
      {
        encoding: 'utf8',
        timeout: QUERY_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        env,
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        try {
          resolve(parseWindowsSnapshot(stdout));
        } catch (parseErr) {
          reject(parseErr);
        }
      },
    );
    // As the sync snapshot's 'ignore': PowerShell must not wait on an open stdin.
    child.stdin?.end();
  });
}

/**
 * The pids (other than this process) whose command line, or on Windows executable path, matches
 * `pattern` (an extended regular expression; the patterns in use read the same in JavaScript).
 * @param {string} pattern
 * @param {ProcsIo} [io]
 * @returns {number[]}
 */
export function matching(pattern, io = {}) {
  if ((io.platform ?? process.platform) === 'win32') return markedIn(snapshot(io), pattern);
  const out = posixTool('pgrep', ['-f', pattern], io);
  return (out ?? '')
    .split('\n')
    .filter(Boolean)
    .map(Number)
    .filter((pid) => pid !== process.pid);
}

/**
 * matching()'s win32 rule on rows already taken (step 8 round 2): the pids other than `self` whose
 * command line or executable path matches `pattern`. A string is compiled as it always was (case
 * sensitive); a RegExp is used as given, with its flags (smoke:agent's case-insensitive win32
 * patterns, docs/plans/phase-5c-windows-tools.md §4.4). It must not carry the `g` or `y` flag.
 * @param {ProcRow[]} rows
 * @param {string | RegExp} pattern
 * @param {number} [self]
 * @returns {number[]}
 */
export function markedIn(rows, pattern, self = process.pid) {
  const regex = pattern instanceof RegExp ? pattern : new RegExp(pattern);
  if (regex.global || regex.sticky) throw new Error('procs: a stateful pattern');
  return rows
    .filter((row) => row.pid !== self)
    .filter((row) => regex.test(row.command ?? '') || regex.test(row.exe ?? ''))
    .map((row) => row.pid);
}

/**
 * The descendants of `pid` in `rows`, nearest first. A row is a child when its ppid names the
 * parent and it did not start before the parent (Windows never rewrites a ppid, so a process that
 * predates the parent got that pid from an older process). `start` is the root's start time when
 * the root has no row any more. Cycles stop the walk.
 * @param {number} pid
 * @param {ProcRow[]} rows
 * @param {{ start?: number | null }} [root]
 * @returns {number[]}
 */
export function descendantsOf(pid, rows, root = {}) {
  const startOf = new Map(rows.map((row) => [row.pid, row.start]));
  const seen = new Set([pid]);
  const found = [];
  let parents = [{ pid, start: startOf.get(pid) ?? root.start ?? null }];
  while (parents.length > 0) {
    const next = [];
    for (const parent of parents) {
      for (const row of rows) {
        if (row.ppid !== parent.pid || seen.has(row.pid)) continue;
        if (parent.start !== null && row.start !== null && row.start < parent.start) continue;
        seen.add(row.pid);
        found.push(row.pid);
        next.push({ pid: row.pid, start: row.start });
      }
    }
    parents = next;
  }
  return found;
}

/**
 * True while `pid` exists (EPERM: it exists and belongs to someone else).
 * @param {number} pid
 */
export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM';
  }
}

/**
 * True while a member of process group `pgid` exists. Windows has no process groups: false.
 * @param {number} pgid
 */
export function groupAlive(pgid) {
  if (process.platform === 'win32') return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM';
  }
}

/**
 * The process group of `pid`, or undefined once it is gone (and always on Windows).
 * @param {number} pid
 * @param {ProcsIo} [io]
 * @returns {number | undefined}
 */
export function groupOf(pid, io = {}) {
  if ((io.platform ?? process.platform) === 'win32') return undefined;
  const out = posixTool('ps', ['-o', 'pgid=', '-p', String(pid)], io);
  const pgid = Number(out ?? '');
  return out !== undefined && Number.isInteger(pgid) && pgid > 0 ? pgid : undefined;
}

/**
 * The command line of `pid`, or '' once it is gone. On Windows a process whose command line
 * cannot be read gives its executable path.
 * @param {number} pid
 * @param {ProcsIo} [io]
 */
export function commandOf(pid, io = {}) {
  if ((io.platform ?? process.platform) === 'win32') {
    const row = snapshot(io).find((entry) => entry.pid === pid);
    return row?.command ?? row?.exe ?? '';
  }
  return (posixTool('ps', ['-ww', '-o', 'command=', '-p', String(pid)], io) ?? '').trim();
}

/**
 * The argv of a Windows tree kill: taskkill.exe by absolute path, `/T /F`.
 * @param {number} pid
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {[string, string[]]}
 */
export function taskkillCommand(pid, env = process.env) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('procs: not a pid');
  return [systemPath(['taskkill.exe'], env), ['/PID', String(pid), '/T', '/F']];
}

/**
 * Kills `pid` and every descendant. Windows: taskkill /T /F (status 128: the pid is already gone).
 * POSIX: SIGKILL to each descendant of the snapshot, deepest first, then to `pid`.
 * @param {number} pid
 * @param {ProcsIo} [io]
 */
export function killTree(pid, io = {}) {
  if ((io.platform ?? process.platform) === 'win32') {
    const [exe, args] = taskkillCommand(pid, io.env);
    const run = (io.run ?? spawnSync)(exe, args, {
      encoding: 'utf8',
      timeout: KILL_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (run.error) throw new Error(`procs: taskkill could not run (${run.error.code ?? 'error'})`);
    if (run.status !== 0 && run.status !== 128) {
      throw new Error(`procs: taskkill failed with status ${run.status ?? run.signal}`);
    }
    return;
  }
  for (const target of [...descendantsOf(pid, snapshot(io)).reverse(), pid]) {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}
