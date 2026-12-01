// The source fingerprint `srcHash` of the Copilot Chat compat check
// (docs/plans/compat-copilot-chat.md D11): every git-tracked file under src/, esbuild.mjs,
// tsconfig.json and the package.json fields that shape the extension. A change to any of them
// asks for a new live check, so no file list has to be kept up to date.
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** The package.json fields that change what the extension does with a request. */
export const PACKAGE_FIELDS = ['main', 'engines', 'activationEvents', 'contributes'];
const FILES = ['esbuild.mjs', 'tsconfig.json'];
const PACKAGE_ENTRY = 'package.json#fields';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** `value` with every object's keys sorted, recursively. */
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortKeys(value[key])]),
  );
}

/** The pseudo-entry of the fingerprinted package.json fields, as JSON with sorted keys. */
function packageEntry(text) {
  const pkg = JSON.parse(text);
  const fields = Object.fromEntries(
    PACKAGE_FIELDS.filter((key) => key in pkg).map((key) => [key, pkg[key]]),
  );
  return { path: PACKAGE_ENTRY, bytes: Buffer.from(JSON.stringify(sortKeys(fields))) };
}

/**
 * sha256 over the entries sorted by path, each as its path, a NUL, the sha256 of its bytes and a
 * newline. Pure.
 * @param {{ path: string, bytes: Uint8Array }[]} entries
 * @returns {string}
 */
export function fingerprint(entries) {
  const lines = [...entries]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((entry) => `${entry.path}\0${sha256(entry.bytes)}\n`);
  return sha256(lines.join(''));
}

function git(root, args, encoding = 'utf8') {
  return execFileSync('git', args, { cwd: root, encoding, maxBuffer: 64 * 1024 * 1024 });
}

/**
 * The inputs as checked out: the git-tracked files under src/ (untracked ones never count) read
 * from disk, esbuild.mjs, tsconfig.json and the package.json fields.
 * @param {string} root
 */
export function listInputs(root) {
  const tracked = git(root, ['ls-files', '-z', '--', 'src']).split('\0').filter(Boolean);
  const entries = [];
  for (const path of [...tracked, ...FILES]) {
    const file = join(root, path);
    if (existsSync(file)) entries.push({ path, bytes: readFileSync(file) });
  }
  entries.push(packageEntry(readFileSync(join(root, 'package.json'), 'utf8')));
  return entries.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * The same inputs at HEAD (`git show HEAD:<path>`), so a recorded value always names a commit.
 * @param {string} root
 */
export function headInputs(root) {
  const tracked = git(root, ['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', 'src'])
    .split('\0')
    .filter(Boolean);
  const listed = new Set(
    git(root, ['ls-tree', '-z', '--name-only', 'HEAD', '--', ...FILES, 'package.json'])
      .split('\0')
      .filter(Boolean),
  );
  const entries = [];
  for (const path of [...tracked, ...FILES.filter((file) => listed.has(file))]) {
    entries.push({ path, bytes: git(root, ['show', `HEAD:${path}`], 'buffer') });
  }
  if (listed.has('package.json')) {
    entries.push(packageEntry(git(root, ['show', 'HEAD:package.json'])));
  }
  return entries.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** The working-tree `srcHash` of the checkout at `root`. */
export function srcHash(root) {
  return fingerprint(listInputs(root));
}

/** The `srcHash` of the same inputs at HEAD. */
export function headSrcHash(root) {
  return fingerprint(headInputs(root));
}

/**
 * Copies the git-tracked files of `root` (and package.json), each read once from disk, into the
 * new folder `dest`, links root's node_modules there, runs `build(dest)` and returns the `srcHash`
 * of the copied bytes (COMPAT-F1). VS Code then loads the extension from `dest`, so nothing done
 * to the checkout during or after the build changes what ran: an untracked file that would shadow
 * a tracked one is not copied, an edit reverted during the build never reaches the copy, and a
 * later rebuild of root's dist/ or a package.json change does not touch it. A tracked file that
 * is gone from disk is skipped, as `listInputs` does.
 * @param {string} root
 * @param {string} dest
 * @param {(dir: string) => void} build
 * @returns {string}
 */
export function buildFromSnapshot(root, dest, build) {
  mkdirSync(dest, { recursive: true });
  const tracked = git(root, ['ls-files', '-z']).split('\0').filter(Boolean);
  const paths = tracked.includes('package.json') ? tracked : [...tracked, 'package.json'];
  const entries = [];
  for (const path of paths) {
    const file = join(root, path);
    if (!existsSync(file) || !statSync(file).isFile()) continue;
    const bytes = readFileSync(file);
    mkdirSync(dirname(join(dest, path)), { recursive: true });
    writeFileSync(join(dest, path), bytes);
    if (path === 'package.json') entries.push(packageEntry(bytes.toString('utf8')));
    else if (path.startsWith('src/') || FILES.includes(path)) entries.push({ path, bytes });
  }
  if (existsSync(join(root, 'node_modules'))) {
    symlinkSync(join(root, 'node_modules'), join(dest, 'node_modules'), 'dir');
  }
  build(dest);
  return fingerprint(entries);
}
