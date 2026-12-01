// A14 (docs/plans/phase-5-windows.md §8): the real resolver finds the default names on the Windows
// VM, which has both CLIs. This file is outside `npm test` (test/unit/**): it runs only through
// vitest.machine.config.mts, on the VM, so the unit suite has no skip that depends on the machine
// (§8, third row rule). The Claude npm prefix of M15 comes from MAGIPILOT_CLAUDE_NPM_PREFIX, which
// the run must set. Real CLI use is `--version` only: no model call, no sign-in check.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CliResolver } from '../../src/core/process/cliResolve';

function versionExitCode(exe: string): number | null {
  const cwd = mkdtempSync(join(tmpdir(), 'magipilot-a14-'));
  try {
    const run = spawnSync(exe, ['--version'], {
      cwd,
      env: { ...process.env, DISABLE_AUTOUPDATER: '1' },
      timeout: 30_000,
      windowsHide: true,
      stdio: 'ignore',
    });
    return run.status;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform !== 'win32')(
  'cliResolve: the default names on this machine (A14)',
  () => {
    const resolver = new CliResolver();

    it("claude: the native installer's exe, found as a known location while `where.exe claude` finds nothing", () => {
      const result = resolver.resolve('claude');
      expect(result).toMatchObject({ ok: true, source: 'known-location' });
      const command = (result as { command: string }).command;
      expect(command.toLowerCase()).toBe(
        win32.join(process.env.USERPROFILE!, '.local', 'bin', 'claude.exe').toLowerCase(),
      );
      const where = spawnSync(
        win32.join(process.env.SystemRoot!, 'System32', 'where.exe'),
        ['claude'],
        {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 30_000,
        },
      );
      expect(where.status).toBe(1);
      expect(versionExitCode(command)).toBe(0);
    }, 60_000);

    it("codex: npm's shim on PATH, started as its vendor exe", () => {
      const result = resolver.resolve('codex');
      expect(result).toMatchObject({ ok: true, source: 'path-shim' });
      const command = (result as { command: string }).command;
      expect(command).toMatch(/\\vendor\\[a-z0-9_-]+-pc-windows-msvc\\bin\\codex\.exe$/i);
      expect(versionExitCode(command)).toBe(0);
    }, 60_000);

    it('claude: the .cmd that npm wrote into the M15 scratch prefix', () => {
      const prefix = process.env.MAGIPILOT_CLAUDE_NPM_PREFIX;
      expect(prefix, 'MAGIPILOT_CLAUDE_NPM_PREFIX must name the M15 prefix').toMatch(
        /^[A-Za-z]:\\/,
      );
      const shim = win32.join(prefix!, 'node_modules', '.bin', 'claude.cmd');
      const result = resolver.resolve(shim);
      const exe = win32.join(
        prefix!,
        'node_modules',
        '@anthropic-ai',
        'claude-code',
        'bin',
        'claude.exe',
      );
      expect(result).toEqual({ ok: true, command: exe, source: 'setting' });
      expect(versionExitCode(exe)).toBe(0);
    }, 60_000);
  },
);
