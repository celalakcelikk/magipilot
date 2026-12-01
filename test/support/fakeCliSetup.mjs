// Vitest global setup (docs/plans/phase-5-windows.md T2): on win32 the unit suites start the fake
// CLI as out/test/fake-cli/fake-cli.exe, so it is built (or found up to date) before any suite
// runs. After the run, a fake-cli.exe still alive is a leak (rule 8): the run fails and names it.
// Off win32 this does nothing.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFakeCliExe, liveFakes } from '../../scripts/lib/buildFakeCli.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export async function setup() {
  await buildFakeCliExe(root);
}

export function teardown() {
  const left = liveFakes(root);
  if (left.length > 0) {
    throw new Error(`fake-cli.exe processes survived the run: ${left.join(', ')}`);
  }
}
