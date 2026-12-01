// The shared fixture of the Windows command reader's cases (docs/plans/phase-5c-windows-tools.md
// §3.5, §3.6, D-j, D-k): disk-free, on `FakeWinFs` plus `createPathOracle`, built like the
// "command reader with Windows paths" block of `pathOracle.test.ts`.
//
// The fixture (§3.5):
// - workspace `C:\ws`; the extension host's drive `C:` (FakeWinFs's `hostDrive`, so a
//   root-relative `\n` or `/n` resolves to `C:\n`, which is absent);
// - files `C:\ws\.env` (short name `ENV~1`), `C:\ws\.env.local`, `C:\ws\secrets\key` (folder short
//   name `SECRET~1`), `C:\ws\src\app.ts`, `C:\ws\README.md`, `C:\ws\package.json`;
// - a folder `C:\ws\sub`, listed in its parent, holding a link `C:\ws\sub\alias.txt` to `C:\ws\.env`;
// - patterns `.env*`, `*.pem`, `secrets/**`, and a complete excluded list (the files the content net
//   finds: the pattern matches, not the alias);
// - the search word `TODO`.
// Variants: V (the same files and patterns, a complete and empty excluded list), D (the workspace on
// `D:\ws`, the host drive `C:`), and Z (the shared fixture plus a drive `Z:` mapped to
// `\\host\share` through `nativeGives`; every Z case asserts that no recorded call names `Z:`).
//
// One harness (§3.5): `verdicts`/`excluded` mirror production: since step 2 (h) they call the
// guarded composition that `extension.ts` calls (`toolInputVerdicts`, D-l) with one terminal call
// per value of the conversation, the checked one included: on Windows `commandFolders` over every
// value, one checker for the request, every value classified in order, under one catch and one
// lookup budget and one match budget. The last value's verdict is the asserted one. `renderRequest`
// renders a whole request through the same composition and `toolTurns`, as `provider.ts` does.
//
// State rule. Every `buildDeps`, `verdicts` and `excluded` call builds a fresh fake, oracle and deps
// spy. `fs`, `networkCalls()`, `calls()`, `lookupArgs()`, `networkLookups()`, `zCalls()` and
// `lastFolders()` read the last build. `nativeGives` and `afterReaddir` queue a change onto the next
// build only, and that build consumes the queue; `options.setup` does the same for one call.
//
// Deps (D-j): `patternSet` defaults to true. Since phase 5c step 3, P8 is gone, so every case gets
// the reader's own verdict.
import { win32 } from 'node:path';
import {
  localDevicePath,
  matchKey,
  platformExcludeOptions,
} from '../../../src/core/context/exclude';
import { createPathOracle, type PathOracle } from '../../../src/core/context/pathOracle';
import { toolTurns, type ChatTurn, type RequestMessage } from '../../../src/features/chat/messages';
import {
  LOOKUP_BUDGET as TOOL_LOOKUP_BUDGET,
  toolInputVerdicts,
  type ToolInputDeps,
  type ToolInputRequest,
} from '../../../src/features/chat/toolInput';
import { FakeWinFs } from './fakeWinFs';

export const WIN = platformExcludeOptions('win32');
export const PATTERNS: readonly string[] = ['.env*', '*.pem', 'secrets/**'];
/** The extension host's drive in every variant (§3.5; D puts only the workspace on `D:`). */
export const HOST_DRIVE = 'C:';
/** The search word of every case (§3.5): it names no excluded file. */
export const SEARCH_WORD = 'TODO';

export type Variant = 'base' | 'V' | 'D' | 'Z';

/** The workspace folder of a variant. */
export function workspaceOf(variant: Variant = 'base'): string {
  return variant === 'D' ? 'D:\\ws' : 'C:\\ws';
}

/** The files of the shared fixture under workspace `ws`. */
export function filesOf(ws: string): string[] {
  return [
    `${ws}\\.env`,
    `${ws}\\.env.local`,
    `${ws}\\secrets\\key`,
    `${ws}\\src\\app.ts`,
    `${ws}\\README.md`,
    `${ws}\\package.json`,
  ];
}

/** The complete excluded list of a variant: empty in V (§3.5). */
export function excludedListOf(variant: Variant = 'base'): string[] {
  if (variant === 'V') return [];
  const ws = workspaceOf(variant);
  return [`${ws}\\.env`, `${ws}\\.env.local`, `${ws}\\secrets\\key`];
}

/** Z's mapped drive (adv5c's `z.mjs`): `Z:` gives `\\host\share` to the native realpath. */
export const Z_SHARE = '\\\\host\\share';

/** What a hook sees: the call's name (`readdir`, `entries`, …), its path, and the fake. */
export type CallHook = (call: string, path: string, fs: FixtureFs) => void;

/**
 * The fixture's fake: `FakeWinFs`, with hooks that run right after each recorded call returns or
 * throws (D-k's "a fake hook … right after `readdir('C:\ws\src')`").
 */
export class FixtureFs extends FakeWinFs {
  readonly hooks: CallHook[] = [];

  private after(call: string, path: string): void {
    for (const hook of [...this.hooks]) hook(call, path, this);
  }

  override exists(path: string): boolean {
    try {
      return super.exists(path);
    } finally {
      this.after('exists', path);
    }
  }

  override realpath(path: string): string {
    try {
      return super.realpath(path);
    } finally {
      this.after('realpath', path);
    }
  }

  override realpathNative(path: string): string {
    try {
      return super.realpathNative(path);
    } finally {
      this.after('realpathNative', path);
    }
  }

  override stat(path: string): { isDirectory(): boolean } {
    try {
      return super.stat(path);
    } finally {
      this.after('stat', path);
    }
  }

  override readdir(path: string): string[] {
    try {
      return super.readdir(path);
    } finally {
      this.after('readdir', path);
    }
  }

  override entries(path: string): ReturnType<FakeWinFs['entries']> {
    try {
      return super.entries(path);
    } finally {
      this.after('entries', path);
    }
  }

  override lstat(path: string): { isSymbolicLink(): boolean } {
    try {
      return super.lstat(path);
    } finally {
      this.after('lstat', path);
    }
  }

  override readlink(path: string): string {
    try {
      return super.readlink(path);
    } finally {
      this.after('readlink', path);
    }
  }
}

/** The fake of a variant, before any queued change. */
export function fixtureFs(variant: Variant = 'base'): FixtureFs {
  const ws = workspaceOf(variant);
  const fs = new FixtureFs(filesOf(ws), { hostDrive: HOST_DRIVE });
  // `link` creates no folder: `sub` is listed in its parent only through `dir` (round 1).
  fs.dir(`${ws}\\sub`)
    .link(`${ws}\\sub\\alias.txt`, `${ws}\\.env`)
    .shortName(`${ws}\\ENV~1`, `${ws}\\.env`)
    .shortName(`${ws}\\SECRET~1`, `${ws}\\secrets`);
  if (variant === 'Z') {
    fs.file('Z:\\secrets\\key')
      .file('Z:\\x\\y.txt')
      .nativeGives('Z:\\', `${Z_SHARE}\\`)
      .nativeGives('Z:\\x', `${Z_SHARE}\\x`)
      .nativeGives('Z:\\x\\y.txt', `${Z_SHARE}\\x\\y.txt`)
      .nativeGives('Z:\\secrets', `${Z_SHARE}\\secrets`)
      .nativeGives('Z:\\secrets\\key', `${Z_SHARE}\\secrets\\key`);
  }
  return fs;
}

/** `asRelativePath` for the given folders: relative inside one (case-insensitive), else as given. */
function relativeTo(folders: readonly string[]): (path: string) => string {
  return (path) => {
    for (const folder of folders) {
      const prefix = (folder + '\\').toLowerCase();
      if (win32.normalize(path).toLowerCase().startsWith(prefix)) {
        return win32.normalize(path).slice(prefix.length);
      }
    }
    return path;
  };
}

export function oracleOf(
  fs: FakeWinFs,
  folders: readonly string[],
  patterns: readonly string[] = PATTERNS,
): PathOracle {
  return createPathOracle({
    fs,
    patterns: () => patterns,
    options: () => WIN,
    folders: () => folders,
    asRelativePath: relativeTo(folders),
    gitRoots: () => folders,
  });
}

export interface FixtureOptions {
  variant?: Variant;
  /** Tier A's input (§3.3): default true. */
  patternSet?: boolean;
  /** A change to this call's fake before the oracle is built (after the queued ones). */
  setup?: (fs: FixtureFs) => void;
  /** The oracle's `magipilot.exclude` patterns instead of `PATTERNS` (round 2 follow-ups). */
  patterns?: readonly string[];
  /** A change to the deps before the spy wraps them (W15's throwing `realpath`, W16's counting). */
  mapDeps?: (deps: ToolInputDeps) => ToolInputDeps;
}

/** The spy's record (Z4): every argument of `realpath`, `isDirectory` and `readdir` on the deps. */
export interface LookupArg {
  lookup: 'realpath' | 'isDirectory' | 'readdir';
  arg: string;
}

interface Build {
  fs: FixtureFs;
  oracle: PathOracle;
  deps: ToolInputDeps;
  lookups: LookupArg[];
  folders?: { folders: string[]; unknown: boolean };
}

const pending: ((fs: FixtureFs) => void)[] = [];

/** The fake of the last build; before any build, a fresh shared fixture. */
export let fs: FixtureFs = fixtureFs();
let last: Build | undefined;

/** The deps with a spy on the three lookups (Z4). */
function spied(deps: ToolInputDeps, lookups: LookupArg[]): ToolInputDeps {
  const { isDirectory, readdir } = deps;
  return {
    ...deps,
    realpath: (arg) => {
      lookups.push({ lookup: 'realpath', arg });
      return deps.realpath(arg);
    },
    ...(isDirectory !== undefined
      ? {
          isDirectory: (arg: string) => {
            lookups.push({ lookup: 'isDirectory', arg });
            return isDirectory(arg);
          },
        }
      : {}),
    ...(readdir !== undefined
      ? {
          readdir: (arg: string) => {
            lookups.push({ lookup: 'readdir', arg });
            return readdir(arg);
          },
        }
      : {}),
  };
}

function build(options: FixtureOptions = {}): Build {
  const variant = options.variant ?? 'base';
  const ws = workspaceOf(variant);
  const built = fixtureFs(variant);
  for (const change of pending.splice(0)) change(built);
  options.setup?.(built);
  const oracle = oracleOf(built, [ws], options.patterns);
  const base: ToolInputDeps = {
    ...oracle.toolDeps([ws]),
    patternSet: options.patternSet ?? true,
    excludedPaths: new Set(excludedListOf(variant)),
    excludedPathsComplete: true,
  };
  const lookups: LookupArg[] = [];
  const deps = spied(options.mapDeps ? options.mapDeps(base) : base, lookups);
  fs = built;
  last = { fs: built, oracle, deps, lookups };
  return last;
}

/**
 * The deps of a fresh build, as `extension.ts` gives them to the checker before the conversation's
 * folders are added: the oracle's lookups (spied), the excluded list, `patternSet`.
 */
export function buildDeps(options: FixtureOptions = {}): ToolInputDeps {
  return build(options).deps;
}

/** The oracle of the last build (for the guard tests). */
export function lastOracle(): PathOracle {
  return (last ?? build()).oracle;
}

/** W16's lookup budget of one request (production's, `LOOKUP_BUDGET`). */
export const LOOKUP_BUDGET = TOOL_LOOKUP_BUDGET;

/** The terminal tool of the harness's calls (`isCommandValue` reads it as a command line). */
const TERMINAL = 'run_in_terminal';

/** The composition's request over a build's deps, as `extension.ts` builds it (D-l). */
function requestOf(deps: ToolInputDeps, log?: ToolInputRequest['log']): ToolInputRequest {
  return {
    toolDeps: () => deps,
    excludedPaths: deps.excludedPaths,
    excludedPathsComplete: deps.excludedPathsComplete === true,
    patternSet: deps.patternSet ?? true,
    ...(log ? { log } : {}),
  };
}

/**
 * Every value's verdict in one conversation, as the provider checks them: the guarded composition
 * (D-l) over one terminal call per value, so the folders over all values, one checker, each value
 * classified in order as a command line, every value excluded on a throw or a spent budget.
 */
export function verdicts(
  lines: string | readonly string[],
  options: FixtureOptions = {},
): boolean[] {
  const values = typeof lines === 'string' ? [lines] : [...lines];
  const run = build(options);
  const calls = values.map((command) => ({ name: TERMINAL, input: { command } }));
  // A reader failure inside the composition gives "excluded" (W15): here it fails the case instead,
  // so that a crash cannot pass for a leak case's verdict. The phase `changed` is no crash: C7's
  // checks found the disk changed under the request, which excludes it by design (D-k, D-l).
  const failures: string[] = [];
  const verdict = toolInputVerdicts(
    requestOf(run.deps, (_event, meta) => {
      if (meta['phase'] !== 'changed') failures.push(JSON.stringify(meta));
    }),
    calls,
  );
  if (failures.length > 0) throw new Error(`reader-error in verdicts(): ${failures.join(', ')}`);
  return calls.map((call) => verdict(call.input, call.name));
}

/** One line the composition logged (W15). */
export interface LoggedLine {
  message: string;
  meta?: unknown;
}

/** What `renderRequest` gives back. */
export interface RenderedRequest {
  turns: ChatTurn[];
  logs: LoggedLine[];
  /** Calls into the deps (lookups and matches) while `toolTurns` rendered: checker calls. */
  checkerCallsWhileRendering: number;
}

/**
 * The D-l seam: renders `messages` as `provider.ts` does: the guarded composition over every tool
 * call of the request (`toolInputVerdicts`, as `extension.ts` calls it), then `toolTurns` from its
 * verdicts. Its deps come from `buildDeps(options)`, so `options.mapDeps` applies and
 * `lookupArgs()`/`networkLookups()` read its lookups. It returns every line the composition logged,
 * and counts the calls into the deps that happen while `toolTurns` renders (on Windows none: the
 * verdicts are a table).
 */
export function renderRequest(
  messages: readonly RequestMessage[],
  nonce: string,
  options: FixtureOptions = {},
): RenderedRequest {
  const deps = buildDeps(options);
  let rendering = false;
  let whileRendering = 0;
  const count =
    <A extends unknown[], R>(call: (...args: A) => R) =>
    (...args: A): R => {
      if (rendering) whileRendering++;
      return call(...args);
    };
  const { isDirectory, readdir } = deps;
  const counted: ToolInputDeps = {
    ...deps,
    matches: count((path: string) => deps.matches(path)),
    realpath: count((path: string) => deps.realpath(path)),
    ...(isDirectory !== undefined ? { isDirectory: count(isDirectory) } : {}),
    ...(readdir !== undefined ? { readdir: count(readdir) } : {}),
  };
  const logs: LoggedLine[] = [];
  const calls = messages.flatMap((message) =>
    message.parts.flatMap((part) => (part.kind === 'toolCall' ? [part] : [])),
  );
  const verdict = toolInputVerdicts(
    requestOf(counted, (message, meta) => logs.push({ message, meta })),
    calls,
  );
  rendering = true;
  const turns = toolTurns(messages, nonce, verdict);
  rendering = false;
  return { turns, logs, checkerCallsWhileRendering: whileRendering };
}

/** The last value's verdict (the asserted one); every value of the conversation is checked. */
export function excluded(lines: string | readonly string[], options: FixtureOptions = {}): boolean {
  return verdicts(lines, options).at(-1) ?? false;
}

/**
 * `commandFolders`' answer in the last run, where a run records one. Since step 2 (h) `verdicts`
 * runs the composition, which keeps the folders to itself, so this is undefined after it (no case
 * reads it).
 */
export function lastFolders(): { folders: string[]; unknown: boolean } | undefined {
  return last?.folders;
}

/** The last build's calls that name or reach a network path (`FakeWinFs.networkCalls`, Z4). */
export function networkCalls(): string[] {
  return fs.networkCalls();
}

/** The call recorder: the last build's fake's calls, in order (`<call> <path>`). */
export function calls(): string[] {
  return [...fs.calls];
}

/** The last build's recorded calls whose path is on `Z:` (variant Z). */
export function zCalls(): string[] {
  return fs.calls.filter((call) => /^\S+ Z:/i.test(call));
}

/** Every argument the last build's deps spy saw (Z4). */
export function lookupArgs(): LookupArg[] {
  return [...(last?.lookups ?? [])];
}

/** Whether a lookup argument is network-shaped: a share, an NT path to one, a device path. */
export function networkShaped(arg: string): boolean {
  // A local device path (`\\?\C:\x`) is looked up as the local path it names (step 3 review).
  if (localDevicePath(arg, WIN) !== undefined && !/[\\/]\.\.(?:[\\/]|$)/.test(arg)) return false;
  return /^([\\/]{2}|\\\?\?\\(?![A-Za-z]:)|\\device\\)/i.test(arg);
}

/** The network-shaped arguments the last build's deps spy saw (Z4: must be empty). */
export function networkLookups(): LookupArg[] {
  return lookupArgs().filter(({ arg }) => networkShaped(arg));
}

/** Arguments on `Z:` that the last build's deps spy saw (variant Z). */
export function zLookups(): LookupArg[] {
  return lookupArgs().filter(({ arg }) => /^Z:/i.test(arg));
}

/**
 * D-k: the native realpath of `path` gives `target` in the next build (a link retargeted between
 * the walk and the call): `nativeGives('C:\ws\sub\alias.txt', 'C:\ws\README.md')`.
 */
export function nativeGives(path: string, target: string): void {
  pending.push((next) => next.nativeGives(path, target));
}

/**
 * D-k: in the next build, `action` runs once, right after the first `readdir` of `folder` returns
 * (the oracle's `readdir` calls the fake's). Example: `afterReaddir('C:\ws\src', (f) =>
 * f.link('C:\ws\src', 'C:\ws\secrets'))` turns `src` into a link to `secrets` after its listing.
 */
export function afterReaddir(folder: string, action: (fs: FixtureFs) => void): void {
  const want = win32.normalize(folder).toLowerCase();
  pending.push((next) => {
    let fired = false;
    next.hooks.push((call, path, target) => {
      if (fired || call !== 'readdir' || win32.normalize(path).toLowerCase() !== want) return;
      fired = true;
      action(target);
    });
  });
}

/** Any hook for the next build (runs after every recorded call). */
export function onCall(hook: CallHook): void {
  pending.push((next) => next.hooks.push(hook));
}

/** The comparison form of the fixture's matcher (win32 folding), for the guard tests. */
export function keyOf(text: string): string {
  return matchKey(text.replace(/\//g, '\\'), WIN);
}
