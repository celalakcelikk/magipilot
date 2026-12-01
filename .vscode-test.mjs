import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@vscode/test-cli';
import { prepareCliFreeEnvironment } from './scripts/lib/noCli.mjs';
import { symlinksAllowed } from './test/support/symlinks.mjs';

/**
 * A new temporary folder. On Windows its native real path (os.tmpdir() can hold an 8.3 short name,
 * which the extension would see expanded); elsewhere the path as created, as before
 * (docs/plans/phase-5-windows.md T10).
 */
function tempFolder(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return process.platform === 'win32' ? realpathSync.native(dir) : dir;
}

/** Whether the workspace below holds its symbolic links (always on POSIX; T10). */
const links = symlinksAllowed();

// Synthetic workspace for the inline provider tests (test/integration/inline.test.ts). Generated
// per run, so no secret-looking files live in the repository. All values are fake.
function prepareWorkspace() {
  const root = tempFolder('magipilot-it-');
  // A file outside the workspace folder, for the import-signature tests (phase-3-context P5).
  const outside = tempFolder('magipilot-out-');
  writeFileSync(join(outside, 'leak.ts'), 'export function outsideLeak(): void {}\n');
  const files = {
    '.env': 'API_KEY=not-a-real-secret-0001\nexport function add mul\n',
    '.env.local': 'API_KEY=not-a-real-secret-0002\n',
    'cert.pem': '-----BEGIN NOT A REAL CERTIFICATE-----\nnot-a-real-secret-0003\n',
    'secrets/key.txt': 'not-a-real-secret-0004\n',
    'secrets/keys.ts': "export const mulKey = 'not-a-real-secret-0005'; // add mul\n",
    'src/a.ts':
      "import { mul } from './b';\n\nexport function add(a: number, b: number): number {\n  return \n}\n",
    'src/b.ts': 'export function mul(a: number, b: number): number {\n  return a * b;\n}\n',
    'notes.txt': 'plain notes\n',
    // Import signatures (phase-3-context P5): c.ts imports d (allowed) and only forbidden files besides.
    'src/c.ts': [
      "import { add } from './d';",
      "import { mulKey } from '../secrets/keys';",
      "import * as env from './link-env';",
      "import * as secret from './link-secret';",
      "import * as out from './link-out';",
      `import * as away from '../../${basename(outside)}/leak';`,
      '',
      'export const total = ',
      '',
    ].join('\n'),
    'src/d.ts':
      'export function add(a: number, b: number): number {\n  return a + b; // D-BODY\n}\n',
    '.env.d.ts': 'export function envSecret(): string;\n// not-a-real-secret-0006\n',
    'secrets/api.ts':
      'export function leakSecret(token: string): void {}\n// not-a-real-secret-0007\n',
    'src/e.ts': "import { shared } from './shared';\n\nexport const v = \n",
    'data/shared.source': 'export function shared(n: number): number {\n  return n;\n}\n',
    'py/main.py': 'from .util import add\n\nresult = \n',
    'py/util.py': 'def add(a: int, b: int) -> int:\n    return a + b  # UTIL-BODY\n',
  };
  for (const [path, text] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, text);
  }
  // Model discovery off (phase-4-models.md): no test asks the real CLIs for their models. The
  // discovery tests turn it on at workspace level.
  mkdirSync(join(root, '.vscode'), { recursive: true });
  writeFileSync(
    join(root, '.vscode', 'settings.json'),
    JSON.stringify({ 'magipilot.chat.discoverModels': false }),
  );
  // On Windows without link rights the tests that need these links are pending (T10).
  // Commit 2b (round 14, fixture split, D10): the main workspace holds no link out of itself. Under
  // policy Y a link out makes the content index incomplete on win32 and refuses every chat request;
  // the inline P5 case makes its own `src/link-out.ts` (inline.test.ts) and removes it, and the
  // dedicated link-out cases of chatExclusion.test.ts make theirs.
  if (links) {
    symlinkSync('../.env.d.ts', join(root, 'src/link-env.ts'));
    symlinkSync('../secrets/api.ts', join(root, 'src/link-secret.ts'));
    symlinkSync('../data/shared.source', join(root, 'src/shared.ts'));
  }
  process.on('exit', () => {
    // Retries: on Windows a folder that a process still holds cannot be removed at once.
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  return root;
}

// No real CLI can be reached from this VS Code (docs/plans/phase-5-windows.md step 7): Path without
// the folders that hold one and, on Windows, empty profile folders (scripts/lib/noCli.mjs). A
// setting left at its default name then finds nothing; the tests set the fake CLI's path. The
// folders live in the git-ignored .vscode-test/cli-free and are made anew at every run: on Windows
// VS Code's processes can still hold the profile folders when this process exits, so a temp
// folder removed at exit stayed behind (step 7, VM).
function cliFreeEnv() {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '.vscode-test', 'cli-free');
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  mkdirSync(dir, { recursive: true });
  return prepareCliFreeEnvironment({
    platform: process.platform,
    env: process.env,
    root: dir,
    execPath: process.execPath,
  }).env;
}

// The test profile's user settings, written anew at every run. T11's UNC case (verifier findings at
// fe0b440): VS Code's main process reads security.allowedUNCHosts from the profile at start-up and
// hands the list to the extension host, which refuses any other UNC host; with the default, a
// share's file could not be read and counted as excluded whether or not O4 holds. With `localhost`
// allowed (only for these runs), only O4 keeps that file out. The setting exists on Windows only.
const SETTINGS = { 'security.allowedUNCHosts': ['localhost'] };

/** The profile folder (test-electron's default place), with its User/settings.json written. */
function userDataDir() {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '.vscode-test', 'user-data');
  const user = join(dir, 'User');
  mkdirSync(user, { recursive: true });
  writeFileSync(join(user, 'settings.json'), `${JSON.stringify(SETTINGS, null, 2)}\n`);
  return dir;
}

/**
 * The two reparse points of WIN-010's A20 case (`chatExclusion.test.ts`, "win32: a reparse point
 * readlink cannot read refuses with no contact (WIN-010)"; docs/plans/phase-5-windows.md rows A20
 * and A45). Each is a volume junction to `\\?\Volume{…}\…\F_<name>\L`, where `L` is a folder
 * symlink: to `\\203.0.113.250\x` (J2) and to `\\localhost\C$\Windows` (J3). They are made here,
 * in this Node process, before VS Code starts: in the extension host VS Code's UNC host allow-list
 * refuses a UNC target to `symlinkSync` (VM, step 7b (v)). Node makes each link with its explicit
 * type, so making it never touches its target. They live under `C:\mp work\w010-a45`
 * (MAGIPILOT_W010_ROOT names another root) and are removed as links when this process exits.
 * Windows only, and only where links may be made (T10). The case reads MAGIPILOT_W010_A20: the
 * paths, or why they were not made.
 */
function prepareW010() {
  if (process.platform !== 'win32' || !links) return {};
  const root =
    process.env.MAGIPILOT_W010_ROOT ??
    (existsSync('C:\\mp work') ? 'C:\\mp work\\w010-a45' : join(tmpdir(), 'w010-a45'));
  const madeRoot = !existsSync(root);
  if (madeRoot) mkdirSync(root);
  const dir = join(root, `it-${process.pid}`);
  mkdirSync(dir);
  /** The links, in the order they are removed: each junction before the symlink it leads to. */
  const made = [];
  process.on('exit', () => {
    for (const link of made) {
      try {
        rmdirSync(link); // removes a junction or a folder symlink, never its target
      } catch {
        // reported by the listing below
      }
    }
    const left = made.filter((link) => {
      try {
        return readdirSync(dirname(link)).includes(basename(link)); // a listing never follows
      } catch {
        return false; // its folder is gone
      }
    });
    if (left.length > 0) {
      console.error(`WIN-010 A20: links left, nothing more removed: ${left.join(', ')}`);
      return;
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    if (madeRoot && existsSync(root) && readdirSync(root).length === 0) rmdirSync(root);
  });
  try {
    const names = spawnSync('mountvol.exe', [`${dir.slice(0, 2)}\\`, '/L'], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    const volume = /\\\\\?\\Volume\{[0-9A-Fa-f-]+\}\\/.exec(names.stdout ?? '')?.[0];
    if (volume === undefined)
      return { error: `mountvol gave no volume name (exit ${names.status})` };
    const shape = (name, share) => {
      const folder = join(dir, `F_${name}`);
      mkdirSync(folder);
      const l = join(folder, 'L');
      symlinkSync(share, l, 'dir');
      made.push(l);
      const at = join(dir, name);
      symlinkSync(volume + l.slice(3), at, 'junction');
      made.unshift(at);
      return at;
    };
    return {
      dir,
      j2: shape('J2_reparse_it', '\\\\203.0.113.250\\x'),
      j3: shape('J3_reparse_it', '\\\\localhost\\C$\\Windows'),
    };
  } catch (err) {
    return { error: `the links could not be made: ${err instanceof Error ? err.message : err}` };
  }
}

// The build to test (compat check D6, D12): `MAGIPILOT_VSCODE_PATH` launches an executable that an
// earlier step resolved, with no second resolution; otherwise `MAGIPILOT_VSCODE_VERSION` (default
// `stable`) is resolved here. `MAGIPILOT_EXPECT_COMMIT` makes chatContract.test.ts check the
// running build's commit.
const vscodePath = process.env.MAGIPILOT_VSCODE_PATH;
const expectCommit = process.env.MAGIPILOT_EXPECT_COMMIT;

export default defineConfig({
  files: 'out/test/integration/**/*.test.js',
  ...(vscodePath
    ? { useInstallation: { fromPath: vscodePath } }
    : { version: process.env.MAGIPILOT_VSCODE_VERSION || 'stable' }),
  workspaceFolder: prepareWorkspace(),
  // VS Code on macOS and Linux would otherwise take the login shell's PATH (step 6, T14).
  launchArgs: [
    '--disable-workspace-trust',
    '--force-disable-user-env',
    `--user-data-dir=${userDataDir()}`,
  ],
  env: {
    ...cliFreeEnv(),
    MAGIPILOT_TEST: '1',
    MAGIPILOT_TEST_SYMLINKS: links ? '1' : '0',
    MAGIPILOT_W010_A20: JSON.stringify(prepareW010()),
    ...(expectCommit ? { MAGIPILOT_EXPECT_COMMIT: expectCommit } : {}),
  },
  mocha: {
    ui: 'bdd',
    timeout: 30000,
  },
});
