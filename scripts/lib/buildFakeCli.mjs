// Builds out/test/fake-cli/fake-cli.exe on win32 (docs/plans/phase-5-windows.md T2, E-d, spike W0):
// the fake CLI bundled to CommonJS with esbuild, a Node single-executable blob made from it, and
// that blob injected into a copy of node.exe with postject (a dev dependency, never shipped:
// .vscodeignore is an allow-list, A29). `import.meta.url` becomes the source file's URL, so the
// fake finds its fixtures beside the source; FAKE_CLI_FIXTURE_BASE can point elsewhere.
// A stamp holds a hash of the bundle and of the node binary: an up-to-date exe is not rebuilt.
// Called by esbuild.mjs --tests and by the vitest global setup, on win32 only.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fakeCliExe, fakeCliSource } from './fakeCli.mjs';
import { snapshot } from './procs.mjs';

/** Node's single-executable fuse (the same in every Node release that has the feature). */
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

/**
 * Live processes started from this checkout's fake-cli.exe: a fake that a failed test left running
 * is found by the next run (T2), and it would also lock the exe against a rebuild.
 * @param {string} root
 * @returns {number[]}
 */
export function liveFakes(root) {
  if (process.platform !== 'win32') return [];
  const exe = fakeCliExe(root).toLowerCase();
  return snapshot()
    .filter((row) => row.exe !== null && row.exe.toLowerCase() === exe)
    .map((row) => row.pid);
}

/**
 * Builds the exe when it is missing or stale; returns its path (win32), or undefined elsewhere.
 * @param {string} root the repository root
 * @returns {Promise<string | undefined>}
 */
export async function buildFakeCliExe(root) {
  if (process.platform !== 'win32') return undefined;
  const exe = fakeCliExe(root);
  const outDir = dirname(exe);
  mkdirSync(outDir, { recursive: true });
  const { build } = await import('esbuild');
  const source = fakeCliSource(root);
  const result = await build({
    entryPoints: [source],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    define: { 'import.meta.url': '__fakeUrl' },
    banner: {
      js: `const __fakeUrl = require('node:url').pathToFileURL(process.env.FAKE_CLI_FIXTURE_BASE || ${JSON.stringify(source)}).href;`,
    },
    write: false,
    logLevel: 'silent',
  });
  const code = result.outputFiles[0].text;
  const node = statSync(process.execPath);
  const stamp = createHash('sha256')
    .update(code)
    .update(`\0${process.execPath}\0${process.version}\0${node.size}\0${node.mtimeMs}`)
    .digest('hex');
  const stampFile = join(outDir, 'fake-cli.stamp');
  if (existsSync(exe) && existsSync(stampFile) && readFileSync(stampFile, 'utf8') === stamp) {
    return exe;
  }
  const running = liveFakes(root);
  if (running.length > 0) {
    throw new Error(
      `fake-cli.exe is still running (pids ${running.join(', ')}); a previous run left it behind`,
    );
  }
  const bundle = join(outDir, 'fake-cli.cjs');
  const blob = join(outDir, 'fake-cli.blob');
  const config = join(outDir, 'sea-config.json');
  writeFileSync(bundle, code);
  writeFileSync(
    config,
    `${JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true })}\n`,
  );
  execFileSync(process.execPath, ['--experimental-sea-config', config], {
    cwd: outDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  copyFileSync(process.execPath, exe);
  const postject = await import('postject');
  const inject = postject.inject ?? postject.default.inject;
  await inject(exe, 'NODE_SEA_BLOB', readFileSync(blob), { sentinelFuse: SEA_FUSE });
  writeFileSync(stampFile, stamp);
  return exe;
}
