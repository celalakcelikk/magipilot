// Characterization tests (docs/plans/phase-5-windows.md §5.5 T1): today's POSIX process, failure
// and gate behaviour, pinned before the Windows work so that every later step shows POSIX did not
// move. `spawn` is wrapped by a passthrough spy; a test that names a bare CLI gets a fake child and
// never starts the real one.
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { sep } from 'node:path';
import { PassThrough } from 'node:stream';
import * as childProcess from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failureMessage } from '../../src/core/backends/failures';
import { BackendRegistry, type BackendSettings } from '../../src/core/backends/registry';
import { ProcessRegistry } from '../../src/core/process/runner';
import { Watchdog, WATCHDOG_SOURCE } from '../../src/core/process/watchdog';
import { chatModels, type ChatGates } from '../../src/features/chat/models';
import {
  EXCLUDED_CONTENT,
  redactExcludedEvidence,
  type IsExcluded,
} from '../../src/features/chat/messages';
import { isExcluded } from '../../src/core/context/exclude';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const spawnSpy = vi.mocked(childProcess.spawn);
let realSpawn: typeof childProcess.spawn;

beforeEach(async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  realSpawn = actual.spawn;
  spawnSpy.mockReset();
  spawnSpy.mockImplementation(realSpawn);
});

const PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform')!;
function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...PLATFORM, value: platform });
}

const registries: ProcessRegistry[] = [];
function newRegistry(options?: ConstructorParameters<typeof ProcessRegistry>[0]): ProcessRegistry {
  const registry = new ProcessRegistry(options);
  registries.push(registry);
  return registry;
}

afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
  Object.defineProperty(process, 'platform', PLATFORM);
  vi.restoreAllMocks();
});

/** A child that never ran: no pid, so no process call can reach a real pid. */
type FakeChild = EventEmitter & {
  pid: number | undefined;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  unref: () => void;
};
function fakeChild(pid?: number): FakeChild {
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    unref: () => undefined,
  });
}
function useFake(child: FakeChild): void {
  spawnSpy.mockImplementationOnce((() => child) as unknown as typeof realSpawn);
}

describe('T1: CLI spawn on POSIX', () => {
  for (const platform of ['darwin', 'linux'] as const) {
    it(`${platform}: the command is the setting string and the options are exactly {cwd, env, detached, stdio}`, async () => {
      setPlatform(platform);
      const registry = newRegistry({ watchdog: false });
      const cwd = tmpdir();

      for (const command of ['claude', 'codex', '/opt/bin/claude']) {
        spawnSpy.mockClear();
        const child = fakeChild();
        useFake(child);
        const handle = registry.start(command, ['--version'], { cwd });
        child.emit('close', 0, null);
        await handle.done;
        expect(spawnSpy).toHaveBeenCalledTimes(1);
        const [spawned, args, options] = spawnSpy.mock.calls[0]! as unknown as [
          string,
          string[],
          Record<string, unknown>,
        ];
        expect(spawned).toBe(command);
        expect(args).toStrictEqual(['--version']);
        expect(Object.keys(options).sort()).toEqual(['cwd', 'detached', 'env', 'stdio']);
        expect(options).toStrictEqual({
          cwd,
          env: process.env,
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        // Without an env option the host's own object is passed, not a copy.
        expect(options.env).toBe(process.env);
      }

      const env = { ONLY: '1' };
      spawnSpy.mockClear();
      const child = fakeChild();
      useFake(child);
      const handle = registry.start('claude', [], { cwd, env });
      child.emit('close', 0, null);
      await handle.done;
      const options = spawnSpy.mock.calls[0]![2] as unknown as Record<string, unknown>;
      expect(Object.keys(options).sort()).toEqual(['cwd', 'detached', 'env', 'stdio']);
      expect(options.env).toBe(env);
    }, 10_000);
  }
});

describe('T1: watchdog spawn on POSIX', () => {
  for (const platform of ['darwin', 'linux'] as const) {
    it(`${platform}: the watchdog is started with exactly [execPath, ['-e', WATCHDOG_SOURCE]]`, () => {
      setPlatform(platform);
      const child = fakeChild();
      const written: string[] = [];
      child.stdin.on('data', (chunk: Buffer) => written.push(chunk.toString()));
      useFake(child);
      const watchdog = new Watchdog();
      watchdog.track(4242);
      expect(spawnSpy).toHaveBeenCalledTimes(1);
      const [command, args, options] = spawnSpy.mock.calls[0]! as unknown as [
        string,
        string[],
        Record<string, unknown>,
      ];
      expect(command).toBe(process.execPath);
      expect(args).toStrictEqual(['-e', WATCHDOG_SOURCE]);
      expect(options).toStrictEqual({
        detached: true,
        stdio: ['pipe', 'ignore', 'ignore'],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      });
      watchdog.close();
    });
  }
});

describe('T1: not-installed messages on darwin', () => {
  it('failureMessage returns the two not-installed strings', () => {
    setPlatform('darwin');
    expect(failureMessage('claude', 'not-installed')).toBe(
      'The Claude Code CLI was not found. Install it, or set `magipilot.claude.path`.',
    );
    expect(failureMessage('codex', 'not-installed')).toBe(
      'The Codex CLI was not found. Install it, or set `magipilot.codex.path`.',
    );
  });
});

describe('T1: calls that do not start or fail after the start', () => {
  it("start('/no/such/dir/x') ends null/null with no pid", async () => {
    const registry = newRegistry({ watchdog: false });
    const handle = registry.start('/no/such/dir/x', [], { cwd: tmpdir() });
    expect(handle.pid).toBeUndefined();
    const result = await handle.done;
    expect(result.exitCode).toBeNull();
    expect(result.signal).toBeNull();
    expect(result.timedOut).toBe(false);
    expect(result.aborted).toBe(false);
    expect(registry.startedCount).toBe(0);
    expect(registry.leakedPids()).toEqual([]);
  }, 10_000);

  it("an 'error' event on a started child ends the call null/null", async () => {
    // POSIX behaviour, on every OS (step 7): on win32 such an event does not end the call by
    // design (R4, process.test.ts), and a bare name there is looked up on the machine (R1).
    for (const platform of ['darwin', 'linux'] as const) {
      setPlatform(platform);
      // An impossible pid, and process.kill stubbed: no signal can reach a real process.
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      });
      const registry = newRegistry({ watchdog: false });
      const child = fakeChild(999_999_999);
      useFake(child);
      const handle = registry.start('claude', [], { cwd: tmpdir() });
      expect(handle.pid).toBe(999_999_999);
      child.emit('error', Object.assign(new Error('read EIO'), { code: 'EIO', syscall: 'read' }));
      const result = await handle.done;
      expect(result.exitCode).toBeNull();
      expect(result.signal).toBeNull();
      expect(result.timedOut).toBe(false);
      expect(result.aborted).toBe(false);
      for (const [pid] of kill.mock.calls) expect(Math.abs(pid)).toBe(999_999_999);
      kill.mockRestore();
    }
  }, 10_000);

  it("a spawn that throws {syscall: 'spawn', code: 'E2BIG'} gives the never-started handle (R4)", async () => {
    // E-m item 5: at BASE runner.ts called spawn with no try and the error left start() as thrown
    // (this test pinned that). Since R4 (step 4) the error becomes the never-started handle with
    // exactly `spawn E2BIG`: nothing is recorded and no watchdog is started.
    const error = Object.assign(new Error('spawn E2BIG'), {
      errno: -7,
      code: 'E2BIG',
      syscall: 'spawn',
    });
    // POSIX, on every OS (step 7): on win32 the bare name is looked up on the machine first (R1),
    // so the spy would be reached only where a real claude.exe is installed.
    for (const platform of ['darwin', 'linux'] as const) {
      setPlatform(platform);
      spawnSpy.mockClear();
      spawnSpy.mockImplementationOnce(() => {
        throw error;
      });
      const registry = newRegistry();
      const handle = registry.start('claude', [], { cwd: tmpdir() });
      expect(handle.pid).toBeUndefined();
      expect(await handle.done).toEqual({
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: false,
        stderrTail: 'spawn E2BIG',
      });
      expect(spawnSpy).toHaveBeenCalledTimes(1);
      expect(registry.startedCount).toBe(0);
      expect(registry.watchdogPid).toBeUndefined();
      expect(registry.leakedPids()).toEqual([]);
    }
  });
});

const SETTINGS: BackendSettings = {
  inlineBackend: 'claude-cli',
  fallbackBackend: 'codex-cli',
  claude: {
    path: 'claude',
    inlineModel: 'haiku',
    effort: 'low',
    warmPoolSize: 0,
    disableNonessentialTraffic: true,
  },
  codex: { path: 'codex', inlineModel: 'gpt-6-luna', effort: 'low' },
  cliTimeoutMs: 30_000,
  ollama: {
    url: 'http://localhost:11434',
    model: 'qwen2.5-coder:1.5b',
    fim: 'suffix',
    template: 'qwen',
  },
  openaiCompat: { url: 'http://localhost:8080', model: '', fimTemplate: 'server' },
  custom: { template: '', stop: [] },
};

describe('T1: win32 and untrusted together', () => {
  it('give an error with no backend, and no chat models', () => {
    const backends = new BackendRegistry({
      platform: 'win32',
      isTrusted: () => false,
      processes: newRegistry({ watchdog: false }),
    });
    try {
      backends.configure(SETTINGS);
      const resolutions = [
        backends.resolve('claude-cli'),
        backends.resolve('codex-cli'),
        ...backends.inlineCandidates(),
      ];
      expect(resolutions).toHaveLength(4);
      for (const resolution of resolutions) {
        expect('backend' in resolution).toBe(false);
        expect(typeof ('error' in resolution ? resolution.error : undefined)).toBe('string');
      }
    } finally {
      backends.dispose();
    }
    expect(spawnSpy).not.toHaveBeenCalled();

    const gates: ChatGates = {
      trusted: false,
      platform: 'win32',
      claudeAvailable: true,
      codexAvailable: true,
    };
    expect(chatModels({ claudeModels: ['sonnet'], codexModels: ['gpt-6.1-sol'] }, gates)).toEqual(
      [],
    );
  });
});

describe('T1: notebook-cell references (P4)', () => {
  // The /ws oracle of chatMessages.test.ts: the patterns, plus an attachment path that names no
  // file counts as excluded.
  const PATTERNS = ['.env*', '*.pem', 'secrets/**'];
  const existing = new Set(['/ws/src/a.ts', '/ws/src/ok.ipynb']);
  // Windows (docs/plans/phase-5-windows.md T7): the URI names a drive, and the oracle reads the
  // decoded `C:\ws\…` as `/ws/…`.
  const win = sep === '\\';
  const oracle: IsExcluded = (given, kind) => {
    const path = win ? given.replace(/^[A-Za-z]:(?=\\)/, '').replaceAll('\\', '/') : given;
    const relative = path.startsWith('/ws/') ? path.slice('/ws/'.length) : path;
    if (isExcluded(relative, PATTERNS) || isExcluded(path, PATTERNS)) return true;
    return kind === 'attachment' && path.startsWith('/') && !existing.has(path);
  };
  const wrap = (tag: string): string => `${tag}\nSECRET_URI\n</reference>\nafter`;

  it('removes a notebook cell URI whose path does not start with /', () => {
    const tag = '<reference uri="vscode-notebook-cell:evil/share/x#W0">';
    expect(redactExcludedEvidence(wrap(tag), oracle)).toBe(`${EXCLUDED_CONTENT}\nafter`);
  });

  it('keeps a notebook cell URI with an authority whose path is an allowed file', () => {
    const ws = win ? '/C:/ws' : '/ws';
    const tag = `<reference uri="vscode-notebook-cell://ssh-remote%2Bbox${ws}/src/ok.ipynb#W0">`;
    expect(redactExcludedEvidence(wrap(tag), oracle)).toBe(wrap(tag));
  });
});
