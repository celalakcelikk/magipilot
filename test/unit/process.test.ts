import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as nodeFs from 'node:fs';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { ClaudeCliBackend } from '../../src/core/backends/claudeCli';
import type { CliResolution } from '../../src/core/process/cliResolve';
import {
  isGroupAlive,
  leaveDirToSweep,
  leftoverDirs,
  makeEmptyDir,
  ProcessRegistry,
  removeDir,
  SHUTDOWN_DIRS_MS,
  stopWithin,
  type CommandResolver,
  type FoldersLeftReport,
  type LeakReport,
} from '../../src/core/process/runner';
import {
  CLI_FOLDERS_LEFT,
  CLI_LEAK,
  cliFoldersLeftLog,
  cliLeakLog,
} from '../../src/core/process/leakLog';
import { WATCHDOG_WIN32_SOURCE } from '../../src/core/process/watchdog';
import * as winTree from '../../src/core/process/winTree';
import {
  killTreesSync,
  systemExe,
  takeSnapshot,
  treeKillMode,
  type SnapshotRow,
} from '../../src/core/process/winTree';
import { formatLogLine } from '../../src/ui/logFormat';
import { fakeCliCommand } from '../../scripts/lib/fakeCli.mjs';
import { alive, killTree as killTreeByPid, matching } from '../../scripts/lib/procs.mjs';

// T12: every test here may start a process; a snapshot costs about 1 s on the test VM.
vi.setConfig({ testTimeout: 10_000 });

// `spawn` and `spawnSync` are passthrough spies: the tests below that start real processes get the
// real ones; the resolver tests (R3, R4) hand the registry a fake child that never ran, and the
// bookkeeping tests read the arguments of the sync tree kill.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn), spawnSync: vi.fn(actual.spawnSync) };
});
// The async taskkill call (D4, D5) is a passthrough spy too, so a fake-child test can see whether it
// started and give it a report; no constructor seam is added for it (E-c).
vi.mock('../../src/core/process/winTree', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/process/winTree')>();
  return { ...actual, killAsync: vi.fn(actual.killAsync) };
});
// `rmSync` is a passthrough spy too (round 22, WIN-DISPOSE-BUDGET-1): the busy-folder cases of L7
// hand it a fake disk on which some folders cannot be removed; every other test gets the real one.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, rmSync: vi.fn(actual.rmSync) };
});
const spawnSpy = vi.mocked(childProcess.spawn);
const spawnSyncSpy = vi.mocked(childProcess.spawnSync);
const killAsyncSpy = vi.mocked(winTree.killAsync);
const rmSyncSpy = vi.mocked(nodeFs.rmSync);
beforeEach(async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  spawnSpy.mockReset();
  spawnSpy.mockImplementation(actual.spawn);
  spawnSyncSpy.mockReset();
  spawnSyncSpy.mockImplementation(actual.spawnSync);
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
  rmSyncSpy.mockReset();
  rmSyncSpy.mockImplementation(fs.rmSync);
  const tree = await vi.importActual<typeof import('../../src/core/process/winTree')>(
    '../../src/core/process/winTree',
  );
  killAsyncSpy.mockReset();
  killAsyncSpy.mockImplementation(tree.killAsync);
});

const node = process.execPath;

const registries: ProcessRegistry[] = [];
function newRegistry(): ProcessRegistry {
  const registry = new ProcessRegistry();
  registries.push(registry);
  return registry;
}
function newRegistryWith(
  options: ConstructorParameters<typeof ProcessRegistry>[0],
): ProcessRegistry {
  const registry = new ProcessRegistry(options);
  registries.push(registry);
  return registry;
}

const PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform')!;
function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...PLATFORM, value: platform });
}

afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
  Object.defineProperty(process, 'platform', PLATFORM);
  vi.restoreAllMocks();
});

/**
 * Whether the group is gone within `withinMs`. A group member just sent SIGKILL can still answer
 * `kill(-pgid, 0)` for a moment on Linux, until it dies and init reaps it (the first public CI run
 * failed on the immediate check). A real leak, a `sleep 30`, outlives the wait.
 */
async function groupGone(pid: number, withinMs = 2000): Promise<boolean> {
  for (const end = Date.now() + withinMs; Date.now() < end;) {
    if (!isGroupAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return !isGroupAlive(pid);
}

describe('ProcessRegistry', () => {
  it('collects stdout lines and the exit code', async () => {
    const registry = newRegistry();
    const lines: string[] = [];
    const handle = registry.start(node, ['-e', 'console.log("a"); console.log("b")'], {
      cwd: process.cwd(),
      onLine: (line) => lines.push(line),
    });
    const result = await handle.done;
    expect(result.exitCode).toBe(0);
    expect(lines).toEqual(['a', 'b']);
    expect(registry.leakedPids()).toEqual([]);
  });

  it('passes stdin through and closes it', async () => {
    const registry = newRegistry();
    const lines: string[] = [];
    const handle = registry.start(
      node,
      [
        '-e',
        'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(s.toUpperCase()))',
      ],
      { cwd: process.cwd(), onLine: (line) => lines.push(line) },
    );
    handle.end('prompt');
    await handle.done;
    expect(lines).toEqual(['PROMPT']);
  });

  // T4: these two need `sh` and process groups; on win32 the tree tests below stand in for them.
  it.skipIf(process.platform === 'win32')(
    'kills the whole process group on timeout, grandchildren included',
    async () => {
      const registry = newRegistry();
      const handle = registry.start('sh', ['-c', 'sleep 30 & sleep 30'], {
        cwd: process.cwd(),
        timeoutMs: 300,
      });
      const result = await handle.done;
      expect(result.timedOut).toBe(true);
      expect(await groupGone(handle.pid!)).toBe(true);
      expect(registry.leakedPids()).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'reaps a descendant that keeps the pipes open after the leader exits (review P0-I004)',
    async () => {
      const registry = newRegistry();
      const startedAt = Date.now();
      // The leader exits at once; the background sleep inherits stdout and would keep 'close'
      // pending for 30 s if only the leader were watched.
      const handle = registry.start('sh', ['-c', 'sleep 30 & exit 0'], { cwd: process.cwd() });
      const result = await handle.done;
      expect(result.exitCode).toBe(0);
      expect(Date.now() - startedAt).toBeLessThan(10_000);
      expect(await groupGone(handle.pid!)).toBe(true);
      expect(registry.leakedPids()).toEqual([]);
    },
  );

  it('stopWithin kills a process that does not exit within the grace time', async () => {
    const registry = newRegistry();
    const handle = registry.start(node, ['-e', 'setTimeout(() => {}, 30000)'], {
      cwd: process.cwd(),
    });
    const startedAt = Date.now();
    const result = await stopWithin(handle, 200);
    expect(Date.now() - startedAt).toBeLessThan(5000);
    if (process.platform === 'win32') {
      // A Windows kill reports no signal (§3.1, WIN-004): the result says it was killed.
      expect(result.killed).toBe(true);
      expect(result.exitCode).toBe(1);
      expect(result.signal).toBeNull();
      expect(alive(handle.pid!)).toBe(false);
    } else {
      expect(result.signal).not.toBeNull();
    }
    expect(registry.leakedPids()).toEqual([]);
  });

  it('kills on abort and via killAll', async () => {
    const registry = newRegistry();
    const controller = new AbortController();
    const aborted = registry.start(node, ['-e', 'setTimeout(() => {}, 30000)'], {
      cwd: process.cwd(),
      signal: controller.signal,
    });
    const other = registry.start(node, ['-e', 'setTimeout(() => {}, 30000)'], {
      cwd: process.cwd(),
    });
    controller.abort();
    expect((await aborted.done).aborted).toBe(true);
    registry.killAll();
    await other.done;
    expect(registry.startedCount).toBe(2);
    expect(registry.leakedPids()).toEqual([]);
    // phase-5-linux D7: every started group is listed, dead ones included, as a copy.
    const groups = registry.startedGroups();
    expect(groups).toEqual([aborted.pid, other.pid]);
    groups.pop();
    expect(registry.startedGroups()).toHaveLength(2);
  });

  it('keeps a process waiting while stdin stays open (the Codex hang the AGENTS rule guards against)', async () => {
    const registry = newRegistry();
    const handle = registry.start(
      node,
      ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0))'],
      {
        cwd: process.cwd(),
      },
    );
    let exited = false;
    void handle.done.then(() => {
      exited = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(exited).toBe(false);
    handle.end();
    expect((await handle.done).exitCode).toBe(0);
  });
});

describe('ProcessRegistry disposal (inspection P4M-RI002)', () => {
  it('starts nothing after dispose()', () => {
    const disposed = new ProcessRegistry();
    disposed.dispose();
    expect(() => disposed.start('true', [], { cwd: tmpdir() })).toThrow(/disposed/);
  });
});

// --- R3, R4: the resolver inside start, and spawn errors (docs/plans/phase-5-windows.md §5.3) ---

/** A child that never ran: its pid is impossible or absent, so no process call reaches a real pid. */
type FakeChild = EventEmitter & {
  pid: number | undefined;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
};
function fakeChild(pid?: number): FakeChild {
  return Object.assign(new EventEmitter(), {
    pid,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
}
function useFake(child: FakeChild): void {
  spawnSpy.mockImplementationOnce((() => child) as unknown as typeof childProcess.spawn);
}
/** process.kill is stubbed in every test that hands out a pid, so no signal leaves the test. */
function stubKill(): void {
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
  });
}

/** A resolver that records what it is asked and answers from a table. */
class TableResolver implements CommandResolver {
  readonly asked: string[] = [];
  readonly forgotten: string[] = [];
  constructor(private readonly answer: (configured: string) => CliResolution) {}
  resolve(configured: string): CliResolution {
    this.asked.push(configured);
    return this.answer(configured);
  }
  forget(configured: string): void {
    this.forgotten.push(configured);
  }
}

/** A resolver that accepts every value as written. */
function passthrough(): TableResolver {
  return new TableResolver((configured) => ({ ok: true, command: configured }));
}

/** An error whose text names a path and an argument (rule 7: never copied into a result). */
function spawnError(code: unknown, syscall = 'spawn'): Error {
  return Object.assign(
    new Error(`spawn C:\\Users\\USER\\secret-dir\\claude.exe --token=x ${String(code)}`),
    {
      code,
      syscall,
      path: 'C:\\Users\\USER\\secret-dir\\claude.exe',
    },
  );
}

const NEVER_STARTED_TAIL = /^spawn [A-Z0-9_]+$|^$/;

describe('runner: the resolver inside start (R3, E-a)', () => {
  it('win32 with the windows option: the resolved command is spawned; the setting string is what the resolver sees', async () => {
    setPlatform('win32');
    const resolver = new TableResolver(() => ({
      ok: true,
      command: 'C:\\tools\\claude.exe',
      source: 'path',
    }));
    const registry = newRegistryWith({ watchdog: false, resolver });
    stubKill();
    const child = fakeChild(999_999_991);
    useFake(child);
    const handle = registry.start('claude', ['--version'], { cwd: tmpdir() });
    expect(resolver.asked).toEqual(['claude']);
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [command, args, options] = spawnSpy.mock.calls[0]! as unknown as [
      string,
      string[],
      Record<string, unknown>,
    ];
    expect(command).toBe('C:\\tools\\claude.exe');
    expect(args).toStrictEqual(['--version']);
    expect('shell' in options).toBe(false);
    child.emit('close', 0, null);
    expect((await handle.done).exitCode).toBe(0);
  });

  it('win32 with the windows option: a refused command starts nothing and gives the never-started handle', async () => {
    setPlatform('win32');
    for (const reason of [
      'not-found',
      'relative-path',
      'network-path',
      'unsupported-type',
      'unsupported-launcher',
      'not-executable',
    ] as const) {
      const resolver = new TableResolver(() => ({ ok: false, reason }));
      const registry = newRegistryWith({ resolver });
      spawnSpy.mockClear();
      const handle = registry.start('claude', [], { cwd: tmpdir(), timeoutMs: 50 });
      expect(spawnSpy, reason).not.toHaveBeenCalled();
      expect(handle.pid, reason).toBeUndefined();
      handle.write('x');
      handle.end('y');
      handle.kill();
      expect(await handle.done, reason).toEqual({
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: false,
        stderrTail: '',
      });
      expect(registry.startedCount, reason).toBe(0);
      expect(registry.watchdogPid, reason).toBeUndefined();
      expect(registry.leakedPids(), reason).toEqual([]);
    }
  });

  it('the disposed check comes before the resolver', () => {
    setPlatform('win32');
    const resolver = new TableResolver(() => ({ ok: false, reason: 'not-found' }));
    const registry = newRegistryWith({ resolver });
    registry.dispose();
    expect(() => registry.start('claude', [], { cwd: tmpdir() })).toThrow(/disposed/);
    expect(resolver.asked).toEqual([]);
  });
});

describe('runner: a spawn error never reaches the result as text (R4, E-b)', () => {
  for (const platform of ['win32', 'darwin', 'linux'] as const) {
    it(`${platform}: a spawn that throws {syscall: spawn, code} gives the never-started handle with exactly "spawn <CODE>"`, async () => {
      setPlatform(platform);
      for (const code of ['EINVAL', 'UNKNOWN', 'E2BIG', 'EACCES']) {
        const resolver = new TableResolver((configured) => ({ ok: true, command: configured }));
        const registry = newRegistryWith({ resolver });
        spawnSpy.mockImplementationOnce(() => {
          throw spawnError(code);
        });
        const handle = registry.start('claude', [], { cwd: tmpdir() });
        expect(handle.pid).toBeUndefined();
        const result = await handle.done;
        expect(result).toEqual({
          exitCode: null,
          signal: null,
          timedOut: false,
          aborted: false,
          stderrTail: `spawn ${code}`,
        });
        expect(resolver.forgotten).toEqual(['claude']);
        expect(registry.startedCount).toBe(0);
        expect(registry.watchdogPid).toBeUndefined();
      }
      // A string code that is not a code word (lower case, a path, empty) is never copied (A13).
      for (const code of ['enoent', 'C:\\Users\\USER\\x', '']) {
        const resolver = new TableResolver((configured) => ({ ok: true, command: configured }));
        const registry = newRegistryWith({ resolver });
        spawnSpy.mockImplementationOnce(() => {
          throw spawnError(code);
        });
        const result = await registry.start('claude', [], { cwd: tmpdir() }).done;
        expect(result.exitCode, code).toBeNull();
        expect(result.stderrTail, code).toBe('');
        expect(resolver.forgotten, code).toEqual(['claude']);
      }
    });
  }

  it('a thrown error that is not a spawn error is rethrown', () => {
    setPlatform('win32');
    for (const error of [
      new TypeError('bad argument'),
      spawnError('EINVAL', 'read'),
      spawnError(-4071),
      spawnError(undefined),
    ]) {
      const registry = newRegistryWith({ watchdog: false, resolver: passthrough() });
      spawnSpy.mockImplementationOnce(() => {
        throw error;
      });
      expect(() => registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir() })).toThrow(error);
    }
  });

  it('a syscall that only starts with "spawn" (spawnSync puts the path there, M6) counts, and is never printed', async () => {
    setPlatform('win32');
    const registry = newRegistryWith({ watchdog: false, resolver: passthrough() });
    spawnSpy.mockImplementationOnce(() => {
      throw spawnError('UNKNOWN', 'spawnSync C:\\Users\\USER\\stub.exe');
    });
    const handle = registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir() });
    expect((await handle.done).stderrTail).toBe('spawn UNKNOWN');
  });

  for (const platform of ['win32', 'darwin'] as const) {
    it(`${platform}: an 'error' event before the start writes exactly "spawn <CODE>", or nothing with no string code`, async () => {
      setPlatform(platform);
      for (const [code, tail] of [
        ['ENOENT', 'spawn ENOENT'],
        ['EACCES', 'spawn EACCES'],
        [undefined, ''],
        [-2, ''],
        ['enoent', ''],
        ['C:\\Users\\USER\\x', ''],
        ['', ''],
      ] as const) {
        const resolver = new TableResolver((configured) => ({ ok: true, command: configured }));
        const registry = newRegistryWith({ watchdog: false, resolver });
        const child = fakeChild();
        useFake(child);
        const handle = registry.start('claude', [], { cwd: tmpdir() });
        child.stderr.write('fake stderr');
        await new Promise((resolve) => setImmediate(resolve));
        child.emit('error', spawnError(code));
        const result = await handle.done;
        expect(result.exitCode).toBeNull();
        expect(result.signal).toBeNull();
        expect(result.stderrTail).toBe(tail);
        expect(result.stderrTail).toMatch(NEVER_STARTED_TAIL);
        expect(resolver.forgotten).toEqual(['claude']);
      }
    });
  }

  for (const platform of ['darwin', 'linux'] as const) {
    it(`${platform}: an 'error' event on a started child ends the call as today and writes nothing`, async () => {
      setPlatform(platform);
      stubKill();
      const resolver = new TableResolver((configured) => ({ ok: true, command: configured }));
      const registry = newRegistryWith({ watchdog: false, resolver });
      const child = fakeChild(999_999_992);
      useFake(child);
      const handle = registry.start('claude', [], { cwd: tmpdir() });
      child.emit('error', Object.assign(new Error('read EIO C:\\Users\\USER\\x'), { code: 'EIO' }));
      const result = await handle.done;
      expect(result.exitCode).toBeNull();
      expect(result.signal).toBeNull();
      expect(result.stderrTail).toBe('');
      expect(resolver.forgotten).toEqual([]);
    });
  }

  it("win32: an 'error' event on a started child does not end the call; 'close' does", async () => {
    setPlatform('win32');
    stubKill();
    const resolver = new TableResolver((configured) => ({ ok: true, command: configured }));
    const registry = newRegistryWith({ watchdog: false, resolver });
    const child = fakeChild(999_999_993);
    useFake(child);
    const handle = registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir() });
    let ended = false;
    void handle.done.then(() => {
      ended = true;
    });
    child.emit('error', Object.assign(new Error('kill EPERM C:\\x'), { code: 'EPERM' }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ended).toBe(false);
    child.emit('close', 3, null);
    const result = await handle.done;
    expect(result.exitCode).toBe(3);
    expect(result.stderrTail).toBe('');
    expect(resolver.forgotten).toEqual([]);
  });
});

describe('log payload: onNotStarted (A13, step 4 part)', () => {
  it('gets exactly [reason, name], once per value and reason; the name comes from a bare default only', () => {
    setPlatform('win32');
    const calls: unknown[][] = [];
    const reasons: Record<string, CliResolution> = {
      claude: { ok: false, reason: 'not-found' },
      codex: { ok: false, reason: 'not-found' },
      'C:\\x\\claude.exe': { ok: false, reason: 'not-executable' },
      'run.bat': { ok: false, reason: 'unsupported-type' },
      Claude: { ok: false, reason: 'not-found' },
    };
    let codexReason: CliResolution = { ok: false, reason: 'not-found' };
    const resolver = new TableResolver((configured) =>
      configured === 'codex' ? codexReason : reasons[configured]!,
    );
    const registry = newRegistryWith({
      watchdog: false,
      resolver,
      onNotStarted: (...args: unknown[]) => calls.push(args),
    });
    // A default name in another letter case is not a bare default name for the log (R3): 'other'.
    for (const configured of [
      'claude',
      'claude',
      'codex',
      'C:\\x\\claude.exe',
      'run.bat',
      'Claude',
    ]) {
      registry.start(configured, [], { cwd: tmpdir() });
    }
    codexReason = { ok: false, reason: 'unsupported-launcher' };
    registry.start('codex', [], { cwd: tmpdir() });
    registry.start('codex', [], { cwd: tmpdir() });
    expect(calls).toEqual([
      ['not-found', 'claude'],
      ['not-found', 'codex'],
      ['not-executable', 'other'],
      ['unsupported-type', 'other'],
      ['not-found', 'other'],
      ['unsupported-launcher', 'codex'],
    ]);
    expect(spawnSpy).not.toHaveBeenCalled();
  });
});

describe('log payload: a never-started handle (A13)', () => {
  it('its stderrTail is "spawn <CODE>" or empty, whether refused, thrown at spawn or failed by an error event before the start', async () => {
    for (const platform of ['win32', 'darwin'] as const) {
      setPlatform(platform);
      const tails: string[] = [];
      const refused = newRegistryWith({
        watchdog: false,
        resolver: new TableResolver(() => ({ ok: false, reason: 'not-found' })),
      });
      tails.push((await refused.start('claude', [], { cwd: tmpdir() }).done).stderrTail);
      // A code that is not a code word (lower case, a path, empty, with a path after it) is
      // never copied; nor is a code that is not a string.
      for (const code of ['EINVAL', 'enoent', 'C:\\Users\\USER\\secret-dir', '', 'EINVAL C:\\x']) {
        const registry = newRegistryWith({
          watchdog: false,
          resolver: passthrough(),
        });
        spawnSpy.mockImplementationOnce(() => {
          throw spawnError(code);
        });
        tails.push((await registry.start('claude', [], { cwd: tmpdir() }).done).stderrTail);
      }
      for (const code of ['ENOENT', 'enoent', 'C:\\Users\\USER\\secret-dir', '', undefined, -2]) {
        const registry = newRegistryWith({
          watchdog: false,
          resolver: passthrough(),
        });
        const child = fakeChild();
        useFake(child);
        const handle = registry.start('claude', [], { cwd: tmpdir() });
        child.stderr.write('C:\\Users\\USER\\secret-dir fake stderr');
        await new Promise((resolve) => setImmediate(resolve));
        child.emit('error', spawnError(code));
        tails.push((await handle.done).stderrTail);
      }
      for (const tail of tails) expect(tail, platform).toMatch(NEVER_STARTED_TAIL);
      expect(tails, platform).toEqual([
        '',
        'spawn EINVAL',
        '',
        '',
        '',
        '',
        'spawn ENOENT',
        '',
        '',
        '',
        '',
        '',
      ]);
    }
  });
});

// --- L1 to L7 on win32 (docs/plans/phase-5-windows.md §5.4, T4) -------------------------------

const onWin32 = process.platform === 'win32';
const SPAWN = "const { spawn } = require('node:child_process');";
const SLEEPER = "['-e', 'setTimeout(() => {}, 60000)']";
/** A leader with a detached grandchild whose stdio is ignored; it reports the pid and waits. */
const TREE_IGNORE = `${SPAWN}
const g = spawn(process.execPath, ${SLEEPER}, { detached: true, stdio: 'ignore', windowsHide: true });
g.unref();
console.log('G ' + g.pid);
setInterval(() => {}, 1000);`;
/** A leader, its child and that child's own child, none detached. */
const TREE_THREE = `${SPAWN}
const inner = ${JSON.stringify(`${SPAWN} const g = spawn(process.execPath, ${SLEEPER}, { stdio: 'ignore', windowsHide: true }); console.log('G ' + g.pid); setInterval(() => {}, 1000);`)};
const c = spawn(process.execPath, ['-e', inner], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
console.log('C ' + c.pid);
setInterval(() => {}, 1000);`;
/** A detached grandchild holds the leader's stdout and stderr; the leader exits with 7. */
const ORPHAN = `${SPAWN}
const g = spawn(process.execPath, ${SLEEPER}, { detached: true, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
g.unref();
console.log('G ' + g.pid);
setTimeout(() => process.exit(7), 100);`;
/** The leader starts B; B starts a detached C that inherits the leader's stdout; B exits. */
const INTERMEDIATE = `${SPAWN}
const inner = ${JSON.stringify(`${SPAWN} const c = spawn(process.execPath, ${SLEEPER}, { detached: true, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true }); c.unref(); console.log('C ' + c.pid); setTimeout(() => process.exit(0), 100);`)};
const b = spawn(process.execPath, ['-e', inner], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
console.log('B ' + b.pid);
setInterval(() => {}, 1000);`;

/** The pids a leader script reported, by role letter. */
function reporter(): { onLine: (line: string) => void; pid: (role: string) => Promise<number> } {
  const pids = new Map<string, number>();
  return {
    onLine: (line) => {
      const match = /^([A-Z]) (\d+)$/.exec(line.trim());
      if (match) pids.set(match[1]!, Number(match[2]));
    },
    pid: async (role) => {
      for (const end = Date.now() + 5000; Date.now() < end;) {
        const found = pids.get(role);
        if (found !== undefined) return found;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`no ${role} pid reported`);
    },
  };
}

/** True once `pid` is gone, polled for up to `ms` (I5's liveness check). */
async function goneWithin(pid: number, ms = 2000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return !alive(pid);
}

/** The registry's win32 watchdog child, from the spawn spy (it starts at the first `track`). */
function watchdogChild(): childProcess.ChildProcess {
  const index = spawnSpy.mock.calls.findIndex(
    (call) => (call[1] as unknown as string[] | undefined)?.[1] === WATCHDOG_WIN32_SOURCE,
  );
  expect(index, 'premise: the watchdog runs').toBeGreaterThanOrEqual(0);
  return spawnSpy.mock.results[index]!.value as childProcess.ChildProcess;
}

/** What the registry wrote to its watchdog (win32 protocol lines), from the spawn spy. */
function watchdogLines(): string[] {
  const lines: string[] = [];
  spawnSpy.mock.calls.forEach((call, index) => {
    const args = call[1] as unknown as string[] | undefined;
    if (args?.[1] !== WATCHDOG_WIN32_SOURCE) return;
    const stdin = (spawnSpy.mock.results[index]?.value as childProcess.ChildProcess).stdin!;
    const write = stdin.write.bind(stdin) as (...all: unknown[]) => boolean;
    stdin.write = ((chunk: string, ...rest: unknown[]) => {
      lines.push(...String(chunk).split('\n').filter(Boolean));
      return write(chunk, ...rest);
    }) as typeof stdin.write;
  });
  return lines;
}

/**
 * Whether the registry sent any `untrack` line for `pid`, with or without the `lo` that names one
 * leader (L5, L8): a check for one exact line would pass whatever else was sent.
 */
function untracked(lines: string[], pid: number): boolean {
  return lines.some((line) => line === `untrack ${pid}` || line.startsWith(`untrack ${pid} `));
}

/** A win32 registry for the tree tests: production bounds except where a test names one. */
function winRegistry(
  options: ConstructorParameters<typeof ProcessRegistry>[0] = {},
): ProcessRegistry {
  return newRegistryWith({ watchdog: false, ...options });
}

/** Every tree test ends here: no leak left by snapshot, no leftover folder (T4). */
async function expectClean(registry: ProcessRegistry, pids: number[]): Promise<void> {
  for (const pid of pids) expect(await goneWithin(pid), `pid ${pid}`).toBe(true);
  expect(await registry.auditLeaks()).toEqual([]);
  expect(leftoverDirs()).toEqual([]);
}

/**
 * T4's end for a test whose own snapshot seam fails or hangs (the T4 exemption in the review log,
 * Step 5, round 3): the audit cannot list anything there, so it must throw (L11's `unknown`), not
 * return a list; every pid is still checked with I5 and no folder may be left.
 */
async function expectCleanBlocked(registry: ProcessRegistry, pids: number[]): Promise<void> {
  for (const pid of pids) expect(await goneWithin(pid), `pid ${pid}`).toBe(true);
  await expect(registry.auditLeaks()).rejects.toThrow();
  expect(leftoverDirs()).toEqual([]);
}

/** Kills what a negative control deliberately left (by the pid it reported). */
function cleanUp(pids: number[]): void {
  for (const pid of pids) {
    try {
      killTreeByPid(pid);
    } catch {
      /* already gone */
    }
  }
}

/**
 * D4a (step 7b): the two gates of the real-process describes of A15, A18 and A19. The default
 * gate is this Node's own libuv version (each case pins the literal reading of the VM, 1.51.0);
 * the forced gate is libuv 1.53.0, the synchronous path.
 */
const GATES = [
  { name: 'default gate', forced: false },
  { name: 'D4a forced', forced: true },
] as const;
type Gate = (typeof GATES)[number];

/** The registry options of a gate. */
function gateOptions(gate: Gate): ConstructorParameters<typeof ProcessRegistry>[0] {
  return gate.forced ? { libuvVersion: '1.53.0' } : {};
}

/**
 * The default gate is pinned to the VM's literal reading: any other libuv version fails the case
 * and stops the row (A15), never a silent switch to the sync expectations.
 */
function pinDefaultGate(gate: Gate): void {
  if (!gate.forced) expect(process.versions.uv).toBe('1.51.0');
}

/**
 * D4a's path witness (A15): every taskkill `/T` call of `spawnSync` (the sync path and D6) and of
 * `killAsync` (D4's async path), and the leader's `exit`, in the order they came.
 */
function pathWitness(): { events: string[]; watchExit: (pid: number | undefined) => void } {
  const events: string[] = [];
  const realSync = spawnSyncSpy.getMockImplementation()!;
  spawnSyncSpy.mockImplementation(((file: string, args?: readonly string[], options?: unknown) => {
    if (/taskkill\.exe$/i.test(file) && args?.includes('/T')) events.push('sync /T');
    return (realSync as (...all: unknown[]) => unknown)(file, args, options);
  }) as unknown as typeof childProcess.spawnSync);
  const realAsync = killAsyncSpy.getMockImplementation()!;
  killAsyncSpy.mockImplementation((pids, tree, taskkill, ms, signal) => {
    if (tree) events.push('async /T');
    return realAsync(pids, tree, taskkill, ms, signal);
  });
  return {
    events,
    watchExit: (pid) => {
      const index = spawnSpy.mock.results.findIndex(
        (result) => (result.value as childProcess.ChildProcess | undefined)?.pid === pid,
      );
      const child = spawnSpy.mock.results[index]!.value as childProcess.ChildProcess;
      child.once('exit', () => events.push('exit'));
    },
  };
}

/**
 * A15's witness per gate. Forced: one taskkill `spawnSync` call with `/T` before the leader's
 * `exit`, no `killAsync` call with `tree` true, one flush call. Default: one `killAsync` call with
 * `tree` true, no taskkill `spawnSync` call before `exit`.
 */
function expectPath(gate: Gate, registry: ProcessRegistry, events: string[]): void {
  const exitAt = events.indexOf('exit');
  const beforeExit = exitAt < 0 ? events : events.slice(0, exitAt);
  if (gate.forced) {
    expect(beforeExit.filter((event) => event === 'sync /T')).toHaveLength(1);
    expect(events.filter((event) => event === 'async /T')).toHaveLength(0);
    expect(registry.treeKills()).toEqual({ mode: 'sync', sync: 1, async: 0 });
  } else {
    expect(events.filter((event) => event === 'async /T')).toHaveLength(1);
    expect(beforeExit.filter((event) => event === 'sync /T')).toHaveLength(0);
    expect(registry.treeKills()).toEqual({ mode: 'async', sync: 0, async: 1 });
  }
}

for (const gate of GATES)
  describe.skipIf(!onWin32)(`win32 tree kill (${gate.name})`, () => {
    it('cancel kills the leader and its detached grandchild (stdio ignored) within 2 s', async () => {
      pinDefaultGate(gate);
      const witness = pathWitness();
      const registry = winRegistry(gateOptions(gate));
      const report = reporter();
      const controller = new AbortController();
      const handle = registry.start(node, ['-e', TREE_IGNORE], {
        cwd: tmpdir(),
        signal: controller.signal,
        onLine: report.onLine,
      });
      witness.watchExit(handle.pid);
      const grandchild = await report.pid('G');
      expect(alive(grandchild)).toBe(true);
      const killedAt = Date.now();
      controller.abort();
      const result = await handle.done;
      expect(result.aborted).toBe(true);
      expect(result.killed).toBe(true);
      expect(result.exitCode).toBe(1);
      expect(result.signal).toBeNull();
      expect(await goneWithin(handle.pid!)).toBe(true);
      expect(await goneWithin(grandchild)).toBe(true);
      expect(Date.now() - killedAt).toBeLessThan(2000);
      expectPath(gate, registry, witness.events);
      await expectClean(registry, [handle.pid!, grandchild]);
    });

    it('a timeout kills a tree of three levels', async () => {
      pinDefaultGate(gate);
      const witness = pathWitness();
      const registry = winRegistry(gateOptions(gate));
      const report = reporter();
      const handle = registry.start(node, ['-e', TREE_THREE], {
        cwd: tmpdir(),
        timeoutMs: 1500,
        onLine: report.onLine,
      });
      witness.watchExit(handle.pid);
      const child = await report.pid('C');
      const grandchild = await report.pid('G');
      const result = await handle.done;
      expect(result.timedOut).toBe(true);
      expect(result.killed).toBe(true);
      for (const pid of [handle.pid!, child, grandchild]) {
        expect(await goneWithin(pid), `pid ${pid}`).toBe(true);
      }
      expectPath(gate, registry, witness.events);
      await expectClean(registry, [handle.pid!, child, grandchild]);
    });

    it('stdout overflow kills the tree', async () => {
      pinDefaultGate(gate);
      const witness = pathWitness();
      const registry = winRegistry(gateOptions(gate));
      const report = reporter();
      const script = `${TREE_IGNORE.replace('setInterval(() => {}, 1000);', '')}
setTimeout(() => process.stdout.write('x'.repeat(4096)), 200);
setInterval(() => {}, 1000);`;
      const handle = registry.start(node, ['-e', script], {
        cwd: tmpdir(),
        maxStdoutChars: 1024,
        onLine: report.onLine,
      });
      witness.watchExit(handle.pid);
      const grandchild = await report.pid('G');
      const result = await handle.done;
      expect(result.stdoutOverflow).toBe(true);
      expect(result.killed).toBe(true);
      for (const pid of [handle.pid!, grandchild]) {
        expect(await goneWithin(pid), `pid ${pid}`).toBe(true);
      }
      expectPath(gate, registry, witness.events);
      await expectClean(registry, [handle.pid!, grandchild]);
    });
  });

for (const gate of GATES)
  describe.skipIf(!onWin32)(`negative control (${gate.name})`, () => {
    it('snapshot blocked: the leader stays in leakedPids(), onLeak fires once, the orphan lives', async () => {
      pinDefaultGate(gate);
      const leaks: LeakReport[] = [];
      const registry = winRegistry({
        ...gateOptions(gate),
        snapshot: () => Promise.reject(new Error('blocked')),
        onLeak: (leak) => leaks.push(leak),
      });
      const report = reporter();
      const handle = registry.start(node, ['-e', ORPHAN], { cwd: tmpdir(), onLine: report.onLine });
      const orphan = await report.pid('G');
      try {
        const result = await handle.done;
        expect(result.exitCode).toBe(7);
        expect(registry.leakedPids()).toEqual([handle.pid]);
        expect(leaks).toEqual([{ pid: handle.pid, reason: 'snapshot-failed' }]);
        expect(alive(orphan)).toBe(true);
        // No kill was asked for, on either path.
        expect(registry.treeKills()).toEqual({
          mode: gate.forced ? 'sync' : 'async',
          sync: 0,
          async: 0,
        });
      } finally {
        cleanUp([orphan]);
      }
      await expectCleanBlocked(registry, [handle.pid!, orphan]);
    });

    it('an exited intermediate parent: pipe-held, never clean, the leader stays tracked', async () => {
      pinDefaultGate(gate);
      const witness = pathWitness();
      const leaks: LeakReport[] = [];
      const registry = newRegistryWith({
        ...gateOptions(gate),
        onLeak: (leak) => leaks.push(leak),
        windowsTimings: { closeWaitMs: 500 },
      });
      const report = reporter();
      const controller = new AbortController();
      const handle = registry.start(node, ['-e', INTERMEDIATE], {
        cwd: tmpdir(),
        signal: controller.signal,
        onLine: report.onLine,
      });
      witness.watchExit(handle.pid);
      const lines = watchdogLines();
      const intermediate = await report.pid('B');
      const held = await report.pid('C');
      try {
        expect(await goneWithin(intermediate, 5000)).toBe(true);
        const killedAt = Date.now();
        controller.abort();
        const result = await handle.done;
        // The close wait, one snapshot and no kill: well inside the bound of the close wait plus
        // the snapshot timeout.
        expect(Date.now() - killedAt).toBeLessThan(500 + 10_000);
        expect(result.killed).toBe(true);
        expect(leaks).toEqual([{ pid: handle.pid, reason: 'pipe-held' }]);
        expect(registry.leakedPids()).toEqual([handle.pid]);
        // The audit that cli-verify counts (L11) also holds the leader (step 5 verifier finding 5).
        expect(await registry.auditLeaks()).toContain(handle.pid);
        expect(lines.some((line) => line.startsWith(`exit ${handle.pid} `))).toBe(true);
        expect(untracked(lines, handle.pid!)).toBe(false);
        expect(alive(held)).toBe(true);
        // The abort is the gate's own kill (D4a's flush call, or D4's async /T).
        expectPath(gate, registry, witness.events);
      } finally {
        cleanUp([held]);
      }
      for (const pid of [handle.pid!, intermediate, held]) {
        expect(await goneWithin(pid), `pid ${pid}`).toBe(true);
      }
      // T4's end, with the exemption the review log records (Step 5, round 3): the leader's leak is
      // sticky by design, so after the clean-up the audit names exactly the leader and nothing else.
      expect(await registry.auditLeaks()).toEqual([handle.pid]);
      expect(leftoverDirs()).toEqual([]);
    });
  });

describe.skipIf(!onWin32)('win32 orphans and snapshots', () => {
  it('an orphan that holds the pipes is swept; the call ends with the exit code saved at exit', async () => {
    const leaks: LeakReport[] = [];
    const registry = winRegistry({ onLeak: (leak) => leaks.push(leak) });
    const report = reporter();
    const handle = registry.start(node, ['-e', ORPHAN], { cwd: tmpdir(), onLine: report.onLine });
    const orphan = await report.pid('G');
    const result = await handle.done;
    expect(result.exitCode).toBe(7);
    expect(result.killed).toBeUndefined();
    expect(leaks).toEqual([]);
    await expectClean(registry, [handle.pid!, orphan]);
  });

  it("the fake CLI's detached grandchild (T3) is swept", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magipilot-t3-'));
    const log = join(dir, 'log.jsonl');
    const registry = winRegistry();
    const handle = registry.start(fakeCliCommand(resolve(__dirname, '../..')), ['exec', '-'], {
      cwd: tmpdir(),
      env: { ...process.env, FAKE_CLI_LOG: log, FAKE_CLI_GRANDCHILD: 'detached' },
    });
    handle.end('hello');
    const result = await handle.done;
    const grandchild = readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { grandchild?: number })
      .find((entry) => entry.grandchild !== undefined)!.grandchild!;
    rmSync(dir, { recursive: true, force: true });
    expect(result.exitCode).toBe(0);
    await expectClean(registry, [handle.pid!, grandchild]);
  });

  it('snapshot hang: the call ends after the snapshot timeout and the leader is a leak', async () => {
    const leaks: LeakReport[] = [];
    const registry = winRegistry({
      snapshot: () => new Promise(() => undefined),
      windowsTimings: { closeWaitMs: 200, snapshotMs: 800 },
      onLeak: (leak) => leaks.push(leak),
    });
    const report = reporter();
    const handle = registry.start(node, ['-e', ORPHAN], { cwd: tmpdir(), onLine: report.onLine });
    const orphan = await report.pid('G');
    try {
      expect((await handle.done).exitCode).toBe(7);
      expect(leaks).toEqual([{ pid: handle.pid, reason: 'snapshot-failed' }]);
      expect(registry.leakedPids()).toEqual([handle.pid]);
    } finally {
      cleanUp([orphan]);
    }
    await expectCleanBlocked(registry, [handle.pid!, orphan]);
  });

  it('two leaders that end together share one snapshot, and both orphans are killed', async () => {
    let snapshots = 0;
    const registry = winRegistry({
      snapshot: (signal) => {
        snapshots += 1;
        return takeSnapshot(signal);
      },
    });
    const first = reporter();
    const second = reporter();
    const a = registry.start(node, ['-e', ORPHAN], { cwd: tmpdir(), onLine: first.onLine });
    const b = registry.start(node, ['-e', ORPHAN], { cwd: tmpdir(), onLine: second.onLine });
    const orphans = [await first.pid('G'), await second.pid('G')];
    await Promise.all([a.done, b.done]);
    expect(snapshots).toBe(1);
    await expectClean(registry, [a.pid!, b.pid!, ...orphans]);
  });

  it('a leader that ends in the back-off is a leak with snapshot-skipped, with no snapshot', async () => {
    let snapshots = 0;
    const leaks: LeakReport[] = [];
    const registry = winRegistry({
      snapshot: () => {
        snapshots += 1;
        return Promise.reject(new Error('blocked'));
      },
      windowsTimings: { closeWaitMs: 200 },
      onLeak: (leak) => leaks.push(leak),
    });
    const orphans: number[] = [];
    const leaders: number[] = [];
    try {
      for (const _ of [1, 2]) {
        const report = reporter();
        const handle = registry.start(node, ['-e', ORPHAN], {
          cwd: tmpdir(),
          onLine: report.onLine,
        });
        leaders.push(handle.pid!);
        orphans.push(await report.pid('G'));
        await handle.done;
      }
      expect(snapshots).toBe(1);
      expect(leaks.map((leak) => leak.reason)).toEqual(['snapshot-failed', 'snapshot-skipped']);
    } finally {
      cleanUp(orphans);
    }
    await expectCleanBlocked(registry, [...leaders, ...orphans]);
  });

  it('an abort during the close wait ends the call at once; the sweep still records', async () => {
    const leaks: LeakReport[] = [];
    const registry = winRegistry({
      snapshot: () => Promise.reject(new Error('blocked')),
      windowsTimings: { closeWaitMs: 1500 },
      onLeak: (leak) => leaks.push(leak),
    });
    const report = reporter();
    const controller = new AbortController();
    let exited = false;
    const handle = registry.start(node, ['-e', ORPHAN], {
      cwd: tmpdir(),
      signal: controller.signal,
      onLine: report.onLine,
    });
    const orphan = await report.pid('G');
    try {
      expect(await goneWithin(handle.pid!, 5000)).toBe(true);
      void handle.done.then(() => {
        exited = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(exited).toBe(false);
      const abortedAt = Date.now();
      controller.abort();
      const result = await handle.done;
      expect(Date.now() - abortedAt).toBeLessThan(500);
      expect(result.exitCode).toBe(7);
      expect(leaks).toEqual([]);
      for (const end = Date.now() + 5000; leaks.length === 0 && Date.now() < end;) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(leaks).toEqual([{ pid: handle.pid, reason: 'snapshot-failed' }]);
    } finally {
      cleanUp([orphan]);
    }
    await expectCleanBlocked(registry, [handle.pid!, orphan]);
  });
});

describe.skipIf(!onWin32)('win32 spawn and helpers', () => {
  it('the spawn options hold no shell key; the child is not detached and is hidden (L1)', async () => {
    const registry = winRegistry();
    const handle = registry.start(node, ['-e', '0'], { cwd: tmpdir() });
    await handle.done;
    const options = spawnSpy.mock.calls[0]![2] as unknown as Record<string, unknown>;
    expect('shell' in options).toBe(false);
    expect(options.detached).toBe(false);
    expect(options.windowsHide).toBe(true);
    await expectClean(registry, [handle.pid!]);
  });

  it('isGroupAlive probes the single pid on win32 (L6)', async () => {
    expect(isGroupAlive(process.pid)).toBe(true);
    const registry = winRegistry();
    const handle = registry.start(node, ['-e', 'setTimeout(() => {}, 300)'], { cwd: tmpdir() });
    expect(isGroupAlive(handle.pid!)).toBe(true);
    await handle.done;
    expect(await goneWithin(handle.pid!)).toBe(true);
    expect(isGroupAlive(handle.pid!)).toBe(false);
    await expectClean(registry, [handle.pid!]);
  });

  it('kill, then dispose in the same tick: the tree dies once, by the one sync call', async () => {
    const registry = winRegistry();
    const report = reporter();
    const handle = registry.start(node, ['-e', TREE_IGNORE], {
      cwd: tmpdir(),
      onLine: report.onLine,
    });
    const grandchild = await report.pid('G');
    handle.kill();
    registry.dispose();
    const result = await handle.done;
    expect(result.killed).toBe(true);
    await expectClean(registry, [handle.pid!, grandchild]);
  });

  it('a non-PE stub.exe gives the never-started handle with "spawn UNKNOWN"', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magipilot-stub-'));
    const stub = join(dir, 'stub.exe');
    writeFileSync(stub, 'echo "Error: not a real executable" >&2\n'.padEnd(500, '#'));
    try {
      const registry = winRegistry({ resolver: passthrough() });
      const handle = registry.start(stub, [], { cwd: tmpdir() });
      expect(handle.pid).toBeUndefined();
      expect((await handle.done).stderrTail).toBe('spawn UNKNOWN');
      expect(registry.startedCount).toBe(0);
      // No pid was recorded, so T4's end is the audit and the folder list alone.
      await expectClean(registry, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // WIN-TIMING-PREMISES-1 (rule E-l): this case once started the child with a 300 ms timeout and
  // then required its UP line, so a child that booted slower than 300 ms failed it (the first full
  // run at b2c9ed2 on the VM: `expected [] to deeply equal [ 'UP' ]`). The boot is now a premise
  // awaited before the timed part: UP comes first, then the kill, and the bound runs from the kill.
  // The timeout path itself is the next case (up or not) and the fake-child case "a timeout with no
  // helpers" below.
  /** The child's env: the real SystemRoot under one key only (finding 7 of the step 5 verifiers). */
  function oneKeyEnv(saved: string | undefined): NodeJS.ProcessEnv {
    // A vitest worker spells the key SYSTEMROOT, and a second spelling beside it hands the child the
    // share path, so node fails to boot.
    const env: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'SYSTEMROOT'),
    );
    env.SystemRoot = saved;
    return env;
  }

  it('SystemRoot not a drive path: no helpers, so a kill is child.kill() only', async () => {
    const registry = winRegistry();
    let pid: number | undefined;
    const saved = process.env.SystemRoot;
    process.env.SystemRoot = '\\\\srv\\Windows';
    try {
      expect(systemExe('taskkill.exe')).toBeUndefined();
      expect(systemExe('powershell.exe')).toBeUndefined();
      const lines: string[] = [];
      const handle = registry.start(
        node,
        ['-e', "console.log('UP'); setInterval(() => {}, 1000)"],
        { cwd: tmpdir(), env: oneKeyEnv(saved), onLine: (line) => lines.push(line) },
      );
      // Readiness: the child booted with the real SystemRoot (a wait, not a bound).
      for (const end = Date.now() + 5000; lines.length === 0 && Date.now() < end;) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(lines, 'premise: the child booted and printed UP').toEqual(['UP']);
      const killAt = Date.now();
      handle.kill();
      const result = await handle.done;
      const endedAt = Date.now();
      expect(result.timedOut).toBe(false);
      expect(result.killed).toBe(true);
      // Ended through our own handle (D4's fallback), not by taskkill (exit 1, no signal) and not
      // by a crash of its own.
      expect(result.exitCode).toBeNull();
      expect(result.signal).toBe('SIGTERM');
      // The kill bound, from the kill: within the close wait (`closeWaitMs`, 1000 ms).
      expect(endedAt - killAt).toBeLessThan(1000);
      pid = handle.pid;
    } finally {
      process.env.SystemRoot = saved;
    }
    // T4's closing clause, with the real SystemRoot back so the audit can take its snapshot.
    await expectClean(registry, [pid!]);
  });

  it('SystemRoot not a drive path: a timeout ends the child through its own handle, up or not', async () => {
    const registry = winRegistry();
    let pid: number | undefined;
    const saved = process.env.SystemRoot;
    process.env.SystemRoot = '\\\\srv\\Windows';
    try {
      const lines: string[] = [];
      const handle = registry.start(
        node,
        ['-e', "console.log('UP'); setInterval(() => {}, 1000)"],
        {
          cwd: tmpdir(),
          env: oneKeyEnv(saved),
          timeoutMs: 300,
          onLine: (line) => lines.push(line),
        },
      );
      // The moment of the fallback kill, `child.kill()` on our own handle.
      const child = spawnSpy.mock.results.find(
        (result) => (result.value as childProcess.ChildProcess | undefined)?.pid === handle.pid,
      )!.value as childProcess.ChildProcess;
      const ownKill = child.kill.bind(child);
      let killAt: number | undefined;
      child.kill = (signal?: NodeJS.Signals | number) => {
        killAt ??= Date.now();
        return ownKill(signal);
      };
      const result = await handle.done;
      const endedAt = Date.now();
      expect(result.timedOut).toBe(true);
      expect(result.killed).toBe(true);
      expect(result.exitCode).toBeNull();
      expect(result.signal).toBe('SIGTERM');
      // The timer's kill (timedOut above) ran on our own handle, and the call ended within the close
      // wait (`closeWaitMs`, 1000 ms) after it.
      expect(killAt, 'the own-handle kill ran').toBeDefined();
      expect(endedAt - killAt!).toBeLessThan(1000);
      // The timer runs from the spawn, not from the boot, so this bound holds whatever the child's
      // boot speed (the f6ca6ef bound, restored like for like; round 21 build, R4: a timer that fires
      // late moves killAt with it, so the bound above alone cannot see it).
      expect(endedAt - handle.startedAt, 'timer plus kill, from the spawn').toBeLessThan(
        300 + 1000,
      );
      // Whether UP came before the timer is the child's boot speed, not asserted here (rule E-l).
      expect(lines.filter((line) => line !== 'UP')).toEqual([]);
      pid = handle.pid;
    } finally {
      process.env.SystemRoot = saved;
    }
    await expectClean(registry, [pid!]);
  });
});

for (const gate of GATES)
  describe.skipIf(!onWin32)(`win32 deactivate (${gate.name})`, () => {
    it('dispose kills the detached grandchild before it returns, in one call within 1000 ms', async () => {
      pinDefaultGate(gate);
      const calls: { pids: readonly number[]; ms: number }[] = [];
      const registry = winRegistry({
        ...gateOptions(gate),
        killTreesSync: (pids) => {
          const startedAt = Date.now();
          const report = killTreesSync(pids, systemExe('taskkill.exe'), 1000);
          calls.push({ pids, ms: Date.now() - startedAt });
          return report;
        },
      });
      const first = reporter();
      const second = reporter();
      const a = registry.start(node, ['-e', TREE_IGNORE], { cwd: tmpdir(), onLine: first.onLine });
      const b = registry.start(
        node,
        [
          '-e',
          ORPHAN.replace('setTimeout(() => process.exit(7), 100);', 'setInterval(() => {}, 1000);'),
        ],
        {
          cwd: tmpdir(),
          onLine: second.onLine,
        },
      );
      const grandchildren = [await first.pid('G'), await second.pid('G')];
      registry.dispose();
      expect(calls).toHaveLength(1);
      expect([...calls[0]!.pids].sort()).toEqual([a.pid, b.pid].sort());
      expect(calls[0]!.ms).toBeLessThan(1000);
      for (const pid of grandchildren) expect(alive(pid), `grandchild ${pid}`).toBe(false);
      await Promise.all([a.done, b.done]);
      // D6 is not a tree kill of D4 or D4a: neither count moves.
      expect(registry.treeKills()).toEqual({
        mode: gate.forced ? 'sync' : 'async',
        sync: 0,
        async: 0,
      });
      await expectClean(registry, [a.pid!, b.pid!, ...grandchildren]);
    });

    it("a kill queued in the same tick as dispose: one call, D6's", async () => {
      pinDefaultGate(gate);
      const witness = pathWitness();
      const calls: number[][] = [];
      const registry = winRegistry({
        ...gateOptions(gate),
        killTreesSync: (pids) => {
          calls.push([...pids]);
          return killTreesSync(pids, systemExe('taskkill.exe'), 1000);
        },
      });
      const first = reporter();
      const second = reporter();
      const a = registry.start(node, ['-e', TREE_IGNORE], { cwd: tmpdir(), onLine: first.onLine });
      const b = registry.start(node, ['-e', TREE_IGNORE], { cwd: tmpdir(), onLine: second.onLine });
      const grandchildren = [await first.pid('G'), await second.pid('G')];
      try {
        a.kill();
        registry.dispose();
        expect(calls).toHaveLength(1);
        expect([...calls[0]!].sort()).toEqual([a.pid, b.pid].sort());
        for (const pid of grandchildren) expect(alive(pid), `grandchild ${pid}`).toBe(false);
        // Forced: the flush that kill() queued was cleared by dispose(). Default: the next tick
        // sees the disposed registry and starts no killAsync.
        await flush(50);
        expect(calls).toHaveLength(1);
        expect(witness.events.filter((event) => event === 'async /T')).toEqual([]);
        expect(registry.treeKills()).toEqual({
          mode: gate.forced ? 'sync' : 'async',
          sync: 0,
          async: 0,
        });
      } finally {
        cleanUp(grandchildren);
      }
      await Promise.all([a.done, b.done]);
      await expectClean(registry, [a.pid!, b.pid!, ...grandchildren]);
    });

    // L7 round 22 (WIN-DISPOSE-BUDGET-1), on real folders: each call folder is the cwd of a holder
    // started outside the registry, so D6 does not end it and the folder stays busy through
    // dispose. The fake-disk describe counts the attempts; this case times the real ones.
    it('call folders held busy through dispose: the EOF comes within the bound, the folders are kept and reported, and a later call removes them', async () => {
      pinDefaultGate(gate);
      const reports: FoldersLeftReport[] = [];
      const registry = newRegistryWith({
        ...gateOptions(gate),
        onFoldersLeft: (left) => void reports.push(left),
      });
      const report = reporter();
      const leader = registry.start(node, ['-e', TREE_IGNORE], {
        cwd: tmpdir(),
        onLine: report.onLine,
      });
      const grandchild = await report.pid('G');
      const stdin = watchdogChild().stdin!;
      let eofAt: number | undefined;
      const end = stdin.end.bind(stdin) as (...all: unknown[]) => unknown;
      stdin.end = ((...all: unknown[]) => {
        eofAt ??= performance.now();
        return end(...all);
      }) as typeof stdin.end;
      const dirs = Array.from({ length: 8 }, () => registry.makeDir('magipilot-l7-'));
      const holders = dirs.map((cwd) =>
        childProcess.spawn(node, ['-e', 'setInterval(() => {}, 1000)'], {
          cwd,
          stdio: 'ignore',
          windowsHide: true,
        }),
      );
      try {
        await new Promise((resolve) => setTimeout(resolve, 300));
        const startedAt = performance.now();
        registry.dispose();
        expect(eofAt, "the watchdog's EOF").toBeDefined();
        // D6's call (under 1000 ms), then the sweep: its bound and one delayed attempt past it (its
        // I/O included, round 22 EFF-1); the bound itself is unchanged (2400 ms).
        expect(eofAt! - startedAt).toBeLessThan(1000 + SHUTDOWN_DIRS_MS + ONE_DELAYED_MS + 70);
        expect(
          dirs.filter((dir) => !existsSync(dir)),
          'premise: every folder busy',
        ).toEqual([]);
        expect([...leftoverDirs()].sort()).toEqual([...dirs].sort());
        expect(reports.map((left) => left.count)).toEqual([8]);
      } finally {
        for (const holder of holders) holder.kill();
        await Promise.all(holders.map((holder) => exitOf(holder)));
      }
      for (const holder of holders) expect(await goneWithin(holder.pid!)).toBe(true);
      // L7: a later call retries the list; Windows lets go of a cwd only once the exit completes.
      for (const until = Date.now() + 5000; leftoverDirs().length > 0 && Date.now() < until;) {
        removeDir(makeEmptyDir('magipilot-l7-'));
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(dirs.filter((dir) => existsSync(dir))).toEqual([]);
      await leader.done;
      await expectClean(registry, [leader.pid!, grandchild, ...holders.map((h) => h.pid!)]);
    });

    for (const holdsPipe of [true, false]) {
      it(`a failing tree kill: the leader is sent as exit, and the watchdog kills the grandchild at EOF (${holdsPipe ? 'it holds the pipe' : 'no pipe; close fires'})`, async () => {
        pinDefaultGate(gate);
        const registry = newRegistryWith({
          ...gateOptions(gate),
          killTreesSync: () => ({ ran: false, terminated: new Set() }),
        });
        const report = reporter();
        const script = holdsPipe
          ? ORPHAN.replace(
              'setTimeout(() => process.exit(7), 100);',
              'setInterval(() => {}, 1000);',
            )
          : TREE_IGNORE;
        const handle = registry.start(node, ['-e', script], {
          cwd: tmpdir(),
          onLine: report.onLine,
        });
        const lines = watchdogLines();
        const grandchild = await report.pid('G');
        try {
          registry.dispose();
          // D6's fallback ends the leader at once, before the watchdog's EOF snapshot (about 1 s)
          // could have found it.
          expect(await goneWithin(handle.pid!, 500)).toBe(true);
          expect(lines.some((line) => line.startsWith(`exit ${handle.pid} `))).toBe(true);
          expect(untracked(lines, handle.pid!)).toBe(false);
          // D7: the watchdog's snapshot and kill, inside its 15 s timer.
          expect(await goneWithin(grandchild, 15_000)).toBe(true);
          await handle.done;
          await expectClean(registry, [handle.pid!, grandchild]);
        } finally {
          cleanUp([grandchild]);
        }
      }, 25_000);
    }
  });

// --- D4a on real processes (docs/plans/phase-5-windows.md D4a, step 7b, A41) ----------------------

/** Blocks this thread for `ms`: no JS event, `exit` included, can run meanwhile. */
function block(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** A regular expression that matches `text` literally. */
function literally(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A41's stand-in for taskkill: the fake CLI's executable copied into a fresh temp folder. It
 * ignores its argv; with FAKE_CLI_SLEEP it only sleeps, so a call to it hangs until its bound.
 */
function standIn(): { dir: string; exe: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'magipilot-standin-'));
  const exe = join(dir, 'fake-cli.exe');
  copyFileSync(fakeCliCommand(resolve(__dirname, '../..')), exe);
  return {
    dir,
    exe,
    remove: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  };
}

/**
 * Runs `call` with FAKE_CLI_SLEEP=1 and FAKE_CLI_SLEEP_MS=30000 in `process.env`, restored in a
 * finally block: `killTreesSync` passes no `env`, so only a stand-in started inside `call`
 * inherits them.
 */
function withSleepingStandIn<T>(call: () => T): T {
  const saved = [process.env.FAKE_CLI_SLEEP, process.env.FAKE_CLI_SLEEP_MS] as const;
  process.env.FAKE_CLI_SLEEP = '1';
  process.env.FAKE_CLI_SLEEP_MS = '30000';
  try {
    return call();
  } finally {
    if (saved[0] === undefined) delete process.env.FAKE_CLI_SLEEP;
    else process.env.FAKE_CLI_SLEEP = saved[0];
    if (saved[1] === undefined) delete process.env.FAKE_CLI_SLEEP_MS;
    else process.env.FAKE_CLI_SLEEP_MS = saved[1];
  }
}

/** The host's environment without any FAKE_CLI_SLEEP key (A41 R4's leaders). */
function envWithoutSleep(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('FAKE_CLI_SLEEP')),
  );
}

/** True once `pid` is gone, polled with the thread blocked (no event can run): up to `ms`. */
function goneWhileBlocked(pid: number, ms: number): boolean {
  for (const end = Date.now() + ms; Date.now() < end; block(10)) if (!alive(pid)) return true;
  return !alive(pid);
}

const SHORT_LEADER = ['-e', 'setTimeout(() => process.exit(7), 30)'];

describe.skipIf(!onWin32)('D4a real processes (A41)', () => {
  it("R1 forced: kill() of a leader whose detached grandchild holds stdout: the leader's own SUCCESS line, the tree gone, untrack after close", async () => {
    const reports: winTree.KillReport[] = [];
    const registry = newRegistryWith({
      libuvVersion: '1.53.0',
      killTreesSync: (pids) => {
        const report = killTreesSync(pids, systemExe('taskkill.exe'), 1000);
        reports.push(report);
        return report;
      },
    });
    const report = reporter();
    const script = ORPHAN.replace(
      'setTimeout(() => process.exit(7), 100);',
      'setInterval(() => {}, 1000);',
    );
    const handle = registry.start(node, ['-e', script], { cwd: tmpdir(), onLine: report.onLine });
    const lines = watchdogLines();
    const grandchild = await report.pid('G');
    try {
      const killedAt = Date.now();
      handle.kill();
      const result = await handle.done;
      expect(result.killed).toBe(true);
      expect(await goneWithin(grandchild)).toBe(true);
      expect(Date.now() - killedAt).toBeLessThan(2000);
      expect(reports).toHaveLength(1);
      expect(reports[0]!.ran).toBe(true);
      expect(reports[0]!.terminated.has(handle.pid!)).toBe(true);
      await flush(50);
      expect(lines).toContain(`untrack ${handle.pid} ${registry.startedLeaders()[0]!.lo}`);
      expect(registry.treeKills()).toEqual({ mode: 'sync', sync: 1, async: 0 });
    } finally {
      cleanUp([grandchild]);
    }
    await expectClean(registry, [handle.pid!, grandchild]);
  });

  it('R2: a leader that exits inside a blocked turn: exitCode null, kill(0) false, taskkill /T exits 128 with no SUCCESS line; a forced registry starts no taskkill', async () => {
    const taskkill = systemExe('taskkill.exe')!;
    const child = childProcess.spawn(node, SHORT_LEADER, { stdio: 'ignore', windowsHide: true });
    try {
      block(300);
      expect(child.exitCode).toBeNull();
      expect(child.kill(0)).toBe(false);
      const run = childProcess.spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
        encoding: 'utf8',
        timeout: 1000,
        windowsHide: true,
      });
      const exitCodeAfterCall = child.exitCode;
      expect(exitCodeAfterCall).toBeNull();
      expect(run.status).toBe(128);
      expect(winTree.terminatedPids(run.stdout ?? '').size).toBe(0);
    } finally {
      await exitOf(child);
    }
    expect(child.exitCode).toBe(7);

    const calls: number[][] = [];
    const registry = winRegistry({
      libuvVersion: '1.53.0',
      killTreesSync: (pids) => {
        calls.push([...pids]);
        return killTreesSync(pids, taskkill, 1000);
      },
    });
    const handle = registry.start(node, SHORT_LEADER, { cwd: tmpdir() });
    handle.kill();
    block(300);
    expect((await handle.done).exitCode).toBe(7);
    expect(calls).toEqual([]);
    expect(registry.treeKills()).toEqual({ mode: 'sync', sync: 0, async: 0 });
    await expectClean(registry, [child.pid!, handle.pid!]);
  });

  it('R3: a taskkill that hangs: spawnSync stops it at the bound and waits for it; ran is false; no stand-in is left', () => {
    const stand = standIn();
    try {
      // A41 (step 7b, round 8): one untimed start of the copied stand-in, with no sleep keys,
      // waited for before the timed call. On the VM the first R3 in a fresh clone took 8 410 ms and
      // the rerun 1 015 ms; the cause is not verified (a scan of a newly written image is a
      // hypothesis). `--version` exits at once and starts nothing; the start still has a cap, and
      // spawnSync kills it there (rule 8).
      const warmAt = Date.now();
      const warm = childProcess.spawnSync(stand.exe, ['--version'], {
        env: envWithoutSleep(),
        stdio: 'ignore',
        timeout: 60_000,
        windowsHide: true,
      });
      console.log(
        `D4a R3: warm-up start of the stand-in exited ${warm.status} after ${Date.now() - warmAt} ms`,
      );
      expect(warm.error).toBeUndefined();
      expect(warm.status).toBe(0);
      const startedAt = Date.now();
      const report = withSleepingStandIn(() => killTreesSync([LEADER], stand.exe, 1000));
      const ms = Date.now() - startedAt;
      const left = matching(literally(stand.dir));
      // The measured wait, for the review log.
      console.log(`D4a R3: killTreesSync returned after ${ms} ms`);
      expect(report.ran).toBe(false);
      expect(ms).toBeGreaterThanOrEqual(1000);
      expect(ms).toBeLessThan(1250);
      expect(left).toEqual([]);
    } finally {
      stand.remove();
    }
    // T12, raised by name: the warm-up's own 60 s cap, the bound (under 1250 ms) and the stand-in's
    // copy. Under the file's 10 s a slow warm-up (8.7 s, phase-5c Z12 run 1) cut the case short.
  }, 70_000);

  it('R4: deactivate with a hung taskkill and two leaders: the flush then D6, each bounded; both leaders sent as exit; the watchdog ends both grandchildren', async () => {
    const stand = standIn();
    const calls: { pids: number[]; ms: number; ran: boolean; inDispose: boolean }[] = [];
    let disposing = false;
    let firstGoneAtSecondCall: boolean | undefined;
    let firstPid = 0;
    const registry = newRegistryWith({
      libuvVersion: '1.53.0',
      killTreesSync: (pids) => {
        if (calls.length === 1) firstGoneAtSecondCall = goneWhileBlocked(firstPid, 500);
        const startedAt = Date.now();
        const report = withSleepingStandIn(() => killTreesSync(pids, stand.exe, 1000));
        calls.push({
          pids: [...pids],
          ms: Date.now() - startedAt,
          ran: report.ran,
          inDispose: disposing,
        });
        return report;
      },
    });
    const env = envWithoutSleep();
    const first = reporter();
    const second = reporter();
    const a = registry.start(node, ['-e', TREE_IGNORE], {
      cwd: tmpdir(),
      env,
      onLine: first.onLine,
    });
    const lines = watchdogLines();
    const b = registry.start(node, ['-e', TREE_IGNORE], {
      cwd: tmpdir(),
      env,
      onLine: second.onLine,
    });
    firstPid = a.pid!;
    const grandchildren = [await first.pid('G'), await second.pid('G')];
    try {
      await new Promise<void>((resolveDisposed) => {
        a.kill();
        // dispose() runs in the same check phase as the flush, just after it, before the loop
        // can deliver A's exit.
        setImmediate(() => {
          disposing = true;
          registry.dispose();
          disposing = false;
          resolveDisposed();
        });
      });
      expect(calls.map((call) => call.inDispose)).toEqual([false, true]);
      expect(calls[0]!.pids).toEqual([a.pid]);
      expect(calls[1]!.pids).toContain(b.pid);
      console.log(`D4a R4: D6 named ${calls[1]!.pids.includes(a.pid!) ? 'A and B' : 'B only'}`);
      for (const call of calls) {
        expect(call.ran).toBe(false);
        expect(call.ms).toBeLessThan(1250);
      }
      expect(calls[0]!.ms + calls[1]!.ms).toBeLessThan(2500);
      console.log(`D4a R4: the two calls took ${calls[0]!.ms} and ${calls[1]!.ms} ms`);
      // A by the flush's child.kill(), B by D6's.
      expect(firstGoneAtSecondCall).toBe(true);
      expect(await goneWithin(b.pid!, 500)).toBe(true);
      for (const pid of [a.pid!, b.pid!]) {
        expect(lines.some((line) => line.startsWith(`exit ${pid} `))).toBe(true);
        expect(untracked(lines, pid)).toBe(false);
      }
      // D7: the watchdog's snapshot and kill, inside its 15 s timer.
      for (const pid of grandchildren)
        expect(await goneWithin(pid, 15_000), `pid ${pid}`).toBe(true);
      expect(matching(literally(stand.dir))).toEqual([]);
      await Promise.all([a.done, b.done]);
    } finally {
      cleanUp(grandchildren);
      stand.remove();
    }
    await expectClean(registry, [a.pid!, b.pid!, ...grandchildren]);
  }, 40_000);
});

describe.skipIf(!onWin32)('win32 leak audit (L6, L11)', () => {
  it("auditLeaks() sees a dead leader's detached grandchild that holds no pipe", async () => {
    const registry = winRegistry();
    const report = reporter();
    // `close` comes on time (the grandchild holds no pipe), so no sweep runs and only the audit's
    // snapshot can see it.
    const script = TREE_IGNORE.replace(
      'setInterval(() => {}, 1000);',
      'setTimeout(() => process.exit(0), 100);',
    );
    const handle = registry.start(node, ['-e', script], { cwd: tmpdir(), onLine: report.onLine });
    const grandchild = await report.pid('G');
    try {
      expect((await handle.done).exitCode).toBe(0);
      expect(registry.leakedPids()).toEqual([]);
      expect(await registry.auditLeaks()).toEqual([grandchild]);
    } finally {
      cleanUp([grandchild]);
    }
    await expectClean(registry, [handle.pid!, grandchild]);
  });

  it('auditLeaks() names a live leader and its detached grandchild', async () => {
    const registry = winRegistry();
    const report = reporter();
    const handle = registry.start(node, ['-e', TREE_IGNORE], {
      cwd: tmpdir(),
      onLine: report.onLine,
    });
    const grandchild = await report.pid('G');
    try {
      // A live console leader also has its console host as a child, so the list holds more.
      expect(await registry.auditLeaks()).toEqual(
        expect.arrayContaining([handle.pid!, grandchild]),
      );
    } finally {
      handle.kill();
      await handle.done;
    }
    await expectClean(registry, [handle.pid!, grandchild]);
  });
});

/** Resolves once a child's `exit` event has come (or at once if it already has). */
function exitOf(child: childProcess.ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', () => resolve()));
}

describe.skipIf(!onWin32)('win32 leftover folders (L7)', () => {
  it("a folder that is a live process's cwd is kept, never thrown; a later call removes it", async () => {
    const busy = makeEmptyDir('magipilot-l7-');
    const holder = childProcess.spawn(node, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd: busy,
      stdio: 'ignore',
      windowsHide: true,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(() => removeDir(busy)).not.toThrow();
      expect(existsSync(busy)).toBe(true);
      expect(leftoverDirs()).toEqual([busy]);
    } finally {
      holder.kill();
    }
    // The pid probes dead at once, but Windows releases the cwd only once the exit completes.
    await exitOf(holder);
    expect(await goneWithin(holder.pid!)).toBe(true);
    removeDir(makeEmptyDir('magipilot-l7-'));
    expect(existsSync(busy)).toBe(false);
    expect(leftoverDirs()).toEqual([]);
  });

  it('dispose() retries the leftover folders', async () => {
    const busy = makeEmptyDir('magipilot-l7-');
    const holder = childProcess.spawn(node, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd: busy,
      stdio: 'ignore',
      windowsHide: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    removeDir(busy);
    expect(leftoverDirs()).toEqual([busy]);
    holder.kill();
    await exitOf(holder);
    expect(await goneWithin(holder.pid!)).toBe(true);
    winRegistry().dispose();
    expect(existsSync(busy)).toBe(false);
    expect(leftoverDirs()).toEqual([]);
  });
});

describe.skipIf(!onWin32)('a script is never run (A9)', () => {
  it('a .bat, a .ps1 and an edited npm .cmd start nothing and leave no canary; cmd.exe /c runs the .bat (control)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'magipilot-a9-'));
    const canary = join(dir, 'canary.txt');
    const bat = join(dir, 'claude.bat');
    const ps1 = join(dir, 'claude.ps1');
    const cmd = join(dir, 'claude.cmd');
    writeFileSync(bat, `@echo canary> "${canary}"\r\n`);
    writeFileSync(ps1, `Set-Content -Path '${canary}' -Value canary\r\n`);
    writeFileSync(
      cmd,
      '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\n' +
        `@echo canary> "${canary}"\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\claude.exe"   %*\r\n`,
    );
    try {
      const registry = winRegistry();
      for (const script of [bat, ps1, cmd]) {
        const handle = registry.start(script, [], { cwd: tmpdir() });
        expect(handle.pid, script).toBeUndefined();
        expect((await handle.done).exitCode, script).toBeNull();
      }
      expect(spawnSpy).not.toHaveBeenCalled();
      expect(existsSync(canary)).toBe(false);
      // The control: the same .bat through cmd.exe creates the canary.
      childProcess.execFileSync(`${process.env.SystemRoot}\\System32\\cmd.exe`, ['/d', '/c', bat], {
        windowsHide: true,
      });
      expect(existsSync(canary)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- the win32 bookkeeping with fake children, on every OS (L4, L5, A13) ------------------------

/** A fake child with the fields the runner and the watchdog read; it never ran. */
function fakeProc(pid?: number): FakeChild & {
  exitCode: null;
  signalCode: null;
  unref: () => void;
  kill: ReturnType<typeof vi.fn>;
} {
  return Object.assign(fakeChild(pid), {
    exitCode: null,
    signalCode: null,
    unref: () => undefined,
    // D4/D6's fallback, `child.kill()` through our own handle.
    kill: vi.fn(() => true),
  });
}

const LEADER = 999_999_981;
const DESCENDANT = 999_999_982;

/** win32 faked, a fake leader and a fake watchdog whose protocol lines are recorded. */
function fakeWin(options: ConstructorParameters<typeof ProcessRegistry>[0] = {}) {
  setPlatform('win32');
  stubKill();
  const leader = fakeProc(LEADER);
  const dog = fakeProc();
  const lines: string[] = [];
  dog.stdin.on('data', (chunk: Buffer) =>
    lines.push(...chunk.toString().split('\n').filter(Boolean)),
  );
  useFake(leader);
  useFake(dog);
  // D4a (step 7b): pinned to a libuv version of the async path unless a case passes its own, so
  // these cases keep today's path even on a Node whose libuv is 1.53.
  const registry = newRegistryWith({
    resolver: passthrough(),
    windowsTimings: { closeWaitMs: 50, snapshotMs: 500 },
    libuvVersion: '1.51.0',
    ...options,
  });
  return { leader, dog, lines, registry };
}

const flush = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** `Date.now()` moves 1 ms per read from here on (restored in `afterEach`). */
function advancingClock(): void {
  let now = 1_800_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => (now += 1));
}

describe('win32 bookkeeping with fake children (L4, L5)', () => {
  it('a natural exit with close on time: track and exit with the window, never untrack (L5)', async () => {
    // The clock moves 1 ms per read, so the start window has `lo < hi`, as a real spawn has; with
    // a still clock a track line that sent `hi` as its `lo` would match the exit line by chance (L8;
    // step 5 verifier finding 3 of round 3).
    advancingClock();
    const { leader, lines, registry } = fakeWin();
    const handle = registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir() });
    leader.emit('exit', 0, null);
    leader.emit('close', 0, null);
    expect((await handle.done).exitCode).toBe(0);
    await flush();
    const [track, exit] = lines;
    const [word, pid, lo, hi] = track!.split(' ');
    expect([word, Number(pid)]).toEqual(['track', LEADER]);
    expect(Number(lo)).toBeLessThan(Number(hi));
    expect(exit).toMatch(new RegExp(`^exit ${LEADER} ${lo} \\d+$`));
    // Neither proof of L5 exists: no /T kill with its SUCCESS line and no empty sweep, so the
    // leader stays tracked and the watchdog can still sweep a descendant that holds no pipe.
    expect(untracked(lines, LEADER)).toBe(false);
    expect(lines).toHaveLength(2);
    const exitedAt = Number(exit!.split(' ')[3]);
    expect(registry.startedLeaders()).toEqual([
      { pid: LEADER, lo: Number(lo), hi: Number(hi), exitedAt },
    ]);
  });

  it('a kill whose tree is not proven (no SUCCESS line): exit, never untrack', async () => {
    const { leader, lines, registry } = fakeWin();
    const handle = registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir() });
    handle.kill();
    await flush(300);
    leader.emit('exit', 1, null);
    leader.emit('close', 1, null);
    expect((await handle.done).killed).toBe(true);
    await flush(50);
    expect(lines.some((line) => line.startsWith(`exit ${LEADER} `))).toBe(true);
    expect(untracked(lines, LEADER)).toBe(false);
  });

  // WIN-TIMING-PREMISES-1 (rule E-l): the timeout path of "SystemRoot not a drive path" with a fake
  // leader, so no process start can race the timer: the timer asks for the tree kill, the async
  // call gets no helper and the production bound, and the fallback is `child.kill()` on our handle.
  // The timer's own moment is pinned with fake timers (round 21 build, R4): nothing at 299 ms, the
  // tree kill at 300 ms, with no wall-clock bound that load could break.
  it('a timeout with no helpers: the timer kills through our own handle, and the result says timedOut', async () => {
    const saved = process.env.SystemRoot;
    process.env.SystemRoot = '\\\\srv\\Windows';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { leader, registry } = fakeWin();
      const handle = registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir(), timeoutMs: 300 });
      await vi.advanceTimersByTimeAsync(299);
      expect(killAsyncSpy, 'no tree kill before timeoutMs').not.toHaveBeenCalled();
      expect(leader.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(killAsyncSpy, 'the tree kill at timeoutMs').toHaveBeenCalledTimes(1);
      expect(leader.kill, 'the own-handle kill at timeoutMs').toHaveBeenCalledTimes(1);
      expect(killAsyncSpy).toHaveBeenCalledTimes(1);
      expect(killAsyncSpy.mock.calls[0]!.slice(0, 4)).toEqual([
        [LEADER],
        true,
        undefined,
        winTree.WIN_TIMINGS.asyncKillMs,
      ]);
      leader.emit('exit', null, 'SIGTERM');
      leader.emit('close', null, 'SIGTERM');
      await vi.advanceTimersByTimeAsync(1000);
      expect(await handle.done).toMatchObject({
        timedOut: true,
        killed: true,
        exitCode: null,
        signal: 'SIGTERM',
      });
    } finally {
      vi.useRealTimers();
      if (saved === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = saved;
    }
  });

  it("killAll with the leader's SUCCESS line, then close: untrack", async () => {
    advancingClock();
    const { leader, lines, registry } = fakeWin({
      killTreesSync: (pids) => ({ ran: true, terminated: new Set(pids) }),
    });
    const handle = registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir() });
    registry.killAll();
    leader.emit('exit', 1, null);
    leader.emit('close', 1, null);
    expect((await handle.done).killed).toBe(true);
    await flush();
    const { lo } = registry.startedLeaders()[0]!;
    expect(lines).toContain(`untrack ${LEADER} ${lo}`);
    expect(leader.kill).not.toHaveBeenCalled();
    // The watchdog keys an entry by pid and lo (L8): the exit lines (killAll's and the exit
    // event's) and the untrack line carry the lo of the track line itself.
    const [word, pid, trackLo, trackHi] = lines[0]!.split(' ');
    expect([word, Number(pid)]).toEqual(['track', LEADER]);
    expect(Number(trackLo)).toBeLessThan(Number(trackHi));
    const exits = lines.filter((line) => line.startsWith(`exit ${LEADER} `));
    expect(exits).toHaveLength(2);
    for (const line of exits) expect(line).toMatch(new RegExp(`^exit ${LEADER} ${trackLo} \\d+$`));
    expect(lines.filter((line) => line.startsWith('untrack '))).toEqual([
      `untrack ${LEADER} ${trackLo}`,
    ]);
  });

  it('leakedPids() names a started leader until its exit, and not after exit and close (L6)', async () => {
    const { leader, registry } = fakeWin();
    const handle = registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir() });
    // No process call: the bookkeeping alone says the leader has not exited yet.
    expect(registry.leakedPids()).toEqual([LEADER]);
    leader.emit('exit', 0, null);
    leader.emit('close', 0, null);
    await handle.done;
    await flush();
    expect(registry.leakedPids()).toEqual([]);
  });

  it('killAll with a failed call: the fallback ends the leader and it is never untracked', async () => {
    const { leader, lines, registry } = fakeWin({
      killTreesSync: () => ({ ran: false, terminated: new Set() }),
    });
    const handle = registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir() });
    registry.killAll();
    expect(leader.kill).toHaveBeenCalledTimes(1);
    leader.emit('exit', 1, null);
    leader.emit('close', 1, null);
    await handle.done;
    await flush();
    expect(lines.some((line) => line.startsWith(`exit ${LEADER} `))).toBe(true);
    expect(untracked(lines, LEADER)).toBe(false);
  });

  it('dispose: one call names the live leader; it is sent as exit, not untrack', async () => {
    const asked: number[][] = [];
    const { lines, registry } = fakeWin({
      killTreesSync: (pids) => {
        asked.push([...pids]);
        return { ran: true, terminated: new Set(pids) };
      },
    });
    registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir() });
    registry.dispose();
    await flush();
    expect(asked).toEqual([[LEADER]]);
    expect(lines.some((line) => line.startsWith(`exit ${LEADER} `))).toBe(true);
    expect(untracked(lines, LEADER)).toBe(false);
  });

  it('dispose with two live leaders: one call names both', () => {
    setPlatform('win32');
    stubKill();
    const asked: number[][] = [];
    const first = fakeProc(LEADER);
    const second = fakeProc(LEADER + 2);
    useFake(first);
    useFake(second);
    const registry = newRegistryWith({
      watchdog: false,
      resolver: passthrough(),
      killTreesSync: (pids) => {
        asked.push([...pids]);
        return { ran: true, terminated: new Set(pids) };
      },
    });
    registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir() });
    registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir() });
    registry.dispose();
    expect(asked).toEqual([[LEADER, LEADER + 2]]);
  });

  it('close late: the sweep kills the verified descendant; a pipe still held is a leak', async () => {
    const leaks: LeakReport[] = [];
    let snapshots = 0;
    const { leader, lines, registry } = fakeWin({
      onLeak: (leak) => leaks.push(leak),
      snapshot: () => {
        snapshots += 1;
        const now = Date.now();
        return Promise.resolve([{ pid: DESCENDANT, ppid: LEADER, start: now - 100 }]);
      },
    });
    const handle = registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir() });
    leader.emit('exit', 7, null);
    const result = await handle.done;
    expect(result.exitCode).toBe(7);
    expect(snapshots).toBe(1);
    expect(leaks).toEqual([{ pid: LEADER, reason: 'pipe-held' }]);
    expect(registry.leakedPids()).toEqual([LEADER]);
    expect(untracked(lines, LEADER)).toBe(false);
    // D4a's witness leaves the D5 sweep out: its killAsync (no /T) is not counted.
    expect(killAsyncSpy).toHaveBeenCalledWith([DESCENDANT], false, systemExe('taskkill.exe'), 1000);
    expect(registry.treeKills()).toEqual({ mode: 'async', sync: 0, async: 0 });
  });

  it('close on time: no snapshot is taken', async () => {
    let snapshots = 0;
    const { leader, registry } = fakeWin({
      snapshot: () => {
        snapshots += 1;
        return Promise.resolve([]);
      },
    });
    const handle = registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir() });
    leader.emit('exit', 0, null);
    await flush(10);
    leader.emit('close', 0, null);
    await handle.done;
    await flush(150);
    expect(snapshots).toBe(0);
    expect(registry.leakedPids()).toEqual([]);
  });

  it('a failed snapshot is a leak; the next leader in the back-off is skipped with no snapshot', async () => {
    setPlatform('win32');
    stubKill();
    const leaks: LeakReport[] = [];
    let snapshots = 0;
    const first = fakeProc(LEADER);
    const second = fakeProc(LEADER + 2);
    useFake(first);
    useFake(second);
    const registry = newRegistryWith({
      watchdog: false,
      resolver: passthrough(),
      windowsTimings: { closeWaitMs: 50, snapshotMs: 500, backoffMs: 60_000 },
      onLeak: (leak) => leaks.push(leak),
      snapshot: () => {
        snapshots += 1;
        return Promise.reject(new Error('blocked'));
      },
    });
    const a = registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir() });
    first.emit('exit', 0, null);
    await a.done;
    const b = registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir() });
    second.emit('exit', 0, null);
    await b.done;
    expect(snapshots).toBe(1);
    expect(leaks).toEqual([
      { pid: LEADER, reason: 'snapshot-failed' },
      { pid: LEADER + 2, reason: 'snapshot-skipped' },
    ]);
  });

  it('a kill() after exit kills nothing and the result does not say killed', async () => {
    const { leader, registry } = fakeWin();
    const handle = registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir() });
    leader.emit('exit', 0, null);
    handle.kill();
    await flush(20);
    leader.emit('close', 0, null);
    expect((await handle.done).killed).toBeUndefined();
  });

  it('after exit a timeout changes nothing', async () => {
    const { leader, registry } = fakeWin();
    const handle = registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir(), timeoutMs: 30 });
    leader.emit('exit', 0, null);
    await flush(80);
    leader.emit('close', 0, null);
    const result = await handle.done;
    expect(result.timedOut).toBe(false);
    expect(result.killed).toBeUndefined();
  });
});

describe('log payload: onLeak (A13, step 5 part)', () => {
  it('gets exactly {pid, reason}, once per leader', async () => {
    const calls: unknown[][] = [];
    const { leader, registry } = fakeWin({
      onLeak: (...args: unknown[]) => calls.push(args),
      snapshot: () => Promise.reject(new Error('blocked')),
    });
    const handle = registry.start('C:\\tools\\claude.exe', [], { cwd: tmpdir() });
    leader.emit('exit', 0, null);
    await handle.done;
    await flush(100);
    expect(calls).toEqual([[{ pid: LEADER, reason: 'snapshot-failed' }]]);
    expect(Object.keys(calls[0]![0] as object)).toEqual(['pid', 'reason']);
  });
});

// --- the step 5 verifier findings, with fake children on every OS --------------------------------

const CLAUDE = 'C:\\tools\\claude.exe';
const ESRCH = (): never => {
  throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
};

/** Two fake leaders that get the same pid (a reused pid), a fake watchdog, and its lines. */
function fakeWinReused(options: ConstructorParameters<typeof ProcessRegistry>[0] = {}) {
  setPlatform('win32');
  stubKill();
  const first = fakeProc(LEADER);
  const second = fakeProc(LEADER);
  const dog = fakeProc();
  const lines: string[] = [];
  dog.stdin.on('data', (chunk: Buffer) =>
    lines.push(...chunk.toString().split('\n').filter(Boolean)),
  );
  useFake(first);
  if (options.watchdog !== false) useFake(dog);
  useFake(second);
  // D4a (step 7b): the async path, as in fakeWin.
  const registry = newRegistryWith({
    resolver: passthrough(),
    windowsTimings: { closeWaitMs: 50, snapshotMs: 500 },
    libuvVersion: '1.51.0',
    ...options,
  });
  return { first, second, lines, registry };
}

describe('win32 bookkeeping: a pid that a later leader reuses (finding 1)', () => {
  it('onLeak fires for each leader, and leakedPids() names the pid once', async () => {
    const leaks: LeakReport[] = [];
    const { first, second, registry } = fakeWinReused({
      watchdog: false,
      onLeak: (leak) => leaks.push(leak),
      snapshot: () => Promise.reject(new Error('blocked')),
    });
    const a = registry.start(CLAUDE, [], { cwd: tmpdir() });
    first.emit('exit', 0, null);
    await a.done;
    const b = registry.start(CLAUDE, [], { cwd: tmpdir() });
    second.emit('exit', 0, null);
    await b.done;
    expect(leaks).toEqual([
      { pid: LEADER, reason: 'snapshot-failed' },
      { pid: LEADER, reason: 'snapshot-skipped' },
    ]);
    expect(registry.leakedPids()).toEqual([LEADER]);
  });

  it("an earlier leader's lines name its own lo, never the later leader's", async () => {
    const { first, lines, registry } = fakeWinReused({
      killTreesSync: (pids) => ({ ran: true, terminated: new Set(pids) }),
    });
    registry.start(CLAUDE, [], { cwd: tmpdir() });
    registry.killAll();
    first.emit('exit', 1, null);
    await flush(5);
    registry.start(CLAUDE, [], { cwd: tmpdir() });
    // The earlier leader's close comes after the later leader was tracked.
    first.emit('close', 1, null);
    await flush();
    const [a, b] = registry.startedLeaders();
    expect(b!.lo).toBeGreaterThan(a!.lo);
    expect(lines.filter((line) => line.startsWith(`track ${LEADER} `))).toEqual([
      `track ${LEADER} ${a!.lo} ${a!.hi}`,
      `track ${LEADER} ${b!.lo} ${b!.hi}`,
    ]);
    expect(lines.filter((line) => line.startsWith(`exit ${LEADER} `)).length).toBeGreaterThan(0);
    for (const line of lines.filter((entry) => entry.startsWith(`exit ${LEADER} `))) {
      expect(line).toMatch(new RegExp(`^exit ${LEADER} ${a!.lo} \\d+$`));
    }
    expect(lines.filter((line) => line.startsWith(`untrack ${LEADER}`))).toEqual([
      `untrack ${LEADER} ${a!.lo}`,
    ]);
  });
});

describe('win32 bookkeeping: what proves a tree (D6, L5; findings 3, 4, 9)', () => {
  it('a sync kill that did not run proves nothing, even with SUCCESS lines; the fallback ends the leader', async () => {
    const { leader, lines, registry } = fakeWin({
      killTreesSync: (pids) => ({ ran: false, terminated: new Set(pids) }),
    });
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    registry.killAll();
    expect(leader.kill).toHaveBeenCalledTimes(1);
    leader.emit('exit', 1, null);
    leader.emit('close', 1, null);
    await handle.done;
    await flush();
    expect(lines.some((line) => line.startsWith(`exit ${LEADER} `))).toBe(true);
    expect(untracked(lines, LEADER)).toBe(false);
  });

  it('an async tree kill that did not run proves nothing, even with SUCCESS lines; the fallback ends the leader', async () => {
    killAsyncSpy.mockImplementationOnce((pids) =>
      Promise.resolve({
        ran: false,
        terminated: new Set(pids),
      }),
    );
    const { leader, lines, registry } = fakeWin();
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    await flush(20);
    expect(killAsyncSpy).toHaveBeenCalledTimes(1);
    expect(leader.kill).toHaveBeenCalledTimes(1);
    leader.emit('exit', 1, null);
    leader.emit('close', 1, null);
    expect((await handle.done).killed).toBe(true);
    await flush();
    expect(untracked(lines, LEADER)).toBe(false);
  });

  it("an async tree kill that ran with the leader's SUCCESS line, then close: untrack, no fallback", async () => {
    killAsyncSpy.mockImplementationOnce((pids) =>
      Promise.resolve({ ran: true, terminated: new Set(pids) }),
    );
    const { leader, lines, registry } = fakeWin();
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    await flush(20);
    expect(leader.kill).not.toHaveBeenCalled();
    leader.emit('exit', 1, null);
    leader.emit('close', 1, null);
    await handle.done;
    await flush();
    expect(lines).toContain(`untrack ${LEADER} ${registry.startedLeaders()[0]!.lo}`);
  });

  it('exit while the async tree kill runs: the helper is stopped at exit and its report proves nothing (L3; step 5 verifier finding 1)', async () => {
    let signal: AbortSignal | undefined;
    let answer: (report: { ran: boolean; terminated: Set<number> }) => void = () => undefined;
    killAsyncSpy.mockImplementationOnce((_pids, _tree, _taskkill, _ms, given?: AbortSignal) => {
      signal = given;
      return new Promise((resolve) => {
        answer = resolve;
      });
    });
    const { leader, lines, registry } = fakeWin();
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    await flush(20);
    expect(killAsyncSpy).toHaveBeenCalledTimes(1);
    expect(signal?.aborted).toBe(false);
    leader.emit('exit', 1, null);
    // Stopped inside the exit handler, while the leader's handle is still held (D4).
    expect(signal!.aborted).toBe(true);
    // A pid freed at exit may name a stranger by now: its SUCCESS line is not the leader's proof.
    answer({ ran: true, terminated: new Set([LEADER]) });
    leader.emit('close', 1, null);
    expect((await handle.done).killed).toBe(true);
    await flush(20);
    expect(leader.kill).not.toHaveBeenCalled();
    expect(lines.some((line) => line.startsWith(`exit ${LEADER} `))).toBe(true);
    expect(untracked(lines, LEADER)).toBe(false);
  });

  it('an async tree kill that ran without the SUCCESS line: child.kill() ends the leader (D4)', async () => {
    killAsyncSpy.mockImplementationOnce(() =>
      Promise.resolve({ ran: true, terminated: new Set() }),
    );
    const { leader, lines, registry } = fakeWin();
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    await flush(20);
    expect(leader.kill).toHaveBeenCalledTimes(1);
    leader.emit('exit', 1, null);
    leader.emit('close', 1, null);
    await handle.done;
    await flush();
    expect(untracked(lines, LEADER)).toBe(false);
  });

  it("an async tree kill whose only SUCCESS line names another pid: the leader's own line is missing, so child.kill() and never untrack (D6, L5)", async () => {
    killAsyncSpy.mockImplementationOnce(() =>
      Promise.resolve({ ran: true, terminated: new Set([DESCENDANT]) }),
    );
    const { leader, lines, registry } = fakeWin();
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    await flush(20);
    expect(killAsyncSpy).toHaveBeenCalledTimes(1);
    expect(leader.kill).toHaveBeenCalledTimes(1);
    leader.emit('exit', 1, null);
    leader.emit('close', 1, null);
    expect((await handle.done).killed).toBe(true);
    await flush();
    expect(lines.some((line) => line.startsWith(`exit ${LEADER} `))).toBe(true);
    expect(untracked(lines, LEADER)).toBe(false);
  });

  it('a sync kill of two leaders whose report names only the first: only the first tree is proven; the second gets child.kill() and stays exit (D6, L5)', async () => {
    setPlatform('win32');
    stubKill();
    const first = fakeProc(LEADER);
    const second = fakeProc(LEADER + 2);
    const dog = fakeProc();
    const lines: string[] = [];
    dog.stdin.on('data', (chunk: Buffer) =>
      lines.push(...chunk.toString().split('\n').filter(Boolean)),
    );
    useFake(first);
    useFake(dog);
    useFake(second);
    const asked: number[][] = [];
    const registry = newRegistryWith({
      resolver: passthrough(),
      windowsTimings: { closeWaitMs: 50, snapshotMs: 500 },
      killTreesSync: (pids) => {
        asked.push([...pids]);
        return { ran: true, terminated: new Set([LEADER]) };
      },
    });
    const a = registry.start(CLAUDE, [], { cwd: tmpdir() });
    const b = registry.start(CLAUDE, [], { cwd: tmpdir() });
    registry.killAll();
    expect(asked).toEqual([[LEADER, LEADER + 2]]);
    expect(first.kill).not.toHaveBeenCalled();
    expect(second.kill).toHaveBeenCalledTimes(1);
    for (const child of [first, second]) {
      child.emit('exit', 1, null);
      child.emit('close', 1, null);
    }
    expect((await a.done).killed).toBe(true);
    expect((await b.done).killed).toBe(true);
    await flush();
    const [la, lb] = registry.startedLeaders();
    expect(lines.filter((line) => line.startsWith('untrack '))).toEqual([
      `untrack ${LEADER} ${la!.lo}`,
    ]);
    expect(lines.some((line) => line.startsWith(`exit ${LEADER + 2} ${lb!.lo} `))).toBe(true);
    expect(untracked(lines, LEADER + 2)).toBe(false);
  });

  it('an empty sweep while a pipe is still held, then close: never untrack (WIN-002)', async () => {
    const leaks: LeakReport[] = [];
    const { leader, lines, registry } = fakeWin({
      onLeak: (leak) => leaks.push(leak),
      snapshot: () => Promise.resolve([]),
    });
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    leader.emit('exit', 7, null);
    expect((await handle.done).exitCode).toBe(7);
    expect(leaks).toEqual([{ pid: LEADER, reason: 'pipe-held' }]);
    leader.emit('close', 7, null);
    await flush(20);
    expect(untracked(lines, LEADER)).toBe(false);
  });

  it('an empty sweep, then close within the wait: untrack (L5, the second proof)', async () => {
    const { leader, lines, registry } = fakeWin({
      snapshot: () => {
        leader.emit('close', 7, null);
        return Promise.resolve([]);
      },
    });
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    leader.emit('exit', 7, null);
    expect((await handle.done).exitCode).toBe(7);
    await flush(20);
    expect(lines).toContain(`untrack ${LEADER} ${registry.startedLeaders()[0]!.lo}`);
  });

  it('a sweep that kills a descendant, then close: never untrack', async () => {
    const leaks: LeakReport[] = [];
    const { leader, lines, registry } = fakeWin({
      onLeak: (leak) => leaks.push(leak),
      snapshot: () => Promise.resolve([{ pid: DESCENDANT, ppid: LEADER, start: Date.now() - 100 }]),
    });
    killAsyncSpy.mockImplementationOnce(() => {
      leader.emit('close', 7, null);
      return Promise.resolve({ ran: true, terminated: new Set([DESCENDANT]) });
    });
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    leader.emit('exit', 7, null);
    expect((await handle.done).exitCode).toBe(7);
    await flush(20);
    expect(killAsyncSpy).toHaveBeenCalledWith([DESCENDANT], false, systemExe('taskkill.exe'), 1000);
    expect(leaks).toEqual([]);
    expect(untracked(lines, LEADER)).toBe(false);
  });

  it('a proven /T kill whose sweep still finds a descendant, then close: never untrack', async () => {
    const { leader, lines, registry } = fakeWin({
      snapshot: () => Promise.resolve([{ pid: DESCENDANT, ppid: LEADER, start: Date.now() - 100 }]),
    });
    killAsyncSpy
      .mockImplementationOnce((pids) => Promise.resolve({ ran: true, terminated: new Set(pids) }))
      .mockImplementationOnce(() => {
        leader.emit('close', 1, null);
        return Promise.resolve({ ran: true, terminated: new Set([DESCENDANT]) });
      });
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    await flush(20);
    leader.emit('exit', 1, null);
    await handle.done;
    await flush(20);
    expect(killAsyncSpy).toHaveBeenCalledTimes(2);
    expect(untracked(lines, LEADER)).toBe(false);
  });

  it('a descendant that outlives the sweep kill is a survivor (D5)', async () => {
    const leaks: LeakReport[] = [];
    const { leader, registry } = fakeWin({
      onLeak: (leak) => leaks.push(leak),
      snapshot: () => Promise.resolve([{ pid: DESCENDANT, ppid: LEADER, start: Date.now() - 100 }]),
    });
    vi.spyOn(process, 'kill').mockImplementation((pid) => (pid === DESCENDANT ? true : ESRCH()));
    killAsyncSpy.mockImplementationOnce(() =>
      Promise.resolve({ ran: true, terminated: new Set() }),
    );
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    leader.emit('exit', 7, null);
    await handle.done;
    expect(leaks).toEqual([{ pid: LEADER, reason: 'survivor' }]);
    expect(registry.leakedPids()).toEqual([LEADER]);
  });
});

describe('win32 bookkeeping: a second leader and the running snapshot (D5; step 5 verifier finding 7)', () => {
  it("a leader that exits while an earlier leader's snapshot runs waits for one more snapshot and walks it", async () => {
    setPlatform('win32');
    stubKill();
    const first = fakeProc(LEADER);
    const second = fakeProc(LEADER + 2);
    useFake(first);
    useFake(second);
    let calls = 0;
    let releaseFirst: (rows: SnapshotRow[]) => void = () => undefined;
    const registry: ProcessRegistry = newRegistryWith({
      watchdog: false,
      resolver: passthrough(),
      windowsTimings: { closeWaitMs: 50, snapshotMs: 5000 },
      snapshot: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise((resolve) => {
            releaseFirst = resolve;
          });
        }
        // The second snapshot shows the later leader's descendant; the first one did not.
        const { lo } = registry.startedLeaders()[1]!;
        return Promise.resolve([{ pid: DESCENDANT, ppid: LEADER + 2, start: lo + 10 }]);
      },
    });
    killAsyncSpy.mockImplementation(() => Promise.resolve({ ran: true, terminated: new Set() }));
    const a = registry.start(CLAUDE, [], { cwd: tmpdir() });
    const b = registry.start(CLAUDE, [], { cwd: tmpdir() });
    first.emit('exit', 0, null);
    await flush(120);
    expect(calls).toBe(1);
    // B exits well after the running snapshot started, so that snapshot cannot show B's tree.
    second.emit('exit', 0, null);
    await flush(120);
    expect(calls).toBe(1);
    releaseFirst([]);
    await Promise.all([a.done, b.done]);
    expect(calls).toBe(2);
    expect(killAsyncSpy).toHaveBeenCalledWith([DESCENDANT], false, systemExe('taskkill.exe'), 1000);
  });
});

describe('win32 bookkeeping: dispose (L3, L4; finding 9)', () => {
  it('kill(), then dispose() in the same tick: the async kill never starts', async () => {
    const { registry } = fakeWin({
      killTreesSync: (pids) => ({ ran: true, terminated: new Set(pids) }),
    });
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    registry.dispose();
    await flush(20);
    expect(killAsyncSpy).not.toHaveBeenCalled();
  });

  it('exit, then dispose() during the close wait: the call ends at once with the saved code', async () => {
    let snapshots = 0;
    const { leader, registry } = fakeWin({
      windowsTimings: { closeWaitMs: 200, snapshotMs: 500 },
      snapshot: () => {
        snapshots += 1;
        return Promise.resolve([]);
      },
    });
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    leader.emit('exit', 5, null);
    registry.dispose();
    const result = await Promise.race([handle.done, flush(100).then(() => 'pending' as const)]);
    expect(result).toMatchObject({ exitCode: 5 });
    await flush(300);
    expect(snapshots).toBe(0);
  });

  it("dispose() while the sweep's snapshot runs: the helper is stopped and the call ends", async () => {
    let signal: AbortSignal | undefined;
    const { leader, registry } = fakeWin({
      windowsTimings: { closeWaitMs: 50, snapshotMs: 5000 },
      snapshot: (given) => {
        signal = given;
        return new Promise(() => undefined);
      },
    });
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    leader.emit('exit', 5, null);
    await flush(150);
    expect(signal?.aborted).toBe(false);
    registry.dispose();
    expect(signal!.aborted).toBe(true);
    const result = await Promise.race([handle.done, flush(100).then(() => 'pending' as const)]);
    expect(result).toMatchObject({ exitCode: 5 });
  });
});

// --- L7's shutdown bound, busy folders on a fake disk (round 22, WIN-DISPOSE-BUDGET-1) -----------

/** The bound of `dispose()`'s folder sweep (`SHUTDOWN_DIRS_MS`, L7 round 22). */
const SWEEP_MS = 1000;
/**
 * The I/O of one failing try on a busy folder (round 22, EFF-1). The VM measured about 330 ms per
 * delayed attempt on a busy folder (r22/a21/raw/diag/p22a-deactivate.log): 150 ms of backoff and
 * three tries, so about 60 ms per try. A no-sleep try costs it too; a model where it is 0 hid
 * pass 1's deadline and the warm releases' cost.
 */
const TRY_MS = 60;
/** rmSync's backoff in one delayed attempt (maxRetries 2, retryDelay 50): 50 + 100 ms. */
const BACKOFF_MS = 150;
/** One delayed attempt on a busy folder: three tries and the backoff (330 ms). */
const ONE_DELAYED_MS = 3 * TRY_MS + BACKOFF_MS;
/** What VS Code's shared 5000 ms leaves after D6's kill calls (A41: both under 2500 ms). */
const DEACTIVATE_SHARE_MS = 2500;

/**
 * The sleep of one rmSync call whose every try fails: Node's rimraf sleeps i × retryDelay before
 * try i + 1. Modelled from the options the runner passes, not measured.
 */
function backoffMs(options?: nodeFs.RmOptions): number {
  const retries = options?.maxRetries ?? 0;
  const delay = options?.retryDelay ?? 100;
  let ms = 0;
  for (let i = 1; i <= retries; i += 1) ms += i * delay;
  return ms;
}

interface RmAttempt {
  dir: string;
  backoff: number;
}

/**
 * A fake disk for L7: an rmSync call makes `maxRetries + 1` tries, each of which fails on a busy
 * folder after `TRY_MS` of I/O, with rimraf's sleep of i × retryDelay before try i + 1; a call
 * whose every try fails throws EBUSY. Both move a virtual clock that `performance.now()` and
 * `Date.now()` read; a free folder (or a try once it is free) is removed for real. `busy` maps a
 * folder to the number of tries it still fails (round 22 EFF-1: tries, not calls, so a delayed
 * attempt can succeed on its second try). `attempts` holds the failed calls.
 */
function busyDisk(): { busy: Map<string, number>; attempts: RmAttempt[]; now: () => number } {
  const busy = new Map<string, number>();
  const attempts: RmAttempt[] = [];
  let clock = 0;
  const real = rmSyncSpy.getMockImplementation()!;
  rmSyncSpy.mockImplementation((path: nodeFs.PathLike, options?: nodeFs.RmOptions) => {
    const dir = String(path);
    const tries = (options?.maxRetries ?? 0) + 1;
    const delay = options?.retryDelay ?? 100;
    for (let i = 0; i < tries; i += 1) {
      clock += i * delay;
      const left = busy.get(dir) ?? 0;
      if (left <= 0) return real(path, options);
      busy.set(dir, left - 1);
      clock += TRY_MS;
    }
    attempts.push({ dir, backoff: backoffMs(options) });
    throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
  });
  const perf = performance.now();
  const wall = Date.now();
  vi.spyOn(performance, 'now').mockImplementation(() => perf + clock);
  vi.spyOn(Date, 'now').mockImplementation(() => wall + clock);
  return { busy, attempts, now: () => clock };
}

/** Calls `seen` when the registry ends the watchdog's stdin (its EOF). */
function watchEof(dog: FakeChild, seen: () => void): void {
  const end = dog.stdin.end.bind(dog.stdin) as (...all: unknown[]) => PassThrough;
  dog.stdin.end = ((...all: unknown[]) => {
    seen();
    return end(...all);
  }) as typeof dog.stdin.end;
}

/** The attempts per folder, and the delayed ones (a backoff) per folder. */
function triesOf(attempts: readonly RmAttempt[]): { all: number; delayed: number } {
  const all = new Map<string, number>();
  const delayed = new Map<string, number>();
  for (const { dir, backoff } of attempts) {
    all.set(dir, (all.get(dir) ?? 0) + 1);
    if (backoff > 0) delayed.set(dir, (delayed.get(dir) ?? 0) + 1);
  }
  return { all: Math.max(0, ...all.values()), delayed: Math.max(0, ...delayed.values()) };
}

/**
 * Ends a busy-disk case: every folder is free again, one `removeDir` on win32 drains the retry
 * list (L7), and the folders go, so nothing reaches the next case.
 */
function freeDisk(disk: { busy: Map<string, number> } | undefined, made: readonly string[]): void {
  disk?.busy.clear();
  setPlatform('win32');
  removeDir(makeEmptyDir('magipilot-l7-'));
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
}

/**
 * A real `ClaudeCliBackend` whose warm processes never end (round 22, EFF-1): its registry is a
 * stub whose `start` records the folder `spawnWarm` made and hands back a handle that never exits,
 * so at `dispose()` every warm folder is still a live leader's cwd, as on win32 where the kill is
 * queued. `prime()` makes `size` warm folders.
 */
function stubWarmBackend(size: number): { backend: ClaudeCliBackend; cwds: string[] } {
  const cwds: string[] = [];
  const processes = {
    start: (_command: string, _args: readonly string[], options: { cwd: string }) => {
      cwds.push(options.cwd);
      return {
        pid: undefined,
        startedAt: 0,
        write: () => undefined,
        end: () => undefined,
        kill: () => undefined,
        done: new Promise<never>(() => undefined),
      };
    },
  } as unknown as ProcessRegistry;
  const backend = new ClaudeCliBackend({
    path: CLAUDE,
    model: 'haiku',
    warmPoolSize: size,
    disableNonessentialTraffic: true,
    timeoutMs: 60_000,
    processes,
  });
  backend.prime();
  return { backend, cwds };
}

/** A fake win32 registry whose kill proves every tree, with the gate's options. */
function busyRegistry(gate: Gate, options: ConstructorParameters<typeof ProcessRegistry>[0] = {}) {
  return fakeWin({
    ...gateOptions(gate),
    killTreesSync: (pids) => ({ ran: true, terminated: new Set(pids) }),
    ...options,
  });
}

for (const gate of GATES)
  describe(`win32 deactivate: busy folders on a fake disk (${gate.name})`, () => {
    it('the deactivate order with every folder busy: dispose tries each folder at most twice, its modelled delay stays inside the bound, the EOF comes, and the folders left are kept and reported', () => {
      const reports: unknown[] = [];
      const { dog, registry } = busyRegistry(gate, {
        onFoldersLeft: (report: unknown) => reports.push(report),
      });
      // A tracked leader: the watchdog runs, so its EOF can be seen.
      registry.start(CLAUDE, [], { cwd: tmpdir() });
      let disk: ReturnType<typeof busyDisk> | undefined;
      const made: string[] = [];
      try {
        disk = busyDisk();
        const clock = disk.now;
        let eofAt: number | undefined;
        watchEof(dog, () => (eofAt ??= clock()));
        // Three folders already on the retry list from earlier calls; five warm folders of a real
        // ClaudeCliBackend (warmPoolSize 4 and a replacement), each still the cwd of its live
        // process when the backend's dispose runs (round 22, EFF-1); eight call folders of the
        // registry, still the cwd of their calls.
        const earlier = Array.from({ length: 3 }, () => makeEmptyDir('magipilot-l7-'));
        const { backend, cwds: warm } = stubWarmBackend(5);
        expect(warm, 'premise: five warm folders').toHaveLength(5);
        const calls = Array.from({ length: 8 }, () => registry.makeDir('magipilot-claude-'));
        made.push(...earlier, ...warm, ...calls);
        for (const dir of made) disk.busy.set(dir, Number.POSITIVE_INFINITY);
        for (const dir of earlier) removeDir(dir);
        expect([...leftoverDirs()].sort(), 'premise: three folders on the retry list').toEqual(
          [...earlier].sort(),
        );
        // deactivate: the backends (the warm releases), then the registry.
        const from = disk.now();
        const callsBefore = rmSyncSpy.mock.calls.length;
        backend.dispose();
        expect
          .soft(
            rmSyncSpy.mock.calls.slice(callsBefore).filter(([path]) => warm.includes(String(path)))
              .length,
            "removal attempts on the warm folders in the backend's dispose",
          )
          .toBe(0);
        expect.soft(disk.now() - from, "the backend's dispose's modelled delay (ms)").toBe(0);
        expect
          .soft(
            warm.filter((dir) => !leftoverDirs().includes(dir)),
            'every warm folder is left to the sweep on the retry list',
          )
          .toEqual([]);
        const disposeAt = disk.now();
        const before = disk.attempts.length;
        registry.dispose();
        const tries = triesOf(disk.attempts.slice(before));
        expect.soft(tries.all, 'attempts on one folder in dispose').toBeLessThanOrEqual(2);
        expect
          .soft(tries.delayed, 'delayed attempts on one folder in dispose')
          .toBeLessThanOrEqual(1);
        expect
          .soft(disk.now() - disposeAt, "dispose's modelled delay (ms)")
          .toBeLessThanOrEqual(SWEEP_MS + ONE_DELAYED_MS);
        expect.soft(eofAt, "the watchdog's EOF").toBeDefined();
        expect
          .soft((eofAt ?? Number.POSITIVE_INFINITY) - from, 'modelled delay to the EOF (ms)')
          .toBeLessThanOrEqual(DEACTIVATE_SHARE_MS);
        expect
          .soft([...leftoverDirs()].sort(), 'every folder left is kept on the retry list')
          .toEqual([...made].sort());
        expect
          .soft(reports, 'the folders left are reported once, as numbers')
          .toEqual([{ count: 16, cut: true }]);
      } finally {
        freeDisk(disk, made);
      }
      expect(leftoverDirs()).toEqual([]);
    });

    it('more busy folders than the bound allows one try each: the first pass stops at the bound (round 22, EFF-1)', () => {
      const reports: unknown[] = [];
      const { registry } = busyRegistry(gate, {
        onFoldersLeft: (report: unknown) => reports.push(report),
      });
      registry.start(CLAUDE, [], { cwd: tmpdir() });
      let disk: ReturnType<typeof busyDisk> | undefined;
      const made: string[] = [];
      try {
        disk = busyDisk();
        // 30 tries of TRY_MS take 1800 ms, past the bound: pass 1 must check its deadline.
        made.push(...Array.from({ length: 30 }, () => registry.makeDir('magipilot-claude-')));
        for (const dir of made) disk.busy.set(dir, Number.POSITIVE_INFINITY);
        const from = disk.now();
        registry.dispose();
        expect
          .soft(disk.now() - from, "dispose's modelled delay (ms)")
          .toBeLessThanOrEqual(SWEEP_MS + TRY_MS);
        expect.soft(triesOf(disk.attempts).all, 'attempts on one folder').toBeLessThanOrEqual(1);
        expect.soft([...leftoverDirs()].sort()).toEqual([...made].sort());
        expect.soft(reports).toEqual([{ count: 30, cut: true }]);
      } finally {
        freeDisk(disk, made);
      }
      expect(leftoverDirs()).toEqual([]);
    });

    it("removeDir gives its own folder rmSync's delayed retry, so a folder freed during it goes (round 22, EFF-1)", () => {
      setPlatform('win32');
      let disk: ReturnType<typeof busyDisk> | undefined;
      const made: string[] = [];
      try {
        disk = busyDisk();
        made.push(makeEmptyDir('magipilot-l7-'));
        // Busy for its first try only: the call's second try finds it free.
        disk.busy.set(made[0]!, 1);
        removeDir(made[0]!);
        expect.soft(nodeFs.existsSync(made[0]!), 'the folder is gone').toBe(false);
        expect.soft(leftoverDirs(), 'nothing on the retry list').toEqual([]);
        expect.soft(disk.now(), 'one failed try and the first backoff (ms)').toBe(TRY_MS + 50);
      } finally {
        freeDisk(disk, made);
      }
      expect(leftoverDirs()).toEqual([]);
    });

    it('a later removeDir walks the retry list with one try per folder and no sleep (round 22, EFF-1)', () => {
      setPlatform('win32');
      let disk: ReturnType<typeof busyDisk> | undefined;
      const made: string[] = [];
      try {
        disk = busyDisk();
        const listed = Array.from({ length: 6 }, () => makeEmptyDir('magipilot-l7-'));
        made.push(...listed);
        for (const dir of listed) disk.busy.set(dir, Number.POSITIVE_INFINITY);
        for (const dir of listed) leaveDirToSweep(dir);
        expect([...leftoverDirs()].sort(), 'premise: six folders on the retry list').toEqual(
          [...listed].sort(),
        );
        const next = makeEmptyDir('magipilot-l7-');
        made.push(next);
        const from = disk.now();
        removeDir(next);
        expect.soft(nodeFs.existsSync(next), 'the free folder is gone').toBe(false);
        expect
          .soft(disk.now() - from, "the later call's modelled delay (ms)")
          .toBe(listed.length * TRY_MS);
        expect.soft(triesOf(disk.attempts).delayed, 'delayed attempts on a listed folder').toBe(0);
      } finally {
        freeDisk(disk, made);
      }
      expect(leftoverDirs()).toEqual([]);
    });

    it('busy folders do not starve the removable ones: every folder gets an attempt before any delayed retry', () => {
      const reports: unknown[] = [];
      const { registry } = busyRegistry(gate, {
        onFoldersLeft: (report: unknown) => reports.push(report),
      });
      registry.start(CLAUDE, [], { cwd: tmpdir() });
      let disk: ReturnType<typeof busyDisk> | undefined;
      const made: string[] = [];
      try {
        disk = busyDisk();
        const stuck = Array.from({ length: 8 }, () => registry.makeDir('magipilot-claude-'));
        const free = Array.from({ length: 4 }, () => registry.makeDir('magipilot-claude-'));
        // Two folders a call could not remove, free by the time of dispose.
        const freed = Array.from({ length: 2 }, () => makeEmptyDir('magipilot-l7-'));
        made.push(...stuck, ...free, ...freed);
        for (const dir of [...stuck, ...freed]) disk.busy.set(dir, Number.POSITIVE_INFINITY);
        for (const dir of freed) removeDir(dir);
        expect([...leftoverDirs()].sort(), 'premise').toEqual([...freed].sort());
        for (const dir of freed) disk.busy.delete(dir);
        registry.dispose();
        expect.soft([...free, ...freed].filter((dir) => nodeFs.existsSync(dir))).toEqual([]);
        expect.soft([...leftoverDirs()].sort()).toEqual([...stuck].sort());
        expect.soft(reports).toEqual([{ count: 8, cut: true }]);
      } finally {
        freeDisk(disk, made);
      }
      expect(leftoverDirs()).toEqual([]);
    });

    it("a folder its call's process frees just after the kill goes on the delayed retry; nothing is reported", () => {
      const reports: unknown[] = [];
      const { registry } = busyRegistry(gate, {
        onFoldersLeft: (report: unknown) => reports.push(report),
      });
      registry.start(CLAUDE, [], { cwd: tmpdir() });
      let disk: ReturnType<typeof busyDisk> | undefined;
      const made: string[] = [];
      try {
        disk = busyDisk();
        made.push(...Array.from({ length: 3 }, () => registry.makeDir('magipilot-claude-')));
        for (const dir of made) disk.busy.set(dir, 1);
        registry.dispose();
        expect.soft(made.filter((dir) => nodeFs.existsSync(dir))).toEqual([]);
        expect.soft(leftoverDirs()).toEqual([]);
        expect.soft(reports).toEqual([]);
      } finally {
        freeDisk(disk, made);
      }
    });

    it('a report callback that throws never stops dispose, and the EOF still comes first', () => {
      const order: string[] = [];
      const { dog, registry } = busyRegistry(gate, {
        onFoldersLeft: () => {
          order.push('report');
          throw new Error('log gone');
        },
      });
      registry.start(CLAUDE, [], { cwd: tmpdir() });
      watchEof(dog, () => order.push('eof'));
      let disk: ReturnType<typeof busyDisk> | undefined;
      const made: string[] = [];
      try {
        disk = busyDisk();
        made.push(registry.makeDir('magipilot-claude-'));
        disk.busy.set(made[0]!, Number.POSITIVE_INFINITY);
        expect(() => registry.dispose()).not.toThrow();
        expect(order[0]).toBe('eof');
      } finally {
        freeDisk(disk, made);
      }
    });
  });

// The verifier's mutant R9 (round 22, r22/eff/mut_runner.py: pass 1 without `cut = true`) is
// equivalent on win32, where pass 2 sets the flag; on POSIX only pass 1 can set it.
describe('POSIX deactivate: folders that cannot be removed on a fake disk (round 22, EFF-1)', () => {
  it.skipIf(process.platform === 'win32')(
    'a POSIX sweep cut by its bound in pass 1 reports cut, and keeps each folder on disk',
    () => {
      const reports: unknown[] = [];
      const registry = newRegistryWith({
        watchdog: false,
        onFoldersLeft: (report: unknown) => reports.push(report),
      });
      let disk: ReturnType<typeof busyDisk> | undefined;
      const made: string[] = [];
      try {
        disk = busyDisk();
        made.push(...Array.from({ length: 30 }, () => registry.makeDir('magipilot-claude-')));
        for (const dir of made) disk.busy.set(dir, Number.POSITIVE_INFINITY);
        registry.dispose();
        expect.soft(made.filter((dir) => !nodeFs.existsSync(dir))).toEqual([]);
        expect.soft(leftoverDirs(), 'no retry list on POSIX').toEqual([]);
        expect.soft(reports).toEqual([{ count: 30, cut: true }]);
      } finally {
        disk?.busy.clear();
        for (const dir of made) rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('win32 bookkeeping: the audit (L6, L11; finding 8)', () => {
  it("auditLeaks() adds a dead leader's verified descendant, and nothing outside its life", async () => {
    let rows: SnapshotRow[] = [];
    const { leader, registry } = fakeWin({ snapshot: () => Promise.resolve(rows) });
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    leader.emit('exit', 0, null);
    leader.emit('close', 0, null);
    await handle.done;
    const { lo, exitedAt } = registry.startedLeaders()[0]!;
    expect(exitedAt).toBeDefined();
    rows = [
      { pid: DESCENDANT, ppid: LEADER, start: lo + 10 },
      { pid: DESCENDANT + 2, ppid: LEADER, start: exitedAt! + 1000 },
    ];
    expect(registry.leakedPids()).toEqual([]);
    expect(await registry.auditLeaks()).toEqual([DESCENDANT]);
  });

  it('auditLeaks() adds a leader still alive by its start time, and its descendants', async () => {
    let rows: SnapshotRow[] = [];
    const { leader, registry } = fakeWin({ snapshot: () => Promise.resolve(rows) });
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    leader.emit('exit', 0, null);
    leader.emit('close', 0, null);
    await handle.done;
    const { lo } = registry.startedLeaders()[0]!;
    rows = [
      { pid: LEADER, ppid: 4, start: lo },
      { pid: DESCENDANT, ppid: LEADER, start: lo + 10 },
    ];
    expect((await registry.auditLeaks()).sort()).toEqual([LEADER, DESCENDANT].sort());
  });

  it('auditLeaks() keeps a pipe-held leader that no snapshot row links to anything (WIN-003; step 5 verifier finding 5)', async () => {
    const { leader, registry } = fakeWin({ snapshot: () => Promise.resolve([]) });
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    // exit and never close: the empty sweep cannot see the holder, so the pipe is held.
    leader.emit('exit', 0, null);
    await handle.done;
    expect(registry.leakedPids()).toEqual([LEADER]);
    expect(await registry.auditLeaks()).toEqual([LEADER]);
  });

  it("auditLeaks() throws when the snapshot fails or hangs (the source of L11's unknown)", async () => {
    const failing = fakeWin({ snapshot: () => Promise.reject(new Error('blocked')) });
    await expect(failing.registry.auditLeaks()).rejects.toThrow();
    const hanging = newRegistryWith({
      watchdog: false,
      windowsTimings: { snapshotMs: 100 },
      snapshot: () => new Promise(() => undefined),
    });
    await expect(hanging.auditLeaks()).rejects.toThrow('snapshot timed out');
  });
});

describe('win32 bookkeeping: the production bounds and the watchdog spawn (findings 11, 13)', () => {
  it('the default kills name taskkill below SystemRoot with the step 0 bounds (D4 to D6)', async () => {
    const saved = process.env.SystemRoot;
    process.env.SystemRoot = 'C:\\Windows';
    try {
      const taskkill = 'C:\\Windows\\System32\\taskkill.exe';
      killAsyncSpy.mockImplementation(() => Promise.resolve({ ran: true, terminated: new Set() }));
      spawnSyncSpy.mockImplementation(() => ({
        pid: 0,
        output: [],
        stdout: '',
        stderr: '',
        status: 0,
        signal: null,
      }));
      const { leader, registry } = fakeWin({
        snapshot: () =>
          Promise.resolve([{ pid: DESCENDANT, ppid: LEADER, start: Date.now() - 100 }]),
      });
      const killed = registry.start(CLAUDE, [], { cwd: tmpdir() });
      killed.kill();
      await flush(20);
      expect(killAsyncSpy).toHaveBeenCalledWith(
        [LEADER],
        true,
        taskkill,
        1500,
        expect.any(AbortSignal),
      );
      leader.emit('exit', 1, null);
      await killed.done;
      expect(killAsyncSpy).toHaveBeenCalledWith([DESCENDANT], false, taskkill, 1000);
      const live = fakeProc(LEADER + 2);
      useFake(live);
      registry.start(CLAUDE, [], { cwd: tmpdir() });
      registry.dispose();
      expect(spawnSyncSpy).toHaveBeenCalledWith(
        taskkill,
        ['/PID', String(LEADER + 2), '/T', '/F'],
        expect.objectContaining({ timeout: 1000, windowsHide: true }),
      );
    } finally {
      // POSIX has no SystemRoot: assigning undefined would leave the string "undefined".
      if (saved === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = saved;
    }
  });

  it('the win32 watchdog is started detached and hidden, with the helpers as argv (D7, L8)', () => {
    const { registry } = fakeWin();
    registry.start(CLAUDE, [], { cwd: tmpdir() });
    const call = spawnSpy.mock.calls.find(
      (entry) => (entry[1] as unknown as string[] | undefined)?.[1] === WATCHDOG_WIN32_SOURCE,
    )!;
    expect(call).toBeDefined();
    const options = call[2] as unknown as Record<string, unknown>;
    expect(options.detached).toBe(true);
    expect(options.windowsHide).toBe(true);
    expect(options.stdio).toEqual(['pipe', 'ignore', 'ignore']);
    expect((options.env as NodeJS.ProcessEnv).ELECTRON_RUN_AS_NODE).toBe('1');
  });
});

// --- D4a with fake children, on every OS (docs/plans/phase-5-windows.md D4a, step 7b, A40) --------

/** A pid each fake leader of the D4a cases emitted `exit` for, in this case (case (i)). */
const d4aExited = new Set<number>();
/** Seam calls that named a pid whose fake already emitted `exit` (case (i)). */
const d4aViolations: number[][] = [];

/** Resolves after every immediate queued so far, the D4a flush included (same check phase). */
const afterImmediate = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** `child.kill()` calls through our own handle; `kill(0)` is the liveness probe, not a kill. */
function ownKills(child: { kill: ReturnType<typeof vi.fn> }): number {
  return child.kill.mock.calls.filter((call) => call[0] !== 0).length;
}

/** The sync seam (`killTreesSync`), recording each call and checking case (i) at once. */
function d4aSeam(
  answer: (pids: readonly number[]) => winTree.KillReport = () => ({
    ran: true,
    terminated: new Set(),
  }),
): { asked: number[][]; seam: (pids: readonly number[]) => winTree.KillReport } {
  const asked: number[][] = [];
  return {
    asked,
    seam: (pids) => {
      asked.push([...pids]);
      const exited = pids.filter((pid) => d4aExited.has(pid));
      if (exited.length > 0) d4aViolations.push(exited);
      return answer(pids);
    },
  };
}

/**
 * win32 faked, `count` fake leaders (pids LEADER, LEADER + 2, …), a fake watchdog whose lines are
 * recorded, and the async gate unless a case passes its own `libuvVersion`. The snapshot is empty
 * and the sync seam answers "ran, nothing terminated" unless a case passes its own, so no real
 * helper is ever started for a fake pid.
 */
function d4aWin(options: ConstructorParameters<typeof ProcessRegistry>[0] = {}, count = 1) {
  setPlatform('win32');
  stubKill();
  const leaders = Array.from({ length: count }, (_, index) => fakeProc(LEADER + 2 * index));
  const dog = fakeProc();
  const lines: string[] = [];
  dog.stdin.on('data', (chunk: Buffer) =>
    lines.push(...chunk.toString().split('\n').filter(Boolean)),
  );
  useFake(leaders[0]!);
  if (options.watchdog !== false) useFake(dog);
  for (const leader of leaders.slice(1)) useFake(leader);
  for (const leader of leaders) leader.on('exit', () => d4aExited.add(leader.pid!));
  const registry = newRegistryWith({
    resolver: passthrough(),
    windowsTimings: { closeWaitMs: 50, snapshotMs: 500 },
    snapshot: () => Promise.resolve([]),
    killTreesSync: d4aSeam().seam,
    libuvVersion: '1.51.0',
    ...options,
  });
  return { leaders, lines, registry };
}

/** A fake child's exit fields, which Node sets before it emits `exit` or `error`. */
function setExitFields(
  child: unknown,
  fields: { exitCode?: number | null; signalCode?: NodeJS.Signals | null },
): void {
  Object.assign(child as object, fields);
}

describe('D4a fake children (A40)', () => {
  beforeEach(() => {
    d4aExited.clear();
    d4aViolations.length = 0;
  });
  // (i) Across the describe, D6 at dispose included: the seam never names a pid whose fake
  // emitted `exit`.
  afterEach(() => {
    for (const registry of registries.splice(0)) registry.dispose();
    expect(d4aViolations).toEqual([]);
  });

  it('(a) forced: kill() makes one seam call naming the leader, no killAsync; with its SUCCESS line no child.kill(), and exit then close give untrack', async () => {
    const { asked, seam } = d4aSeam((pids) => ({ ran: true, terminated: new Set(pids) }));
    const { leaders, lines, registry } = d4aWin({ libuvVersion: '1.53.0', killTreesSync: seam });
    const [leader] = leaders;
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    expect(asked).toEqual([]);
    await afterImmediate();
    expect(asked).toEqual([[LEADER]]);
    expect(killAsyncSpy).not.toHaveBeenCalled();
    expect(ownKills(leader!)).toBe(0);
    leader!.emit('exit', 1, null);
    leader!.emit('close', 1, null);
    expect((await handle.done).killed).toBe(true);
    await flush();
    expect(lines).toContain(`untrack ${LEADER} ${registry.startedLeaders()[0]!.lo}`);
    expect(registry.treeKills()).toEqual({ mode: 'sync', sync: 1, async: 0 });
  });

  it('(b) forced: kill(), then exit in the same tick: no seam call, an exit line, never untrack', async () => {
    const { asked, seam } = d4aSeam((pids) => ({ ran: true, terminated: new Set(pids) }));
    const { leaders, lines, registry } = d4aWin({ libuvVersion: '1.53.0', killTreesSync: seam });
    const [leader] = leaders;
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    // Node has not set the exit fields on the fake and kill(0) still answers true: only the
    // leader's exit time keeps it out of the call.
    leader!.emit('exit', 1, null);
    await afterImmediate();
    expect(asked).toEqual([]);
    expect(ownKills(leader!)).toBe(0);
    leader!.emit('close', 1, null);
    await handle.done;
    await flush();
    expect(lines.some((line) => line.startsWith(`exit ${LEADER} `))).toBe(true);
    expect(untracked(lines, LEADER)).toBe(false);
    expect(registry.treeKills()).toEqual({ mode: 'sync', sync: 0, async: 0 });
  });

  it('(c) forced: kill(0) answers false: no seam call, one child.kill()', async () => {
    const { asked, seam } = d4aSeam();
    const { leaders, registry } = d4aWin({ libuvVersion: '1.53.0', killTreesSync: seam });
    const [leader] = leaders;
    leader!.kill.mockImplementation((signal?: unknown) => signal !== 0);
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    await afterImmediate();
    expect(asked).toEqual([]);
    expect(ownKills(leader!)).toBe(1);
    expect(registry.treeKills().sync).toBe(0);
  });

  // Both exit fields of D4a's flush filter, each alone (review of step 7b: the signalCode half had
  // no case).
  for (const [name, fields] of [
    ['exitCode -4058', { exitCode: -4058 }],
    ["signalCode 'SIGTERM'", { signalCode: 'SIGTERM' }],
  ] as const) {
    it(`(d) forced: ${name} with no exit event: no seam call`, async () => {
      const { asked, seam } = d4aSeam();
      const { leaders, registry } = d4aWin({ libuvVersion: '1.53.0', killTreesSync: seam });
      const [leader] = leaders;
      const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
      handle.kill();
      // kill(0) still answers true: only the field guard keeps it out of the call.
      setExitFields(leader, fields);
      await afterImmediate();
      expect(asked).toEqual([]);
      expect(ownKills(leader!)).toBe(1);
      expect(registry.treeKills().sync).toBe(0);
    });
  }

  it('(d3) forced: a leader that closed with no exit event and no exit field: no seam call, one child.kill()', async () => {
    const { asked, seam } = d4aSeam();
    const { leaders, registry } = d4aWin({ libuvVersion: '1.53.0', killTreesSync: seam });
    const [leader] = leaders;
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    // kill(0) still answers true and both exit fields are null: only `closed` keeps it out.
    leader!.emit('close', 1, null);
    await afterImmediate();
    expect(asked).toEqual([]);
    expect(ownKills(leader!)).toBe(1);
    expect(registry.treeKills().sync).toBe(0);
  });

  it('(c2) forced: kill(0) throws: the probe fails closed, no seam call, one child.kill()', async () => {
    const { asked, seam } = d4aSeam();
    const { leaders, registry } = d4aWin({ libuvVersion: '1.53.0', killTreesSync: seam });
    const [leader] = leaders;
    leader!.kill.mockImplementation((signal?: unknown) => {
      if (signal === 0) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      return true;
    });
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    await afterImmediate();
    expect(asked).toEqual([]);
    expect(ownKills(leader!)).toBe(1);
    expect(leader!.kill.mock.calls.filter((call) => call[0] !== 0)).toEqual([[]]);
    expect(registry.treeKills().sync).toBe(0);
  });

  it('(p) forced, the default seam: the flush calls taskkill below SystemRoot, bounded at the syncKillMs it was given', async () => {
    const saved = process.env.SystemRoot;
    process.env.SystemRoot = 'C:\\Windows';
    try {
      spawnSyncSpy.mockImplementation(() => ({
        pid: 0,
        output: [],
        stdout: '',
        stderr: '',
        status: 0,
        signal: null,
      }));
      // No killTreesSync option: the registry's own seam. 700 ms is no default, so the bound must
      // come from the registry's timings, not from killTreesSync's fallback or from asyncKillMs.
      const { leaders, registry } = d4aWin({
        libuvVersion: '1.53.0',
        killTreesSync: undefined,
        windowsTimings: { closeWaitMs: 50, snapshotMs: 500, syncKillMs: 700 },
      });
      const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
      handle.kill();
      await afterImmediate();
      const taskkills = spawnSyncSpy.mock.calls.filter((call) => /taskkill\.exe$/i.test(call[0]));
      expect(taskkills).toHaveLength(1);
      expect(taskkills[0]![0]).toBe('C:\\Windows\\System32\\taskkill.exe');
      expect(taskkills[0]![1]).toEqual(['/PID', String(LEADER), '/T', '/F']);
      expect(taskkills[0]![2]).toEqual(
        expect.objectContaining({ timeout: 700, windowsHide: true }),
      );
      expect(registry.treeKills()).toEqual({ mode: 'sync', sync: 1, async: 0 });
      // The report names no SUCCESS line, so the leader gets child.kill().
      expect(ownKills(leaders[0]!)).toBe(1);
    } finally {
      // POSIX has no SystemRoot: assigning undefined would leave the string "undefined".
      if (saved === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = saved;
    }
  });

  it('(e) forced: three leaders killed in one tick: one seam call names all three', async () => {
    const { asked, seam } = d4aSeam((pids) => ({ ran: true, terminated: new Set(pids) }));
    const { leaders, registry } = d4aWin({ libuvVersion: '1.53.0', killTreesSync: seam }, 3);
    const handles = leaders.map(() => registry.start(CLAUDE, [], { cwd: tmpdir() }));
    for (const handle of handles) handle.kill();
    await afterImmediate();
    expect(asked).toEqual([[LEADER, LEADER + 2, LEADER + 4]]);
    for (const leader of leaders) expect(ownKills(leader)).toBe(0);
    expect(registry.treeKills()).toEqual({ mode: 'sync', sync: 1, async: 0 });
  });

  const unproven: [string, (pids: readonly number[]) => winTree.KillReport][] = [
    [
      'a call that did not run, with SUCCESS lines',
      (pids) => ({ ran: false, terminated: new Set(pids) }),
    ],
    ['a call that ran with no SUCCESS line', () => ({ ran: true, terminated: new Set() })],
    [
      "a call whose only SUCCESS line is a descendant's",
      () => ({ ran: true, terminated: new Set([DESCENDANT]) }),
    ],
    [
      'a seam that throws',
      () => {
        throw new Error('taskkill failed');
      },
    ],
  ];
  for (const [name, answer] of unproven) {
    it(`(f) forced: ${name}: one child.kill(), never untrack`, async () => {
      const { asked, seam } = d4aSeam(answer);
      const { leaders, lines, registry } = d4aWin({ libuvVersion: '1.53.0', killTreesSync: seam });
      const [leader] = leaders;
      const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
      handle.kill();
      await afterImmediate();
      expect(asked).toEqual([[LEADER]]);
      expect(ownKills(leader!)).toBe(1);
      leader!.emit('exit', 1, null);
      leader!.emit('close', 1, null);
      expect((await handle.done).killed).toBe(true);
      await flush();
      expect(lines.some((line) => line.startsWith(`exit ${LEADER} `))).toBe(true);
      expect(untracked(lines, LEADER)).toBe(false);
      expect(registry.treeKills()).toEqual({ mode: 'sync', sync: 1, async: 0 });
    });
  }

  it("(g) forced: kill(), then dispose() in the same tick: one seam call, D6's", async () => {
    const { asked, seam } = d4aSeam();
    const { registry } = d4aWin({ libuvVersion: '1.53.0', killTreesSync: seam });
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    registry.dispose();
    expect(asked).toEqual([[LEADER]]);
    await afterImmediate();
    await flush(20);
    expect(asked).toEqual([[LEADER]]);
    expect(registry.treeKills().sync).toBe(0);
  });

  it('(g2) forced: kill(), an exit field set, then dispose() in the same tick: no flush after dispose, so no seam call and no child.kill()', async () => {
    const { asked, seam } = d4aSeam();
    const { leaders, registry } = d4aWin({ libuvVersion: '1.53.0', killTreesSync: seam });
    const [leader] = leaders;
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    // D6's field guard leaves this leader out, so only dispose() itself can drop its queued kill.
    setExitFields(leader, { exitCode: -4058 });
    registry.dispose();
    await afterImmediate();
    await flush(20);
    expect(asked).toEqual([]);
    expect(ownKills(leader!)).toBe(0);
    expect(registry.treeKills().sync).toBe(0);
  });

  it('(h) forced: killAll() with a queued kill: no second call', async () => {
    const { asked, seam } = d4aSeam(() => ({ ran: false, terminated: new Set() }));
    const { leaders, registry } = d4aWin({ libuvVersion: '1.53.0', killTreesSync: seam });
    const [leader] = leaders;
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    registry.killAll();
    expect(asked).toEqual([[LEADER]]);
    expect(ownKills(leader!)).toBe(1);
    await afterImmediate();
    expect(asked).toEqual([[LEADER]]);
    expect(registry.treeKills().sync).toBe(0);
  });

  it('(j) forced: an exit queued after the flush: the seam call comes first', async () => {
    const order: string[] = [];
    const { asked, seam } = d4aSeam((pids) => {
      order.push('seam');
      return { ran: true, terminated: new Set(pids) };
    });
    const { leaders, registry } = d4aWin({ libuvVersion: '1.53.0', killTreesSync: seam });
    const [leader] = leaders;
    leader!.on('exit', () => order.push('exit'));
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    setImmediate(() => leader!.emit('exit', 1, null));
    await afterImmediate();
    expect(order).toEqual(['seam', 'exit']);
    expect(asked).toEqual([[LEADER]]);
  });

  it("(o) forceSyncTreeKill() on a '1.52.1' registry: later kills take the sync path, one-way", async () => {
    const { asked, seam } = d4aSeam();
    const { leaders, registry } = d4aWin({ libuvVersion: '1.52.1', killTreesSync: seam });
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    expect(registry.treeKills().mode).toBe('async');
    registry.forceSyncTreeKill();
    expect(registry.treeKills().mode).toBe('sync');
    registry.forceSyncTreeKill();
    expect(registry.treeKills().mode).toBe('sync');
    handle.kill();
    await afterImmediate();
    expect(asked).toEqual([[LEADER]]);
    expect(killAsyncSpy).not.toHaveBeenCalled();
    expect(ownKills(leaders[0]!)).toBe(1);
    expect(registry.treeKills()).toEqual({ mode: 'sync', sync: 1, async: 0 });
  });

  it("(l) '1.52.1': killAsync once with /T and the step 0 bound, no seam call before exit, its signal aborted at exit (L3)", async () => {
    let signal: AbortSignal | undefined;
    killAsyncSpy.mockImplementationOnce((_pids, _tree, _taskkill, _ms, given?: AbortSignal) => {
      signal = given;
      return new Promise(() => undefined);
    });
    const { asked, seam } = d4aSeam();
    const { leaders, lines, registry } = d4aWin({ libuvVersion: '1.52.1', killTreesSync: seam });
    const [leader] = leaders;
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    await afterImmediate();
    expect(killAsyncSpy).toHaveBeenCalledTimes(1);
    expect(killAsyncSpy).toHaveBeenCalledWith(
      [LEADER],
      true,
      systemExe('taskkill.exe'),
      1500,
      expect.any(AbortSignal),
    );
    expect(asked).toEqual([]);
    expect(signal?.aborted).toBe(false);
    leader!.emit('exit', 1, null);
    expect(signal!.aborted).toBe(true);
    leader!.emit('close', 1, null);
    await handle.done;
    await flush();
    expect(asked).toEqual([]);
    expect(untracked(lines, LEADER)).toBe(false);
    expect(registry.treeKills()).toEqual({ mode: 'async', sync: 0, async: 1 });
  });

  it('(m) no option: the path is the gate of the libuv version this Node reports (wiring check)', async () => {
    killAsyncSpy.mockImplementation(() => new Promise(() => undefined));
    const { asked, seam } = d4aSeam();
    setPlatform('win32');
    stubKill();
    const leader = fakeProc(LEADER);
    useFake(leader);
    const registry = newRegistryWith({
      watchdog: false,
      resolver: passthrough(),
      snapshot: () => Promise.resolve([]),
      killTreesSync: seam,
    });
    const mode = treeKillMode(process.versions.uv);
    expect(registry.treeKills().mode).toBe(mode);
    registry.start(CLAUDE, [], { cwd: tmpdir() }).kill();
    await afterImmediate();
    if (mode === 'async') {
      expect(killAsyncSpy).toHaveBeenCalledTimes(1);
      expect(asked).toEqual([]);
    } else {
      expect(killAsyncSpy).not.toHaveBeenCalled();
      expect(asked).toEqual([[LEADER]]);
    }
  });

  it("(d2) '1.52.1': an error event while the async /T runs stops it; its report proves nothing", async () => {
    let signal: AbortSignal | undefined;
    let answer: (report: winTree.KillReport) => void = () => undefined;
    killAsyncSpy.mockImplementationOnce((_pids, _tree, _taskkill, _ms, given?: AbortSignal) => {
      signal = given;
      return new Promise((resolve) => {
        answer = resolve;
      });
    });
    const { asked, seam } = d4aSeam();
    const { leaders, lines, registry } = d4aWin({ libuvVersion: '1.52.1', killTreesSync: seam });
    const [leader] = leaders;
    const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
    handle.kill();
    await afterImmediate();
    expect(killAsyncSpy).toHaveBeenCalledTimes(1);
    expect(signal?.aborted).toBe(false);
    // A negative exit code: Node sets exitCode, closes the handle and emits error, not exit.
    setExitFields(leader, { exitCode: -4058 });
    leader!.emit('error', new Error('spawn UNKNOWN'));
    expect(signal!.aborted).toBe(true);
    answer({ ran: true, terminated: new Set([LEADER]) });
    await flush();
    leader!.emit('close', -4058, null);
    await handle.done;
    await flush();
    expect(untracked(lines, LEADER)).toBe(false);
    expect(asked).toEqual([]);
  });

  for (const [name, value] of [
    ['undefined given explicitly', undefined],
    ["'garbage'", 'garbage'],
  ] as const) {
    it(`(n) libuvVersion ${name}: the sync path`, async () => {
      const { asked, seam } = d4aSeam();
      const { registry } = d4aWin({ libuvVersion: value, killTreesSync: seam });
      expect(registry.treeKills().mode).toBe('sync');
      registry.start(CLAUDE, [], { cwd: tmpdir() }).kill();
      await afterImmediate();
      expect(asked).toEqual([[LEADER]]);
      expect(killAsyncSpy).not.toHaveBeenCalled();
    });
  }

  for (const gate of ['1.51.0', '1.53.0']) {
    it(`(k) '${gate}': killAll() does not name a leader whose exitCode or signalCode is set`, () => {
      const { asked, seam } = d4aSeam();
      const { leaders, registry } = d4aWin({ libuvVersion: gate, killTreesSync: seam }, 3);
      for (const _ of leaders) registry.start(CLAUDE, [], { cwd: tmpdir() });
      setExitFields(leaders[1], { exitCode: -4058 });
      setExitFields(leaders[2], { signalCode: 'SIGTERM' });
      registry.killAll();
      expect(asked).toEqual([[LEADER]]);
    });
  }

  for (const [name, fields] of [
    ['exitCode', { exitCode: -4058 }],
    ['signalCode', { signalCode: 'SIGTERM' }],
  ] as const) {
    it(`(k2) '1.51.0': the async path does not start killAsync for a leader whose ${name} is set; it gets child.kill()`, async () => {
      killAsyncSpy.mockImplementation(() => new Promise(() => undefined));
      const { leaders, registry } = d4aWin({ libuvVersion: '1.51.0' });
      const handle = registry.start(CLAUDE, [], { cwd: tmpdir() });
      handle.kill();
      setExitFields(leaders[0], fields);
      await afterImmediate();
      expect(killAsyncSpy).not.toHaveBeenCalled();
      // D4a: "Such a leader gets child.kill(), which does nothing."
      expect(ownKills(leaders[0]!)).toBe(1);
      expect(registry.treeKills()).toEqual({ mode: 'async', sync: 0, async: 0 });
    });
  }
});

describe('cli folders left: the L7 log line (rule 7; round 22)', () => {
  it('folders left by dispose log exactly "cli folders left count=<n> cut=<bool>", meta keys count and cut only', () => {
    const lines: string[] = [];
    const warnings: unknown[][] = [];
    const log = {
      warn: (event: string, meta: { count: number; cut: boolean }) => {
        warnings.push([event, meta]);
        lines.push(formatLogLine(event, meta));
      },
    };
    const { registry } = fakeWin({ onFoldersLeft: cliFoldersLeftLog(log) });
    let disk: ReturnType<typeof busyDisk> | undefined;
    const made: string[] = [];
    try {
      disk = busyDisk();
      made.push(registry.makeDir('magipilot-claude-'));
      disk.busy.set(made[0]!, Number.POSITIVE_INFINITY);
      registry.dispose();
    } finally {
      freeDisk(disk, made);
    }
    expect(lines).toEqual(['cli folders left count=1 cut=false']);
    expect(warnings[0]![0]).toBe(CLI_FOLDERS_LEFT);
    expect(Object.keys(warnings[0]![1] as object)).toEqual(['count', 'cut']);
    expect(SHUTDOWN_DIRS_MS, "the sweep's bound the busy-folder cases assume").toBe(SWEEP_MS);
  });
});

describe('cli leak: the L9 log line (rule 7; finding 6)', () => {
  it('a leak logs exactly "cli leak pid=<pid> reason=<word>", meta keys pid and reason only', async () => {
    const lines: string[] = [];
    const warnings: unknown[][] = [];
    const log = {
      warn: (event: string, meta: { pid: number; reason: LeakReport['reason'] }) => {
        warnings.push([event, meta]);
        lines.push(formatLogLine(event, meta));
      },
    };
    const { leader, registry } = fakeWin({
      onLeak: cliLeakLog(log),
      snapshot: () => Promise.reject(new Error('blocked C:\\Users\\USER\\secret')),
    });
    const handle = registry.start(CLAUDE, ['--token=x'], { cwd: tmpdir() });
    leader.emit('exit', 0, null);
    await handle.done;
    await flush(50);
    expect(lines).toEqual([`cli leak pid=${LEADER} reason=snapshot-failed`]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]![0]).toBe(CLI_LEAK);
    expect(Object.keys(warnings[0]![1] as object)).toEqual(['pid', 'reason']);
  });
});
