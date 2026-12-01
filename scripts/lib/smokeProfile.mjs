// The VS Code profile of smoke:agent: the settings it writes at every start, and the rules of
// `--profile-dir` (docs/plans/phase-5c-windows-tools.md O-3, 5c round 6, A18): one VS Code
// user-data folder that the owner signs GitHub in once, for step 0b, Z18 and Z19 on the test VM.
// Pure functions, so that the unit tests pin them on any host.
import path from 'node:path';

/**
 * Cross-session memory and history switched off (A18, Codex round 6: equal tool sets do not show
 * that no memory persists). Only keys the test build registers (VS Code 1.146.0, commit 6904719,
 * on the Mac and the VM). Both have the default false; they are written so that an experiment or a
 * value left in a reused profile cannot turn them on:
 * - `chat.restoreLastPanelSession`: the last chat session comes back in the panel after a restart;
 * - `chat.sessionSync.enabled`: Copilot session data is synced to the GitHub account (an
 *   experiment-controlled setting).
 * Copilot Chat 0.74.0's own `memory` tool (user notes under the profile's globalStorage, shown to
 * every new agent-mode chat that offers the tool) has no setting in that build: see
 * MEMORY_TOOL_IDS for the control that is used instead.
 */
export const MEMORY_SETTINGS = Object.freeze({
  'chat.restoreLastPanelSession': false,
  'chat.sessionSync.enabled': false,
});

/**
 * Copilot Chat 0.74.0's memory tools, by the ids of its package.json `languageModelTools`. Their
 * notes persist in a reused profile (globalStorage `memory-tool/memories`), and Copilot adds the
 * user notes to a new agent-mode chat only when the request offers the `memory` tool. No setting of
 * the test build removes the tool (VS Code 1.146.0, commit 6904719: no `chat.*` key does it, and
 * `chat.extensionTools.enabled` would also remove Copilot's read tool). The narrowest supported
 * control is the `toolsExclude` option of `workbench.action.chat.open`: the workbench turns every
 * tool on but these for that chat, as session state only (the selected-tools model's `set(map,
 * true)`), so nothing is written to the profile. With --profile-dir, test/smoke-agent/index.ts
 * passes it with every request. An unknown id only logs a warning, so the gate checks the names
 * the model was offered (MEMORY_TOOL_NAMES) and fails closed.
 */
export const MEMORY_TOOL_IDS = Object.freeze(['copilot_memory', 'copilot_resolveMemoryFileUri']);

/** The names under which a model is offered, and calls, the memory tools. */
export const MEMORY_TOOL_NAMES = Object.freeze(['memory', 'resolve_memory_file_uri']);

/**
 * Copilot Chat 0.74.0's session store (WIN5C-009): `copilot_sessionStoreSql`, offered as
 * `session_store_sql`, runs SQL over the turns of earlier chats that Copilot keeps in the profile
 * ("chronicle"). Its package.json entry is shown only `when` the context key
 * `github.copilot.sessionSearch.enabled` is set, and Copilot sets that key from
 * `github.copilot.chat.localIndex.enabled` (default true, experiment-controlled); the same setting
 * starts the store's writer. A value in the user's settings wins over an experiment treatment
 * (`getExperimentBasedConfig` reads the configured value first, and the setting has no
 * `valueIgnoredForExternals`). So it is written false at every start, its value in effect is read
 * back in VS Code, and in a --profile-dir run the tool is also excluded and forbidden by name.
 */
export const SESSION_STORE_SETTINGS = Object.freeze({
  'github.copilot.chat.localIndex.enabled': false,
});

/** The session store tool's id and the name under which a model is offered it. */
export const SESSION_STORE_TOOL_IDS = Object.freeze(['copilot_sessionStoreSql']);
export const SESSION_STORE_TOOL_NAMES = Object.freeze(['session_store_sql']);

/**
 * The tool reference names of the same tools (package.json `toolReferenceName`). VS Code 1.147.0
 * with the built-in Copilot Chat 0.75.0 matches `toolsExclude` against these, not the ids: step 0b
 * on the VM (2026-11-23) logged "Unknown identifier 'copilot_sessionStoreSql'" for each id, and
 * the readiness gate then saw session_store_sql offered. Both forms are passed; an unknown one only
 * logs a warning, and the offered-name gate still fails closed.
 */
export const PROFILE_EXCLUDED_TOOL_REFS = Object.freeze([
  'memory',
  'resolveMemoryFileUri',
  'sessionStoreSql',
]);

/** The tool ids and reference names every --profile-dir request leaves out (`toolsExclude`). */
export const PROFILE_EXCLUDED_TOOL_IDS = Object.freeze([
  ...MEMORY_TOOL_IDS,
  ...SESSION_STORE_TOOL_IDS,
  ...PROFILE_EXCLUDED_TOOL_REFS,
]);

/**
 * The tool names that read earlier runs: a --profile-dir run fails closed when one is offered, at
 * the readiness request, on every CLI request (the provider, MAGIPILOT_TEST_FORBID_TOOLS) and after
 * the run.
 */
export const PROFILE_FORBIDDEN_TOOL_NAMES = Object.freeze([
  ...MEMORY_TOOL_NAMES,
  ...SESSION_STORE_TOOL_NAMES,
]);

/**
 * No auto-approval of a tool call (A18 guarantee 7: Z19 must meet Copilot's terminal
 * confirmation; Z19 itself cannot observe it, see test/smoke-agent/index.ts). Only keys the test
 * build registers (VS Code 1.146.0, commit 6904719). The workbench's `shouldAutoConfirm` returns
 * an approval for a session in Bypass Approvals or Autopilot first, then nothing for a tool that
 * `chat.tools.eligibleForAutoApproval` sets false, before any remembered approval (profile,
 * workspace or session) is read; `prepareToolInvocation` then forces a confirmation even for a
 * command that a rule would approve. The terminal tool's key is its reference name.
 * - `chat.tools.global.autoApprove`: no "YOLO mode";
 * - `chat.tools.terminal.enableAutoApprove`: no command-line rule or session approval;
 * - `chat.tools.eligibleForAutoApproval`: `runInTerminal` always asks;
 * - `chat.permissions.default`: new chats start with Default Permissions.
 */
export const APPROVAL_SETTINGS = Object.freeze({
  'chat.tools.global.autoApprove': false,
  'chat.tools.terminal.enableAutoApprove': false,
  'chat.tools.eligibleForAutoApproval': Object.freeze({ runInTerminal: false }),
  'chat.permissions.default': 'default',
});

/**
 * `User/settings.json` of every smoke:agent start, fresh profile or `--profile-dir` alike.
 * @param {{ large: boolean }} options
 */
export function smokeSettings({ large }) {
  return {
    'workbench.startupEditor': 'none',
    'security.workspace.trust.enabled': false,
    'telemetry.telemetryLevel': 'off',
    'update.mode': 'none',
    'extensions.autoUpdate': false,
    // VS Code 1.146 opens new chats in Copilot's own harness by default, and that harness drops
    // the models of other extensions. These runs need the local harness.
    'chat.defaultToCopilotHarness': false,
    'chat.editor.preferCopilotHarness': false,
    'magipilot.chat.claude.models': ['haiku'],
    'magipilot.chat.codex.models': ['gpt-6-luna'],
    'magipilot.chat.toolCalling': true,
    // Copilot Chat 1.144 reads the host user's instruction files even in a fresh profile;
    // they must not reach a CLI from a smoke run.
    'chat.useClaudeMdFile': false,
    // Only the synthetic file of this workspace, with --large-instructions.
    'chat.useAgentsMdFile': large,
    'chat.useAgentSkills': false,
    'chat.useClaudeSkills': false,
    'chat.useHooks': false,
    'chat.useClaudeHooks': false,
    'chat.includeReferencedInstructions': false,
    'chat.includeApplyingInstructions': false,
    ...MEMORY_SETTINGS,
    ...SESSION_STORE_SETTINGS,
    ...APPROVAL_SETTINGS,
  };
}

/**
 * Why the session store setting VS Code reports in the run is not the written one, or undefined.
 * @param {Record<string, unknown> | undefined} effective
 * @returns {string | undefined}
 */
export function sessionStoreSettingProblem(effective) {
  if (!effective || typeof effective !== 'object') {
    return 'the session store setting was not read in VS Code';
  }
  const wrong = Object.entries(SESSION_STORE_SETTINGS)
    .filter(([key, want]) => effective[key] !== want)
    .map(([key]) => key);
  if (wrong.length === 0) return undefined;
  return `the session store setting is not in effect (${wrong.join(', ')}), so earlier runs' turns could reach this one`;
}

/**
 * Why the auto-approval settings VS Code reports in the run (test/smoke-agent/index.ts) are not
 * the written ones, or undefined. An object setting is merged with its default, so only its
 * written properties are compared.
 * @param {Record<string, unknown> | undefined} effective
 * @returns {string | undefined}
 */
export function approvalSettingsProblem(effective) {
  if (!effective || typeof effective !== 'object') {
    return 'the auto-approval settings were not read in VS Code';
  }
  const wrong = Object.entries(APPROVAL_SETTINGS)
    .filter(([key, want]) => {
      const got = effective[key];
      if (want && typeof want === 'object') {
        return (
          !got ||
          typeof got !== 'object' ||
          Object.entries(want).some(([name, value]) => got[name] !== value)
        );
      }
      return got !== want;
    })
    .map(([key]) => key);
  if (wrong.length === 0) return undefined;
  return `the auto-approval settings are not in effect (${wrong.join(', ')}), so a remembered approval could skip a confirmation`;
}

/** True when `child` is `parent` or lies inside it (win32 rules: any letter case). */
function inside(parent, child) {
  const rel = path.win32.relative(parent, child);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith('..\\') || path.win32.isAbsolute(rel)) return false;
  return true;
}

/** Win32 device names: a name is one when its part before the first dot, trailing spaces cut, is. */
const DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])$/i;

/**
 * Why a name on the resolved `dir` would be read differently by Win32 than by Node, or undefined
 * (WIN5C-010, the smoke track's VM probe of 2026-11-18). Node's fs calls on Windows use `\\?\`
 * paths, which keep every name as written, while Win32 (VS Code's Chromium side, `cmd`'s `rd`)
 * strips a trailing dot or space from each name and opens a device for a device name. So
 * `...\AppData\Roaming.\Code` passed the location and ownership checks as a new literal folder
 * while VS Code wrote into `%APPDATA%\Code`, and `rd /s /q <existing>.` removed `<existing>`.
 * Refused: a name that ends in `.` or a space, a `:` after the root (a stream), a character Win32
 * never allows in a name, and a device name with or without an extension. Applied with either
 * path API (fail closed: the script passes path.win32), so the checked path and the removed one
 * are the same folder for both.
 * @param {string} dir
 * @param {typeof path.win32 | typeof path.posix} p
 * @returns {string | undefined}
 */
export function win32NameProblem(dir, p) {
  const resolved = p.resolve(dir);
  const names = resolved.slice(p.parse(resolved).root.length).split(p.sep);
  for (const name of names) {
    if (name === '') continue;
    if (/[. ]$/.test(name)) {
      return 'a name on the path ends in a dot or a space, which Windows strips, so another folder would be used';
    }
    if (name.includes(':')) return 'a name on the path holds a colon (a stream or another drive)';
    // eslint-disable-next-line no-control-regex
    if (/[<>"|?*\u0000-\u001f]/.test(name)) {
      return 'a name on the path holds a character Windows does not allow in a name';
    }
    if (DEVICE_NAME.test(name.split('.')[0].replace(/ +$/, ''))) {
      return 'a name on the path is a Windows device name (CON, PRN, AUX, NUL, COM0-9, LPT0-9)';
    }
  }
  return undefined;
}

/**
 * Why `--profile-dir <dir>` is refused, or undefined. Lexical only: the folder is never read. It
 * must be an absolute drive path (so a POSIX host refuses every value), not a network or device
 * path, not a drive root, with no name that Win32 reads differently (win32NameProblem), and
 * outside the repository (as given and as its real path, the clone on the VM) and the run's
 * temporary root.
 * @param {string | undefined} dir
 * @param {{ repo: string[], tempRoot: string }} places
 * @returns {string | undefined}
 */
export function profileDirProblem(dir, places) {
  if (typeof dir !== 'string' || dir === '') return 'no folder given';
  if (/^[\\/]{2}/.test(dir)) return 'a network or device path';
  if (!/^[A-Za-z]:[\\/]/.test(dir)) return 'not an absolute drive path';
  const resolved = path.win32.resolve(dir);
  if (/^[A-Za-z]:\\$/.test(resolved)) return 'a drive root';
  const name = win32NameProblem(resolved, path.win32);
  if (name) return name;
  for (const repo of places.repo) {
    if (repo && (inside(repo, resolved) || inside(resolved, repo))) {
      return 'inside the repository or the clone';
    }
  }
  if (inside(places.tempRoot, resolved) || inside(resolved, places.tempRoot)) {
    return "inside the run's temporary root";
  }
  return undefined;
}

/**
 * Guarantee 8 of A18: the `--echo-only` run in the reused folder must offer the same tool names
 * (as a set) as the first, fresh launch. Undefined when they are the same.
 * @param {string[] | undefined} first the tool names of the first, fresh launch
 * @param {string[]} now
 * @returns {string | undefined}
 */
export function toolNamesProblem(first, now) {
  if (!Array.isArray(first) || first.length === 0) {
    return 'no tool names of a first, fresh --profile-dir launch to compare with';
  }
  const before = new Set(first);
  const after = new Set(now);
  const missing = [...before].filter((name) => !after.has(name)).sort();
  const added = [...after].filter((name) => !before.has(name)).sort();
  if (missing.length === 0 && added.length === 0) return undefined;
  return `the tool names differ from the first, fresh launch (missing: ${missing.join(', ') || 'none'}; added: ${added.join(', ') || 'none'}), so --profile-dir is void`;
}

/**
 * The record of the first, fresh --echo-only launch (guarantee 8, WIN5C-010), tied to its folder:
 * the resolved path, the marker that this launch created the folder, the owner nonce it wrote
 * into the folder's marker (prepareProfileFolder), and the tool names it was offered.
 * @param {string} profileDir
 * @param {string} owner
 * @param {string[]} toolNames
 */
export function profileBaseline(profileDir, owner, toolNames) {
  return { profileDir, createdByFirstLaunch: true, owner, toolNames: [...toolNames] };
}

/**
 * Guarantee 8 for a launch in a reused folder: the recorded first launch must be of this folder
 * (any letter case) and must have created it, and the tool names must be the same set.
 * Without `now`, only whether such a record exists (before a full run is launched).
 * @param {any} baseline the parsed record, or undefined
 * @param {string} profileDir
 * @param {string[]} [now]
 * @returns {string | undefined}
 */
export function profileBaselineProblem(baseline, profileDir, now) {
  if (!baseline || typeof baseline !== 'object') {
    return 'no first, fresh --profile-dir launch is recorded';
  }
  if (
    typeof baseline.profileDir !== 'string' ||
    baseline.createdByFirstLaunch !== true ||
    typeof baseline.owner !== 'string' ||
    baseline.owner === ''
  ) {
    return 'the recorded first launch names no folder that it created and owns, so there is no first launch of this one to compare with';
  }
  if (path.win32.relative(baseline.profileDir, profileDir) !== '') {
    return 'the recorded first launch was for another --profile-dir folder, so there is no first launch of this one to compare with';
  }
  return toolNamesProblem(baseline.toolNames, now ?? baseline.toolNames ?? []);
}

/**
 * The tool names of the echo model's agent-mode requests in the probe log (metadata-only JSON
 * lines), in the order first offered.
 * @param {string} text
 * @returns {{ requests: number, toolNames: string[] }}
 */
export function probeToolNames(text) {
  const names = new Set();
  let requests = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const record = JSON.parse(line);
    if (record.phase !== 'start' || !(record.toolNames?.length > 0)) continue;
    requests++;
    for (const name of record.toolNames) names.add(name);
  }
  return { requests, toolNames: [...names] };
}

/**
 * A tool that reads earlier runs (PROFILE_FORBIDDEN_TOOL_NAMES: the memory tools and the session
 * store) offered to, or called by, a model, or undefined.
 * @param {{ offered: string[], called: string[] }} tools
 * @returns {string | undefined}
 */
export function priorRunToolProblem({ offered, called }) {
  const forbidden = (names) => names.filter((name) => PROFILE_FORBIDDEN_TOOL_NAMES.includes(name));
  const parts = [];
  if (forbidden(offered).length > 0) {
    parts.push(`Copilot offered a tool that reads earlier runs (${forbidden(offered).join(', ')})`);
  }
  if (forbidden(called).length > 0) {
    parts.push(`a request called one (${forbidden(called).join(', ')})`);
  }
  if (parts.length === 0) return undefined;
  return `${parts.join('; ')}, so notes or turns of an earlier run could reach this one`;
}

/**
 * The gate of a --profile-dir run inside VS Code, after the readiness request and before any CLI
 * call: no tool that reads earlier runs, and, for a full run, the set of the first, fresh launch.
 * @param {{ expect?: string[], forbid: readonly string[] }} gate
 * @param {string[]} offered the readiness request's tool names
 * @returns {string | undefined}
 */
export function toolGateProblem(gate, offered) {
  if (offered.length === 0) return 'the readiness request offered no tools';
  const forbidden = offered.filter((name) => gate.forbid.includes(name));
  if (forbidden.length > 0) {
    return `the readiness request offered a tool that reads earlier runs (${forbidden.join(', ')})`;
  }
  if (gate.expect !== undefined) return toolNamesProblem(gate.expect, offered);
  return undefined;
}

/**
 * The smoke's own subfolder in a --profile-dir folder and the ownership marker in it (WIN5C-010).
 * VS Code never writes there; the smoke writes it once, when its first launch creates the folder.
 */
export const OWNER_FOLDER = 'magipilot-smoke-owner';
export const OWNER_FILE = 'owner.json';

/**
 * The normal VS Code data locations a --profile-dir folder must neither lie in nor hold
 * (WIN5C-010): a folder whose name starts with `prefix` directly under `base` (`prefix` '' is
 * `base` itself). `%APPDATA%\Code*`, `%USERPROFILE%\.vscode*`, `~/Library/Application Support/Code*`,
 * `~/.config/Code*`, `~/.vscode*`, the test build's own folder (`.vscode-test`, its user-data and
 * extensions) and the smokes' temporary roots (`<tmp>/magipilot-*`, a fresh profile's user-data).
 * @param {{ appData?: string, userProfile?: string, home?: string, tmp?: string, testBuild?: string[] }} homes
 * @param {typeof path.win32 | typeof path.posix} p
 * @returns {{ base: string, prefix: string, label: string }[]}
 */
export function vscodeDataLocations(homes, p) {
  /** @type {{ base: string, prefix: string, label: string }[]} */
  const list = [];
  const add = (base, prefix, label) => {
    if (typeof base === 'string' && base !== '' && p.isAbsolute(base)) {
      list.push({ base: p.resolve(base), prefix, label });
    }
  };
  add(homes.appData, 'Code', '%APPDATA%\\Code*');
  add(homes.userProfile, '.vscode', '%USERPROFILE%\\.vscode*');
  if (typeof homes.home === 'string' && homes.home !== '') {
    add(
      p.join(homes.home, 'Library', 'Application Support'),
      'Code',
      '~/Library/Application Support/Code*',
    );
    add(p.join(homes.home, '.config'), 'Code', '~/.config/Code*');
    add(homes.home, '.vscode', '~/.vscode*');
  }
  for (const dir of homes.testBuild ?? []) add(dir, '', "the VS Code test build's folder");
  add(homes.tmp, 'magipilot-', "a smoke run's temporary root");
  return list;
}

/** True when `rel` (from path.relative) leaves its start. */
function leaves(p, rel) {
  return rel === '..' || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel);
}

/**
 * Why `dir` is in, or holds, a normal VS Code data location, or undefined. Lexical, in any letter
 * case on every host (the Mac's and Windows' file systems ignore it).
 * @param {string} dir resolved
 * @param {Parameters<typeof vscodeDataLocations>[0]} homes
 * @param {typeof path.win32 | typeof path.posix} p
 * @returns {string | undefined}
 */
export function vscodeDataProblem(dir, homes, p) {
  const folded = p.resolve(dir).toLowerCase();
  for (const { base, prefix, label } of vscodeDataLocations(homes, p)) {
    const rel = p.relative(base.toLowerCase(), folded);
    // `dir` is the location's base, or a folder above it.
    const holds = !leaves(p, p.relative(folded, base.toLowerCase()));
    const within =
      !leaves(p, rel) && rel !== '' && rel.split(p.sep)[0].startsWith(prefix.toLowerCase());
    if (holds || within)
      return `a normal VS Code data location or a folder that holds one (${label})`;
  }
  return undefined;
}

/**
 * The fs calls prepareProfileFolder makes (node:fs, or a test's recorder around it).
 * @typedef {{
 *   lstatSync: (file: string) => import('node:fs').Stats,
 *   realpathSync: (file: string) => string,
 *   mkdirSync: (file: string, options?: { recursive?: boolean }) => unknown,
 *   writeFileSync: (file: string, text: string, options?: { flag?: string }) => void,
 *   readFileSync: (file: string, encoding: 'utf8') => string,
 * }} ProfileFs
 */

function codeOf(err) {
  return err && typeof err === 'object' && 'code' in err ? String(err.code) : 'error';
}

/** lstat, or undefined when nothing is there. */
function lstatOrNone(fs, file) {
  try {
    return fs.lstatSync(file);
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * Whether `dir` exists, after a check that no folder from the root down to it, nor `dir` itself,
 * is a link (a symbolic link or a junction: Node's lstat reports both as one) and that the deepest
 * existing one is its own real path, so nothing the smoke writes escapes the named location.
 * @param {ProfileFs} fs
 * @param {typeof path.win32 | typeof path.posix} p
 * @param {string} dir
 * @returns {{ problem: string } | { exists: boolean }}
 */
function linkState(fs, p, dir) {
  const chain = [];
  for (let at = dir; ; at = p.dirname(at)) {
    chain.unshift(at);
    if (p.dirname(at) === at) break;
  }
  let deepest;
  for (const at of chain) {
    const st = lstatOrNone(fs, at);
    if (!st) break;
    if (st.isSymbolicLink())
      return { problem: 'a linked path (a symbolic link or junction on the way)' };
    if (!st.isDirectory()) return { problem: 'not a folder (a file on the way)' };
    deepest = at;
  }
  if (deepest === undefined) return { problem: 'no part of the path exists' };
  if (fs.realpathSync(deepest).toLowerCase() !== p.resolve(deepest).toLowerCase()) {
    return { problem: 'a linked path (its real path is elsewhere)' };
  }
  return { exists: deepest === dir };
}

/** Why an existing `file` of the smoke cannot be used: a link, a hard link, or the wrong kind. */
function ownEntryProblem(st, kind) {
  if (st.isSymbolicLink()) return 'is a link';
  if (kind === 'folder' ? !st.isDirectory() : !st.isFile()) return `is not a ${kind}`;
  if (kind === 'file' && st.nlink > 1) return 'is a hard link';
  return undefined;
}

/**
 * WIN5C-010: decides whether the smoke may use `dir` as the VS Code user-data folder and, only
 * then, writes the smoke's files there. Nothing is written on a refusal.
 * - Every launch, before any fs call: no name on `dir` may be one that Win32 reads differently
 *   (win32NameProblem: a trailing dot or space, a colon, a device name).
 * - Every launch: `dir` must not lie in or hold a normal VS Code data location, and no folder on
 *   its path may be a link.
 * - A folder that does not exist yet: only an --echo-only launch may create it, as a new folder
 *   (`mkdir` without `recursive` for the folder itself, so one made meanwhile is refused). It then
 *   writes `<dir>/magipilot-smoke-owner/owner.json` with a fresh owner nonce, then
 *   `User/settings.json`. The script records the nonce in .bench when the launch passes.
 * - A folder that exists: the record of its first launch (`record`, profileBaselineProblem) must
 *   name it and its owner nonce, the marker in the folder must hold the same nonce (the only file
 *   of the folder read), the marker, `User` and `User/settings.json` must not be links, and only
 *   then `User/settings.json` is written.
 * @param {{
 *   dir: string,
 *   echoOnly: boolean,
 *   record: unknown,
 *   settingsText: string,
 *   homes: Parameters<typeof vscodeDataLocations>[0],
 *   fs: ProfileFs,
 *   path: typeof path.win32 | typeof path.posix,
 *   newOwner: () => string,
 * }} options
 * @returns {{ problem: string } | { fresh: boolean, owner: string }}
 */
export function prepareProfileFolder(options) {
  const { dir, fs, path: p } = options;
  // Before any fs call: Node's literal view and Win32's must name the same folder.
  const name = win32NameProblem(dir, p);
  if (name) return { problem: name };
  const location = vscodeDataProblem(dir, options.homes, p);
  if (location) return { problem: location };
  const ownFolder = p.join(dir, OWNER_FOLDER);
  const marker = p.join(ownFolder, OWNER_FILE);
  const user = p.join(dir, 'User');
  const settings = p.join(user, 'settings.json');
  let state;
  try {
    state = linkState(fs, p, dir);
  } catch (err) {
    return { problem: `the folder could not be checked (${codeOf(err)})` };
  }
  if ('problem' in state) return state;
  if (!state.exists) {
    if (!options.echoOnly) {
      return {
        problem:
          'the folder does not exist; only a first --echo-only launch creates it, and nothing was created',
      };
    }
    const owner = options.newOwner();
    if (typeof owner !== 'string' || owner === '') return { problem: 'no owner nonce' };
    try {
      fs.mkdirSync(p.dirname(dir), { recursive: true });
      fs.mkdirSync(dir);
    } catch (err) {
      return { problem: `the folder could not be created as a new folder (${codeOf(err)})` };
    }
    fs.mkdirSync(ownFolder);
    fs.writeFileSync(marker, `${JSON.stringify({ owner })}\n`, { flag: 'wx' });
    fs.mkdirSync(user);
    fs.writeFileSync(settings, options.settingsText, { flag: 'wx' });
    return { fresh: true, owner };
  }
  const recorded = profileBaselineProblem(options.record, dir);
  if (recorded) {
    return {
      problem: `the folder exists but no recorded first launch of the smoke owns it: ${recorded}`,
    };
  }
  const owner = /** @type {{ owner: string }} */ (options.record).owner;
  try {
    for (const [file, kind, name] of [
      [ownFolder, 'folder', 'the ownership folder'],
      [marker, 'file', 'the ownership marker'],
    ]) {
      const st = lstatOrNone(fs, file);
      if (!st)
        return {
          problem: `the folder holds no ownership marker of the smoke (${name} is missing)`,
        };
      const wrong = ownEntryProblem(st, kind);
      if (wrong) return { problem: `${name} ${wrong}` };
    }
    let mark;
    try {
      mark = JSON.parse(fs.readFileSync(marker, 'utf8'));
    } catch {
      mark = undefined;
    }
    if (!mark || typeof mark !== 'object' || mark.owner !== owner) {
      return { problem: "the folder's ownership marker is not the recorded one" };
    }
    for (const [file, kind, name] of [
      [user, 'folder', 'User'],
      [settings, 'file', 'User/settings.json'],
    ]) {
      const st = lstatOrNone(fs, file);
      const wrong = st && ownEntryProblem(st, kind);
      if (wrong) return { problem: `${name} ${wrong}, so the settings would be written elsewhere` };
    }
  } catch (err) {
    return { problem: `the folder could not be checked (${codeOf(err)})` };
  }
  fs.mkdirSync(user, { recursive: true });
  fs.writeFileSync(settings, options.settingsText);
  return { fresh: false, owner };
}
