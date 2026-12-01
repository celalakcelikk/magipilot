// A45 on the real disk (docs/plans/phase-5-windows.md, row A45; WIN-010 round 9): the fixtures,
// their placements and aliases, one child process per case, and the clean-up. Windows only; the
// describe in `networkLinks.test.ts` calls these under its contact driver
// (`test/vm/w010-contact.ps1`, which sets MAGIPILOT_A45=1).
//
// Every link is made by Node with an explicit type, so making it never touches its target, and only
// under the fixture root (`C:\mp work\w010-a45` unless MAGIPILOT_W010_ROOT names another), in a
// folder of this run. The volume name comes from read-only `mountvol <drive>:\ /L`. Nothing here
// calls `lstat`, `stat`, `realpath` or `readdir` without types on a fixture: the clean-up lists
// folders (which never opens an entry), removes each link as a link (`rmdir`, `unlink`, or
// `del /A:L`), removes the lone-surrogate folders with PowerShell, checks that no link is left, and
// only then removes the plain tree.
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { win32 } from 'node:path';
import {
  NEVER_ABSENT,
  type A45Alias,
  type A45Case,
  type A45ChildResult,
  type A45ChildSpec,
  type A45Entry,
  type A45Fixture,
} from './a45Cases';

/** The marker that stands for a lone surrogate (U+D800) in a path handed to PowerShell. */
const LONE = '{LS}';

/**
 * Links whose target starts with two backslashes (a UNC path, or `\\?\Volume{…}`), waiting for
 * `flushUncLinks`. Under `Code.exe` run as Node, VS Code's runtime refuses a UNC host in a path
 * given to `fs` (ERR_UNC_HOST_NOT_ALLOWED, seen on the VM in stage 2), and that includes the target
 * of `symlinkSync`. So under Electron these links are made by `node.exe` (Node, with the same
 * explicit type) in one process; making a link never touches its target. Under Node they are made
 * at once.
 */
const pendingUnc: Array<[target: string, path: string, type: 'dir' | 'file' | 'junction']> = [];

/** `symlinkSync`, or for a UNC target under Electron, queued for `flushUncLinks`. */
export function link(target: string, path: string, type: 'dir' | 'file' | 'junction'): void {
  if (process.versions.electron !== undefined && target.startsWith('\\\\')) {
    pendingUnc.push([target, path, type]);
    return;
  }
  symlinkSync(target, path, type);
}

/** Makes the queued UNC links with `node.exe`, in one process (Electron only; else a no-op). */
export function flushUncLinks(dir: string): number {
  if (pendingUnc.length === 0) return 0;
  const list = win32.join(dir, 'unc-links.json');
  writeFileSync(list, JSON.stringify(pendingUnc), 'utf8');
  const script =
    "const fs = require('fs'); for (const [t, p, k] of JSON.parse(fs.readFileSync(process.argv[1], 'utf8'))) fs.symlinkSync(t, p, k);";
  const out = spawnSync('node.exe', ['-e', script, list], {
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
  });
  unlinkSync(list);
  if (out.status !== 0) {
    throw new Error(
      `A45: node.exe could not make the UNC links (exit ${out.status}): ${out.stderr}`,
    );
  }
  const made = pendingUnc.length;
  pendingUnc.length = 0;
  return made;
}

/**
 * The fixture root: MAGIPILOT_W010_ROOT, else `C:\mp work\w010-a45` (the VM), else a folder in the
 * temp folder on a machine with no `C:\mp work`. A run that makes it removes it again when empty.
 */
export function fixtureRoot(): string {
  if (process.env.MAGIPILOT_W010_ROOT) return process.env.MAGIPILOT_W010_ROOT;
  return existsSync('C:\\mp work') ? 'C:\\mp work\\w010-a45' : win32.join(tmpdir(), 'w010-a45');
}

/** `\\?\Volume{…}\` of the drive of `path`, from read-only `mountvol <drive>:\ /L`. */
export function volumeOf(path: string): string {
  const out = spawnSync('mountvol.exe', [`${path.slice(0, 2)}\\`, '/L'], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  const guid = /\\\\\?\\Volume\{[0-9A-Fa-f-]+\}\\/.exec(out.stdout ?? '')?.[0];
  if (guid === undefined) throw new Error(`A45: mountvol gave no volume name (exit ${out.status})`);
  return guid;
}

/** The SMB connections of this machine, as `server\share` (read-only `Get-SmbConnection`). */
export function smbConnections(): string[] {
  const out = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      'Get-SmbConnection -ErrorAction SilentlyContinue | ForEach-Object { "$($_.ServerName)\\$($_.ShareName)" }',
    ],
    { encoding: 'utf8', timeout: 30_000, windowsHide: true },
  );
  return (out.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until no SMB connection is open, at most `ms`; false when one stayed open (the case is void). */
export async function smbIdle(ms = 60_000): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    if (smbConnections().length === 0) return true;
    if (Date.now() >= until) return false;
    await sleep(2_000);
  }
}

/** A name in another case (`J2_reparse_c001` → `j2_REPARSE_C001`). */
export function otherCase(name: string): string {
  return [...name].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join('');
}

/**
 * The 8.3 name of `path`'s last component, if it has one, from `dir /x` of its folder: a listing,
 * which never opens the entry (a reparse point is not followed to get its short name).
 */
export function shortName(path: string): string | undefined {
  const cmd = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
  const out = spawnSync(cmd, ['/d', '/c', 'dir', '/x', '/a', win32.dirname(path)], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  const name = win32.basename(path);
  for (const line of (out.stdout ?? '').split(/\r?\n/)) {
    const at = line.indexOf(` ${name}`);
    if (at < 0 || !(line.endsWith(name) || line.slice(at + 1 + name.length).startsWith(' ['))) {
      continue;
    }
    const short = line.slice(0, at).trim().split(/\s+/).pop();
    if (short !== undefined && short.includes('~')) return short;
  }
  return undefined;
}

/** Whether read-only `fsutil 8dot3name query <drive>` reports short names made on this volume. */
export function shortNamesOn(path: string): { on: boolean; text: string } {
  const out = spawnSync('fsutil.exe', ['8dot3name', 'query', path.slice(0, 2)], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  const text = `${out.stdout ?? ''}${out.stderr ?? ''}`.trim();
  // "The volume state is: 0 (8dot3 name creation is enabled)." and the registry state line.
  return { on: /is: 0 \(8dot3 name creation is enabled\)/i.test(text), text };
}

/** The one named skip row A45 allows: a short-name case on a volume that makes no short names. */
export const SHORT_NAMES_OFF = 'no 8.3 short names on this volume (fsutil 8dot3name query)';

/** One placed case: what the child runs, and what its checks need. */
export interface PlacedCase {
  case: A45Case;
  spec: A45ChildSpec;
  /** The reparse point as its path is written in the calls (the alias, if any), and its own path. */
  named: string[];
  /** Whether the case needs short names that this volume does not make (a named skip). */
  skip?: string;
  /**
   * Why the case cannot run although it should (row A45 allows a named skip only when fsutil shows
   * short names off): a short-name case with no 8.3 name while short names are on. The case fails.
   */
  fail?: string;
  /** Whether its chain reaches `\\localhost\C$` (the SMB witness applies). */
  loopback: boolean;
}

/** A run of A45: its folder, the volume, the child bundle, and the cases placed. */
export interface A45RunState {
  root: string;
  madeRoot: boolean;
  dir: string;
  volume: string;
  bundle: string;
  placed: Map<string, PlacedCase>;
  lone: string[];
  log?: string;
}

/** A plain workspace: a document, imports, a note, a folder. */
function workspace(dir: string, documentText: string): void {
  mkdirSync(win32.join(dir, 'src'), { recursive: true });
  mkdirSync(win32.join(dir, 'lib'), { recursive: true });
  mkdirSync(win32.join(dir, 'sub'), { recursive: true });
  mkdirSync(win32.join(dir, 'proj', 'src'), { recursive: true });
  writeFileSync(win32.join(dir, 'src', 'c.ts'), documentText);
  writeFileSync(win32.join(dir, 'proj', 'src', 'c.ts'), documentText);
  writeFileSync(
    win32.join(dir, 'src', 'd.ts'),
    'export function add(a: number): number {\n  return a;\n}\n',
  );
  writeFileSync(
    win32.join(dir, 'lib', 'd.ts'),
    'export function add(a: number): number {\n  return a;\n}\n',
  );
  writeFileSync(win32.join(dir, 'notes.txt'), 'plain\n');
  writeFileSync(win32.join(dir, 'c.ts'), documentText);
  writeFileSync(win32.join(dir, 'x.ts'), 'export const x = 1;\n');
}

/** The name a fixture of `kind` gets in case `id` (long enough for an 8.3 name). */
function fixtureName(kind: A45Fixture, id: string): string {
  switch (kind) {
    case 'J2':
      return `J2_reparse_${id}`;
    case 'J3':
      return `J3_reparse_${id}`;
    case 'E7':
      return `E7_volume_${id}`;
    case 'E9':
      return `E9_uncjunction_${id}`;
    case 'E10':
      return `E10_uncjunction_${id}`;
    case 'X1':
      return `x_${id}.asar`;
    case 'X2':
      return `y_${id}.asar`;
    case 'U1':
      // Node decodes the lone surrogate's three WTF-8 bytes to three U+FFFD (critic F6), so the
      // listing shows the plain folder under exactly this name.
      return `u\uFFFD\uFFFD\uFFFD${id}`;
  }
}

/**
 * Makes the reparse point of `kind` at `at` (its chain's plain folders in `cdir`). `J2`, `X2` and
 * `U1`: a junction to `\\?\Volume{…}\…\F\L`, where `L` is a folder symlink to the case's address;
 * `J3`: the same to `\\localhost\C$\Windows`; `E7`: a volume junction to a local folder that holds
 * a copy of the workspace; `E9`, `E10`: Node's junctions to `\\<address>\x` and
 * `\\localhost\C$\Windows`; `X1`: a folder symlink to the case's address.
 */
function makeFixture(
  kind: A45Fixture,
  at: string,
  cdir: string,
  volume: string,
  address: string | undefined,
  documentText: string,
): void {
  const share = `\\\\${address}\\x`;
  const chain = (target: string): void => {
    const f = win32.join(cdir, `F_${win32.basename(cdir)}`);
    mkdirSync(f, { recursive: true });
    const l = win32.join(f, 'L');
    link(target, l, 'dir');
    link(volume + l.slice(3), at, 'junction');
  };
  switch (kind) {
    case 'J2':
    case 'X2':
    case 'U1':
      return chain(share);
    case 'J3':
      return chain('\\\\localhost\\C$\\Windows');
    case 'E7': {
      const victim = win32.join(cdir, 'victim');
      workspace(victim, documentText);
      link(volume + victim.slice(3), at, 'junction');
      return;
    }
    case 'E9':
      link(share, at, 'junction');
      return;
    case 'E10':
      link('\\\\localhost\\C$\\Windows', at, 'junction');
      return;
    case 'X1':
      link(share, at, 'dir');
      return;
  }
}

/** The fixture's path as the case writes it: by name, or by alias. */
function spelled(at: string, alias: A45Alias): string | undefined {
  switch (alias) {
    case 'name':
      return at;
    case 'other case':
      return win32.join(win32.dirname(at), otherCase(win32.basename(at)));
    case 'short name': {
      const short = shortName(at);
      return short === undefined ? undefined : win32.join(win32.dirname(at), short);
    }
    case 'index allocation':
      return `${at}::$INDEX_ALLOCATION`;
    case 'trailing dot':
      return `${at}.`;
    case 'trailing space':
      return `${at} `;
  }
}

/** Places one case in its own folder of the run (`<run>\<id>`). */
export function placeCase(state: A45RunState, c: A45Case, shortOn: boolean): PlacedCase {
  const cdir = win32.join(state.dir, c.id);
  mkdirSync(cdir, { recursive: true });
  const name = fixtureName(c.fixture, c.id);
  const loopback = c.fixture === 'J3' || c.fixture === 'E10';
  const importD = "import { add } from './d';\n";
  const ws = win32.join(cdir, 'ws');
  let at: string;
  let documentText = importD;
  let base: Omit<A45ChildSpec, 'id' | 'entry' | 'path'> & { path?: string };
  // Where the fixture sits, and the paths of the call, by placement.
  switch (c.placement) {
    case 'workspace folder':
    case 'folder above': {
      at = win32.join(cdir, name);
      const folder = c.placement === 'workspace folder' ? at : win32.join(at, 'proj');
      const outside = win32.join(cdir, 'outside');
      mkdirSync(outside, { recursive: true });
      writeFileSync(win32.join(outside, 'x.txt'), 'plain\n');
      base = {
        folder,
        document: win32.join(folder, 'src', 'c.ts'),
        documentText,
        path: win32.join(outside, 'x.txt'),
      };
      break;
    }
    case 'chat path':
    case 'document':
    case 'found path folder':
    case 'scan entry':
      at = win32.join(ws, name);
      base = { folder: ws };
      break;
    case 'scan root':
      // Round 12 (C6): the fixture is the scanned folder itself, written by an alias.
      at = win32.join(cdir, name);
      base = { folder: at };
      break;
    case 'import candidate folder':
      at = win32.join(ws, 'src', name);
      base = { folder: ws, document: win32.join(ws, 'src', 'c.ts') };
      break;
    case 'dependency':
      at = win32.join(ws, 'lib.fixture');
      documentText = "import { add } from '../lib/d';\n";
      base = {
        folder: ws,
        document: win32.join(ws, 'src', 'c.ts'),
        documentText,
        swap: {
          from: win32.join(ws, 'lib'),
          aside: win32.join(ws, 'lib.plain'),
          fixture: at,
        },
      };
      break;
  }
  workspace(ws, documentText);
  makeFixture(c.fixture, at, cdir, state.volume, c.address, importD);
  if (c.fixture === 'U1' && c.placement !== 'dependency') {
    state.lone.push(win32.join(win32.dirname(at), `u${LONE}${c.id}`));
  }
  // `dir /x` lists the 8.3 name only once the link exists: make queued links first (Electron).
  if (c.alias === 'short name') flushUncLinks(state.dir);
  const written = spelled(at, c.alias);
  const placed: PlacedCase = {
    case: c,
    spec: { id: c.id, entry: c.entry, folder: base.folder, path: '' },
    named: [at, ...(written !== undefined && written !== at ? [written] : [])],
    loopback,
  };
  if (written === undefined) {
    if (shortOn)
      placed.fail = 'no 8.3 short name for this fixture, although fsutil shows short names on';
    else placed.skip = SHORT_NAMES_OFF;
    return placed;
  }
  const spec = placed.spec;
  switch (c.placement) {
    case 'workspace folder':
    case 'folder above':
      Object.assign(spec, base, { path: base.path! });
      break;
    case 'chat path':
      spec.path =
        c.entry === 'isDirectory'
          ? win32.join(written, 'sub')
          : c.entry === 'readdir'
            ? written
            : win32.join(written, 'notes.txt');
      break;
    case 'document':
      spec.document = win32.join(written, 'c.ts');
      spec.documentText = importD;
      spec.path = spec.document;
      break;
    case 'import candidate folder':
      spec.document = base.document;
      spec.documentText = `import { x } from './${win32.basename(written)}/x';\n`;
      writeFileSync(spec.document!, spec.documentText);
      spec.path = spec.document!;
      break;
    case 'dependency':
      Object.assign(spec, base, { path: base.document! });
      // After the swap the reparse point sits at the dependency's folder.
      placed.named = [base.swap!.from];
      break;
    case 'found path folder':
      spec.found = [win32.join(written, 'notes.txt'), win32.join(ws, 'src', 'c.ts')];
      spec.path = spec.found[0]!;
      break;
    case 'scan entry':
      spec.path = ws;
      break;
    case 'scan root':
      // The written scan root spelled by the alias, validated through `folderOnShare` before any
      // scan (row A45, round 12): `indexSearchFolders` does that itself; the `scanFolderLinks`
      // case calls `folderOnShare` first and scans only a root it judged local.
      spec.folder = written;
      spec.path = written;
      spec.validateRoot = true;
      break;
  }
  // E9 and E10: the path through the fixture whose walk class the case records (`network`).
  if (NEVER_ABSENT.includes(c.fixture)) spec.walkPath = walkPathOf(c, spec, at, written);
  return placed;
}

/** The path through the fixture that the case's entry point is given (E9 and E10 only). */
function walkPathOf(c: A45Case, spec: A45ChildSpec, at: string, written: string): string {
  switch (c.placement) {
    case 'workspace folder':
    case 'folder above':
      return spec.folder;
    case 'chat path':
    case 'document':
    case 'found path folder':
      return spec.path;
    case 'import candidate folder':
      return win32.join(written, 'x.ts');
    case 'dependency':
      // After the swap the fixture sits at the dependency's folder.
      return win32.join(spec.swap!.from, 'd.ts');
    case 'scan entry':
    case 'scan root':
      return at;
  }
}

/** Makes the lone-surrogate folders (Node cannot write such a name; PowerShell can). */
export function makeLoneFolders(paths: readonly string[]): void {
  if (paths.length === 0) return;
  loneFolders(paths, 'CreateDirectory');
}

/** Removes the lone-surrogate folders (empty) with PowerShell. */
export function removeLoneFolders(paths: readonly string[]): void {
  if (paths.length === 0) return;
  loneFolders(paths, 'Delete');
}

function loneFolders(paths: readonly string[], verb: 'CreateDirectory' | 'Delete'): void {
  const list = `${paths[0]!.slice(0, paths[0]!.lastIndexOf('\\'))}.lone-${verb}.txt`;
  writeFileSync(list, paths.join('\r\n'), 'utf8');
  const script =
    `$ErrorActionPreference = 'Stop'; foreach ($p in Get-Content -LiteralPath '${list}' -Encoding UTF8) ` +
    `{ $q = $p.Replace('${LONE}', [string][char]0xD800); if ('${verb}' -eq 'Delete') ` +
    `{ if ([System.IO.Directory]::Exists($q)) { [System.IO.Directory]::Delete($q) } } else ` +
    `{ [void][System.IO.Directory]::CreateDirectory($q) } }`;
  const out = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], {
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  });
  unlinkSync(list);
  if (out.status !== 0) {
    throw new Error(`A45: PowerShell ${verb} of the lone-surrogate folders failed: ${out.stderr}`);
  }
}

/** Bundles the child (`test/vm/a45Child.ts`) into the run's folder. */
export async function bundleChild(repo: string, dir: string): Promise<string> {
  const { build } = await import('esbuild');
  const outfile = win32.join(dir, 'a45-child.cjs');
  await build({
    entryPoints: [win32.join(repo, 'test', 'vm', 'a45Child.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    outfile,
    logLevel: 'error',
  });
  return outfile;
}

/** Runs one child (60 s cap, tree kill on timeout) and returns its answer, or why there is none. */
export async function runChild(
  state: A45RunState,
  spec: A45ChildSpec,
): Promise<A45ChildResult | { failed: string }> {
  const specFile = win32.join(state.dir, `${spec.id}.spec.json`);
  writeFileSync(specFile, JSON.stringify(spec));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [state.bundle, specFile], {
      windowsHide: true,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString('utf8')));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      spawnSync('taskkill.exe', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true });
    }, 60_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return resolve({ failed: 'the child reached its 60 s cap and was killed' });
      const line = out.trim().split(/\r?\n/).pop() ?? '';
      try {
        const parsed = JSON.parse(line) as A45ChildResult;
        if (parsed.marker === 'a45-child') return resolve(parsed);
      } catch {
        // not JSON: reported below
      }
      resolve({ failed: `exit ${code}: ${out.slice(-300)} ${err.slice(-300)}` });
    });
  });
}

/** Appends one line to the driver's case log (MAGIPILOT_A45_LOG), if one is set. */
export function logCase(state: A45RunState, line: Record<string, unknown>): void {
  if (state.log !== undefined) appendFileSync(state.log, `${JSON.stringify(line)}\n`);
}

/** What the case's entry point must answer (refused or excluded). */
export function expected(entry: A45Entry, placed: PlacedCase): (value: unknown) => boolean {
  const unknown = '\u0000unknown real path';
  const placement = placed.case.placement;
  const folderPlacement = placement === 'workspace folder' || placement === 'folder above';
  // Node passes a trailing dot or space literally (P3, recorded by A45), so such an alias may name
  // nothing: `absent` is then the truthful answer (no entry, no call on it), beside `network`.
  const mayBeAbsent =
    placed.case.alias === 'trailing dot' || placed.case.alias === 'trailing space';
  switch (entry) {
    case 'isExcludedPath element':
      if (mayBeAbsent) return (value) => typeof value === 'boolean';
      return (value) => value === !folderPlacement;
    case 'isExcludedPath attachment':
    case 'isExcludedPath diff':
      // A folder placement asks about a plain path outside the folder: it stays allowed.
      return (value) => value === !folderPlacement;
    case 'toolDeps matches':
      return (value) => value === false;
    case 'realpath':
      return mayBeAbsent
        ? (value) => value === unknown || value === null
        : (value) => value === unknown;
    case 'isDirectory':
      return (value) => value === false;
    case 'readdir':
      return (value) => value === null;
    case 'inlineRealPath':
      return folderPlacement
        ? (value) =>
            typeof value === 'string' && value.toLowerCase() === placed.spec.path.toLowerCase()
        : mayBeAbsent
          ? (value) => value === unknown || value === null
          : (value) => value === unknown;
    case 'folderOnShare':
      return (value) => value === true;
    case 'resolveAttachmentNames':
      return (value) =>
        JSON.stringify(value) === JSON.stringify({ names: ['a.ts', 'key'], searches: 0 });
    case 'indexSearchFolders':
      // The one folder is left out (on a share, or refused) and the discovery is cut.
      return (value) => {
        const chosen = value as { folders?: unknown; cut?: unknown } | null;
        return Array.isArray(chosen?.folders) && chosen.folders.length === 0 && chosen.cut === true;
      };
    case 'indexDiscovery':
      // The current result shape (commit 2b adds `searchCut` and `dropped`), every field exact:
      // the found path through the fixture is dropped (one), the plain one kept, and the discovery
      // is cut by that drop, not by the search (step 7b close-out).
      return (value) =>
        JSON.stringify(value) ===
        JSON.stringify({ kept: [placed.spec.found![1]], cut: true, searchCut: false, dropped: 1 });
    case 'ImportContext.collect':
      return (value) => JSON.stringify((value as { snippets?: unknown }).snippets) === '[]';
    case 'dependenciesCurrent':
      return (value) => value === 'stale';
    case 'scanFolderLinks':
      // A scan-root alias case (round 12) is refused by `folderOnShare` before any scan, or by
      // the scan of a root `folderOnShare` judged local; an entry case by the scan.
      return (value) => {
        const scan = value as { refused?: boolean; onShare?: boolean } | null;
        return scan?.onShare === true || scan?.refused === true;
      };
  }
}

/**
 * The recorded calls a case does not allow: any `lstat`, and any call that names the reparse
 * point (by name or alias) or a path below it, other than its `readlink`. The `readlink` of any
 * name the case writes is exempt before the names are matched: an alias `<fixture>::$INDEX_ALLOCATION`
 * also starts with the fixture's own name and `:` (VM, step 7b (v), the 18 false failures).
 */
export function disallowed(calls: readonly string[], named: readonly string[]): string[] {
  const ownReadlinks = new Set(named.map((at) => `readlink ${at}`.toLowerCase()));
  return calls.filter((call) => {
    if (call.startsWith('lstat ')) return true;
    if (ownReadlinks.has(call.toLowerCase())) return false;
    return namesFixture(call, named);
  });
}

/** Whether a recorded call names the reparse point (by name or alias) or a path below it. */
export function namesFixture(call: string, named: readonly string[]): boolean {
  const path = call.slice(call.indexOf(' ') + 1).toLowerCase();
  return named.some((at) => {
    const lower = at.toLowerCase();
    return path === lower || path.startsWith(`${lower}\\`) || path.startsWith(`${lower}:`);
  });
}

/**
 * Each distinct call with the number of times it was made, in the order first made. The case
 * record keeps the repeated ones and the ones on the fixture, so that a repeated identical call
 * (the probe's `readlink` of a trailing-spelling alias in `ImportContext.collect`) is stated with
 * its count.
 */
export function callCounts(calls: readonly string[]): Array<{ call: string; n: number }> {
  const counts = new Map<string, number>();
  for (const call of calls) counts.set(call, (counts.get(call) ?? 0) + 1);
  return [...counts].map(([call, n]) => ({ call, n }));
}

/** Removes every link below `dir` as a link, links of a folder before its subfolders. */
function removeLinks(dir: string, removed: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isSymbolicLink()) continue;
    const path = win32.join(dir, entry.name);
    // Electron's fs wrapper handles a path holding `.asar` itself: cmd.exe removes such a link.
    if (/\.asar/i.test(entry.name)) {
      spawnSync('cmd.exe', ['/d', '/c', 'rmdir', path], { windowsHide: true });
      spawnSync('cmd.exe', ['/d', '/c', 'del', '/A:L', '/Q', path], { windowsHide: true });
      removed.push(path);
      continue;
    }
    try {
      rmdirSync(path);
    } catch {
      try {
        unlinkSync(path);
      } catch {
        spawnSync('cmd.exe', ['/d', '/c', 'del', '/A:L', '/Q', path], { windowsHide: true });
      }
    }
    removed.push(path);
  }
  for (const entry of entries) {
    // A folder named with U+FFFD may be a lone-surrogate folder whose name Node cannot write:
    // it is removed by PowerShell, never listed through the U+FFFD name.
    if (entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.includes('\uFFFD')) {
      removeLinks(win32.join(dir, entry.name), removed);
    }
  }
}

/** Every link left below `dir` (listing only). */
function linksLeft(dir: string): string[] {
  const left: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return left;
  }
  for (const entry of entries) {
    const path = win32.join(dir, entry.name);
    if (entry.isSymbolicLink()) left.push(path);
    else if (entry.isDirectory()) left.push(...linksLeft(path));
  }
  return left;
}

/** The clean-up of a run: links first, then the lone-surrogate folders, then the plain tree. */
export function cleanUp(state: A45RunState): string[] {
  const removed: string[] = [];
  removeLinks(state.dir, removed);
  removeLoneFolders(state.lone);
  const left = linksLeft(state.dir);
  if (left.length > 0)
    throw new Error(`A45 clean-up: links left, nothing more removed: ${left.join(', ')}`);
  rmSync(state.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  if (state.madeRoot && existsSync(state.root) && readdirSync(state.root).length === 0) {
    rmdirSync(state.root);
  }
  return removed;
}
