// Host-death guard for CLI children (docs/plans/phase-1.md D13, review P1-R001).
// A CLI's stdin is closed while its request is still running, so stdin EOF cannot be relied on
// to stop it when the extension host dies. The watchdog is a separate, detached process whose
// stdin is a pipe from the host: it learns process groups through `track <pgid>` /
// `untrack <pgid>` lines and, when that pipe reaches EOF (the host exited or was killed),
// terminates every group still tracked. It reads nothing else and never runs model output.
// Windows (docs/plans/phase-5-windows.md D7, L8): a second source. It learns leaders with their
// start-time windows (`track <pid> <lo> <hi>`, `exit <pid> <lo> <ms>`, `untrack <pid> <lo>`). A
// leader is its pid plus its `lo`, so a later leader that gets an earlier leader's pid is a second
// entry and never replaces or removes the first. On EOF it takes one process snapshot and kills,
// without a tree kill, only pids whose start time matches a tracked leader or a verified
// descendant of one. With no snapshot it kills nothing. It never calls process.kill, starts its
// helpers hidden, and exits within 15 s of EOF.
import { spawn, type ChildProcess } from 'node:child_process';
import {
  SNAPSHOT_ENCODED,
  START_SLACK_MS,
  EXIT_SKEW_MS,
  systemExe,
  WATCHDOG_EXIT_MS,
  WIN_TIMINGS,
  WIN_WALK_SOURCE,
} from './winTree';

/** Watchdog program, run as `<node> -e WATCHDOG_SOURCE`. Plain JavaScript, no dependencies. */
export const WATCHDOG_SOURCE = `
const tracked = new Set();
let buffer = '';
const killAll = (signal) => {
  for (const pgid of tracked) {
    try { process.kill(-pgid, signal); } catch { try { process.kill(pgid, signal); } catch {} }
  }
};
const anyAlive = () => {
  for (const pgid of tracked) {
    try { process.kill(-pgid, 0); return true; } catch (err) { if (err.code === 'EPERM') return true; }
  }
  return false;
};
const finish = () => {
  if (tracked.size === 0) process.exit(0);
  killAll('SIGTERM');
  // Exit as soon as every group is gone; SIGKILL whatever is left after 1.5 s.
  const deadline = Date.now() + 1500;
  const timer = setInterval(() => {
    if (!anyAlive()) { clearInterval(timer); process.exit(0); }
    if (Date.now() >= deadline) { clearInterval(timer); killAll('SIGKILL'); process.exit(0); }
  }, 50);
};
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf('\\n');
  while (newline >= 0) {
    const [command, value] = buffer.slice(0, newline).split(' ');
    buffer = buffer.slice(newline + 1);
    const pgid = Number(value);
    if (Number.isInteger(pgid) && pgid > 1) {
      if (command === 'track') tracked.add(pgid);
      else if (command === 'untrack') tracked.delete(pgid);
    }
    newline = buffer.indexOf('\\n');
  }
});
process.stdin.on('end', finish);
process.stdin.on('error', finish);
`;

/**
 * The win32 watchdog, run as `<node> -e WATCHDOG_WIN32_SOURCE <taskkill> <powershell> <encoded>`:
 * the helper paths and the snapshot's encoded script come as argv; an empty path means the helper
 * is unavailable, and then it kills nothing.
 */
export const WATCHDOG_WIN32_SOURCE = `
const SLACK = ${START_SLACK_MS};
const SKEW = ${EXIT_SKEW_MS};
const [taskkill, powershell, encoded] = process.argv.slice(1);
const { execFile } = require('node:child_process');
const tracked = new Map();
let buffer = '';
${WIN_WALK_SOURCE}
const parse = (text) => {
  const parsed = JSON.parse(text.replace(/^\uFEFF/, '').trim());
  return (Array.isArray(parsed) ? parsed : [parsed]).map((row) => {
    if (!Number.isSafeInteger(row.pid) || !Number.isSafeInteger(row.ppid)) throw new Error('row');
    return { pid: row.pid, ppid: row.ppid, start: typeof row.start === 'number' ? row.start : null };
  });
};
let finishing = false;
const finish = () => {
  if (finishing) return;
  finishing = true;
  if (tracked.size === 0 || !taskkill || !powershell || !encoded) process.exit(0);
  setTimeout(() => process.exit(0), ${WATCHDOG_EXIT_MS});
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'PSMODULEPATH') delete env[key];
  execFile(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { encoding: 'utf8', timeout: ${WIN_TIMINGS.snapshotMs}, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env },
    (error, stdout) => {
      if (error) process.exit(0);
      let rows;
      try { rows = parse(stdout); } catch { process.exit(0); }
      const targets = new Set();
      for (const leader of tracked.values()) {
        const tree = walk(leader, rows, SLACK, SKEW);
        if (tree.alive) targets.add(leader.pid);
        for (const pid of tree.found) targets.add(pid);
      }
      if (targets.size === 0) process.exit(0);
      const args = [];
      for (const pid of targets) args.push('/PID', String(pid));
      args.push('/F');
      execFile(taskkill, args, { timeout: ${WIN_TIMINGS.syncKillMs}, windowsHide: true }, () => process.exit(0));
    });
};
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf('\\n');
  while (newline >= 0) {
    const [command, ...values] = buffer.slice(0, newline).split(' ');
    buffer = buffer.slice(newline + 1);
    const [pid, a, b] = values.map(Number);
    if (Number.isSafeInteger(pid) && pid > 0 && Number.isFinite(a)) {
      const key = pid + ' ' + a;
      if (command === 'track' && Number.isFinite(b) && !tracked.has(key)) tracked.set(key, { pid, lo: a, hi: b });
      else if (command === 'exit' && Number.isFinite(b) && tracked.has(key)) tracked.get(key).exitedAt = b;
      else if (command === 'untrack') tracked.delete(key);
    }
    newline = buffer.indexOf('\\n');
  }
});
process.stdin.on('end', finish);
process.stdin.on('error', finish);
`;

export class Watchdog {
  private child?: ChildProcess;

  /** @param execPath a node-compatible binary; inside VS Code this is the extension host binary. */
  constructor(private readonly execPath: string = process.execPath) {}

  get pid(): number | undefined {
    return this.child?.pid;
  }

  private ensure(): ChildProcess {
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      return this.child;
    }
    const child =
      process.platform === 'win32'
        ? spawn(
            this.execPath,
            [
              '-e',
              WATCHDOG_WIN32_SOURCE,
              systemExe('taskkill.exe') ?? '',
              systemExe('powershell.exe') ?? '',
              SNAPSHOT_ENCODED,
            ],
            {
              // Detached as on POSIX, and hidden with every helper it starts (D7).
              detached: true,
              windowsHide: true,
              stdio: ['pipe', 'ignore', 'ignore'],
              env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            },
          )
        : spawn(this.execPath, ['-e', WATCHDOG_SOURCE], {
            // Own process group: a signal sent to the host's group must not take the watchdog down.
            detached: true,
            stdio: ['pipe', 'ignore', 'ignore'],
            // Inside VS Code, process.execPath is Electron; this makes it behave like node.
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          });
    // Never keep the host alive (review P1-R004): neither the child nor its stdin pipe.
    child.unref();
    (child.stdin as unknown as { unref?: () => void } | null)?.unref?.();
    child.stdin?.on('error', () => undefined);
    this.child = child;
    return child;
  }

  /** POSIX: a process group. win32: a leader with its start-time window (`[lo, hi]`, ms). */
  track(pgid: number, window?: { lo: number; hi: number }): void {
    this.ensure().stdin?.write(
      window && process.platform === 'win32'
        ? `track ${pgid} ${window.lo} ${window.hi}\n`
        : `track ${pgid}\n`,
    );
  }

  /**
   * win32: the leader `pid` started at `lo` exited at `ms`; it stays tracked, so its descendants
   * are swept at EOF.
   */
  exit(pid: number, lo: number, ms: number): void {
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      child.stdin?.write(`exit ${pid} ${lo} ${ms}\n`);
    }
  }

  /** POSIX: a process group. win32: the leader `pgid` started at `lo` (one entry, L8). */
  untrack(pgid: number, lo?: number): void {
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      child.stdin?.write(
        lo !== undefined && process.platform === 'win32'
          ? `untrack ${pgid} ${lo}\n`
          : `untrack ${pgid}\n`,
      );
    }
  }

  /** Closes the pipe; the watchdog then exits (after killing anything still tracked). */
  close(): void {
    this.child?.stdin?.end();
    this.child = undefined;
  }
}
