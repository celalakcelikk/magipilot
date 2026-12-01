// WIN-NORMAL-CLEANUP-1 (Codex round 21, D37): the warm pool's private folders after a normal close.
// The Mac smoke left magipilot-claude-* folders; traces of the extension host attributed each one
// to ClaudeCliBackend.spawnWarm (an idle spare or the request in flight) whose removal waited for
// the killed child's exit, while deactivate returned at once and the host exited 1 to 4 ms later.
// These tests stand in for that host exit: they look at the folders with no await after
// `backend.dispose()` and `registry.dispose()` (what deactivate calls), with real processes (the
// fake CLI) and the exact folders each start was given (no listing of the shared temp folder).
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCliBackend } from '../../src/core/backends/claudeCli';
import type { CompletionRequest } from '../../src/core/backends/types';
import {
  leftoverDirs,
  ProcessRegistry,
  sleep,
  type ProcessHandle,
  type StartOptions,
} from '../../src/core/process/runner';
import { fakeCliCommand } from '../../scripts/lib/fakeCli.mjs';

vi.setConfig({ testTimeout: 15_000 });

const FAKE = fakeCliCommand(resolve(__dirname, '../..'));

/** A real registry that records the cwd of every start, also of a start that throws. */
class RecordingRegistry extends ProcessRegistry {
  readonly cwds: string[] = [];
  override start(command: string, args: readonly string[], options: StartOptions): ProcessHandle {
    this.cwds.push(options.cwd);
    return super.start(command, args, options);
  }
}

let logDir: string;
let logFile: string;
let registry: RecordingRegistry;
let backend: ClaudeCliBackend | undefined;
/** Folders a test planted or made itself; removed after it. */
const own: string[] = [];
/** Folders a test made read-only; made writable again before `own` goes. */
const unlock: string[] = [];

beforeEach(() => {
  logDir = mkdtempSync(join(tmpdir(), 'magipilot-fake-log-'));
  logFile = join(logDir, 'log.jsonl');
  process.env.FAKE_CLI_LOG = logFile;
  process.env.FAKE_CLI_MODE = 'hang';
  delete process.env.FAKE_CLI_TEXT;
  registry = new RecordingRegistry();
  backend = undefined;
});

afterEach(async () => {
  backend?.dispose();
  registry.dispose();
  // Let the killed fakes exit before their log folder goes.
  await waitFor(() => registry.leakedPids().length === 0).catch(() => undefined);
  for (const dir of unlock.splice(0)) chmodSync(dir, 0o700);
  for (const dir of own.splice(0)) rmSync(dir, { recursive: true, force: true });
  rmSync(logDir, { recursive: true, force: true });
  delete process.env.FAKE_CLI_LOG;
  delete process.env.FAKE_CLI_MODE;
});

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not reached');
    await sleep(20);
  }
}

function hungCount(): number {
  try {
    return readFileSync(logFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .filter((line) => (JSON.parse(line) as { hung?: boolean }).hung === true).length;
  } catch {
    return 0;
  }
}

function request(signal: AbortSignal = new AbortController().signal): CompletionRequest {
  return {
    prefix: 'function add(a: number, b: number) {\n  return ',
    suffix: '\n}\n',
    languageId: 'typescript',
    filePath: 'src/add.ts',
    snippets: [],
    maxTokens: 64,
    signal,
  };
}

function warmBackend(warmPoolSize: number): ClaudeCliBackend {
  backend = new ClaudeCliBackend({
    path: FAKE,
    model: 'haiku',
    effort: 'low',
    warmPoolSize,
    disableNonessentialTraffic: true,
    timeoutMs: 60_000,
    processes: registry,
  });
  return backend;
}

/**
 * The folders still on disk, those on removeDir's retry list (L7) included (round 22,
 * WIN-DISPOSE-BUDGET-1: leaving them out hid a folder never removed).
 */
function remaining(dirs: readonly string[]): string[] {
  return dirs.filter((dir) => existsSync(dir));
}

/**
 * What deactivate leaves, accounted for. POSIX: nothing. win32 (L7): a live process's cwd cannot be
 * removed yet, so a folder may still be on disk, but only on the retry list.
 */
function expectAccounted(dirs: readonly string[]): void {
  const kept = new Set(process.platform === 'win32' ? leftoverDirs() : []);
  expect(
    remaining(dirs).filter((dir) => !kept.has(dir)),
    'a folder left off the retry list',
  ).toEqual([]);
}

/**
 * win32 (L7): the retry list empties once the children have exited and a later dispose retries
 * it; nothing of `dirs` is left on disk or on the list. POSIX: nothing is left at all.
 */
async function expectDrained(dirs: readonly string[]): Promise<void> {
  await waitFor(() => registry.leakedPids().length === 0);
  await waitFor(() => {
    if (process.platform === 'win32') new ProcessRegistry({ watchdog: false }).dispose();
    return remaining(dirs).length === 0;
  });
  expect(leftoverDirs().filter((dir) => dirs.includes(dir))).toEqual([]);
}

/** Two spares and one request in flight (hung), as in the smoke's shutdown. */
async function poolBusy(): Promise<{ b: ClaudeCliBackend; pending: Promise<string> }> {
  const b = warmBackend(2);
  b.prime();
  const pending = b.complete(request());
  pending.catch(() => undefined);
  await waitFor(() => hungCount() === 1);
  // The taken spare's replacement was started: three processes, three folders.
  expect(registry.cwds).toHaveLength(3);
  expect(remaining(registry.cwds)).toEqual(registry.cwds);
  return { b, pending };
}

describe('ClaudeCliBackend: warm folders at shutdown (WIN-NORMAL-CLEANUP-1)', () => {
  it('shutdown during warm-pool activity: no folder of a spare or of the request in flight is left when dispose returns', async () => {
    const { b } = await poolBusy();
    // deactivate: backends, then the registry; the host may exit right after, with no await.
    b.dispose();
    registry.dispose();
    expectAccounted(registry.cwds);
    await expectDrained(registry.cwds);
  });

  it('pending cleanup completes after dispose: nothing is left, and a path already removed is never removed again', async () => {
    const { b, pending } = await poolBusy();
    b.dispose();
    registry.dispose();
    expectAccounted(registry.cwds);
    // Someone else now makes a folder at each removed path (mkdtemp may give a name again): the
    // continuations that still wait for the children's exits (the request's finally, the spares'
    // discard, each spawn's exit handler) must leave them alone. POSIX only: on win32 a live
    // process's cwd is still there at this point (L7).
    const plant = process.platform !== 'win32';
    if (plant) {
      for (const dir of registry.cwds) {
        mkdirSync(dir);
        writeFileSync(join(dir, 'keep.txt'), 'not the backend');
        own.push(dir);
      }
    }
    await expect(pending).rejects.toThrow(/aborted/);
    await waitFor(() => registry.leakedPids().length === 0);
    await sleep(200);
    if (plant) {
      expect(registry.cwds.filter((dir) => !existsSync(join(dir, 'keep.txt')))).toEqual([]);
    } else {
      await expectDrained(registry.cwds);
    }
  });

  it('a spare whose start throws leaves no folder (creation followed by a thrown start)', async () => {
    // A disposed registry refuses every start (runner.ts, P4M-RI002), after spawnWarm made the
    // spare's folder.
    registry.dispose();
    const b = warmBackend(1);
    expect(() => b.prime()).toThrow(/process registry disposed/);
    expect(registry.cwds).toHaveLength(1);
    expect(remaining(registry.cwds)).toEqual([]);
    // The same through a request: the pool's replacement start throws inside complete().
    await expect(b.complete(request())).rejects.toThrow(/process registry disposed/);
    expect(registry.cwds.length).toBeGreaterThanOrEqual(2);
    expect(remaining(registry.cwds)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'a folder that cannot be removed neither stops the rest nor escapes dispose (POSIX)',
    async () => {
      const { b } = await poolBusy();
      // The request's folder holds a file in a folder with no write permission: rmSync throws.
      const stuck = registry.cwds[0]!;
      const locked = join(stuck, 'locked');
      mkdirSync(locked);
      writeFileSync(join(locked, 'file'), 'x');
      chmodSync(locked, 0o500);
      unlock.push(locked);
      own.push(stuck);
      expect(() => rmSync(stuck, { recursive: true, force: true })).toThrow();
      expect(() => b.dispose()).not.toThrow();
      registry.dispose();
      expect(remaining(registry.cwds.slice(1))).toEqual([]);
    },
  );

  it('the shutdown removal does not follow a link inside a warm folder (rule 8)', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'magipilot-link-target-'));
    own.push(outside);
    writeFileSync(join(outside, 'precious.txt'), 'outside');
    const { b } = await poolBusy();
    for (const dir of registry.cwds) {
      symlinkSync(outside, join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    }
    b.dispose();
    registry.dispose();
    expectAccounted(registry.cwds);
    await expectDrained(registry.cwds);
    expect(readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('outside');
  });
});
