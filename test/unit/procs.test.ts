// I5 (docs/plans/phase-5-windows.md): the scripts' process helper. The live cases start real
// processes that carry a unique marker and must find them, walk to a grandchild and kill the tree;
// the parsers and the Windows argv are pure and run on every OS, and so do the failure paths, which
// run through an injected tool runner.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WINDOWS_SNAPSHOT_SCRIPT,
  alive,
  commandOf,
  descendantsOf,
  groupOf,
  killTree,
  matching,
  parsePsOutput,
  parseWindowsSnapshot,
  snapshot,
  systemPath,
  taskkillCommand,
  windowsSnapshotCommand,
  type ProcRow,
  type ProcsIo,
  type ToolResult,
} from '../../scripts/lib/procs.mjs';

const TIMEOUT = 10_000;
/**
 * T12, raised by name (E-l): the marker case takes at least five synchronous snapshots on win32
 * (matching twice and more while it polls, commandOf twice), about 1 to 2 s each on the test VM,
 * so 10 s left no margin under load (step 5 verifier finding 8). POSIX keeps 10 s.
 */
const MARKER_TIMEOUT = process.platform === 'win32' ? 20_000 : TIMEOUT;
const started: ChildProcess[] = [];

/** A node process that sleeps; `marker` is in its command line. With `grandchild` it starts a
 * sleeping child of its own and prints that child's pid. */
function sleeper(marker: string, grandchild = false): ChildProcess {
  const code = grandchild
    ? "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }); console.log(c.pid); setTimeout(() => {}, 60000);"
    : 'setTimeout(() => {}, 60000);';
  const child = spawn(process.execPath, ['-e', code, '--', marker], {
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  started.push(child);
  return child;
}

const exited = (child: ChildProcess): Promise<void> =>
  child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise((resolve) => child.once('exit', () => resolve()));

const firstLine = (child: ChildProcess): Promise<string> =>
  new Promise((resolve, reject) => {
    let text = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
      const end = text.indexOf('\n');
      if (end >= 0) resolve(text.slice(0, end).trim());
    });
    child.once('exit', () => reject(new Error('the sleeper exited before it printed')));
  });

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return check();
}

afterEach(() => {
  for (const child of started.splice(0)) child.kill('SIGKILL');
});

describe('script process helper: live (I5)', () => {
  it(
    'a marker process is found, and is gone after its kill',
    async () => {
      const marker = `mpprocs${randomBytes(6).toString('hex')}`;
      expect(matching(marker)).toEqual([]);
      const child = sleeper(marker);
      const pid = child.pid!;
      expect(await waitFor(() => matching(marker).includes(pid), 5000)).toBe(true);
      expect(alive(pid)).toBe(true);
      expect(commandOf(pid)).toContain(marker);
      killTree(pid);
      await exited(child);
      expect(alive(pid)).toBe(false);
      expect(matching(marker)).toEqual([]);
      expect(commandOf(pid)).toBe('');
    },
    MARKER_TIMEOUT,
  );

  it(
    'the snapshot links a grandchild to its leader, and the tree kill reaches it',
    async () => {
      const marker = `mpprocs${randomBytes(6).toString('hex')}`;
      const child = sleeper(marker, true);
      const grandchild = Number(await firstLine(child));
      expect(Number.isInteger(grandchild) && grandchild > 0).toBe(true);
      const rows = snapshot();
      const leader = rows.find((row) => row.pid === child.pid);
      expect(leader?.ppid).toBe(process.pid);
      expect(leader?.start).toEqual(expect.any(Number));
      expect(descendantsOf(child.pid!, rows)).toContain(grandchild);
      killTree(child.pid!);
      await exited(child);
      expect(await waitFor(() => !alive(grandchild), 5000)).toBe(true);
    },
    TIMEOUT,
  );
});

describe('script process helper: parsers (I5)', () => {
  it('reads ps output, a command line with spaces and an empty one', () => {
    const text = [
      '    1     0     1 Thu Nov 12 07:34:06 2026     /sbin/launchd',
      '  549     1   549 Thu Nov  5 07:35:19 2026     /usr/libexec/UserEventAgent (System)',
      '  700   549   700 Fri Nov 13 10:00:00 2026 ',
      '',
    ].join('\n');
    const rows = parsePsOutput(text);
    expect(rows.map((row) => [row.pid, row.ppid, row.pgid, row.command])).toEqual([
      [1, 0, 1, '/sbin/launchd'],
      [549, 1, 549, '/usr/libexec/UserEventAgent (System)'],
      [700, 549, 700, ''],
    ]);
    expect(rows[1]!.start).toBe(new Date(2026, 10, 5, 7, 35, 19).getTime());
  });

  it('a ps line of another shape throws instead of reading as nothing', () => {
    expect(() => parsePsOutput('PID PPID COMMAND\n')).toThrow('unexpected ps output');
  });

  it('a raw newline inside an argument continues the previous command line', () => {
    const text = [
      '  800     1   800 Fri Nov 13 10:00:00 2026 node -e x',
      '// second line of the script',
      '  801     1   801 Fri Nov 13 10:00:01 2026 /bin/sleep 9',
    ].join('\n');
    expect(parsePsOutput(text).map((row) => [row.pid, row.command])).toEqual([
      [800, 'node -e x\n// second line of the script'],
      [801, '/bin/sleep 9'],
    ]);
  });

  it('reads the Windows snapshot: a list, one object, a BOM, a null command line', () => {
    const json = JSON.stringify([
      { pid: 4, ppid: 0, start: null, exe: null, command: null },
      {
        pid: 5120,
        ppid: 4,
        start: 1794543154123,
        exe: 'C:\\Program Files\\nodejs\\node.exe',
        command: '"C:\\Program Files\\nodejs\\node.exe" -e x -- mpsmokeabc',
      },
    ]);
    expect(parseWindowsSnapshot(`\uFEFF${json}\r\n`)).toEqual([
      { pid: 4, ppid: 0, pgid: null, start: null, exe: null, command: null },
      {
        pid: 5120,
        ppid: 4,
        pgid: null,
        start: 1794543154123,
        exe: 'C:\\Program Files\\nodejs\\node.exe',
        command: '"C:\\Program Files\\nodejs\\node.exe" -e x -- mpsmokeabc',
      },
    ]);
    expect(parseWindowsSnapshot('{"pid":8,"ppid":4,"start":5,"exe":null}')).toHaveLength(1);
  });

  it('an empty or malformed Windows snapshot throws', () => {
    expect(() => parseWindowsSnapshot('  \r\n')).toThrow('printed nothing');
    expect(() => parseWindowsSnapshot('[{"pid":"8","ppid":4}]')).toThrow('integer pid');
    expect(() => parseWindowsSnapshot('[null]')).toThrow('not an object');
    expect(() => parseWindowsSnapshot('Get-CimInstance : Access denied')).toThrow();
  });
});

describe('script process helper: Windows commands (I5)', () => {
  const env = { SystemRoot: 'C:\\Windows' };

  it('the snapshot is Windows PowerShell by absolute path with the constant script', () => {
    const [exe, args] = windowsSnapshotCommand(env);
    expect(exe).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(args.slice(0, 4)).toEqual([
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
    ]);
    expect(Buffer.from(args[4]!, 'base64').toString('utf16le')).toBe(WINDOWS_SNAPSHOT_SCRIPT);
    expect(WINDOWS_SNAPSHOT_SCRIPT).toContain('Win32_Process');
    // (after step 7, M7) No output encoding, which Constrained Language Mode cannot set: non-ASCII
    // characters leave as JSON escapes (powershellClm.test.ts).
    expect(WINDOWS_SNAPSHOT_SCRIPT).not.toContain('OutputEncoding');
    expect(WINDOWS_SNAPSHOT_SCRIPT).toContain("'\\u{0:x4}' -f");
  });

  it('a tree kill is taskkill by absolute path with /T /F', () => {
    expect(taskkillCommand(5120, env)).toEqual([
      'C:\\Windows\\System32\\taskkill.exe',
      ['/PID', '5120', '/T', '/F'],
    ]);
    expect(() => taskkillCommand(0, env)).toThrow('not a pid');
  });

  it('a SystemRoot that is not a drive path gives no command', () => {
    for (const SystemRoot of ['\\\\srv\\share\\Windows', 'Windows', '']) {
      expect(() => systemPath(['taskkill.exe'], { SystemRoot })).toThrow('not a drive path');
    }
    expect(systemPath(['x.exe'], { SystemRoot: 'D:\\Win\\' })).toBe('D:\\Win\\System32\\x.exe');
  });
});

describe('script process helper: a failing tool is an error, never "none" (I5)', () => {
  type Run = NonNullable<ProcsIo['run']>;
  type Call = { command: string; args: string[]; options: Parameters<Run>[2] };

  /** A runner that records each call and gives back `result`. */
  function fake(result: Partial<ToolResult>): { io: ProcsIo; calls: Call[] } {
    const calls: Call[] = [];
    const run: Run = (command, args, options) => {
      calls.push({ command, args, options });
      return { status: null, signal: null, stdout: '', ...result };
    };
    return { io: { run, platform: 'darwin' }, calls };
  }

  const spawnError = (code: string): Error & { code: string } =>
    Object.assign(new Error(`spawn ${code}`), { code });

  it('a missing binary throws', () => {
    const missing = `/no/such/dir-${randomBytes(4).toString('hex')}/tool`;
    const io: ProcsIo = {
      platform: 'darwin',
      run: (_command, args, options) => spawnSync(missing, args, options),
    };
    expect(() => matching('x', io)).toThrow('pgrep could not run (ENOENT)');
    expect(() => snapshot(io)).toThrow('ps could not run (ENOENT)');
    expect(() => groupOf(1, io)).toThrow('ps could not run (ENOENT)');
    expect(() => commandOf(1, io)).toThrow('ps could not run (ENOENT)');
  });

  it('a run error throws, also when a status came with it', () => {
    for (const status of [null, 0, 1]) {
      const { io } = fake({ status, signal: 'SIGTERM', error: spawnError('ETIMEDOUT') });
      expect(() => matching('x', io), String(status)).toThrow('pgrep could not run (ETIMEDOUT)');
      expect(() => snapshot(io), String(status)).toThrow('ps could not run (ETIMEDOUT)');
      expect(() => groupOf(1, io), String(status)).toThrow('ps could not run (ETIMEDOUT)');
      expect(() => commandOf(1, io), String(status)).toThrow('ps could not run (ETIMEDOUT)');
    }
  });

  it('pgrep: status 1 means none; any other non-zero status throws', () => {
    expect(matching('x', fake({ status: 1 }).io)).toEqual([]);
    expect(() => matching('x', fake({ status: 2 }).io)).toThrow('pgrep failed with status 2');
    expect(() => matching('x', fake({ status: 3 }).io)).toThrow('pgrep failed with status 3');
    expect(() => matching('x', fake({ status: null, signal: 'SIGKILL' }).io)).toThrow(
      'pgrep failed with status SIGKILL',
    );
    const { io, calls } = fake({ status: 0, stdout: `41\n${process.pid}\n42\n` });
    expect(matching('mp-marker', io)).toEqual([41, 42]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe('pgrep');
    expect(calls[0]!.args).toEqual(['-f', 'mp-marker']);
    expect(calls[0]!.options.env?.LC_ALL).toBe('C');
    expect(calls[0]!.options).not.toHaveProperty('shell');
  });

  it('ps -p: status 1 means the pid is gone; any other non-zero status throws', () => {
    expect(groupOf(7, fake({ status: 1 }).io)).toBe(undefined);
    expect(commandOf(7, fake({ status: 1 }).io)).toBe('');
    expect(() => groupOf(7, fake({ status: 2 }).io)).toThrow('ps failed with status 2');
    expect(() => commandOf(7, fake({ status: 2 }).io)).toThrow('ps failed with status 2');
    expect(groupOf(7, fake({ status: 0, stdout: '  700\n' }).io)).toBe(700);
    expect(commandOf(7, fake({ status: 0, stdout: '/bin/sleep 9\n' }).io)).toBe('/bin/sleep 9');
  });

  it('ps -A: an empty list (status 1) or any other non-zero status throws', () => {
    expect(() => snapshot(fake({ status: 1 }).io)).toThrow('ps listed no process');
    expect(() => snapshot(fake({ status: 2 }).io)).toThrow('ps failed with status 2');
    const line = '  800     1   800 Fri Nov 13 10:00:00 2026 /bin/sleep 9\n';
    const { io, calls } = fake({ status: 0, stdout: line });
    expect(snapshot(io).map((row) => [row.pid, row.command])).toEqual([[800, '/bin/sleep 9']]);
    expect(calls[0]!.args).toEqual(['-A', '-ww', '-o', 'pid=,ppid=,pgid=,lstart=,command=']);
  });

  it('Windows tree kill: taskkill status 0 and 128 pass; any other status or a run error throws', () => {
    const env = { SystemRoot: 'C:\\Windows' };
    const windows = (result: Partial<ToolResult>) => {
      const { io, calls } = fake(result);
      return { io: { ...io, platform: 'win32' as const, env }, calls };
    };
    for (const status of [0, 128]) {
      const { io, calls } = windows({ status });
      expect(() => killTree(5120, io), String(status)).not.toThrow();
      expect(calls.map((call) => [call.command, call.args])).toEqual([
        ['C:\\Windows\\System32\\taskkill.exe', ['/PID', '5120', '/T', '/F']],
      ]);
      expect(calls[0]!.options.windowsHide).toBe(true);
      expect(calls[0]!.options).not.toHaveProperty('shell');
    }
    for (const status of [1, 255]) {
      expect(() => killTree(5120, windows({ status }).io)).toThrow(
        `taskkill failed with status ${status}`,
      );
    }
    expect(() => killTree(5120, windows({ status: null, signal: 'SIGTERM' }).io)).toThrow(
      'taskkill failed with status SIGTERM',
    );
    expect(() => killTree(5120, windows({ status: 0, error: spawnError('ENOENT') }).io)).toThrow(
      'taskkill could not run (ENOENT)',
    );
  });
});

describe('script process helper: the walk (I5)', () => {
  const row = (pid: number, ppid: number, start: number | null): ProcRow => ({
    pid,
    ppid,
    pgid: null,
    start,
    exe: null,
    command: null,
  });

  it('nearest first, through every level', () => {
    const rows = [row(10, 1, 100), row(20, 10, 110), row(30, 20, 120), row(21, 10, 111)];
    expect(descendantsOf(10, rows)).toEqual([20, 21, 30]);
  });

  it('a process that predates its named parent is a stranger (a reused pid)', () => {
    const rows = [row(10, 1, 500), row(20, 10, 400), row(30, 20, 600)];
    expect(descendantsOf(10, rows)).toEqual([]);
  });

  it('a dead root is walked from its recorded start time', () => {
    const rows = [row(20, 10, 400), row(21, 10, 600)];
    expect(descendantsOf(10, rows, { start: 500 })).toEqual([21]);
    expect(descendantsOf(10, rows)).toEqual([20, 21]);
  });

  it('a cycle stops the walk', () => {
    const rows = [row(10, 30, null), row(20, 10, null), row(30, 20, null)];
    expect(descendantsOf(10, rows)).toEqual([20, 30]);
  });
});
