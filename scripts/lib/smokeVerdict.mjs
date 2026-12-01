// The pass/fail rules of `smoke-processes.mjs --lm` (docs/plans/phase-5-linux.md D3), apart from
// the process checks, so they can be unit tested (inspection LINUX-I003); and those of `--no-cli`
// (docs/plans/phase-5-windows.md T14), for the same reason (verifier findings at d3f460f); and the
// tree-kill path by gate of the win32 runs (D4a, step 7b), which the Mac never reaches.
import { basename, dirname, join } from 'node:path';
import { existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { isClean } from './leftovers.mjs';
import { STUB_COMPLETION, stubSummary } from './noCli.mjs';

/**
 * Failures of the in-VS Code `--lm` results: each answer must carry the token and finish without
 * an error; Claude must list at least 3 models and Codex at least 1; and more groups than the 2
 * requests must be recorded, since discovery and probes run too.
 * @param {Record<string, any> | undefined} inside the results file of test/smoke/index.ts
 * @param {number} recordedGroups
 * @returns {string[]}
 */
export function lmFailures(inside, recordedGroups) {
  if (!inside) return ['the in-VS Code smoke step produced no results'];
  const failures = [];
  for (const name of ['claude', 'codex']) {
    const answer = inside[name];
    if (!answer) {
      failures.push(`no ${name} model was asked`);
      continue;
    }
    if (!answer.tokenFound) failures.push(`the ${name} answer (${answer.id}) lacks the token`);
    // A stream can deliver the token and still fail afterwards (exit status, timeout).
    if (answer.error) failures.push(`the ${name} request (${answer.id}) failed: ${answer.error}`);
  }
  if (!(inside.claudeModels >= 3))
    failures.push(`only ${inside.claudeModels} Claude models listed`);
  if (!(inside.codexModels >= 1)) failures.push('no Codex model listed');
  if (recordedGroups <= 2) {
    failures.push(`only ${recordedGroups} process groups recorded (discovery missing?)`);
  }
  return failures;
}

/**
 * --no-cli's own verdict (T14): no CLI started (no leader, no group), at most 2 warnings, the
 * completion is the stub's, the stub saw exactly one generate call and no .env text, nothing left.
 * @param {Record<string, any> | undefined} inside the results file of test/smoke/index.ts
 * @param {{ log: import('./noCli.mjs').StubEntry[] } | undefined} stub
 * @param {{ pids: number[]; groups: number[]; unbounded?: number[] }} leftovers
 * @returns {string[]}
 */
export function noCliFailures(inside, stub, leftovers) {
  if (!inside) return ['the in-VS Code smoke step produced no results'];
  const failures = [];
  const leaders = inside.startedLeaders ?? [];
  const groups = inside.startedGroups ?? [];
  if (!Array.isArray(inside.startedLeaders) || leaders.length !== 0) {
    failures.push(`startedLeaders() is not empty (${JSON.stringify(inside.startedLeaders)})`);
  }
  if (!Array.isArray(inside.startedGroups) || groups.length !== 0) {
    failures.push(`startedGroups() is not empty (${JSON.stringify(inside.startedGroups)})`);
  }
  const warnings = inside.warningCount;
  if (typeof warnings !== 'number' || warnings < 0 || warnings > 2) {
    failures.push(`warningCount() is ${warnings}, expected 0 to 2`);
  }
  if (inside.noCliPath !== true) {
    failures.push(
      "the extension host's PATH is not the no-CLI PATH; the chat models were not asked",
    );
  }
  // The step asked for the chat models (the probes of the default settings ran); none is offered.
  if (inside.chatModels !== 0)
    failures.push(`chat models offered: ${inside.chatModels}, expected 0`);
  if (inside.completion !== STUB_COMPLETION) failures.push("the completion is not the stub's");
  const seen = stubSummary(stub?.log ?? []);
  if (seen.generate !== 1)
    failures.push(`the stub saw ${seen.generate} generate calls, expected 1`);
  if (seen.markerSeen) failures.push("a request to the stub held the .env file's text");
  if (!isClean(leftovers))
    failures.push(`owned processes survived VS Code: ${leftovers.pids.join(' ')}`);
  return failures;
}

/**
 * The inline flow's failures (P10, phase-5-linux D8; step 8, the A23 harness fix): a completion
 * came back; while VS Code ran, at least the warm spares were alive (one for --real, two for the
 * fake's pool), except for Codex, which has none (a cold process per request); the fake had a
 * request in flight at shutdown; Codex's request left for shutdown was seen running and still ran
 * at the end. `inside.aliveAfterCompletions` holds what the step counted: the marked processes, or
 * on win32 in the --real modes and --unmarked the live recorded leaders (ownership `leader`), which
 * the step must then report it used. `selfExited` (the fake runs; step 8, A23-SHUTDOWN-OBSERVATION-1):
 * the pids the fake logged as ending by themselves; a shutdown request the step reported alive at
 * the end must not be one of them, or the run passed without VS Code's shutdown meeting it.
 * @param {Record<string, any>} inside the results file of test/smoke/index.ts
 * @param {{ realCli: boolean, real: boolean, codex: boolean, ownership: 'leader' | 'marker' }} mode
 * @param {readonly number[]} [selfExited]
 * @returns {string[]}
 */
export function inlineFailures(inside, { realCli, real, codex, ownership }, selfExited = []) {
  const failures = [];
  const expected = realCli ? (c) => c.trim() !== '' : (c) => c === 'a + b;';
  if ((inside.completions ?? []).filter(expected).length < 1) {
    failures.push(`no completion came back from the ${realCli ? 'real' : 'fake'} CLI`);
  }
  // Codex has no warm pool: a cold process per request (D8).
  if (!codex && (inside.aliveAfterCompletions ?? []).length < (real ? 1 : 2)) {
    failures.push('expected warm spare processes while VS Code was running');
  }
  if (!realCli && !inside.hungRequest) failures.push('no request was in flight at shutdown');
  if (codex && !inside.shutdownRequestSeen) {
    failures.push('the Codex request left for shutdown was never seen running');
  }
  if (codex && inside.shutdownRequestSeen && !inside.shutdownRequestAliveAtEnd) {
    failures.push('the Codex request left for shutdown ended before VS Code closed');
  }
  if (codex && inside.shutdownRequestAliveAtEnd && selfExited.includes(inside.shutdownRequestPid)) {
    failures.push(
      'the Codex request left for shutdown was reported alive at the end but ended by itself',
    );
  }
  if (ownership === 'leader' && inside.ownership !== 'leader') {
    failures.push('the in-VS Code step did not count by recorded leader');
  }
  return failures;
}

/**
 * D4a (win32): what the run's tree kills must show. With --d4a the synchronous path, at least one
 * flush call (the cancelled request) and no async `/T`; without it the async path and no flush call.
 * @param {{ mode: string, sync: number, async: number }} counts
 * @param {boolean} forced
 * @returns {string[]}
 */
export function treeKillFailures(counts, forced) {
  const failures = [];
  if (forced) {
    if (counts.mode !== 'sync') failures.push(`--d4a: tree kill mode ${counts.mode}, not sync`);
    if (counts.sync < 1) failures.push('--d4a: no synchronous tree kill ran');
    if (counts.async !== 0) failures.push(`--d4a: ${counts.async} async tree kill(s) ran`);
  } else {
    if (counts.mode !== 'async') failures.push(`tree kill mode ${counts.mode}, not async`);
    if (counts.sync !== 0) failures.push(`${counts.sync} synchronous tree kill(s) ran`);
  }
  return failures;
}

/**
 * The folders a CLI call makes in the temp folder (`makeEmptyDir` in runner.ts; §9, round 14): one
 * prefix for each kind src passes to it (`magipilot-claude-` also covers `magipilot-claude-system-`,
 * `magipilot-codex-` the codex `-out-`, `-check-` and `-home-` folders). Not a bare `magipilot-`,
 * which would also match the smoke's own `magipilot-smoke-` root.
 */
export const RUN_FOLDER_PREFIXES = [
  'magipilot-claude-',
  'magipilot-codex-',
  'magipilot-models-',
  'magipilot-probe-',
  'magipilot-window-',
];

/**
 * The run-owned temp folders left after a run (round 14, D9; row A22, §9 "Crash residue in TEMP"):
 * each name with a run prefix that the temp listing after the run holds and the listing before it
 * did not. After a normal close each is a failure; after a host the smoke killed (`crashed`) they
 * are accepted crash residue, listed, not failures. Nothing is removed by prefix: there is no
 * start-up sweep.
 * @param {readonly string[]} before the temp folder's names before VS Code started
 * @param {readonly string[]} after its names after VS Code exited
 * @param {boolean} crashed whether the smoke killed the extension host (--crash)
 * @returns {{ left: string[]; accepted: string[]; failures: string[] }}
 */
export function tempResidue(before, after, crashed) {
  const known = new Set(before);
  const left = after
    .filter((name) => RUN_FOLDER_PREFIXES.some((prefix) => name.startsWith(prefix)))
    .filter((name) => !known.has(name))
    .sort();
  if (crashed) return { left, accepted: left, failures: [] };
  return {
    left,
    accepted: [],
    failures:
      left.length === 0
        ? []
        : [`run-owned temp folders left after a normal close: ${left.length} (${left.join(' ')})`],
  };
}

/**
 * A21's negative-control residue (round 19, Codex Q9c-d; docs/plans/phase-5-windows.md A21): in
 * `--leak-control --by-leader` and `--crash-no-watchdog`, at the default gate and with `--d4a`, the
 * one `smoke temp residue:` line has fixed counts. These runs are never clean normal-close evidence;
 * A22's zero residue for its normal PASS runs is unchanged (`tempResidue`).
 */
const NEGATIVE_CONTROL_RESIDUE = {
  // Amended from 7 (6 claude, 1 probe) in round 22 (EFF-3), from the attribution of four VM runs at
  // d2e0dc4: each left folder is the cwd of an exited leader (4 answered requests, the probe) whose
  // planted grandchild still runs; the hung request's and the spares' folders go after D6's kill.
  'by-leader': { left: 5, accepted: 0, kinds: { 'magipilot-claude-': 4, 'magipilot-probe-': 1 } },
  'crash-no-watchdog': { left: 3, accepted: 3, kinds: { 'magipilot-claude-': 3 } },
};

/** The run prefix of a folder name (`RUN_FOLDER_PREFIXES`), or undefined. */
function runPrefixOf(name) {
  return RUN_FOLDER_PREFIXES.find((prefix) => name.startsWith(prefix));
}

/**
 * Failures of a negative-control run's residue (A21): exactly the mode's counts of left and
 * accepted folders and of each kind; otherwise one fixed line with the counts and the folder names
 * (never a path).
 * @param {'by-leader' | 'crash-no-watchdog'} mode
 * @param {{ left: readonly string[]; accepted: readonly string[] }} residue from `tempResidue`
 * @returns {string[]}
 */
export function negativeControlResidue(mode, residue) {
  const want = NEGATIVE_CONTROL_RESIDUE[mode];
  const kinds = {};
  for (const name of residue.left) {
    const prefix = runPrefixOf(name) ?? '(other)';
    kinds[prefix] = (kinds[prefix] ?? 0) + 1;
  }
  const sameKinds =
    Object.keys(kinds).length === Object.keys(want.kinds).length &&
    Object.entries(want.kinds).every(([prefix, count]) => kinds[prefix] === count);
  if (residue.left.length === want.left && residue.accepted.length === want.accepted && sameKinds) {
    return [];
  }
  const wanted = Object.entries(want.kinds)
    .map(([prefix, count]) => `${count} ${prefix}*`)
    .join(', ');
  return [
    `negative-control residue (${mode}): expected left=${want.left} accepted=${want.accepted} (${wanted}), ` +
      `got left=${residue.left.length} accepted=${residue.accepted.length} (${residue.left.join(' ')})`,
  ];
}

/**
 * A21: the temp folder the extension host of a negative-control run makes its CLI folders in
 * (`makeEmptyDir` is `mkdtempSync(join(tmpdir(), prefix))`, `runner.ts`), and the environment
 * overrides that name it (WIN-RESIDUE-1, Codex round 20). A new folder of the run's own in TEMP,
 * not a run folder (`RUN_FOLDER_PREFIXES`), passed as `TEMP` and `TMP` on win32 (each spelling the
 * environment has, else the upper-case one: test-electron copies `process.env` into a plain
 * object) and as `TMPDIR` elsewhere. Every folder the host makes is then the run's by where it is.
 * Plan (f) (round 21): the result is also the folder's identity, taken right after it is made
 * (`folderIdentity`); its removal compares canonical paths against it.
 * @param {{ platform: string; env: NodeJS.ProcessEnv; temp: string }} options `temp` is TEMP
 * @returns {FolderIdentity & { env: Record<string, string>; own: boolean }}
 */
export function negativeControlTemp({ platform, env, temp }) {
  const dir = mkdtempSync(join(temp, 'magipilot-smoke-temp-'));
  const identity = folderIdentity(dir, temp);
  if (platform !== 'win32') return { ...identity, env: { TMPDIR: dir }, own: true };
  const overrides = {};
  for (const name of ['TEMP', 'TMP']) {
    const spellings = Object.keys(env).filter((key) => key.toUpperCase() === name);
    for (const key of spellings.length > 0 ? spellings : [name]) overrides[key] = dir;
  }
  return { ...identity, env: overrides, own: true };
}

/**
 * A21: a negative-control run's residue, its verdict (`negativeControlResidue`) and the folders
 * that may be removed after the planted processes stop (`removeResidue`). WIN-RESIDUE-1 (Codex
 * round 20): the residue is every run-prefixed folder in the host's own temp folder, which the run
 * made empty; the counts are the verdict only, and those folders are handed to the removal
 * whatever the counts. A run-prefixed folder new in the shared TEMP cannot be told apart from one
 * another Magipilot window made: it is never removed and is named in a failure, even when the
 * counts match (and it is the sign of an override that did not reach the host). A host temp
 * folder that is TEMP itself attributes nothing: nothing is removed then. Plan (f) (round 21):
 * "TEMP itself" compares canonical paths (realpath), not strings, and a path that cannot be
 * resolved attributes nothing either.
 * @param {{ mode: 'by-leader' | 'crash-no-watchdog'; crashed: boolean; temp: string;
 *   tempBefore: readonly string[]; hostTemp: string }} run `temp` is TEMP, `tempBefore` its
 *   names before VS Code started, `hostTemp` the folder of `negativeControlTemp`
 * @param {{ readdirSync?(path: string): string[]; realpathSync?(path: string): string }} [fs]
 * @returns {{ residue: { left: string[]; accepted: string[]; failures: string[] };
 *   failures: string[]; removal: { dir: string; names: string[] } }}
 */
export function negativeControlFolders(run, fs = {}) {
  const disk = { readdirSync, realpathSync, ...fs };
  const shared = tempResidue(run.tempBefore, disk.readdirSync(run.temp), true).left;
  let ownFolder;
  let unresolved;
  try {
    ownFolder = !samePath(canonicalPath(run.hostTemp, disk), canonicalPath(run.temp, disk));
  } catch (err) {
    unresolved = errorCode(err);
  }
  if (!ownFolder) {
    const residue = tempResidue(run.tempBefore, shared, run.crashed);
    return {
      residue,
      failures: [
        ...negativeControlResidue(run.mode, residue),
        unresolved === undefined
          ? 'negative-control residue: the host had no temp folder of its own; nothing removed'
          : `negative-control residue: the host's temp folder or TEMP could not be resolved (${unresolved}); nothing removed`,
      ],
      removal: { dir: run.hostTemp, names: [] },
    };
  }
  const residue = tempResidue([], disk.readdirSync(run.hostTemp), run.crashed);
  const failures = negativeControlResidue(run.mode, residue);
  if (shared.length > 0) {
    failures.push(
      `negative-control residue outside the run's temp folder, kept: ${shared.length} (${shared.join(' ')})`,
    );
  }
  return { residue, failures, removal: { dir: run.hostTemp, names: residue.left } };
}

/**
 * Plan (f) (Codex round 21, D46): the identity of a folder the run made, taken right after it was
 * made: its path, the folder it was made in, and the canonical path (realpath) of each. A path
 * that cannot be resolved leaves its canonical path undefined, and such a folder is never removed
 * (`folderGuard`).
 * @typedef {{ dir: string; parent: string; real?: string; parentReal?: string }} FolderIdentity
 * @param {string} dir
 * @param {string} parent
 * @param {{ realpathSync?(path: string): string }} [fs]
 * @returns {FolderIdentity}
 */
export function folderIdentity(dir, parent, fs = {}) {
  const disk = { realpathSync, ...fs };
  const resolve = (path) => {
    try {
      return canonicalPath(path, disk);
    } catch {
      return undefined;
    }
  };
  return { dir, parent, real: resolve(dir), parentReal: resolve(parent) };
}

/** The canonical path of `path` (the native realpath where the disk has one). */
function canonicalPath(path, fs) {
  return (fs.realpathSync.native ?? fs.realpathSync)(path);
}

/** Whether two canonical paths name the same folder (letter case aside on win32). */
function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** An error's code, for the fixed lines. */
function errorCode(err) {
  return /** @type {{ code?: string }} */ (err)?.code ?? 'error';
}

/**
 * Plan (f): whether `folder` may be removed now. It may only while it is still the folder that was
 * recorded: a real folder (not a link or a junction), whose canonical path is the recorded one,
 * directly in its parent (whose canonical path is also the recorded one), not that parent itself,
 * with `prefix`. `{ gone: true }` when there is nothing at its path; `{ keep: reason }` otherwise;
 * a bare path (no recorded identity) and any path that cannot be resolved are kept.
 * @param {unknown} folder a `FolderIdentity`
 * @param {string} prefix
 * @param {{ realpathSync(path: string): string; lstatSync(path: string): { isSymbolicLink(): boolean; isDirectory(): boolean } }} fs
 * @returns {{ keep?: string; gone?: boolean }}
 */
function folderGuard(folder, prefix, fs) {
  if (
    typeof folder !== 'object' ||
    folder === null ||
    typeof (/** @type {any} */ (folder).dir) !== 'string' ||
    typeof (/** @type {any} */ (folder).parent) !== 'string'
  ) {
    return { keep: 'no recorded identity' };
  }
  const { dir, parent, real, parentReal } = /** @type {FolderIdentity} */ (folder);
  if (real === undefined || parentReal === undefined) {
    return { keep: 'identity not resolved when it was made' };
  }
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { gone: true };
    return { keep: `not resolved: ${errorCode(err)}` };
  }
  if (stat.isSymbolicLink()) return { keep: 'a link' };
  if (!stat.isDirectory()) return { keep: 'not a folder' };
  let now;
  let parentNow;
  try {
    now = canonicalPath(dir, fs);
  } catch (err) {
    return { keep: `not resolved: ${errorCode(err)}` };
  }
  try {
    parentNow = canonicalPath(parent, fs);
  } catch (err) {
    return { keep: `TEMP not resolved: ${errorCode(err)}` };
  }
  if (!samePath(now, real)) return { keep: 'canonical path changed since it was made' };
  if (!samePath(parentNow, parentReal)) return { keep: 'canonical path of TEMP changed' };
  if (samePath(now, parentNow)) return { keep: 'TEMP itself' };
  if (!samePath(dirname(now), parentNow)) return { keep: 'not directly in TEMP' };
  const name = basename(now);
  const own = process.platform === 'win32' ? name.toLowerCase() : name;
  if (!own.startsWith(process.platform === 'win32' ? prefix.toLowerCase() : prefix)) {
    return { keep: `not a ${prefix}* folder` };
  }
  return {};
}

/**
 * Plan (f): removes a folder the run made (its `FolderIdentity`) recursively, only after
 * `folderGuard` allows it; nothing at its path counts as removed. Nothing throws. `kept` gives the
 * guard's reason; `removed: false` with no reason means the folder was still there afterwards.
 * Between the guard and the removal another process of the same user could still swap the folder
 * (§9: canonical paths narrow that race, they do not close it).
 * @param {unknown} folder
 * @param {string} prefix
 * @param {object} [fs] rmSync, existsSync, realpathSync, lstatSync
 * @returns {{ removed: boolean; kept?: string }}
 */
export function removeOwnFolder(folder, prefix, fs = {}) {
  const disk = { rmSync, existsSync, realpathSync, lstatSync, ...fs };
  const guard = folderGuard(folder, prefix, disk);
  if (guard.gone) return { removed: true };
  if (guard.keep !== undefined) return { removed: false, kept: guard.keep };
  const { dir } = /** @type {FolderIdentity} */ (folder);
  try {
    disk.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Reported below, if still there.
  }
  let still = true;
  try {
    still = disk.existsSync(dir);
  } catch {
    // Unknown: reported as still there.
  }
  return { removed: !still };
}

/** A folder's name for the fixed lines (never its path). */
function folderName(folder) {
  if (typeof folder === 'string') return basename(folder);
  const dir = /** @type {{ dir?: unknown } | null} */ (folder)?.dir;
  return typeof dir === 'string' ? basename(dir) : '(unknown)';
}

/**
 * A21: removes the host's own temp folder (`negativeControlTemp`) after its residue, recursively:
 * everything in it is the run's. Nothing throws (it runs in a finally, and a busy folder must not
 * turn the verdict into "the check did not run"); a folder still there gives a fixed line with its
 * name, never a path. Plan (f) (round 21): it takes the folder's identity, not a path, and removes
 * nothing unless `folderGuard` allows it (`magipilot-smoke-temp-*`, directly in TEMP, not TEMP
 * itself, the recorded canonical path); a folder it keeps gives its own fixed line. An empty
 * removal list from `negativeControlFolders` does not protect TEMP by itself.
 * @param {unknown} hostTemp the result of `negativeControlTemp`
 * @param {object} [fs] rmSync, existsSync, realpathSync, lstatSync
 * @returns {string[]}
 */
export function removeHostTemp(hostTemp, fs = {}) {
  const result = removeOwnFolder(hostTemp, 'magipilot-smoke-temp-', fs);
  if (result.kept !== undefined) {
    return [`negative-control temp folder kept: ${folderName(hostTemp)} (${result.kept})`];
  }
  return result.removed
    ? []
    : [`negative-control temp folder not removed: ${folderName(hostTemp)}`];
}

/**
 * A21: removes a negative-control run's left folders from the host's temp folder by their literal
 * paths, never by a name prefix or a glob, after the planted processes have stopped; then lists the
 * folder and fails for each one still there. A name that is not a literal run folder (a separator,
 * `..`, a glob character, no run prefix) is never removed and fails. Nothing throws: a removal that
 * throws is found by the listing, and a listing that throws gives a fixed line. Plan (f) (round
 * 21): `folder` is the host folder's identity; nothing is removed unless `folderGuard` allows the
 * folder, and an entry is removed only while it is a real folder whose canonical path lies directly
 * in it under its own name (a link, a junction or anything else is kept and named).
 * @param {unknown} folder the result of `negativeControlTemp`
 * @param {readonly string[]} names the residue's `left`
 * @param {object} [fs] rmSync, readdirSync, realpathSync, lstatSync
 * @returns {string[]}
 */
export function removeResidue(folder, names, fs = {}) {
  const disk = { rmSync, readdirSync, realpathSync, lstatSync, existsSync, ...fs };
  const failures = [];
  if (names.length === 0) return failures;
  const guard = folderGuard(folder, 'magipilot-smoke-temp-', disk);
  if (guard.keep !== undefined || guard.gone) {
    return [
      `negative-control residue kept: its folder is not verified (${guard.keep ?? 'not there'})`,
    ];
  }
  const { dir } = /** @type {FolderIdentity} */ (folder);
  let dirNow;
  try {
    dirNow = canonicalPath(dir, disk);
  } catch (err) {
    return [
      `negative-control residue kept: its folder is not verified (not resolved: ${errorCode(err)})`,
    ];
  }
  const removed = [];
  for (const name of names) {
    if (/[\\/*?]/.test(name) || name.includes('..') || runPrefixOf(name) === undefined) {
      failures.push(`negative-control residue: not a literal run folder name: ${name}`);
      continue;
    }
    const path = join(dir, name);
    const kept = entryGuard(path, name, dirNow, disk);
    if (kept !== undefined) {
      failures.push(`negative-control residue kept: ${name} (${kept})`);
      continue;
    }
    // Nothing escapes (it runs in a finally): a folder still busy after the retries (EBUSY, EPERM
    // on Windows) is found by the listing below.
    try {
      disk.rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Reported below, if still listed.
    }
    removed.push(name);
  }
  if (removed.length === 0) return failures;
  let listed;
  try {
    listed = new Set(disk.readdirSync(dir));
  } catch (err) {
    failures.push(
      `negative-control residue not verified: TEMP could not be listed (${errorCode(err)})`,
    );
    return failures;
  }
  const still = removed.filter((name) => listed.has(name));
  if (still.length > 0) failures.push(`negative-control residue not removed: ${still.join(' ')}`);
  return failures;
}

/**
 * Plan (f): why the residue entry at `path` must be kept, or undefined when it may go (also when
 * nothing is there: the listing then shows it gone).
 */
function entryGuard(path, name, dirNow, fs) {
  let stat;
  try {
    stat = fs.lstatSync(path);
  } catch (err) {
    return errorCode(err) === 'ENOENT' ? undefined : `not resolved: ${errorCode(err)}`;
  }
  if (stat.isSymbolicLink()) return 'a link';
  if (!stat.isDirectory()) return 'not a folder';
  let now;
  try {
    now = canonicalPath(path, fs);
  } catch (err) {
    return `not resolved: ${errorCode(err)}`;
  }
  if (!samePath(dirname(now), dirNow) || !samePath(basename(now), name)) {
    return 'resolves outside its folder';
  }
  return undefined;
}
