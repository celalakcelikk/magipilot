// R1, R2 (docs/plans/phase-5-windows.md §5.3, D1, D2): finding the CLI on Windows without a shell.
// Pure suites on a fake, case-insensitive tree that records every call, so each rule of the
// resolver fails on its own on every OS (T6, A8). The shim texts are written here, with explicit
// `\r\n`, from npm's two templates as step 0 measured them (M15; E-e: no `.cmd` fixture is
// tracked). The real resolver on the Windows VM (A14) is test/machine/cliResolve.machine.test.ts,
// outside `npm test`.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CliResolver,
  MAX_SHIM_BYTES,
  nodeCliFs,
  resolveCliCommand,
  type CliFs,
  type CliResolution,
} from '../../src/core/process/cliResolve';

// --- npm's two shim templates (cmd-shim 7.0.0, M15) --------------------------------------------

const HEAD =
  '@ECHO off\r\n' +
  'GOTO start\r\n' +
  ':find_dp0\r\n' +
  'SET dp0=%~dp0\r\n' +
  'EXIT /b\r\n' +
  ':start\r\n' +
  'SETLOCAL\r\n' +
  'CALL :find_dp0\r\n';

/** The short form: a target with no shebang (Claude's `claude.exe`). */
const shortShim = (target: string): string => `${HEAD}"%dp0%\\${target}"   %*\r\n`;

/** The node form: a target with the shebang `#!/usr/bin/env node` (Codex's `codex.js`). */
const nodeShim = (target: string): string =>
  HEAD +
  '\r\n' +
  'IF EXIST "%dp0%\\node.exe" (\r\n' +
  '  SET "_prog=%dp0%\\node.exe"\r\n' +
  ') ELSE (\r\n' +
  '  SET "_prog=node"\r\n' +
  '  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n' +
  ')\r\n' +
  '\r\n' +
  `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*\r\n`;

const CLAUDE_PROJECT_TARGET = '..\\@anthropic-ai\\claude-code\\bin\\claude.exe';
const CLAUDE_GLOBAL_TARGET = 'node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
const CODEX_GLOBAL_TARGET = 'node_modules\\@openai\\codex\\bin\\codex.js';
const CODEX_PROJECT_TARGET = '..\\@openai\\codex\\bin\\codex.js';

// --- the fake machine ----------------------------------------------------------------------------

const HOME = 'C:\\Users\\USER';
const APPDATA = `${HOME}\\AppData\\Roaming`;
const LOCALAPPDATA = `${HOME}\\AppData\\Local`;
const NPM = `${APPDATA}\\npm`;
const WINDOWS_APPS = `${LOCALAPPDATA}\\Microsoft\\WindowsApps`;
const LOCAL_BIN = `${HOME}\\.local\\bin`;
const CODEX_STANDALONE = `${LOCALAPPDATA}\\Programs\\OpenAI\\Codex\\bin`;

const PE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
/** The 500-byte text that `npm install --ignore-scripts` leaves as `claude.exe` (M6). */
const NOT_PE = Buffer.from(
  'echo "Error: claude native binary not installed." >&2\nexit 1\n'.padEnd(500, '#'),
);

function vendorExe(packageFolder: string, arch: 'arm64' | 'x64'): string {
  const triple = arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  return `${packageFolder}\\vendor\\${triple}\\bin\\codex.exe`;
}
const CODEX_PACKAGE = `${NPM}\\node_modules\\@openai\\codex`;
const NESTED_CODEX = vendorExe(
  `${CODEX_PACKAGE}\\node_modules\\@openai\\codex-win32-arm64`,
  'arm64',
);
const HOISTED_CODEX = vendorExe(`${NPM}\\node_modules\\@openai\\codex-win32-arm64`, 'arm64');
const IN_PACKAGE_CODEX = vendorExe(CODEX_PACKAGE, 'arm64');

interface Call {
  op: 'stat' | 'read';
  path: string;
  max?: number;
}

/** A case-insensitive file tree; folders exist wherever a file lies below them. */
class FakeTree implements CliFs {
  readonly calls: Call[] = [];
  private readonly files = new Map<string, Buffer>();
  /** The content `read` gives for a path instead of the file's (a file that changed after stat). */
  readonly readOverride = new Map<string, Buffer>();

  add(path: string, content: string | Buffer): this {
    this.files.set(
      path.toLowerCase(),
      typeof content === 'string' ? Buffer.from(content) : content,
    );
    return this;
  }

  stat(path: string): { isFile: boolean } | undefined {
    this.calls.push({ op: 'stat', path });
    const key = path.toLowerCase();
    if (this.files.has(key)) return { isFile: true };
    for (const file of this.files.keys()) {
      if (file.startsWith(`${key}\\`)) return { isFile: false };
    }
    return undefined;
  }

  read(path: string, maxBytes: number): Uint8Array | undefined {
    this.calls.push({ op: 'read', path, max: maxBytes });
    const content = this.readOverride.get(path.toLowerCase()) ?? this.files.get(path.toLowerCase());
    return content?.subarray(0, maxBytes);
  }
}

const trees: FakeTree[] = [];
function tree(): FakeTree {
  const fake = new FakeTree();
  trees.push(fake);
  return fake;
}

/** A8, on every fake of every test: what the resolver may open, and how much of it. */
afterEach(() => {
  for (const fake of trees.splice(0)) {
    for (const call of fake.calls) {
      expect(call.path, `${call.op} ${call.path}`).toMatch(/^[A-Za-z]:\\/);
      if (call.op !== 'read') continue;
      expect(call.path, `read ${call.path}`).toMatch(/\.(?:exe|cmd)$/i);
      expect(call.max!, `read ${call.path}`).toBeLessThanOrEqual(4096);
      if (/\.exe$/i.test(call.path)) expect(call.max, `read ${call.path}`).toBe(2);
    }
  }
});

const BASE_ENV: NodeJS.ProcessEnv = {
  USERPROFILE: HOME,
  APPDATA,
  LOCALAPPDATA,
  Path: 'C:\\Windows\\system32;C:\\Windows',
};

function resolveOn(
  fake: FakeTree,
  configured: string,
  env: NodeJS.ProcessEnv = BASE_ENV,
  arch = 'arm64',
): CliResolution {
  return resolveCliCommand(configured, { platform: 'win32', env, arch, fs: fake });
}

function networkCalls(fake: FakeTree): Call[] {
  return fake.calls.filter((call) => /^[\\/]{2}|^file:/i.test(call.path));
}

// --- tests ---------------------------------------------------------------------------------------

describe("cliResolve: the shim templates of the tests are npm's (M15)", () => {
  it('the Claude project shim is 150 bytes and the Codex global shim 341 bytes, with CRLF only', () => {
    const claude = shortShim(CLAUDE_PROJECT_TARGET);
    const codex = nodeShim(CODEX_GLOBAL_TARGET);
    expect(Buffer.byteLength(claude)).toBe(150);
    expect(Buffer.byteLength(codex)).toBe(341);
    expect(claude.split('\r\n')).toHaveLength(10);
    expect(codex.split('\r\n')).toHaveLength(18);
    expect(claude.replaceAll('\r\n', '')).not.toMatch(/[\r\n]/);
    expect(codex.replaceAll('\r\n', '')).not.toMatch(/[\r\n]/);
  });
});

describe('cliResolve: POSIX returns the input first (R1)', () => {
  for (const platform of ['darwin', 'linux'] as const) {
    it(`${platform}: the configured string comes back unchanged, with no file-system call and no env read`, () => {
      const fs: CliFs = {
        stat: () => {
          throw new Error('stat on POSIX');
        },
        read: () => {
          throw new Error('read on POSIX');
        },
      };
      const env: NodeJS.ProcessEnv = new Proxy(
        {},
        {
          get: () => {
            throw new Error('env read on POSIX');
          },
          ownKeys: () => {
            throw new Error('env keys on POSIX');
          },
        },
      );
      for (const configured of [
        'claude',
        'codex',
        '/opt/bin/claude',
        '\\\\evil\\share\\claude.exe',
        'C:\\x\\codex.cmd',
        'run.bat',
        '',
      ]) {
        expect(resolveCliCommand(configured, { platform, env, arch: 'arm64', fs })).toEqual({
          ok: true,
          command: configured,
        });
      }
    });
  }
});

describe('cliResolve: a bare name on PATH (D2)', () => {
  it('finds <name>.exe in a PATH folder, read as `Path`, and checks its MZ bytes', () => {
    const fake = tree().add('C:\\tools\\claude.exe', PE);
    const result = resolveOn(fake, 'claude', { ...BASE_ENV, Path: 'C:\\tools;C:\\Windows' });
    expect(result).toEqual({ ok: true, command: 'C:\\tools\\claude.exe', source: 'path' });
    expect(fake.calls.filter((call) => call.op === 'read')).toEqual([
      { op: 'read', path: 'C:\\tools\\claude.exe', max: 2 },
    ]);
  });

  it('reads the PATH key in any case (PATH, path)', () => {
    for (const key of ['PATH', 'path', 'pAtH']) {
      const fake = tree().add('C:\\tools\\codex.exe', PE);
      const env = { USERPROFILE: HOME, [key]: 'C:\\tools' };
      expect(resolveOn(fake, 'codex', env), key).toEqual({
        ok: true,
        command: 'C:\\tools\\codex.exe',
        source: 'path',
      });
    }
  });

  it('takes the first PATH folder that has the name, in PATH order', () => {
    const fake = tree().add('C:\\a\\claude.exe', PE).add('C:\\b\\claude.exe', PE);
    expect(resolveOn(fake, 'claude', { Path: 'C:\\b;C:\\a' })).toMatchObject({
      command: 'C:\\b\\claude.exe',
    });
    expect(resolveOn(fake, 'claude', { Path: 'C:\\a;C:\\b' })).toMatchObject({
      command: 'C:\\a\\claude.exe',
    });
  });

  it('prefers <name>.exe over <name>.cmd in the same folder', () => {
    const fake = tree()
      .add('C:\\tools\\claude.cmd', shortShim('other\\claude.exe'))
      .add('C:\\tools\\claude.exe', PE);
    expect(resolveOn(fake, 'claude', { Path: 'C:\\tools' })).toEqual({
      ok: true,
      command: 'C:\\tools\\claude.exe',
      source: 'path',
    });
    expect(fake.calls.some((call) => /\.cmd$/i.test(call.path))).toBe(false);
  });

  it("prefers PATH over the installers' known folders", () => {
    const fake = tree().add(`${LOCAL_BIN}\\claude.exe`, PE).add('C:\\tools\\claude.exe', PE);
    expect(resolveOn(fake, 'claude', { ...BASE_ENV, Path: 'C:\\tools' })).toEqual({
      ok: true,
      command: 'C:\\tools\\claude.exe',
      source: 'path',
    });
  });

  it('skips the WindowsApps alias folder, in any case and with a trailing separator', () => {
    for (const folder of [WINDOWS_APPS, `${WINDOWS_APPS}\\`, WINDOWS_APPS.toUpperCase()]) {
      const fake = tree()
        .add(`${WINDOWS_APPS}\\claude.exe`, PE)
        .add(`${LOCAL_BIN}\\claude.exe`, PE);
      expect(resolveOn(fake, 'claude', { ...BASE_ENV, Path: folder }), folder).toEqual({
        ok: true,
        command: `${LOCAL_BIN}\\claude.exe`,
        source: 'known-location',
      });
      expect(fake.calls.some((call) => /windowsapps/i.test(call.path))).toBe(false);
    }
  });

  it('skips PATH entries that are not drive-letter folders, with no call naming them', () => {
    const fake = tree().add('C:\\tools\\claude.exe', PE);
    const entries = [
      'bin',
      '.\\bin',
      '..\\bin',
      'C:bin',
      '\\bin',
      '%SystemRoot%\\system32',
      '"C:\\quoted"',
      '',
      ' ',
    ];
    const result = resolveOn(fake, 'claude', { Path: [...entries, 'C:\\tools'].join(';') });
    expect(result).toEqual({ ok: true, command: 'C:\\tools\\claude.exe', source: 'path' });
    expect(fake.calls.map((call) => call.path)).toEqual([
      'C:\\tools\\claude.exe',
      'C:\\tools\\claude.exe',
    ]);
  });

  it('a network PATH entry is skipped with 0 calls (A8)', () => {
    const entries = [
      '\\\\evil\\share\\bin',
      '//evil/share/bin',
      '\\\\?\\UNC\\evil\\share\\bin',
      '\\\\?\\C:\\tools',
      '\\\\.\\C:\\tools',
      '\\\\wsl.localhost\\Ubuntu\\usr\\bin',
    ];
    for (const entry of entries) {
      const fake = tree().add('C:\\tools\\claude.exe', PE);
      expect(resolveOn(fake, 'claude', { Path: entry }), entry).toEqual({
        ok: false,
        reason: 'not-found',
      });
      expect(networkCalls(fake), entry).toEqual([]);
      expect(fake.calls, entry).toEqual([]);
    }
  });

  it("finds npm's Codex shim on PATH and starts its nested vendor exe, never the script (seen on the VM)", () => {
    const fake = tree()
      .add(`${NPM}\\codex.cmd`, nodeShim(CODEX_GLOBAL_TARGET))
      .add(`${CODEX_PACKAGE}\\bin\\codex.js`, '#!/usr/bin/env node\n')
      .add(NESTED_CODEX, PE);
    expect(resolveOn(fake, 'codex', { ...BASE_ENV, Path: `C:\\Windows;${NPM}` })).toEqual({
      ok: true,
      command: NESTED_CODEX,
      source: 'path-shim',
    });
    expect(fake.calls.filter((call) => call.op === 'read')).toEqual([
      { op: 'read', path: `${NPM}\\codex.cmd`, max: MAX_SHIM_BYTES },
      { op: 'read', path: NESTED_CODEX, max: 2 },
    ]);
    expect(fake.calls.some((call) => /codex\.js$/i.test(call.path))).toBe(false);
  });

  it('Codex: the hoisted and the in-package layouts, after the nested one (from source)', () => {
    const hoisted = tree()
      .add(`${NPM}\\codex.cmd`, nodeShim(CODEX_GLOBAL_TARGET))
      .add(HOISTED_CODEX, PE)
      .add(IN_PACKAGE_CODEX, PE);
    expect(resolveOn(hoisted, 'codex', { Path: NPM })).toMatchObject({ command: HOISTED_CODEX });
    const inPackage = tree()
      .add(`${NPM}\\codex.cmd`, nodeShim(CODEX_GLOBAL_TARGET))
      .add(IN_PACKAGE_CODEX, PE);
    expect(resolveOn(inPackage, 'codex', { Path: NPM })).toMatchObject({
      command: IN_PACKAGE_CODEX,
    });
    const nested = tree()
      .add(`${NPM}\\codex.cmd`, nodeShim(CODEX_GLOBAL_TARGET))
      .add(NESTED_CODEX, PE)
      .add(HOISTED_CODEX, PE);
    expect(resolveOn(nested, 'codex', { Path: NPM })).toMatchObject({ command: NESTED_CODEX });
  });

  it('Codex: the vendor exe follows the architecture, and an unknown one finds nothing', () => {
    const x64 = vendorExe(`${CODEX_PACKAGE}\\node_modules\\@openai\\codex-win32-x64`, 'x64');
    const fake = tree().add(`${NPM}\\codex.cmd`, nodeShim(CODEX_GLOBAL_TARGET)).add(x64, PE);
    expect(resolveOn(fake, 'codex', { Path: NPM }, 'x64')).toMatchObject({ command: x64 });
    expect(resolveOn(fake, 'codex', { Path: NPM }, 'arm64')).toEqual({
      ok: false,
      reason: 'not-found',
    });
    expect(resolveOn(fake, 'codex', { Path: NPM }, 'ia32')).toEqual({
      ok: false,
      reason: 'not-found',
    });
  });

  it("Codex from a project's node_modules\\.bin (the `..\\` target)", () => {
    const bin = 'C:\\proj\\node_modules\\.bin';
    const exe = vendorExe('C:\\proj\\node_modules\\@openai\\codex-win32-arm64', 'arm64');
    const fake = tree().add(`${bin}\\codex.cmd`, nodeShim(CODEX_PROJECT_TARGET)).add(exe, PE);
    expect(resolveOn(fake, 'codex', { Path: bin })).toEqual({
      ok: true,
      command: exe,
      source: 'path-shim',
    });
  });

  it('a short-form shim on PATH starts its exe (source path-shim)', () => {
    const bin = 'C:\\proj\\node_modules\\.bin';
    const exe = 'C:\\proj\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
    const fake = tree().add(`${bin}\\claude.cmd`, shortShim(CLAUDE_PROJECT_TARGET)).add(exe, PE);
    expect(resolveOn(fake, 'claude', { Path: bin })).toEqual({
      ok: true,
      command: exe,
      source: 'path-shim',
    });
  });

  it('the first file found decides: a refused one ends the search', () => {
    const fake = tree().add('C:\\a\\claude.exe', NOT_PE).add('C:\\b\\claude.exe', PE);
    expect(resolveOn(fake, 'claude', { Path: 'C:\\a;C:\\b' })).toEqual({
      ok: false,
      reason: 'not-executable',
    });
    const shim = tree()
      .add('C:\\a\\claude.cmd', `${shortShim(CLAUDE_PROJECT_TARGET)}REM\r\n`)
      .add('C:\\b\\claude.exe', PE);
    expect(resolveOn(shim, 'claude', { Path: 'C:\\a;C:\\b' })).toEqual({
      ok: false,
      reason: 'unsupported-launcher',
    });
    // Codex's vendor candidates too: a nested exe that is not a PE file is not passed over.
    const vendor = tree()
      .add(`${NPM}\\codex.cmd`, nodeShim(CODEX_GLOBAL_TARGET))
      .add(NESTED_CODEX, NOT_PE)
      .add(HOISTED_CODEX, PE)
      .add(IN_PACKAGE_CODEX, PE);
    expect(resolveOn(vendor, 'codex', { Path: NPM })).toEqual({
      ok: false,
      reason: 'not-executable',
    });
  });

  it('a name that is not a default searches PATH only, never the known folders', () => {
    const fake = tree().add(`${LOCAL_BIN}\\mytool.exe`, PE).add(`${LOCAL_BIN}\\claude.exe`, PE);
    expect(resolveOn(fake, 'mytool')).toEqual({ ok: false, reason: 'not-found' });
    expect(
      fake.calls.every((call) => !call.path.toLowerCase().startsWith(HOME.toLowerCase())),
    ).toBe(true);
  });

  it('a bare name with .exe or .cmd looks only for that kind; another extension is refused', () => {
    const fake = tree().add('C:\\tools\\claude.exe', PE).add('C:\\tools\\codex.cmd', 'x');
    expect(resolveOn(fake, 'claude.exe', { Path: 'C:\\tools' })).toMatchObject({
      command: 'C:\\tools\\claude.exe',
    });
    expect(resolveOn(fake, 'claude.cmd', { Path: 'C:\\tools' })).toEqual({
      ok: false,
      reason: 'not-found',
    });
    const before = fake.calls.length;
    // A wildcard, a quote, `<` or a control character in a bare name: no file is looked up.
    for (const name of [
      'claude.bat',
      'claude.ps1',
      'claude.js',
      'claude.com',
      'my.tool',
      'cl*de',
      'cl?ude',
      'claude"',
      'cl<de',
      'cl\u0001aude',
      'cl*de.exe',
    ]) {
      expect(resolveOn(fake, name, { Path: 'C:\\tools' }), name).toEqual({
        ok: false,
        reason: 'unsupported-type',
      });
    }
    expect(fake.calls).toHaveLength(before);
  });

  it('nothing anywhere gives not-found', () => {
    const fake = tree();
    expect(resolveOn(fake, 'claude')).toEqual({ ok: false, reason: 'not-found' });
    expect(resolveOn(fake, 'codex')).toEqual({ ok: false, reason: 'not-found' });
  });
});

describe("cliResolve: the installers' known folders (R1)", () => {
  it('Claude: %USERPROFILE%\\.local\\bin\\claude.exe (seen on the VM)', () => {
    const fake = tree().add(`${LOCAL_BIN}\\claude.exe`, PE);
    expect(resolveOn(fake, 'claude')).toEqual({
      ok: true,
      command: `${LOCAL_BIN}\\claude.exe`,
      source: 'known-location',
    });
  });

  it("Claude: npm's global shim, short form with a node_modules\\ target (from source)", () => {
    const exe = `${NPM}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
    const fake = tree().add(`${NPM}\\claude.cmd`, shortShim(CLAUDE_GLOBAL_TARGET)).add(exe, PE);
    expect(resolveOn(fake, 'claude')).toEqual({ ok: true, command: exe, source: 'known-location' });
  });

  it("Claude: npm's package exe without its shim (from source)", () => {
    const exe = `${NPM}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
    const fake = tree().add(exe, PE);
    expect(resolveOn(fake, 'claude')).toEqual({ ok: true, command: exe, source: 'known-location' });
  });

  it("Claude: the native installer's exe comes before npm's shim", () => {
    const exe = `${NPM}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
    const fake = tree()
      .add(`${NPM}\\claude.cmd`, shortShim(CLAUDE_GLOBAL_TARGET))
      .add(exe, PE)
      .add(`${LOCAL_BIN}\\claude.exe`, PE);
    expect(resolveOn(fake, 'claude')).toMatchObject({ command: `${LOCAL_BIN}\\claude.exe` });
  });

  it('Claude: a refused npm shim ends the search before the package exe (first found decides)', () => {
    const exe = `${NPM}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
    const fake = tree().add(`${NPM}\\claude.cmd`, 'x').add(exe, PE);
    expect(resolveOn(fake, 'claude')).toEqual({ ok: false, reason: 'unsupported-launcher' });
    expect(fake.calls.some((call) => call.op === 'read' && call.path === exe)).toBe(false);
  });

  it("Codex: the standalone installer's folder, then npm's shim (from source; the shim seen)", () => {
    const standalone = tree()
      .add(`${CODEX_STANDALONE}\\codex.exe`, PE)
      .add(`${NPM}\\codex.cmd`, nodeShim(CODEX_GLOBAL_TARGET))
      .add(NESTED_CODEX, PE);
    expect(resolveOn(standalone, 'codex')).toEqual({
      ok: true,
      command: `${CODEX_STANDALONE}\\codex.exe`,
      source: 'known-location',
    });
    const npm = tree()
      .add(`${NPM}\\codex.cmd`, nodeShim(CODEX_GLOBAL_TARGET))
      .add(NESTED_CODEX, PE);
    expect(resolveOn(npm, 'codex')).toEqual({
      ok: true,
      command: NESTED_CODEX,
      source: 'known-location',
    });
  });

  it('a known exe that is not a PE file is refused (the --ignore-scripts placeholder, M6)', () => {
    const fake = tree().add(`${LOCAL_BIN}\\claude.exe`, NOT_PE);
    expect(resolveOn(fake, 'claude')).toEqual({ ok: false, reason: 'not-executable' });
  });

  it('a network profile root is skipped with 0 calls (A8)', () => {
    const roots = ['\\\\evil\\home\\USER', '//evil/home/USER', '\\\\?\\UNC\\evil\\home', 'home'];
    for (const root of roots) {
      const fake = tree().add(`${LOCAL_BIN}\\claude.exe`, PE).add(`${NPM}\\codex.cmd`, 'x');
      const env = { USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, Path: '' };
      expect(resolveOn(fake, 'claude', env), root).toEqual({ ok: false, reason: 'not-found' });
      expect(resolveOn(fake, 'codex', env), root).toEqual({ ok: false, reason: 'not-found' });
      expect(fake.calls, root).toEqual([]);
    }
  });

  it('a profile variable in another case is still read', () => {
    const fake = tree().add(`${LOCAL_BIN}\\claude.exe`, PE);
    expect(resolveOn(fake, 'claude', { userprofile: HOME })).toMatchObject({
      source: 'known-location',
    });
  });

  it('a bare name with .exe or .cmd takes only that kind from the known folders too', () => {
    const claudeExe = `${NPM}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
    const nativeClaude = tree().add(`${LOCAL_BIN}\\claude.exe`, PE);
    expect(resolveOn(nativeClaude, 'claude.cmd')).toEqual({ ok: false, reason: 'not-found' });
    expect(resolveOn(nativeClaude, 'claude.exe')).toEqual({
      ok: true,
      command: `${LOCAL_BIN}\\claude.exe`,
      source: 'known-location',
    });

    // Both installers present: `.cmd` passes over the native exe and takes npm's shim.
    const bothClaude = tree()
      .add(`${LOCAL_BIN}\\claude.exe`, PE)
      .add(`${NPM}\\claude.cmd`, shortShim(CLAUDE_GLOBAL_TARGET))
      .add(claudeExe, PE);
    expect(resolveOn(bothClaude, 'claude.cmd')).toEqual({
      ok: true,
      command: claudeExe,
      source: 'known-location',
    });

    // npm's Claude only: `.exe` finds the package exe itself and never opens the shim.
    const npmClaude = tree()
      .add(`${NPM}\\claude.cmd`, shortShim(CLAUDE_GLOBAL_TARGET))
      .add(claudeExe, PE);
    expect(resolveOn(npmClaude, 'claude.exe')).toEqual({
      ok: true,
      command: claudeExe,
      source: 'known-location',
    });
    expect(npmClaude.calls.some((call) => /\.cmd$/i.test(call.path))).toBe(false);

    const standaloneCodex = tree().add(`${CODEX_STANDALONE}\\codex.exe`, PE);
    expect(resolveOn(standaloneCodex, 'codex.cmd')).toEqual({ ok: false, reason: 'not-found' });
    expect(resolveOn(standaloneCodex, 'codex.exe')).toEqual({
      ok: true,
      command: `${CODEX_STANDALONE}\\codex.exe`,
      source: 'known-location',
    });

    const npmCodex = tree()
      .add(`${NPM}\\codex.cmd`, nodeShim(CODEX_GLOBAL_TARGET))
      .add(NESTED_CODEX, PE);
    expect(resolveOn(npmCodex, 'codex.exe')).toEqual({ ok: false, reason: 'not-found' });
    expect(npmCodex.calls.some((call) => /\.cmd$/i.test(call.path))).toBe(false);
    expect(resolveOn(npmCodex, 'codex.cmd')).toEqual({
      ok: true,
      command: NESTED_CODEX,
      source: 'known-location',
    });
  });

  it('the default names reach the known folders in any letter case', () => {
    const fake = tree()
      .add(`${LOCAL_BIN}\\claude.exe`, PE)
      .add(`${CODEX_STANDALONE}\\codex.exe`, PE);
    for (const name of ['Claude', 'CLAUDE', 'Claude.EXE']) {
      expect(resolveOn(fake, name), name).toEqual({
        ok: true,
        command: `${LOCAL_BIN}\\claude.exe`,
        source: 'known-location',
      });
    }
    for (const name of ['Codex', 'CODEX', 'CODEX.Exe']) {
      expect(resolveOn(fake, name), name).toEqual({
        ok: true,
        command: `${CODEX_STANDALONE}\\codex.exe`,
        source: 'known-location',
      });
    }
    const npmCodex = tree()
      .add(`${NPM}\\codex.cmd`, nodeShim(CODEX_GLOBAL_TARGET))
      .add(NESTED_CODEX, PE);
    expect(resolveOn(npmCodex, 'CODEX.CMD')).toEqual({
      ok: true,
      command: NESTED_CODEX,
      source: 'known-location',
    });
  });
});

describe('cliResolve: an explicit setting (D2)', () => {
  it('a drive-letter .exe that is a PE file is started as written (source setting)', () => {
    const fake = tree().add('D:\\Tools\\Claude\\claude.exe', PE);
    for (const configured of ['D:\\Tools\\Claude\\claude.exe', 'D:/Tools/Claude/claude.exe']) {
      expect(resolveOn(fake, configured), configured).toEqual({
        ok: true,
        command: 'D:\\Tools\\Claude\\claude.exe',
        source: 'setting',
      });
    }
  });

  it('a network setting gives network-path with 0 calls (A8)', () => {
    for (const configured of [
      '\\\\evil\\share\\claude.exe',
      '//evil/share/claude.exe',
      '\\\\?\\UNC\\evil\\share\\claude.exe',
      '\\\\?\\C:\\tools\\claude.exe',
      '\\\\.\\C:\\tools\\claude.exe',
      '\\/evil/share/claude.exe',
      'file://evil/share/claude.exe',
      '\\\\evil\\share\\codex.cmd',
    ]) {
      const fake = tree();
      expect(resolveOn(fake, configured), configured).toEqual({
        ok: false,
        reason: 'network-path',
      });
      expect(fake.calls, configured).toEqual([]);
    }
  });

  it('a relative setting gives relative-path with 0 calls', () => {
    for (const configured of [
      'bin\\claude.exe',
      '.\\claude.exe',
      '..\\claude.exe',
      'C:claude.exe',
      '\\tools\\claude.exe',
      'tools/claude.exe',
    ]) {
      const fake = tree().add('C:\\tools\\claude.exe', PE);
      expect(resolveOn(fake, configured), configured).toEqual({
        ok: false,
        reason: 'relative-path',
      });
      expect(fake.calls, configured).toEqual([]);
    }
  });

  it('a script or any other type gives unsupported-type with 0 calls', () => {
    for (const configured of [
      'C:\\tools\\claude.bat',
      'C:\\tools\\claude.ps1',
      'C:\\tools\\claude.js',
      'C:\\tools\\claude.com',
      'C:\\tools\\claude',
      'C:\\tools\\claude.exe.',
      'C:\\tools\\claude.exe ',
      'C:\\tools\\run.bat:x.exe',
      'C:\\tools\\claude.exe::$DATA',
      'C:\\tools\\cl*de.exe',
    ]) {
      const fake = tree().add('C:\\tools\\claude.exe', PE);
      expect(resolveOn(fake, configured), configured).toEqual({
        ok: false,
        reason: 'unsupported-type',
      });
      expect(fake.calls, configured).toEqual([]);
    }
  });

  it('an .exe that is not a PE file gives not-executable after a 2-byte read', () => {
    for (const content of [
      NOT_PE,
      Buffer.from('M'),
      Buffer.from(''),
      Buffer.from('ZM'),
      Buffer.from('MA'),
      Buffer.from('AZ'),
    ]) {
      const fake = tree().add('C:\\tools\\claude.exe', content);
      expect(resolveOn(fake, 'C:\\tools\\claude.exe')).toEqual({
        ok: false,
        reason: 'not-executable',
      });
      expect(fake.calls).toEqual([
        { op: 'stat', path: 'C:\\tools\\claude.exe' },
        { op: 'read', path: 'C:\\tools\\claude.exe', max: 2 },
      ]);
    }
  });

  it('a missing file or a folder named like one gives not-found', () => {
    const fake = tree().add('C:\\tools\\claude.exe\\inner.txt', 'x');
    expect(resolveOn(fake, 'C:\\tools\\claude.exe')).toEqual({ ok: false, reason: 'not-found' });
    expect(resolveOn(fake, 'C:\\none\\claude.exe')).toEqual({ ok: false, reason: 'not-found' });
    expect(fake.calls.some((call) => call.op === 'read')).toBe(false);
  });

  it("Claude's npm .cmd (M15, project layout) starts the exe it names", () => {
    const shim = 'C:\\scratch\\npmclaude\\node_modules\\.bin\\claude.cmd';
    const exe = 'C:\\scratch\\npmclaude\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
    const fake = tree().add(shim, shortShim(CLAUDE_PROJECT_TARGET)).add(exe, PE);
    expect(resolveOn(fake, shim)).toEqual({ ok: true, command: exe, source: 'setting' });
    expect(fake.calls).toEqual([
      { op: 'stat', path: shim },
      { op: 'read', path: shim, max: MAX_SHIM_BYTES },
      { op: 'stat', path: exe },
      { op: 'read', path: exe, max: 2 },
    ]);
  });

  it("npm's Codex .cmd as the setting starts the vendor exe", () => {
    const fake = tree()
      .add(`${NPM}\\codex.cmd`, nodeShim(CODEX_GLOBAL_TARGET))
      .add(NESTED_CODEX, PE);
    expect(resolveOn(fake, `${NPM}\\codex.cmd`)).toEqual({
      ok: true,
      command: NESTED_CODEX,
      source: 'setting',
    });
  });

  it('the exe a shim names must be a PE file too', () => {
    const shim = 'C:\\p\\node_modules\\.bin\\claude.cmd';
    const exe = 'C:\\p\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
    const fake = tree().add(shim, shortShim(CLAUDE_PROJECT_TARGET)).add(exe, NOT_PE);
    expect(resolveOn(fake, shim)).toEqual({ ok: false, reason: 'not-executable' });
    const missing = tree().add(shim, shortShim(CLAUDE_PROJECT_TARGET));
    expect(resolveOn(missing, shim)).toEqual({ ok: false, reason: 'not-found' });
  });
});

describe("cliResolve: a .cmd must equal one of npm's templates byte for byte (D1)", () => {
  const SHIM = 'C:\\p\\node_modules\\.bin\\x.cmd';
  const CLAUDE_EXE = 'C:\\p\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
  const CODEX_SHIM = `${NPM}\\codex.cmd`;

  function refused(text: string | Buffer, shim = SHIM): void {
    const fake = tree()
      .add(shim, text)
      .add(CLAUDE_EXE, PE)
      .add(NESTED_CODEX, PE)
      .add('C:\\evil.exe', PE)
      .add('C:\\p\\evil.exe', PE);
    expect(resolveOn(fake, shim), JSON.stringify(text.toString())).toEqual({
      ok: false,
      reason: 'unsupported-launcher',
    });
    expect(
      fake.calls.filter((call) => call.path.toLowerCase() !== shim.toLowerCase()),
      JSON.stringify(text.toString()),
    ).toEqual([]);
  }

  it('the exact texts are accepted (the control for every case below)', () => {
    const fake = tree().add(SHIM, shortShim(CLAUDE_PROJECT_TARGET)).add(CLAUDE_EXE, PE);
    expect(resolveOn(fake, SHIM)).toMatchObject({ ok: true, command: CLAUDE_EXE });
    const codex = tree().add(CODEX_SHIM, nodeShim(CODEX_GLOBAL_TARGET)).add(NESTED_CODEX, PE);
    expect(resolveOn(codex, CODEX_SHIM)).toMatchObject({ ok: true, command: NESTED_CODEX });
  });

  it('refuses line ends other than CRLF', () => {
    refused(shortShim(CLAUDE_PROJECT_TARGET).replaceAll('\r\n', '\n'));
    refused(shortShim(CLAUDE_PROJECT_TARGET).replace('GOTO start\r\n', 'GOTO start\n'));
    refused(shortShim(CLAUDE_PROJECT_TARGET).slice(0, -2));
    refused(nodeShim(CODEX_GLOBAL_TARGET).replaceAll('\r\n', '\n'), CODEX_SHIM);
  });

  it('refuses an extra line, a missing line, one changed byte and changed spacing', () => {
    const claude = shortShim(CLAUDE_PROJECT_TARGET);
    refused(`${claude}calc.exe\r\n`);
    refused(`REM\r\n${claude}`);
    refused(claude.replace('SETLOCAL\r\n', ''));
    refused(claude.replace('@ECHO off', '@ECHO on'));
    refused(claude.replace('"   %*', '"  %*'));
    refused(claude.replace('"   %*', '"   %* & calc'));
    refused(`\uFEFF${claude}`);
    const codex = nodeShim(CODEX_GLOBAL_TARGET);
    refused(codex.replace('"%_prog%"  "', '"%_prog%" "'), CODEX_SHIM);
    refused(codex.replace('SET "_prog=node"', 'SET "_prog=calc"'), CODEX_SHIM);
    refused(codex.replace(HEAD, `${HEAD}@SET X=1\r\n`), CODEX_SHIM);
    refused(codex.replace('codex.js" %*', 'codex.js" --flag %*'), CODEX_SHIM);
    refused(`${codex}calc.exe\r\n`, CODEX_SHIM);
    refused(`${codex}calc.exe`, CODEX_SHIM);
    refused(`${claude}calc.exe`);
  });

  it('refuses a short-form target outside the two npm layouts', () => {
    for (const target of [
      'C:\\evil.exe',
      '..\\..\\evil.exe',
      '..\\x\\..\\..\\evil.exe',
      'node_modules\\..\\..\\evil.exe',
      '..\\.\\x\\claude.exe',
      'evil.exe',
      '\\evil.exe',
      '\\\\evil\\share\\claude.exe',
      '..\\@anthropic-ai\\claude-code\\bin\\claude.bat',
      '..\\@anthropic-ai\\claude-code\\bin\\claude',
      '..\\%PATH%\\claude.exe',
      '..\\x"y\\claude.exe',
      '..\\x:y\\claude.exe',
    ]) {
      refused(shortShim(target));
    }
  });

  it("refuses a node-form shim for any program but Codex's launcher", () => {
    refused(nodeShim('node_modules\\other\\cli.js'), CODEX_SHIM);
    refused(nodeShim('node_modules\\@openai\\codex\\bin\\other.js'), CODEX_SHIM);
    refused(nodeShim('..\\..\\@openai\\codex\\bin\\codex.js'), CODEX_SHIM);
    refused(nodeShim('C:\\@openai\\codex\\bin\\codex.js'), CODEX_SHIM);
    refused(nodeShim('node_modules\\@OpenAI\\codex\\bin\\codex.js'), CODEX_SHIM);
  });

  it('reads at most MAX_SHIM_BYTES (4096) and refuses a shim that fills the read (A8)', () => {
    expect(MAX_SHIM_BYTES).toBe(4096);
    // A valid short-form text of exactly 4096 bytes, followed by more: the first 4096 bytes alone
    // would match, so a full read must count as "more may follow".
    const fixed = Buffer.byteLength(shortShim('..\\.exe'));
    const long = `..\\${'a'.repeat(4096 - fixed)}.exe`;
    const exact = shortShim(long);
    expect(Buffer.byteLength(exact)).toBe(4096);
    const longExe = `C:\\p\\node_modules\\${'a'.repeat(4096 - fixed)}.exe`;
    const fake = tree().add(SHIM, `${exact}calc.exe\r\n`).add(longExe, PE);
    expect(resolveOn(fake, SHIM)).toEqual({ ok: false, reason: 'unsupported-launcher' });
    const reads = fake.calls.filter((call) => call.op === 'read');
    expect(reads).toEqual([{ op: 'read', path: SHIM, max: 4096 }]);
    // The same text alone also fills the read: refused as well (there is no way to tell).
    const alone = tree().add(SHIM, exact).add(longExe, PE);
    expect(resolveOn(alone, SHIM)).toEqual({ ok: false, reason: 'unsupported-launcher' });
  });

  it('refuses a shim whose read fails', () => {
    const fake = tree().add(SHIM, shortShim(CLAUDE_PROJECT_TARGET)).add(CLAUDE_EXE, PE);
    fake.read = (path: string, maxBytes: number) => {
      fake.calls.push({ op: 'read', path, max: maxBytes });
      return undefined;
    };
    expect(resolveOn(fake, SHIM)).toEqual({ ok: false, reason: 'unsupported-launcher' });
  });
});

describe('cliResolve: CliResolver caches hits only (R2)', () => {
  function resolver(fake: FakeTree, env: { current: NodeJS.ProcessEnv }): CliResolver {
    return new CliResolver({
      platform: () => 'win32',
      env: () => env.current,
      arch: () => 'arm64',
      fs: fake,
    });
  }

  it('a hit is checked with one stat and no read', () => {
    const fake = tree().add('C:\\tools\\claude.exe', PE);
    const env = { current: { Path: 'C:\\tools' } as NodeJS.ProcessEnv };
    const cli = resolver(fake, env);
    expect(cli.resolve('claude')).toEqual({
      ok: true,
      command: 'C:\\tools\\claude.exe',
      source: 'path',
    });
    fake.calls.length = 0;
    expect(cli.resolve('claude')).toEqual({
      ok: true,
      command: 'C:\\tools\\claude.exe',
      source: 'path',
    });
    expect(fake.calls).toEqual([{ op: 'stat', path: 'C:\\tools\\claude.exe' }]);
  });

  it('a changed PATH value or setting resolves again', () => {
    const fake = tree().add('C:\\a\\claude.exe', PE).add('C:\\b\\claude.exe', PE);
    const env = { current: { Path: 'C:\\a' } as NodeJS.ProcessEnv };
    const cli = resolver(fake, env);
    expect(cli.resolve('claude')).toMatchObject({ command: 'C:\\a\\claude.exe' });
    env.current = { Path: 'C:\\b' };
    expect(cli.resolve('claude')).toMatchObject({ command: 'C:\\b\\claude.exe' });
    expect(cli.resolve('C:\\a\\claude.exe')).toMatchObject({ command: 'C:\\a\\claude.exe' });
  });

  it('a miss is not cached: installing the CLI works without a reload', () => {
    const fake = tree();
    const env = { current: { Path: 'C:\\tools' } as NodeJS.ProcessEnv };
    const cli = resolver(fake, env);
    expect(cli.resolve('claude')).toEqual({ ok: false, reason: 'not-found' });
    fake.add('C:\\tools\\claude.exe', PE);
    expect(cli.resolve('claude')).toMatchObject({ ok: true, command: 'C:\\tools\\claude.exe' });
  });

  it('forget() drops the entry, so the next start resolves in full', () => {
    const fake = tree().add('C:\\a\\claude.exe', PE);
    const env = { current: { Path: 'C:\\a' } as NodeJS.ProcessEnv };
    const cli = resolver(fake, env);
    expect(cli.resolve('claude')).toMatchObject({ command: 'C:\\a\\claude.exe' });
    expect(cli.resolve('codex')).toEqual({ ok: false, reason: 'not-found' });
    fake.calls.length = 0;
    cli.forget('claude');
    expect(cli.resolve('claude')).toMatchObject({ command: 'C:\\a\\claude.exe' });
    expect(fake.calls.filter((call) => call.op === 'read')).toHaveLength(1);
  });

  it('a stale hit (the file was removed) is re-resolved', () => {
    const files = new Set(['c:\\a\\claude.exe', 'c:\\b\\claude.exe']);
    const calls: Call[] = [];
    const fs: CliFs = {
      stat: (path) => {
        calls.push({ op: 'stat', path });
        return files.has(path.toLowerCase()) ? { isFile: true } : undefined;
      },
      read: (path, max) => {
        calls.push({ op: 'read', path, max });
        return files.has(path.toLowerCase()) ? PE.subarray(0, max) : undefined;
      },
    };
    const cli = new CliResolver({
      platform: () => 'win32',
      env: () => ({ Path: 'C:\\a;C:\\b' }),
      arch: () => 'arm64',
      fs,
    });
    expect(cli.resolve('claude')).toMatchObject({ command: 'C:\\a\\claude.exe' });
    files.delete('c:\\a\\claude.exe');
    expect(cli.resolve('claude')).toMatchObject({ command: 'C:\\b\\claude.exe' });
  });

  it('POSIX: no file-system call and nothing cached', () => {
    const fs: CliFs = {
      stat: () => {
        throw new Error('stat on POSIX');
      },
      read: () => {
        throw new Error('read on POSIX');
      },
    };
    const cli = new CliResolver({ platform: () => 'darwin', fs });
    expect(cli.resolve('claude')).toEqual({ ok: true, command: 'claude' });
    expect(cli.resolve('claude')).toEqual({ ok: true, command: 'claude' });
    cli.forget('claude');
  });
});

describe('cliResolve: the production file adapter', () => {
  it('stats, reads at most the bound, and gives undefined for a missing file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'magipilot-cliresolve-'));
    try {
      expect(nodeCliFs.stat(join(dir, 'none.exe'))).toBeUndefined();
      expect(nodeCliFs.read(join(dir, 'none.exe'), 2)).toBeUndefined();
      expect(nodeCliFs.stat(dir)).toEqual({ isFile: false });
      const exe = join(dir, 'x.exe');
      writeFileSync(exe, Buffer.concat([PE, Buffer.alloc(10)]));
      expect(nodeCliFs.stat(exe)).toEqual({ isFile: true });
      expect(Buffer.from(nodeCliFs.read(exe, 2)!).toString('latin1')).toBe('MZ');
      const cmd = join(dir, 'x.cmd');
      writeFileSync(cmd, 'x'.repeat(5000));
      expect(nodeCliFs.read(cmd, 100_000)).toHaveLength(MAX_SHIM_BYTES);
      expect(nodeCliFs.read(cmd, 10)).toHaveLength(10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a script is never run (A9)', () => {
  const SHIM = 'C:\\p\\node_modules\\.bin\\claude.cmd';
  const CLAUDE_EXE = 'C:\\p\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
  const CANARY = '@echo canary> C:\\canary.txt\r\n';

  it('a .bat and a .ps1 setting are refused with 0 calls', () => {
    for (const configured of ['C:\\tools\\claude.bat', 'C:\\tools\\claude.ps1']) {
      const fake = tree().add(configured, CANARY).add('C:\\tools\\claude.exe', PE);
      expect(resolveOn(fake, configured), configured).toEqual({
        ok: false,
        reason: 'unsupported-type',
      });
      expect(fake.calls, configured).toEqual([]);
    }
  });

  it('an edited npm .cmd is refused after one bounded read of the .cmd only', () => {
    const edited = shortShim(CLAUDE_PROJECT_TARGET).replace(':start\r\n', `:start\r\n${CANARY}`);
    const fake = tree().add(SHIM, edited).add(CLAUDE_EXE, PE);
    expect(resolveOn(fake, SHIM)).toEqual({ ok: false, reason: 'unsupported-launcher' });
    expect(fake.calls.filter((call) => call.op === 'read')).toEqual([
      { op: 'read', path: SHIM, max: 4096 },
    ]);
    // The control: the unedited shim is accepted, so the edit alone refused it.
    const plain = tree().add(SHIM, shortShim(CLAUDE_PROJECT_TARGET)).add(CLAUDE_EXE, PE);
    expect(resolveOn(plain, SHIM)).toMatchObject({ ok: true, command: CLAUDE_EXE });
  });

  it('a bare name never picks a .bat or a .ps1 from PATH', () => {
    const fake = tree().add('C:\\bin\\claude.bat', CANARY).add('C:\\bin\\claude.ps1', CANARY);
    expect(resolveOn(fake, 'claude', { ...BASE_ENV, Path: 'C:\\bin' })).toEqual({
      ok: false,
      reason: 'not-found',
    });
    expect(fake.calls.filter((call) => call.op === 'read')).toEqual([]);
  });
});
