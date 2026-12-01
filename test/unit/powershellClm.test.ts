// M7 after step 7 (docs/plans/phase-5-windows.md, review log "After step 7"): every PowerShell
// script Magipilot runs on win32 must work under Constrained Language Mode, where only core types
// may be created, cast to or have their static members used. The text rules run on every OS; the
// cases that start Windows PowerShell run on win32 only. They compare the scripts with the step 7
// scripts (kept here, verbatim, as the reference: `[DateTimeOffset]…ToUnixTimeMilliseconds()`) on
// the same objects, so a changed millisecond conversion fails here.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseSnapshot,
  SNAPSHOT_ARGS,
  SNAPSHOT_ENCODED,
  SNAPSHOT_SCRIPT,
  snapshotEnv,
  systemExe,
} from '../../src/core/process/winTree';
import {
  WINDOWS_SNAPSHOT_SCRIPT,
  killTree,
  parseWindowsSnapshot,
  windowsSnapshotCommand,
} from '../../scripts/lib/procs.mjs';

const ROOT = join(__dirname, '..', '..');

/** Every PowerShell script Magipilot runs, by where it lives. */
const SCRIPTS: Record<string, string> = {
  'src/core/process/winTree.ts SNAPSHOT_SCRIPT (D5 sweep, D7 watchdog)': SNAPSHOT_SCRIPT,
  'scripts/lib/procs.mjs WINDOWS_SNAPSHOT_SCRIPT (smokes, leftover check)': WINDOWS_SNAPSHOT_SCRIPT,
};

/**
 * The only type literals the scripts may use: core types of Constrained Language Mode, each seen
 * working in that mode on the VM. `[pscustomobject]`, `[DateTimeOffset]`, `[math]`, `[Console]`
 * and `New-Object` were seen failing there.
 */
const CLM_CORE_TYPES = new Set(['int', 'int64', 'string', 'char']);

/** The step 7 scripts (at `b0f6798`), the reference for the start times and the parsed rows. */
const STEP7_TREE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false',
  '$rows = @(Get-CimInstance -ClassName Win32_Process | ForEach-Object { [pscustomobject]@{ ' +
    'pid = [int64]$_.ProcessId; ' +
    'ppid = [int64]$_.ParentProcessId; ' +
    'start = $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { $null }) } })',
  'ConvertTo-Json -InputObject $rows -Compress -Depth 2',
].join('; ');
const STEP7_PROCS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false',
  '$rows = @(Get-CimInstance -ClassName Win32_Process | ForEach-Object { [pscustomobject]@{ ' +
    'pid = [int64]$_.ProcessId; ' +
    'ppid = [int64]$_.ParentProcessId; ' +
    'start = $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { $null }); ' +
    'exe = $_.ExecutablePath; ' +
    'command = $_.CommandLine } })',
  'ConvertTo-Json -InputObject $rows -Compress -Depth 2',
].join('; ');

const CLM = "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'";

/**
 * Every file below `dir` (no node_modules), whatever its extension: a `.cjs`, `.cmd`, `.bat`,
 * `.ps1` or `.json` file can name or run PowerShell as well as a `.ts` one. A link to a folder
 * makes the read fail, which fails the inventory.
 */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(path);
    return [path];
  });
}

/** A path from the repository root, with `/` as the separator. */
const fromRoot = (path: string): string => relative(ROOT, path).split(sep).join('/');

/**
 * The VM-only premise harness of Faz 5c (docs/plans/phase-5c-windows-tools.md, step 1): it starts
 * PowerShell to record shell premises on the Windows VM, and Magipilot and the smokes never run it.
 * The inventory leaves its folder out; the case below pins what the folder holds.
 */
const PREMISE_HARNESS_DIR = 'scripts/vm/';

/**
 * The Windows command reader's parser data (docs/plans/phase-5c-windows-tools.md §6 step 1, A13): it
 * names PowerShell, `pwsh` and `-EncodedCommand` in its tables and comments because it reads command
 * lines that hold them, and it starts nothing. The inventory's naming and `-EncodedCommand` checks
 * leave out this one file; in exchange, the case below holds it to the Z7 rule: it imports nothing
 * and calls no process, file, network or platform API. No other file has this allowance.
 */
const PARSER_DATA_FILE = 'src/features/chat/winCommands.ts';

/** Every file in `src` and `scripts` but the premise harness, by its path from the repository root. */
function sourceTexts(): Map<string, string> {
  return new Map(
    [...sources(join(ROOT, 'src')), ...sources(join(ROOT, 'scripts'))]
      .map((path) => fromRoot(path))
      .filter((path) => !path.startsWith(PREMISE_HARNESS_DIR))
      .map((path) => [path, readFileSync(join(ROOT, path), 'utf8')]),
  );
}

/** The files that start Windows PowerShell. */
const POWERSHELL_FILES = [
  'scripts/lib/procs.mjs',
  'src/core/process/watchdog.ts',
  'src/core/process/winTree.ts',
];

describe('PowerShell scripts: the inventory', () => {
  it('leaves out only scripts/vm/, which holds exactly the premise script', () => {
    // The exemption cannot grow unseen: a second file in scripts/vm/ fails here.
    expect(
      sources(join(ROOT, 'scripts', 'vm'))
        .map(fromRoot)
        .sort(),
    ).toEqual(['scripts/vm/shell-premise.mjs']);
  });

  it('only winTree, the watchdog and procs name PowerShell in any form; delimiters.ts only as a language name', () => {
    // Any spelling: `powershell.exe`, a bare `powershell` (found on PATH), `pwsh`, in code or not.
    const texts = sourceTexts();
    // No PowerShell script file of its own, named or not.
    expect([...texts.keys()].filter((path) => /\.ps[md]?1$/i.test(path))).toEqual([]);
    const naming = [...texts]
      .filter(([path]) => path !== PARSER_DATA_FILE)
      .filter(([, text]) => /powershell|pwsh/i.test(text))
      .map(([path]) => path);
    expect(naming.sort()).toEqual([
      'scripts/lib/procs.mjs',
      'src/core/delimiters.ts',
      'src/core/process/watchdog.ts',
      'src/core/process/winTree.ts',
    ]);
    const delimiters = texts.get('src/core/delimiters.ts')!;
    expect(delimiters.split("'powershell',")).toHaveLength(2);
    expect(delimiters.replace("'powershell',", '')).not.toMatch(/powershell|pwsh/i);
    // The executable by name: once in procs and the watchdog, three times in winTree (the helper
    // type, its path and the snapshot's lookup). A second call that names it changes a count.
    const executable = Object.fromEntries(
      POWERSHELL_FILES.map((path) => [
        path,
        texts.get(path)!.match(/powershell\.exe|pwsh/gi)?.length ?? 0,
      ]),
    );
    expect(executable).toEqual({
      'scripts/lib/procs.mjs': 1,
      'src/core/process/watchdog.ts': 1,
      'src/core/process/winTree.ts': 3,
    });
  });

  it('only those three pass -EncodedCommand, each once and never -Command or -File, each its own snapshot script', () => {
    const texts = sourceTexts();
    const users = [...texts]
      .filter(([path]) => path !== PARSER_DATA_FILE)
      .filter(([, text]) => text.includes('-EncodedCommand'))
      .map(([path]) => path);
    expect(users.sort()).toEqual(POWERSHELL_FILES);
    for (const path of POWERSHELL_FILES) {
      const text = texts.get(path)!;
      expect(text.split("'-EncodedCommand'"), path).toHaveLength(2);
      expect(text, path).not.toMatch(/['"`]-(command|file|c)['"`]/i);
    }
    // winTree: the sweep's arguments.
    expect(SNAPSHOT_ARGS).toEqual([
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      SNAPSHOT_ENCODED,
    ]);
    expect(Buffer.from(SNAPSHOT_ENCODED, 'base64').toString('utf16le')).toBe(SNAPSHOT_SCRIPT);
    // The watchdog: winTree's encoded script as the spawn argument after the PowerShell path, and
    // its program passes that argument to -EncodedCommand.
    const watchdog = texts.get('src/core/process/watchdog.ts')!;
    expect(watchdog).toMatch(/systemExe\('powershell\.exe'\) \?\? '',\s*SNAPSHOT_ENCODED,\s*\]/);
    expect(watchdog).toContain(
      "execFile(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],",
    );
    // procs: its own script.
    const [exe, args] = windowsSnapshotCommand({ SystemRoot: 'C:\\Windows' });
    expect(exe).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(args.slice(0, 4)).toEqual([
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
    ]);
    expect(args).toHaveLength(5);
    expect(Buffer.from(args[4]!, 'base64').toString('utf16le')).toBe(WINDOWS_SNAPSHOT_SCRIPT);
  });
});

describe("PowerShell scripts: the reader's parser data (5c A13)", () => {
  it('winCommands.ts imports nothing and calls no process, file, network or platform API (Z7)', () => {
    const text = readFileSync(join(ROOT, PARSER_DATA_FILE), 'utf8');
    // Z7's grep (plan §7), verbatim, over the whole text, comments included.
    expect(text).not.toMatch(
      /from '(node:)?(fs|fs\/promises|path|child_process|net|http|https|dns)'|from 'vscode'|process\.platform|process\.env/,
    );
    // No import of any kind: static, dynamic, re-export or require.
    expect(text).not.toMatch(/^\s*import\b/m);
    expect(text).not.toMatch(/\bimport\s*\(/);
    expect(text).not.toMatch(/^\s*export\b[^;]*\bfrom\s*['"]/m);
    expect(text).not.toMatch(/\brequire\s*\(/);
    // No use of a global through which a process, file, network or platform API is reached (the
    // reader's own tables may name commands such as `Start-Process` as text).
    expect(text).not.toMatch(/\b(?:process|globalThis|global|window|self|Deno|Bun)\s*(?:\.|\[)/);
    expect(text).not.toMatch(
      /\b(?:fetch|eval|setTimeout|setInterval|setImmediate|queueMicrotask)\s*\(/,
    );
    expect(text).not.toMatch(/\bnew\s+(?:Function|WebSocket|XMLHttpRequest|Worker)\b/);
  });

  it('the allowance is that one file, and the three launching files keep their pins', () => {
    const texts = sourceTexts();
    expect(texts.has(PARSER_DATA_FILE)).toBe(true);
    expect(POWERSHELL_FILES).not.toContain(PARSER_DATA_FILE);
  });
});

describe('PowerShell scripts: Constrained Language Mode rules (M7)', () => {
  for (const [name, script] of Object.entries(SCRIPTS)) {
    it(`${name}: no New-Object, Add-Type, static member, non-core type or case-folding operator`, () => {
      expect(script).not.toMatch(/New-Object/i);
      expect(script).not.toMatch(/Add-Type/i);
      // `[Type]::Member` covers [Console]::OutputEncoding, [math]::Floor and [regex]::Replace (a
      // script block passed there is turned into its text in that mode, with exit code 0).
      expect(script).not.toContain('::');
      expect(script).not.toMatch(/DateTimeOffset/i);
      expect(script).not.toMatch(/pscustomobject/i);
      // Case-insensitive operators fold case with the culture's rules: `[^\x00-\x7e]` then lets
      // `İ` and the Kelvin sign through as ASCII. Only the case-sensitive forms are used.
      expect(script).not.toMatch(/\s-i?(match|notmatch|split|replace|like|notlike)\b/);
      // No call may silence its own errors: a failing query must fail the snapshot (`Stop`).
      // `Err\w*` also covers the prefixes PowerShell accepts for -ErrorAction and -ErrorVariable.
      expect(script).not.toMatch(/\s-(EA|Err\w*)\b/i);
      const literals = [...script.matchAll(/\[([A-Za-z_][\w.`]*)\]/g)].map((m) => m[1]!);
      expect(literals.length).toBeGreaterThan(0);
      expect(literals.filter((type) => !CLM_CORE_TYPES.has(type.toLowerCase()))).toEqual([]);
    });
  }
});

/** One hidden Windows PowerShell run of `script`, as the extension runs the snapshot. */
function powershell(script: string): { status: number | null; stdout: Buffer; stderr: string } {
  const exe = systemExe('powershell.exe');
  if (exe === undefined) throw new Error('no powershell.exe');
  const run = spawnSync(
    exe,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    {
      windowsHide: true,
      env: snapshotEnv(),
      timeout: 30_000,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  return { status: run.status, stdout: run.stdout, stderr: String(run.stderr ?? '') };
}

/** Every byte is ASCII and there is no byte order mark: no output encoding is needed. */
function expectAscii(bytes: Buffer): void {
  expect(bytes.length).toBeGreaterThan(0);
  expect([...bytes].filter((byte) => byte > 0x7e)).toEqual([]);
}

const lines = (bytes: Buffer): string[] =>
  bytes
    .toString('utf8')
    .split(/\r?\n/)
    .filter((line) => line !== '');

const started: ChildProcess[] = [];
afterEach(() => {
  for (const child of started.splice(0)) if (child.pid) killTree(child.pid);
});

const onWin32 = process.platform === 'win32';

describe.skipIf(!onWin32)('an error inside a row fails the whole snapshot (M7, CLM)', () => {
  // Select-Object turns an error inside a calculated property into a null value with exit 0, even
  // under `Stop` (seen on the VM); a blocked conversion must fail the script, so that the sweep
  // records a leak instead of seeing rows with no start time.
  for (const [name, script] of Object.entries(SCRIPTS)) {
    for (const mode of ['full', 'constrained']) {
      it(`${name}, ${mode} language mode: a creation time with no ToUniversalTime exits non-zero with no output`, () => {
        const run = powershell(
          [
            ...(mode === 'constrained' ? [CLM] : []),
            "$fake = @('' | Select-Object @{ Name = 'ProcessId'; Expression = { 7 } }, @{ Name = 'ParentProcessId'; Expression = { 4 } }, @{ Name = 'CreationDate'; Expression = { 'not a date' } }, @{ Name = 'ExecutablePath'; Expression = { $null } }, @{ Name = 'CommandLine'; Expression = { $null } })",
            'function Get-CimInstance { $fake }',
            script,
          ].join('; '),
        );
        expect(run.status).not.toBe(0);
        expect(run.stdout.toString('utf8').trim()).toBe('');
      }, 40_000);
    }
  }
});

describe.skipIf(!onWin32)('a failing process query fails the whole snapshot (M7, CLM)', () => {
  // A query blocked or denied by policy writes a non-terminating error; `Stop` turns it into a
  // failure. With `-ErrorAction SilentlyContinue` the script would print `[]` with exit 0, which
  // every consumer reads as "no processes" instead of a reported leak. The fake is an advanced
  // function, so a common `-ErrorAction` argument on the call is honoured as on the real cmdlet.
  for (const [name, script] of Object.entries(SCRIPTS)) {
    for (const mode of ['full', 'constrained']) {
      it(`${name}, ${mode} language mode: a Get-CimInstance error exits non-zero with no output`, () => {
        const run = powershell(
          [
            ...(mode === 'constrained' ? [CLM] : []),
            "function Get-CimInstance { [CmdletBinding()] param([string]$ClassName) Write-Error 'denied' }",
            script,
          ].join('; '),
        );
        expect(run.status).not.toBe(0);
        expect(run.stdout.toString('utf8').trim()).toBe('');
      }, 40_000);
    }
  }
});

describe.skipIf(!onWin32)(
  'a row with no creation time has no start time after a dated row (M7, CLM)',
  () => {
    // ForEach-Object runs every row in one scope: without the per-row `$st = $null` a row with no
    // CreationDate keeps the previous row's start, and a row with no start is never owned (D5, the
    // leftover check). In real snapshots only the first row (System Idle) has none.
    const PARSERS: Record<string, (text: string) => { pid: number; start: number | null }[]> = {
      [Object.keys(SCRIPTS)[0]!]: parseSnapshot,
      [Object.keys(SCRIPTS)[1]!]: parseWindowsSnapshot,
    };
    const row = (pid: number, date: string): string =>
      `('' | Select-Object @{ Name = 'ProcessId'; Expression = { ${pid} } }, @{ Name = 'ParentProcessId'; Expression = { 4 } }, @{ Name = 'CreationDate'; Expression = { ${date} } }, @{ Name = 'ExecutablePath'; Expression = { $null } }, @{ Name = 'CommandLine'; Expression = { $null } })`;
    for (const [name, script] of Object.entries(SCRIPTS)) {
      for (const mode of ['full', 'constrained']) {
        it(`${name}, ${mode} language mode: dated, undated, dated rows give a start, null, a start`, () => {
          const run = powershell(
            [
              ...(mode === 'constrained' ? [CLM] : []),
              `$fake = @(${row(100, "Get-Date -Date '2026-11-14T00:00:00'")}, ${row(7, '$null')}, ${row(101, "Get-Date -Date '2026-11-14T00:00:01'")})`,
              'function Get-CimInstance { $fake }',
              script,
            ].join('; '),
          );
          expect(run.status, run.stderr.slice(0, 400)).toBe(0);
          expectAscii(run.stdout);
          const rows = PARSERS[name]!(run.stdout.toString('utf8'));
          expect(rows.map((entry) => entry.pid)).toEqual([100, 7, 101]);
          const first = rows[0]!.start;
          expect(Number.isSafeInteger(first)).toBe(true);
          expect(rows.map((entry) => entry.start)).toEqual([first, null, first! + 1000]);
        }, 40_000);
      }
    }
  },
);

describe.skipIf(!onWin32)('winTree snapshot on Windows PowerShell (M7, CLM)', () => {
  it('under an in-session Constrained Language Mode it exits 0 with ASCII rows, this process among them', () => {
    const run = powershell(`${CLM}; ${SNAPSHOT_SCRIPT}`);
    expect(run.status, run.stderr.slice(0, 400)).toBe(0);
    expectAscii(run.stdout);
    const rows = parseSnapshot(run.stdout.toString('utf8'));
    expect(rows.length).toBeGreaterThan(10);
    const self = rows.find((row) => row.pid === process.pid);
    expect(self?.ppid).toBe(process.ppid);
    expect(Number.isSafeInteger(self?.start)).toBe(true);
  }, 40_000);

  it('the step 7 script fails under the same mode (control)', () => {
    const run = powershell(`${CLM}; ${STEP7_TREE_SCRIPT}`);
    expect(run.status).not.toBe(0);
    expect(run.stdout.toString('utf8').trim()).toBe('');
  }, 40_000);

  it('on the same process objects it prints byte for byte what the step 7 script printed', () => {
    const run = powershell(
      [
        '$all = @(CimCmdlets\\Get-CimInstance -ClassName Win32_Process)',
        'function Get-CimInstance { $all }',
        STEP7_TREE_SCRIPT,
        SNAPSHOT_SCRIPT,
      ].join('; '),
    );
    expect(run.status, run.stderr.slice(0, 400)).toBe(0);
    const [step7, now, ...rest] = lines(run.stdout);
    expect(rest).toEqual([]);
    expect(parseSnapshot(now!).length).toBeGreaterThan(10);
    expect(now).toBe(step7);
  }, 40_000);

  it('a creation time floors to the millisecond as ToUnixTimeMilliseconds does; none stays null', () => {
    // 2026-11-14 00:00 in ticks, a whole millisecond; the offsets are 100 ns ticks.
    const offsets = [0, 1, 4999, 5000, 9999, 10_000, 10_001, 19_999];
    const run = powershell(
      [
        '$base = [int64]639302400000000000',
        `$fake = @(foreach ($d in @(${offsets.join(', ')})) { [pscustomobject]@{ ProcessId = [uint32]100; ParentProcessId = [uint32]4; CreationDate = [datetime]::new($base + $d, 'Local') } }) + @([pscustomobject]@{ ProcessId = [uint32]7; ParentProcessId = [uint32]4; CreationDate = $null })`,
        'function Get-CimInstance { $fake }',
        STEP7_TREE_SCRIPT,
        SNAPSHOT_SCRIPT,
      ].join('; '),
    );
    expect(run.status, run.stderr.slice(0, 400)).toBe(0);
    const [step7, now] = lines(run.stdout);
    expect(now).toBe(step7);
    const starts = parseSnapshot(now!).map((row) => row.start);
    const first = starts[0]!;
    expect(starts).toEqual([
      first,
      first,
      first,
      first,
      first,
      first + 1,
      first + 1,
      first + 1,
      null,
    ]);
  }, 40_000);
});

describe.skipIf(!onWin32)('procs snapshot on Windows PowerShell (M7, CLM)', () => {
  it('under an in-session Constrained Language Mode it exits 0 with ASCII rows; a non-ASCII command line arrives intact', async () => {
    const marker = `mpclm${randomBytes(6).toString('hex')}-çğ€\u{1F600}`;
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', '--', marker], {
      stdio: 'ignore',
      windowsHide: true,
    });
    started.push(child);
    await new Promise((resolve) => child.once('spawn', resolve));
    const run = powershell(`${CLM}; ${WINDOWS_SNAPSHOT_SCRIPT}`);
    expect(run.status, run.stderr.slice(0, 400)).toBe(0);
    expectAscii(run.stdout);
    const rows = parseWindowsSnapshot(run.stdout.toString('utf8'));
    const row = rows.find((entry) => entry.pid === child.pid);
    expect(row?.ppid).toBe(process.pid);
    expect(row?.command).toContain(marker);
    expect(row?.exe?.toLowerCase()).toBe(process.execPath.toLowerCase());
    expect(Number.isSafeInteger(row?.start)).toBe(true);
  }, 40_000);

  it('the step 7 script fails under the same mode (control)', () => {
    const run = powershell(`${CLM}; ${STEP7_PROCS_SCRIPT}`);
    expect(run.status).not.toBe(0);
    expect(run.stdout.toString('utf8').trim()).toBe('');
  }, 40_000);

  it('on the same process objects it gives the rows the step 7 script gave, a non-ASCII command line included', async () => {
    const marker = `mpclm${randomBytes(6).toString('hex')}-\u00e9\ufeff\u0130\u0131\u212a\u{1F600}`;
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', '--', marker], {
      stdio: 'ignore',
      windowsHide: true,
    });
    started.push(child);
    await new Promise((resolve) => child.once('spawn', resolve));
    // The step 7 script first: its UTF-8 output encoding works only before the session's first output.
    const run = powershell(
      [
        '$all = @(CimCmdlets\\Get-CimInstance -ClassName Win32_Process)',
        'function Get-CimInstance { $all }',
        STEP7_PROCS_SCRIPT,
        WINDOWS_SNAPSHOT_SCRIPT,
      ].join('; '),
    );
    expect(run.status, run.stderr.slice(0, 400)).toBe(0);
    const [step7, now, ...rest] = lines(run.stdout);
    expect(rest).toEqual([]);
    expect([...now!].filter((char) => char > '~')).toEqual([]);
    const rows = parseWindowsSnapshot(now!);
    expect(rows.length).toBeGreaterThan(10);
    expect(rows.find((row) => row.pid === child.pid)?.command).toContain(marker);
    expect(rows).toEqual(parseWindowsSnapshot(step7!));
  }, 40_000);

  for (const mode of ['full', 'constrained']) {
    it(`escapes every character outside printable ASCII in a string (${mode} language mode)`, () => {
      const text =
        "'a' + [string][char]0xE7 + [string][char]0x20AC + [string][char]0xD83D + [string][char]0xDE00 + [string][char]1 + [string][char]9 + [string][char]0x7F + [string][char]0xA0 + [string][char]0xFEFF + [string][char]0x130 + [string][char]0x131 + [string][char]0x212A + '\"\\<z'";
      const run = powershell(
        [
          ...(mode === 'constrained' ? [CLM] : []),
          `$s = ${text}`,
          "$fake = @('' | Select-Object @{ Name = 'ProcessId'; Expression = { 7 } }, @{ Name = 'ParentProcessId'; Expression = { 4 } }, @{ Name = 'CreationDate'; Expression = { $null } }, @{ Name = 'ExecutablePath'; Expression = { $s } }, @{ Name = 'CommandLine'; Expression = { $null } })",
          'function Get-CimInstance { $fake }',
          WINDOWS_SNAPSHOT_SCRIPT,
        ].join('; '),
      );
      expect(run.status, run.stderr.slice(0, 400)).toBe(0);
      expectAscii(run.stdout);
      expect(parseWindowsSnapshot(run.stdout.toString('utf8'))).toEqual([
        {
          pid: 7,
          ppid: 4,
          pgid: null,
          start: null,
          exe: 'aç€\u{1F600}\u0001\t\u007f\u00a0\ufeff\u0130\u0131\u212a"\\<z',
          command: null,
        },
      ]);
    }, 40_000);

    it(`escapes a string whose only non-ASCII characters are at most U+00FF (${mode} language mode)`, () => {
      // Latin-1 only (a path with é, ç, ö, ü): a guard or split class that stops at U+00FF would
      // let these reach the console code page.
      const run = powershell(
        [
          ...(mode === 'constrained' ? [CLM] : []),
          "$s = 'a' + [string][char]0x80 + [string][char]0xA0 + [string][char]0xE9 + [string][char]0xFF + 'z'",
          "$fake = @('' | Select-Object @{ Name = 'ProcessId'; Expression = { 7 } }, @{ Name = 'ParentProcessId'; Expression = { 4 } }, @{ Name = 'CreationDate'; Expression = { $null } }, @{ Name = 'ExecutablePath'; Expression = { $s } }, @{ Name = 'CommandLine'; Expression = { $null } })",
          'function Get-CimInstance { $fake }',
          WINDOWS_SNAPSHOT_SCRIPT,
        ].join('; '),
      );
      expect(run.status, run.stderr.slice(0, 400)).toBe(0);
      expectAscii(run.stdout);
      expect(parseWindowsSnapshot(run.stdout.toString('utf8'))).toEqual([
        { pid: 7, ppid: 4, pgid: null, start: null, exe: 'a\u0080 éÿz', command: null },
      ]);
    }, 40_000);

    it(`escapes a string whose only character outside printable ASCII is U+007F (${mode} language mode)`, () => {
      // DEL alone: a guard that starts at U+0080 would let it reach stdout unescaped.
      const run = powershell(
        [
          ...(mode === 'constrained' ? [CLM] : []),
          "$s = 'a' + [string][char]0x7F + 'z'",
          "$fake = @('' | Select-Object @{ Name = 'ProcessId'; Expression = { 7 } }, @{ Name = 'ParentProcessId'; Expression = { 4 } }, @{ Name = 'CreationDate'; Expression = { $null } }, @{ Name = 'ExecutablePath'; Expression = { $s } }, @{ Name = 'CommandLine'; Expression = { $null } })",
          'function Get-CimInstance { $fake }',
          WINDOWS_SNAPSHOT_SCRIPT,
        ].join('; '),
      );
      expect(run.status, run.stderr.slice(0, 400)).toBe(0);
      expectAscii(run.stdout);
      expect(parseWindowsSnapshot(run.stdout.toString('utf8'))).toEqual([
        { pid: 7, ppid: 4, pgid: null, start: null, exe: 'a\u007fz', command: null },
      ]);
    }, 40_000);
  }
});
