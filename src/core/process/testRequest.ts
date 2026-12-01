// Test mode only (compat check, COMPAT-F2): the id of the chat request that starts a CLI process,
// passed to that process as MAGIPILOT_TEST_REQUEST, so the fake CLI's log names the request it
// answered. A counter, never text. Outside `MAGIPILOT_TEST=1` nothing is added.
import { AsyncLocalStorage } from 'node:async_hooks';

export const TEST_REQUEST_ENV = 'MAGIPILOT_TEST_REQUEST';
const current = new AsyncLocalStorage<number>();

/** Runs `fn` with `id` as the test request of every process it starts, across its awaits. */
export function withTestRequest<T>(id: number | undefined, fn: () => T): T {
  return id === undefined || process.env.MAGIPILOT_TEST !== '1' ? fn() : current.run(id, fn);
}

/** `env` with the current test request added; `env` itself outside test mode or a request. */
export function testRequestEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined {
  const id = process.env.MAGIPILOT_TEST === '1' ? current.getStore() : undefined;
  return id === undefined ? env : { ...(env ?? process.env), [TEST_REQUEST_ENV]: String(id) };
}
