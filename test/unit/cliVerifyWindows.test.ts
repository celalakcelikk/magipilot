// I7 (docs/plans/phase-5-windows.md): cli:verify's options for a Windows run, its preflight lines
// and the credential-isolated environment. Pure functions; no CLI starts.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { hostCliCommand } from '../../scripts/lib/cli/hostCli';
import { isolatedEnv } from '../../scripts/lib/cli/isolatedEnv';
import {
  WINDOWS_NEEDS_CONTROL_FLAG,
  WINDOWS_NEEDS_OUT,
  WINDOWS_OUT_IN_REPO,
  parseVerifyArgs,
  verifyOutputDirs,
  verifyPreflight,
} from '../../scripts/lib/cli/verifyArgs';

describe('cli:verify on Windows: arguments (I7)', () => {
  it('reads --out in both forms and the control flag, with or without a selector', () => {
    expect(parseVerifyArgs(['--only', 'auth', '--out', 'D:\\scratch'])).toEqual({
      only: 'auth',
      out: 'D:\\scratch',
    });
    expect(parseVerifyArgs(['--out=/tmp/x'])).toEqual({ out: '/tmp/x' });
    expect(
      parseVerifyArgs(['--only=isolation', '--allow-uncontained-control', '--out', 'x']),
    ).toEqual({ only: 'isolation', out: 'x', allowUncontainedControl: true });
  });

  it('refuses --out without a folder', () => {
    for (const args of [['--out'], ['--out='], ['--out', '--only', 'auth']]) {
      expect(() => parseVerifyArgs(args), JSON.stringify(args)).toThrow('--out needs a folder');
    }
    expect(() => parseVerifyArgs(['--allow-uncontained'])).toThrow('unknown argument');
  });
});

describe('cli:verify on Windows: preflight (I7, E-i, E-k)', () => {
  const root = 'C:\\mp work\\magipilot';

  it('pins the three fixed lines', () => {
    expect(WINDOWS_NEEDS_OUT).toBe(
      'cli-verify: on Windows --out <folder> is required, so that nothing a run writes lands in the repository.',
    );
    expect(WINDOWS_OUT_IN_REPO).toBe(
      'cli-verify: on Windows --out must be a folder outside the repository.',
    );
    expect(WINDOWS_NEEDS_CONTROL_FLAG).toBe(
      'cli-verify: on Windows the isolation control runs Codex with its own tools on and no sandbox; it runs only on the test VM, with --allow-uncontained-control.',
    );
  });

  it('a Windows run needs --out, outside the repository', () => {
    expect(verifyPreflight({ only: 'auth' }, 'win32', root)).toBe(WINDOWS_NEEDS_OUT);
    for (const out of ['C:\\mp work\\magipilot', 'c:\\MP WORK\\Magipilot\\scratch', 'scratch']) {
      expect(verifyPreflight({ only: 'auth', out }, 'win32', root), out).toBe(WINDOWS_OUT_IN_REPO);
    }
    expect(verifyPreflight({ only: 'auth', out: 'C:\\scratch\\v1' }, 'win32', root)).toBe(
      undefined,
    );
    expect(verifyPreflight({ only: 'auth', out: '..\\scratch' }, 'win32', root)).toBe(undefined);
    expect(verifyPreflight({ only: 'auth', out: '..' }, 'win32', root)).toBe(undefined);
    expect(verifyPreflight({ only: 'auth', out: 'D:\\scratch' }, 'win32', root)).toBe(undefined);
  });

  it('a folder in the repository whose name starts with two dots is inside', () => {
    for (const out of ['..scratch', '..scratch\\v1', 'C:\\mp work\\magipilot\\..scratch']) {
      expect(verifyPreflight({ only: 'auth', out }, 'win32', root), out).toBe(WINDOWS_OUT_IN_REPO);
    }
  });

  it('the isolation control needs the flag, in --only isolation and in the full run', () => {
    const out = 'C:\\scratch';
    expect(verifyPreflight({ only: 'isolation', out }, 'win32', root)).toBe(
      WINDOWS_NEEDS_CONTROL_FLAG,
    );
    expect(verifyPreflight({ out }, 'win32', root)).toBe(WINDOWS_NEEDS_CONTROL_FLAG);
    expect(
      verifyPreflight({ only: 'isolation', out, allowUncontainedControl: true }, 'win32', root),
    ).toBe(undefined);
    for (const only of ['auth', 'structured', 'models'] as const) {
      expect(verifyPreflight({ only, out }, 'win32', root)).toBe(undefined);
    }
  });

  it('macOS and Linux have no preflight rule', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      expect(verifyPreflight({}, platform, '/repo')).toBe(undefined);
      expect(verifyPreflight({ only: 'isolation' }, platform, '/repo')).toBe(undefined);
    }
  });

  it('writes into the repository without --out, and only into --out with it', () => {
    expect(verifyOutputDirs({}, '/repo', 'darwin')).toEqual({
      help: '/repo/docs/cli-help',
      fixtures: '/repo/test/fixtures',
      summary: '/repo/.bench',
    });
    expect(verifyOutputDirs({ out: '/tmp/v' }, '/repo', 'linux')).toEqual({
      help: '/tmp/v/cli-help',
      fixtures: '/tmp/v/fixtures',
      summary: '/tmp/v',
    });
    expect(verifyOutputDirs({ out: 'C:\\scratch' }, root, 'win32')).toEqual({
      help: 'C:\\scratch\\cli-help',
      fixtures: 'C:\\scratch\\fixtures',
      summary: 'C:\\scratch',
    });
  });
});

describe('cli:verify on Windows: isolated environment (I7)', () => {
  it('POSIX keeps exactly PATH, LANG, TMPDIR and the empty HOME', () => {
    const env = {
      PATH: '/usr/bin',
      LANG: 'C',
      TMPDIR: '/t',
      HOME: '/Users/x',
      OPENAI_API_KEY: 'k',
    };
    expect(isolatedEnv('/empty', 'darwin', env)).toEqual({
      PATH: '/usr/bin',
      LANG: 'C',
      TMPDIR: '/t',
      HOME: '/empty',
    });
    expect(isolatedEnv('/empty', 'linux', {})).toEqual({
      PATH: '',
      LANG: 'en_US.UTF-8',
      TMPDIR: '/tmp',
      HOME: '/empty',
    });
  });

  it('Windows passes only SystemRoot, Path, TEMP and TMP, under their own keys', () => {
    const env = {
      SystemRoot: 'C:\\Windows',
      Path: 'C:\\Windows\\System32;C:\\Program Files\\nodejs',
      TEMP: 'C:\\T',
      TMP: 'C:\\T',
      USERPROFILE: 'C:\\Users\\USER',
      APPDATA: 'C:\\Users\\USER\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\USER\\AppData\\Local',
      ANTHROPIC_API_KEY: 'k',
      CODEX_HOME: 'C:\\Users\\USER\\.codex',
      PSModulePath: 'x',
    };
    const home = 'C:\\T\\magipilot-auth-home-1';
    const result = isolatedEnv(home, 'win32', env);
    expect(result).toEqual({
      SystemRoot: 'C:\\Windows',
      Path: 'C:\\Windows\\System32;C:\\Program Files\\nodejs',
      TEMP: 'C:\\T',
      TMP: 'C:\\T',
      USERPROFILE: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      HOME: home,
      CLAUDE_CONFIG_DIR: home,
      CODEX_HOME: home,
    });
    expect(Object.keys(result).filter((key) => key.toUpperCase() === 'PATH')).toEqual(['Path']);
  });

  it('Windows keeps a parent key spelled PATH and never adds a second spelling', () => {
    const result = isolatedEnv('C:\\e', 'win32', { PATH: 'C:\\bin', SYSTEMROOT: 'C:\\Windows' });
    expect(result.PATH).toBe('C:\\bin');
    expect(result.SYSTEMROOT).toBe('C:\\Windows');
    expect(Object.keys(result)).not.toContain('Path');
    expect(Object.keys(result)).not.toContain('SystemRoot');
  });
});

describe('cli:verify: the CLI it starts without the registry (R8)', () => {
  const throwingFs = {
    stat: (): never => {
      throw new Error('stat on POSIX');
    },
    read: (): never => {
      throw new Error('read on POSIX');
    },
  };

  it('POSIX: the name comes back unchanged, with no file-system call', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      expect(hostCliCommand('claude', { platform, fs: throwingFs })).toBe('claude');
      expect(hostCliCommand('codex', { platform, fs: throwingFs })).toBe('codex');
    }
  });

  it("Windows: the resolver's exe for the bare name", () => {
    const files = new Set(['c:\\tools\\codex.exe']);
    const fs = {
      stat: (path: string) => (files.has(path.toLowerCase()) ? { isFile: true } : undefined),
      read: (path: string, max: number) =>
        files.has(path.toLowerCase()) ? Buffer.from('MZ').subarray(0, max) : undefined,
    };
    expect(
      hostCliCommand('codex', { platform: 'win32', env: { Path: 'C:\\tools' }, arch: 'arm64', fs }),
    ).toBe('C:\\tools\\codex.exe');
  });

  it('scripts/cli-verify.ts starts no CLI by its bare name outside the registry (both R8 sites)', () => {
    // cli-verify.ts runs at import, so its two call sites are checked as text.
    const source = readFileSync(new URL('../../scripts/cli-verify.ts', import.meta.url), 'utf8');
    const calls = [...source.matchAll(/\b(execFileSync|spawnSync)\(\s*([^,]*),/g)].map((match) => [
      match[1],
      match[2],
    ]);
    expect(calls).toEqual([
      ['execFileSync', 'hostCliCommand(cli)'],
      ['spawnSync', "hostCliCommand('codex')"],
    ]);
  });

  it('Windows: a fixed message, with the reason word only, when nothing is found', () => {
    const fs = { stat: () => undefined, read: () => undefined };
    for (const name of ['claude', 'codex'] as const) {
      expect(() =>
        hostCliCommand(name, {
          platform: 'win32',
          env: { Path: 'C:\\tools', USERPROFILE: 'C:\\Users\\USER' },
          arch: 'arm64',
          fs,
        }),
      ).toThrow(
        new Error(`cli-verify: the ${name} CLI was not found on this machine (not-found).`),
      );
    }
  });
});
