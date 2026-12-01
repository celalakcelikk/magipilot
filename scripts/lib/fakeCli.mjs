// Where the fake CLI is, for the unit, integration and smoke suites (docs/plans/phase-5-windows.md
// T2, E-d). POSIX: the .mjs itself, started through its shebang. Windows cannot start a .mjs, and
// the resolver starts only a real .exe (D1), so on win32 it is out/test/fake-cli/fake-cli.exe, a
// Node single executable built from the same source by scripts/lib/buildFakeCli.mjs.
// Path functions only: the integration and smoke suites bundle this file, so it imports no build
// tool. The repository root is passed in, since a bundle has no import.meta.url of its own.
import { join } from 'node:path';

/**
 * The fake's source.
 * @param {string} root the repository root
 */
export function fakeCliSource(root) {
  return join(root, 'test', 'fixtures', 'fake-cli', 'fake-cli.mjs');
}

/**
 * The fake's single executable (built on win32 only).
 * @param {string} root the repository root
 */
export function fakeCliExe(root) {
  return join(root, 'out', 'test', 'fake-cli', 'fake-cli.exe');
}

/**
 * The command a test configures as the CLI path: the .mjs on POSIX, the .exe on win32.
 * @param {string} root the repository root
 * @param {NodeJS.Platform} [platform]
 */
export function fakeCliCommand(root, platform = process.platform) {
  return platform === 'win32' ? fakeCliExe(root) : fakeCliSource(root);
}
