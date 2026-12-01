// COMPAT-F2 (final inspection 1): in test mode, a CLI process started for a chat request carries
// that request's id, so the fake CLI's log names the request it answered. A counter, never text.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProcessRegistry } from '../../src/core/process/runner';
import { TEST_REQUEST_ENV, withTestRequest } from '../../src/core/process/testRequest';

const PRINT = `process.stdout.write(String(process.env.${TEST_REQUEST_ENV}) + "," + String(process.env.MP_KEEP))`;

describe('withTestRequest', () => {
  let registry: ProcessRegistry;
  let saved: string | undefined;
  beforeEach(() => {
    registry = new ProcessRegistry({ watchdog: false });
    saved = process.env.MAGIPILOT_TEST;
    process.env.MAGIPILOT_TEST = '1';
  });
  afterEach(() => {
    registry.dispose();
    if (saved === undefined) delete process.env.MAGIPILOT_TEST;
    else process.env.MAGIPILOT_TEST = saved;
  });

  async function seen(env?: NodeJS.ProcessEnv): Promise<string> {
    const lines: string[] = [];
    const handle = registry.start(process.execPath, ['-e', PRINT], {
      cwd: process.cwd(),
      env,
      onLine: (line) => lines.push(line),
    });
    await handle.done;
    return lines.join('');
  }

  it('a process started inside it sees the id; one outside does not', async () => {
    expect(await withTestRequest(7, () => seen())).toBe('7,undefined');
    expect(await seen()).toBe('undefined,undefined');
  });

  it('keeps the env a caller passed', async () => {
    expect(await withTestRequest(3, () => seen({ ...process.env, MP_KEEP: 'yes' }))).toBe('3,yes');
  });

  it('adds nothing outside test mode', async () => {
    delete process.env.MAGIPILOT_TEST;
    expect(await withTestRequest(7, () => seen())).toBe('undefined,undefined');
  });

  it('follows each request across awaits and through an async generator, also interleaved', async () => {
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    async function* stream(): AsyncGenerator<string> {
      await pause(5);
      yield await seen();
    }
    const run = (id: number, wait: number) =>
      withTestRequest(id, async () => {
        await pause(wait);
        const out: string[] = [];
        for await (const value of stream()) out.push(value);
        return out.join('');
      });
    expect(await Promise.all([run(1, 30), run(2, 0), run(3, 10)])).toEqual([
      '1,undefined',
      '2,undefined',
      '3,undefined',
    ]);
  });
});
