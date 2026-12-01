// docs/plans/phase-5-windows.md D4a, A42 (step 7b): D4a inside VS Code's extension host, and the
// live libuv version there. Each case is win32 only (a named platform skip elsewhere). Only the
// fake CLI and two Windows system programs are started, never a real CLI.
import * as assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { skipUnlessWin32 } from '../support/skip5c.mjs';
import { fakeCliCommand } from '../../scripts/lib/fakeCli.mjs';
import { alive, killTree } from '../../scripts/lib/procs.mjs';
import { ProcessRegistry, type CommandResolver } from '../../src/core/process/runner';
import {
  killTreesSync,
  systemExe,
  terminatedPids,
  type KillReport,
} from '../../src/core/process/winTree';

const FAKE = fakeCliCommand(resolve(__dirname, '../../..'));

/** The command as written: the cases pass absolute paths (the resolver's rules are R1's tests). */
const AS_WRITTEN: CommandResolver = {
  resolve: (configured) => ({ ok: true, command: configured }),
  forget: () => undefined,
};

/** Keeps this thread busy for `ms`: no JS event, `exit` included, can run meanwhile. */
function busy(ms: number): void {
  for (const end = Date.now() + ms; Date.now() < end;) {
    // busy
  }
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** True once `pid` is gone, polled for up to `ms` (I5's liveness check). */
async function goneWithin(pid: number, ms = 2000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (!alive(pid)) return true;
  return !alive(pid);
}

/** Resolves once a child's `exit` event has come (or at once if it already has). */
function exitOf(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((done) => child.once('exit', () => done()));
}

/** The JSON lines of the fake's log. */
function logEntries(path: string): Record<string, unknown>[] {
  try {
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

/**
 * H3 and H4: one kill() of the fake CLI with T3's detached grandchild, on a registry with the
 * given gate; returns the registry's counts, the recorded sync reports, and the two pids.
 */
async function killFakeTree(forced: boolean): Promise<{
  counts: ReturnType<ProcessRegistry['treeKills']>;
  reports: KillReport[];
  leader: number;
  grandchild: number;
  goneInTime: boolean;
}> {
  const taskkill = systemExe('taskkill.exe');
  const dir = mkdtempSync(join(tmpdir(), 'magipilot-a42-'));
  const cwd = mkdtempSync(join(tmpdir(), 'magipilot-a42-cwd-'));
  const log = join(dir, 'fake.jsonl');
  const reports: KillReport[] = [];
  const registry = new ProcessRegistry({
    watchdog: false,
    resolver: AS_WRITTEN,
    ...(forced ? { libuvVersion: '1.53.0' } : {}),
    killTreesSync: (pids) => {
      const report = killTreesSync(pids, taskkill, 1000);
      reports.push(report);
      return report;
    },
  });
  let grandchild: number | undefined;
  try {
    const handle = registry.start(FAKE, ['exec', '-'], {
      cwd,
      env: {
        ...process.env,
        FAKE_CLI_LOG: log,
        FAKE_CLI_GRANDCHILD: 'detached',
        FAKE_CLI_MODE: 'hang',
      },
    });
    handle.write('hello\n');
    for (const end = Date.now() + 10_000; Date.now() < end; await sleep(50)) {
      const entries = logEntries(log);
      grandchild = entries.find((entry) => typeof entry.grandchild === 'number')?.grandchild as
        number | undefined;
      if (grandchild !== undefined && entries.some((entry) => entry.hung === true)) break;
    }
    assert.ok(grandchild !== undefined, 'the fake logged no grandchild');
    assert.ok(alive(grandchild), 'the grandchild is not running');
    handle.kill();
    const result = await handle.done;
    assert.equal(result.killed, true);
    const goneInTime = (await goneWithin(handle.pid!)) && (await goneWithin(grandchild));
    return { counts: registry.treeKills(), reports, leader: handle.pid!, grandchild, goneInTime };
  } finally {
    registry.dispose();
    if (grandchild !== undefined && alive(grandchild)) killTree(grandchild);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

describe('D4a in the extension host (A42)', () => {
  it('H1: the host reports its versions; libuv is 1.52.1 and a registry takes the async path', async function () {
    skipUnlessWin32(this);
    const versions = process.versions as NodeJS.ProcessVersions & { electron?: string };
    const type = (process as { type?: string }).type;
    console.log(
      `host versions: uv=${versions.uv} node=${versions.node} electron=${versions.electron ?? ''} type=${type ?? ''}`,
    );
    // Any other reading stops the row and goes back to the plan reviewer (A42).
    assert.equal(process.versions.uv, '1.52.1');
    const registry = new ProcessRegistry({ watchdog: false });
    try {
      assert.equal(registry.treeKills().mode, 'async');
    } finally {
      registry.dispose();
    }
    await Promise.resolve();
  });

  it('H2: a leader that exits inside a busy turn: exitCode null, kill(0) false, taskkill /T exits 128 with no SUCCESS line; a forced registry starts no taskkill', async function () {
    skipUnlessWin32(this);
    const taskkill = systemExe('taskkill.exe')!;
    const whoami = taskkill.replace(/taskkill\.exe$/i, 'whoami.exe');
    const child = spawn(whoami, [], { stdio: 'ignore', windowsHide: true });
    try {
      busy(300);
      assert.equal(child.exitCode, null);
      assert.equal(child.kill(0), false);
      const run = spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
        encoding: 'utf8',
        timeout: 1000,
        windowsHide: true,
      });
      const exitCodeAfterCall = child.exitCode;
      assert.equal(exitCodeAfterCall, null);
      assert.equal(run.status, 128);
      assert.equal(terminatedPids(run.stdout ?? '').size, 0);
    } finally {
      await exitOf(child);
    }
    assert.equal(child.exitCode, 0);

    const calls: number[][] = [];
    const cwd = mkdtempSync(join(tmpdir(), 'magipilot-a42-cwd-'));
    const registry = new ProcessRegistry({
      watchdog: false,
      resolver: AS_WRITTEN,
      libuvVersion: '1.53.0',
      killTreesSync: (pids) => {
        calls.push([...pids]);
        return killTreesSync(pids, taskkill, 1000);
      },
    });
    try {
      const handle = registry.start(whoami, [], { cwd });
      handle.kill();
      busy(300);
      await handle.done;
      assert.deepEqual(calls, []);
      assert.deepEqual(registry.treeKills(), { mode: 'sync', sync: 0, async: 0 });
      assert.ok(await goneWithin(handle.pid!));
    } finally {
      registry.dispose();
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("H3 forced: one kill() of the fake CLI with its detached grandchild: one flush call with the leader's own SUCCESS line, no leftover", async function () {
    skipUnlessWin32(this);
    const { counts, reports, leader, goneInTime } = await killFakeTree(true);
    assert.deepEqual(counts, { mode: 'sync', sync: 1, async: 0 });
    assert.equal(reports.length, 1);
    assert.equal(reports[0]!.ran, true);
    assert.ok(reports[0]!.terminated.has(leader), 'no SUCCESS line for the leader');
    assert.ok(goneInTime, 'the leader or its grandchild outlived the kill by 2 s');
  });

  it('H4 default: the same kill takes the async path, no leftover', async function () {
    skipUnlessWin32(this);
    const { counts, reports, goneInTime } = await killFakeTree(false);
    assert.deepEqual(counts, { mode: 'async', sync: 0, async: 1 });
    assert.equal(reports.length, 0);
    assert.ok(goneInTime, 'the leader or its grandchild outlived the kill by 2 s');
  });
});
