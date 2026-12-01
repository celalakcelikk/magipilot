import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WATCHDOG_WIN32_SOURCE } from '../../src/core/process/watchdog';
import { SNAPSHOT_ENCODED } from '../../src/core/process/winTree';
import { killTree } from '../../scripts/lib/procs.mjs';

// T12: every test here starts processes. The win32 watchdog needs a snapshot (about 1 s on the
// test VM) and has a 15 s exit timer (D7), so its tests name longer timeouts.
vi.setConfig({ testTimeout: 10_000 });

const HOST = join(__dirname, 'helpers', 'crashHost.ts');
const ROOT = join(__dirname, '..', '..');
const onWin32 = process.platform === 'win32';
/** How long the watchdog may take after EOF: 15 s on win32 (D7), 5 s on POSIX. */
const SWEEP_MS = onWin32 ? 15_000 : 5000;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return condition();
}

function startHost(mode: string): {
  host: ChildProcess;
  line: Promise<string>;
  output: () => string;
} {
  const host = spawn(process.execPath, ['--import', 'tsx', HOST, mode], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let buffer = '';
  const line = new Promise<string>((resolve, reject) => {
    host.stdout.setEncoding('utf8');
    host.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      const match = /^(READY|DONE) .*$/m.exec(buffer);
      if (match) resolve(match[0]);
    });
    host.on('exit', () => reject(new Error(`host exited before reporting: ${buffer}`)));
  });
  return { host, line, output: () => buffer };
}

/** Kills what a test deliberately left (a tree kill on win32, the group and pid on POSIX). */
function cleanUp(pids: number[]): void {
  for (const pid of pids) {
    try {
      if (onWin32) killTree(pid);
      else process.kill(-pid, 'SIGKILL');
    } catch {
      /* gone */
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
}

describe('watchdog: children die with a killed host (review P1-R001)', () => {
  for (const mode of ['idle', 'active']) {
    it(`host SIGKILL while the fake CLI is ${mode === 'idle' ? 'idle (stdin open)' : 'running with stdin already closed'}`, async () => {
      const { host, line } = startHost(mode);
      const [, cli, grandchild, watchdog] = (await line).split(' ').map(Number);
      expect(cli).toBeGreaterThan(0);
      expect(grandchild).toBeGreaterThan(0);
      expect(watchdog).toBeGreaterThan(0);
      expect(isAlive(cli!)).toBe(true);
      expect(isAlive(grandchild!)).toBe(true);

      host.kill('SIGKILL'); // no exit handler, no deactivate: only the watchdog can clean up

      try {
        expect(await waitUntil(() => !isAlive(cli!) && !isAlive(grandchild!), SWEEP_MS)).toBe(true);
        expect(await waitUntil(() => !isAlive(watchdog!), SWEEP_MS)).toBe(true);
      } finally {
        cleanUp([grandchild!]);
      }
    }, 25_000);
  }
});

describe('negative control', () => {
  // One test with a body per platform, so the row's filter never matches a skipped test.
  it('without the watchdog a host SIGKILL leaves the grandchild alive (the test is sensitive)', async () => {
    const { host, line } = startHost('active-no-watchdog');
    const [, cli, grandchild] = (await line).split(' ').map(Number);
    host.kill('SIGKILL');
    try {
      if (onWin32) {
        // The CLI dies with its host (D3, the kernel); the detached grandchild lives.
        expect(await waitUntil(() => !isAlive(cli!), 2000)).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      } else {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        expect(isAlive(cli!)).toBe(true);
      }
      expect(isAlive(grandchild!)).toBe(true);
    } finally {
      // Clean up what this control deliberately leaked; on win32 only the grandchild, since once
      // the host is gone the CLI's pid is free (T5).
      cleanUp(onWin32 ? [grandchild!] : [cli!, grandchild!]);
    }
  });
});

describe.skipIf(!onWin32)('watchdog: a failing snapshot on win32 (D7)', () => {
  it('kills nothing and exits', async () => {
    const { host, line } = startHost('bad-snapshot');
    const [, cli, grandchild, watchdog] = (await line).split(' ').map(Number);
    expect(watchdog).toBeGreaterThan(0);
    host.kill('SIGKILL');
    try {
      expect(await waitUntil(() => !isAlive(watchdog!), 5000)).toBe(true);
      expect(await waitUntil(() => !isAlive(cli!), 2000)).toBe(true);
      expect(isAlive(grandchild!)).toBe(true);
    } finally {
      cleanUp([grandchild!]);
    }
  }, 15_000);
});

describe.skipIf(!onWin32)('win32 deactivate', () => {
  it('a host that disposes with a failing tree kill: the watchdog kills the grandchild within 15 s of its EOF', async () => {
    const { host, line, output } = startHost('deactivate-failing-kill');
    const [, cli, grandchild] = (await line).split(' ').map(Number);
    try {
      expect(await waitUntil(() => output().includes('DISPOSED'), 2000)).toBe(true);
      expect(await waitUntil(() => !isAlive(cli!), 2000)).toBe(true);
      expect(await waitUntil(() => !isAlive(grandchild!), 15_000)).toBe(true);
    } finally {
      host.kill('SIGKILL');
      cleanUp([grandchild!]);
    }
  }, 25_000);
});

describe('watchdog: never keeps its host alive (review P1-R004)', () => {
  it('a host that returns without dispose, exit or signal exits by itself, and so does the watchdog', async () => {
    const { host, line } = startHost('natural');
    const exited = new Promise<number | null>((resolve) => host.on('exit', resolve));
    const [, watchdog] = (await line).split(' ').map(Number);
    expect(watchdog).toBeGreaterThan(0);
    const code = await Promise.race([
      exited,
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 5000)),
    ]);
    expect(code).toBe(0);
    // win32: the host's child exited on its own and stays tracked (L5), so the watchdog takes its
    // EOF snapshot before it exits; D7 bounds that by 15 s (T12: the bound is raised by name).
    expect(await waitUntil(() => !isAlive(watchdog!), SWEEP_MS)).toBe(true);
  }, 25_000);
});

// The win32 source's protocol, walk and kill, run by node with two fake helpers (shebang scripts,
// so POSIX only; on win32 the tests above run the real helpers).
describe.skipIf(onWin32)('watchdog: the win32 source on fake helpers (D7)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** Runs the source with the lines given, then EOF; returns what the fake helpers saw. */
  async function run(
    lines: string[],
    rows: unknown,
    options: {
      snapshotFails?: boolean | 'after-rows';
      noHelpers?: boolean;
      env?: NodeJS.ProcessEnv;
    } = {},
  ): Promise<{ snapshots: number; kills: string[][]; moduleKeys: string[] }> {
    const dir = mkdtempSync(join(tmpdir(), 'magipilot-wd-'));
    dirs.push(dir);
    const log = join(dir, 'log.jsonl');
    const ps = join(dir, 'powershell');
    const taskkill = join(dir, 'taskkill');
    // The fake snapshot also logs which PSModulePath keys reached it (D1, M7: none may).
    writeFileSync(
      ps,
      `#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ snapshot: process.argv.slice(2), moduleKeys: Object.keys(process.env).filter((key) => key.toUpperCase() === 'PSMODULEPATH') }) + '\\n');\n` +
        (options.snapshotFails === true
          ? 'process.exit(1);\n'
          : `process.stdout.write(${JSON.stringify(JSON.stringify(rows))});\n` +
            // A helper that prints complete rows and still fails (exit 1 after the write).
            (options.snapshotFails === 'after-rows' ? 'process.exitCode = 1;\n' : '')),
    );
    writeFileSync(
      taskkill,
      `#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ kill: process.argv.slice(2) }) + '\\n');\n`,
    );
    chmodSync(ps, 0o755);
    chmodSync(taskkill, 0o755);
    const helpers = options.noHelpers ? ['', ''] : [taskkill, ps];
    const child = spawn(
      process.execPath,
      ['-e', WATCHDOG_WIN32_SOURCE, ...helpers, SNAPSHOT_ENCODED],
      {
        stdio: ['pipe', 'ignore', 'inherit'],
        ...(options.env ? { env: options.env } : {}),
      },
    );
    const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
    child.stdin.end(lines.map((entry) => `${entry}\n`).join(''));
    await exited;
    const entries = existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map(
            (entry) =>
              JSON.parse(entry) as { snapshot?: string[]; kill?: string[]; moduleKeys?: string[] },
          )
      : [];
    const snapshotArgs = entries.find((entry) => entry.snapshot)?.snapshot;
    if (snapshotArgs) expect(snapshotArgs.at(-1)).toBe(SNAPSHOT_ENCODED);
    return {
      snapshots: entries.filter((entry) => entry.snapshot).length,
      kills: entries.filter((entry) => entry.kill).map((entry) => entry.kill!),
      moduleKeys: entries.flatMap((entry) => entry.moduleKeys ?? []),
    };
  }

  const NOW = 1_000_000;
  it('a dead leader: its verified descendants are killed, without /T; a stranger is not', async () => {
    const seen = await run(
      ['track 500 1000000 1000005', `exit 500 1000000 ${NOW + 1000}`],
      [
        { pid: 500, ppid: 1, start: NOW + 5000 },
        { pid: 601, ppid: 500, start: NOW + 100 },
        { pid: 602, ppid: 500, start: NOW + 6000 },
        { pid: 701, ppid: 601, start: NOW + 200 },
      ],
    );
    expect(seen).toMatchObject({ snapshots: 1, kills: [['/PID', '601', '/PID', '701', '/F']] });
  });

  it('a live leader whose start matches its window is killed with its tree', async () => {
    const seen = await run(
      ['track 500 1000000 1000005'],
      [
        { pid: 500, ppid: 1, start: NOW + 3 },
        { pid: 601, ppid: 500, start: NOW + 50 },
      ],
    );
    expect(seen.kills).toEqual([['/PID', '500', '/PID', '601', '/F']]);
  });

  it('an untracked leader is not swept: nothing tracked, no snapshot', async () => {
    const seen = await run(
      ['track 500 1000000 1000005', 'untrack 500 1000000'],
      [{ pid: 601, ppid: 500, start: NOW + 50 }],
    );
    expect(seen).toMatchObject({ snapshots: 0, kills: [] });
  });

  it('with no snapshot it kills nothing', async () => {
    const seen = await run(['track 500 1000000 1000005'], [], { snapshotFails: true });
    expect(seen).toMatchObject({ snapshots: 1, kills: [] });
  });

  it('a snapshot helper that prints matching rows and then exits 1: it kills nothing (D7)', async () => {
    // The rows of the case above, which kills 500 and 601 when the helper succeeds.
    const seen = await run(
      ['track 500 1000000 1000005'],
      [
        { pid: 500, ppid: 1, start: NOW + 3 },
        { pid: 601, ppid: 500, start: NOW + 50 },
      ],
      { snapshotFails: 'after-rows' },
    );
    expect(seen).toMatchObject({ snapshots: 1, kills: [] });
  });

  it('with no helpers it kills nothing and takes no snapshot', async () => {
    const seen = await run(['track 500 1000000 1000005'], [], { noHelpers: true });
    expect(seen).toMatchObject({ snapshots: 0, kills: [] });
  });

  it('ignores malformed lines', async () => {
    const seen = await run(
      ['track x 1 2', 'track 500', 'track -3 1 2', 'exit 500 1', 'untrack'],
      [{ pid: 601, ppid: 500, start: NOW }],
    );
    expect(seen).toMatchObject({ snapshots: 0, kills: [] });
  });

  it('an exit or untrack line that does not name the leader by pid and lo changes nothing', async () => {
    const seen = await run(
      ['track 500 1000000 1000005', 'untrack 500', 'untrack 500 1000001', `exit 500 ${NOW + 1000}`],
      [
        { pid: 601, ppid: 500, start: NOW + 100 },
        { pid: 602, ppid: 500, start: NOW + 5000 },
      ],
    );
    // Still tracked with no exit time and no stranger: both children are in its window.
    expect(seen).toMatchObject({ snapshots: 1, kills: [['/PID', '601', '/PID', '602', '/F']] });
  });

  it('a well-formed exit line with another lo creates no entry and kills no stranger (L8; step 5 verifier finding 6)', async () => {
    // The leader 500 is tracked with lo 1000000 and never exits. A stranger now holds pid 500,
    // started at 2000000, with a child of its own. An `exit 500 2000000 …` line names no entry.
    const seen = await run(
      ['track 500 1000000 1000005', 'exit 500 2000000 2000100'],
      [
        { pid: 500, ppid: 1, start: 2_000_000 },
        { pid: 601, ppid: 500, start: 2_000_050 },
      ],
    );
    // The stranger and its child both started after the stranger took the pid: no target.
    expect(seen).toMatchObject({ snapshots: 1, kills: [] });
  });

  it("the exit time bounds a dead leader's children when no stranger holds its pid (L8)", async () => {
    const seen = await run(
      ['track 500 1000000 1000005', `exit 500 1000000 ${NOW + 1000}`],
      [
        { pid: 601, ppid: 500, start: NOW + 100 },
        { pid: 602, ppid: 500, start: NOW + 1251 },
      ],
    );
    expect(seen.kills).toEqual([['/PID', '601', '/F']]);
  });

  it('its helpers get no PSModulePath, in any letter case (D1, M7)', async () => {
    const seen = await run(['track 500 1000000 1000005'], [], {
      env: { ...process.env, PSModulePath: 'C:\\ps7', psmodulepath: 'C:\\ps7b' },
    });
    expect(seen.snapshots).toBe(1);
    expect(seen.moduleKeys).toEqual([]);
  });

  // A later leader that gets an earlier leader's pid (finding 1 of the step 5 verifiers): each
  // leader is its own entry, addressed by pid and lo, and the EOF walk runs over every entry.
  describe('a pid that a later leader reuses', () => {
    const T0 = NOW;
    const A = [`track 1000 ${T0} ${T0 + 5}`, `exit 1000 ${T0} ${T0 + 1600}`];
    const ORPHAN = { pid: 2000, ppid: 1000, start: T0 + 300 };
    const B_ALIVE = { pid: 1000, ppid: 4, start: T0 + 60_002 };
    const B_TRACK = `track 1000 ${T0 + 60_000} ${T0 + 60_005}`;

    it('the earlier dead leader alone: its orphan is killed', async () => {
      const seen = await run(A, [ORPHAN]);
      expect(seen.kills).toEqual([['/PID', '2000', '/F']]);
    });

    it("a live later leader does not replace the earlier one's window: both are killed", async () => {
      const seen = await run([...A, B_TRACK], [ORPHAN, B_ALIVE]);
      expect(seen.kills).toEqual([['/PID', '2000', '/PID', '1000', '/F']]);
    });

    it("the later leader's exit leaves the earlier one's orphan a target", async () => {
      const seen = await run([...A, B_TRACK, `exit 1000 ${T0 + 60_000} ${T0 + 61_000}`], [ORPHAN]);
      expect(seen).toMatchObject({ snapshots: 1, kills: [['/PID', '2000', '/F']] });
    });

    it("the later leader's untrack removes only its own entry", async () => {
      const seen = await run([...A, B_TRACK, `untrack 1000 ${T0 + 60_000}`], [ORPHAN, B_ALIVE]);
      expect(seen).toMatchObject({ snapshots: 1, kills: [['/PID', '2000', '/F']] });
    });

    it("the earlier leader's late untrack does not remove the later live leader", async () => {
      const seen = await run([...A, B_TRACK, `untrack 1000 ${T0}`], [ORPHAN, B_ALIVE]);
      expect(seen.kills).toEqual([['/PID', '1000', '/F']]);
    });
  });
});
