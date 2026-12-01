// Step 8, round 2 (Codex A23-SHUTDOWN-OBSERVATION-1, 2026-11-17): the fake CLI's `finite` mode, the
// fixture of smoke-processes.mjs --finite. A Codex `exec` request that hangs as `hang` does (logged
// `hung`, so the smoke still sees a request in flight) but lives a bounded, controlled time: it
// exits 0 by itself once the release file exists, or at the cap, and logs `selfExit` with its pid
// first, so the smoke script can tell a request that ended by itself from one stopped at shutdown.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeCliSource } from '../../scripts/lib/fakeCli.mjs';

const FAKE = fakeCliSource(resolve(__dirname, '../..'));

// Step 8, round 3 (Codex A23-FIXTURE-TIMEOUT-1): every test here starts a process, so each gets an
// explicit 10 s timeout (T12, E-l), not vitest's default 5 s. The readiness deadline sits inside that
// budget: 6 s for the child to log its hung request leaves 4 s for the timed part (at most 300 ms plus
// 2 s in the first case) and the cleanup. Readiness not reached is an explicit failure, never a timeout.
const TEST_MS = 10_000;
const READY_MS = 6_000;

type Entry = Record<string, unknown>;

describe('fake CLI finite mode (A23-SHUTDOWN-OBSERVATION-1 fixture)', () => {
  let dir: string | undefined;
  let child: ChildProcess | undefined;
  afterEach(() => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    child = undefined;
  });

  const entries = (log: string): Entry[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Entry)
      : [];

  /**
   * Starts a fake Codex request in finite mode; resolves once it has logged its hung request. Throws
   * when it has not done so within READY_MS, or when it exits first.
   */
  async function start(extra: Record<string, string>): Promise<{
    log: string;
    release: string;
    exited: Promise<{ code: number | null; at: number }>;
  }> {
    dir = mkdtempSync(join(tmpdir(), 'mp-finite-'));
    const log = join(dir, 'fake.jsonl');
    const release = join(dir, 'release');
    const proc = spawn(process.execPath, [FAKE, 'exec', '--json', '-'], {
      env: {
        ...process.env,
        FAKE_CLI_MODE: 'finite',
        FAKE_CLI_LOG: log,
        FAKE_CLI_RELEASE_FILE: release,
        ...extra,
      },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    child = proc;
    const exited = new Promise<{ code: number | null; at: number }>((done) =>
      proc.on('exit', (code) => done({ code, at: Date.now() })),
    );
    proc.stdin?.end('the prompt');
    const startedAt = Date.now();
    const ready = (): boolean => entries(log).some((entry) => entry.hung === true);
    while (!ready()) {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error(
          `readiness: the fake request exited (code ${proc.exitCode}, signal ${proc.signalCode}) before it logged its hung request`,
        );
      }
      if (Date.now() - startedAt >= READY_MS) {
        throw new Error(
          `readiness: the fake request did not log its hung request within ${READY_MS} ms`,
        );
      }
      await new Promise((done) => setTimeout(done, 20));
    }
    return { log, release, exited };
  }

  it(
    'hangs as a request in flight until released, then ends by itself and logs it',
    async () => {
      const { log, release, exited } = await start({});
      const hung = entries(log).find((entry) => entry.hung === true);
      expect(hung).toMatchObject({ hung: true, finite: true, answered: false });
      // Not released: still running a while later.
      await new Promise((done) => setTimeout(done, 300));
      expect(child?.exitCode).toBeNull();
      const releasedAt = Date.now();
      writeFileSync(release, '');
      const { code, at } = await exited;
      expect(code).toBe(0);
      expect(at - releasedAt).toBeLessThan(2000);
      const self = entries(log).filter((entry) => entry.selfExit === true);
      expect(self).toHaveLength(1);
      expect(self[0]).toMatchObject({ selfExit: true, released: true, pid: child?.pid });
    },
    TEST_MS,
  );

  it(
    'is bounded: never released, it ends by itself at the cap',
    async () => {
      const { log, exited } = await start({ FAKE_CLI_FINITE_MS: '400' });
      const { code } = await exited;
      expect(code).toBe(0);
      expect(entries(log).filter((entry) => entry.selfExit === true)).toEqual([
        expect.objectContaining({ selfExit: true, released: false, pid: child?.pid }),
      ]);
    },
    TEST_MS,
  );

  it(
    'a kill is no self-exit: a request stopped from outside logs none',
    async () => {
      const { log, exited } = await start({});
      child?.kill('SIGKILL');
      await exited;
      expect(entries(log).some((entry) => entry.selfExit === true)).toBe(false);
    },
    TEST_MS,
  );
});
