// Removing what an integration test made (docs/plans/phase-5-windows.md step 7, second triage).
// On Windows, Node 24, which runs VS Code 1.146's extension host and so the integration tests,
// fails `rmSync` with EPERM on a read-only file (git writes its object files read-only); Node 22
// removed them. So every file below the path is made writable first. A link is never followed: a
// file outside the tree keeps its mode. Any other error still throws, so a folder that a process
// holds still fails the test that left it.
import { chmodSync, lstatSync, readdirSync, rmdirSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

/** The retries of T10: a folder that a process still holds cannot be removed at once on Windows. */
const RETRY = { maxRetries: 5, retryDelay: 200 };

/**
 * Makes every read-only file at or below `path` writable; links are not followed. A missing path
 * does nothing.
 * @param {string} path
 */
export function makeWritable(path) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return;
    throw err;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) makeWritable(join(path, name));
    return;
  }
  if ((stat.mode & 0o200) === 0) chmodSync(path, 0o666);
}

/**
 * Removes a file or folder made by a test, read-only files included, with the retries of T10. A
 * link (a junction on Windows too) is removed itself, and what it points to stays.
 * @param {string} path
 */
export function removeTree(path) {
  let link;
  try {
    link = lstatSync(path).isSymbolicLink();
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return;
    throw err;
  }
  if (link) {
    try {
      unlinkSync(path);
    } catch (err) {
      // A directory link or junction on Windows is removed as a folder.
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      if (code !== 'EPERM' && code !== 'EISDIR') throw err;
      rmdirSync(path);
    }
    return;
  }
  makeWritable(path);
  rmSync(path, { recursive: true, force: true, ...RETRY });
}
