// I8 (docs/plans/phase-5-windows.md): the bench scripts and two smokes refuse Windows with one
// fixed line and exit 1, before any other work. smoke-agent left the list in Faz 5c
// (docs/plans/phase-5c-windows-tools.md §4.3, §4.4).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BENCH_REFUSAL,
  DEMO_REFUSAL,
  SMOKE_REFUSAL,
  refuseOnWindows,
  refuseUnlessMacOS,
} from '../../scripts/lib/windowsRefusal.mjs';

const root = join(__dirname, '..', '..');

describe('scripts that refuse Windows (I8)', () => {
  it('on win32 prints exactly the fixed line and exits 1', () => {
    for (const line of [BENCH_REFUSAL, SMOKE_REFUSAL]) {
      const printed: string[] = [];
      const exits: number[] = [];
      const io = {
        print: (text: string) => printed.push(text),
        exit: (code: number) => exits.push(code),
      };
      expect(refuseOnWindows(line, 'win32', io)).toBe(true);
      expect(printed).toEqual([line]);
      expect(exits).toEqual([1]);
    }
    expect(BENCH_REFUSAL).toBe('Magipilot: the bench scripts do not run on Windows.');
    expect(SMOKE_REFUSAL).toBe('Magipilot: this smoke does not run on Windows yet.');
  });

  it('elsewhere does nothing', () => {
    for (const platform of ['darwin', 'linux']) {
      const io = {
        print: () => expect.unreachable('printed'),
        exit: () => expect.unreachable('exited'),
      };
      expect(refuseOnWindows(BENCH_REFUSAL, platform, io)).toBe(false);
    }
  });

  it('each script imports its refusal before anything else', () => {
    const cases: [string, string][] = [
      ['scripts/bench.ts', './lib/refuseWindowsBench.mjs'],
      ['scripts/bench-typing.ts', './lib/refuseWindowsBench.mjs'],
      ['scripts/bench-tools.ts', './lib/refuseWindowsBench.mjs'],
      ['scripts/smoke-chat.mjs', './lib/refuseWindowsSmoke.mjs'],
      ['scripts/smoke-skills.mjs', './lib/refuseWindowsSmoke.mjs'],
    ];
    for (const [file, module] of cases) {
      const code = readFileSync(join(root, file), 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '' && !line.trimStart().startsWith('//'));
      expect(code[0], file).toMatch(new RegExp(`^import '${module.replaceAll('.', '\\.')}';`));
    }
    const bench = readFileSync(join(root, 'scripts/lib/refuseWindowsBench.mjs'), 'utf8');
    const smoke = readFileSync(join(root, 'scripts/lib/refuseWindowsSmoke.mjs'), 'utf8');
    expect(bench).toContain('refuseOnWindows(BENCH_REFUSAL);');
    expect(smoke).toContain('refuseOnWindows(SMOKE_REFUSAL);');
  });

  it('smoke-agent no longer refuses Windows (5c §4.4)', () => {
    const agent = readFileSync(join(root, 'scripts/smoke-agent.mjs'), 'utf8');
    expect(agent).not.toMatch(/refuseWindows|windowsRefusal|SMOKE_REFUSAL/);
    expect(agent).not.toContain("'pgrep'");
  });
});

// §7: record-demo.mjs stays macOS only. Its chat and commit scenes call the real Claude CLI by
// design, so off macOS it stops before any work (verifier findings at fe0b440).
describe('record-demo refuses every platform but macOS (§7)', () => {
  it('prints exactly the fixed line and exits 1 off darwin; does nothing on darwin', () => {
    expect(DEMO_REFUSAL).toBe('Magipilot: record-demo runs on macOS only.');
    for (const platform of ['win32', 'linux']) {
      const printed: string[] = [];
      const exits: number[] = [];
      const io = {
        print: (text: string) => printed.push(text),
        exit: (code: number) => exits.push(code),
      };
      expect(refuseUnlessMacOS(DEMO_REFUSAL, platform, io)).toBe(true);
      expect(printed).toEqual([DEMO_REFUSAL]);
      expect(exits).toEqual([1]);
    }
    const io = {
      print: () => expect.unreachable('printed'),
      exit: () => expect.unreachable('exited'),
    };
    expect(refuseUnlessMacOS(DEMO_REFUSAL, 'darwin', io)).toBe(false);
    // The script is workshop-only (the export leaves it out, and the export runs this suite), so
    // its first statement is checked where it exists.
    const demo = join(root, 'scripts', 'record-demo.mjs');
    if (existsSync(demo)) {
      const code = readFileSync(demo, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '' && !/^\s*(\/\/|\/\*)/.test(line));
      expect(code[0]).toBe(
        "import { DEMO_REFUSAL, refuseUnlessMacOS } from './lib/windowsRefusal.mjs';",
      );
      expect(code.find((line) => !line.startsWith('import ') && !/^[ /*}]/.test(line))).toBe(
        'refuseUnlessMacOS(DEMO_REFUSAL);',
      );
    }
  });
});
