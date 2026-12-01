// COMPAT-R3-F1 (docs/plans/compat-copilot-chat.md D7a, AGENTS.md rule 7): the VS Code output that
// compat:copilot forwards from runTests holds no tool input and no temporary path. The fixture is
// real output of the A18 (d) live run (read of a missing file), with the temporary root and the
// checkout path replaced by placeholders of the same shape.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  createOutputFilter,
  filterOutput,
  filteredSink,
  TEMP_PREFIX,
} from '../../scripts/lib/compatOutput.mjs';
import { readToolInput } from '../../scripts/lib/compatVerdict.mjs';

const root = resolve(__dirname, '..', '..');
const fixture = readFileSync(
  // Outside test/fixtures/copilot-shape/, which A11's grep scans for the temporary prefix.
  join(root, 'test', 'fixtures', 'compat-output', 'runtests-output-a18d.txt'),
  'utf8',
);
/** The placeholder of the run's temporary root in the fixture. */
const TEMP_ROOT = '/var/folders/xy/_xyz0placeholder0temp00000gn/T/magipilot-compat-Ab3dE9';
/** The placeholder of the checkout in the fixture (a stack frame of the tool error). */
const CHECKOUT = '/Users/dev/src/magipilot-dev-compat';

/** Everything that must not leave the run: tool input, its parts and the temporary root. */
function leaks(out: string): string[] {
  const found: string[] = [];
  for (const needle of [
    'filePath',
    'startLine',
    'endLine',
    'missing-read',
    'readme-read',
    TEMP_PREFIX,
    TEMP_ROOT,
    '/var/folders/',
    'xyz0placeholder0temp',
    CHECKOUT,
  ]) {
    if (out.includes(needle)) found.push(needle);
  }
  return found;
}

/** The fixture through a sink, as runTests writes it: Buffers of `size` bytes, then a flush. */
function throughSink(text: string, size: number, options = { tempRoot: TEMP_ROOT }): string {
  let out = '';
  const sink = filteredSink({ write: (piece: string) => (out += piece) }, options);
  const bytes = Buffer.from(text, 'utf8');
  for (let i = 0; i < bytes.length; i += size) sink.write(bytes.subarray(i, i + size));
  sink.flush();
  return out;
}

describe('compat:copilot runTests output (COMPAT-R3-F1)', () => {
  it('the raw A18 (d) output holds the tool input and the temporary root (fixture sanity)', () => {
    expect(fixture).toContain('"filePath":');
    expect(fixture).toContain(`${TEMP_ROOT}/workspace/docs/missing-read.ts`);
    expect(fixture.split(TEMP_ROOT).length - 1).toBe(10);
  });

  it('drops the tool input and every temporary path, and keeps the verdict and progress', () => {
    const out = filterOutput(fixture, { tempRoot: TEMP_ROOT });
    expect(leaks(out)).toEqual([]);
    for (const kept of [
      'Started local extension host with pid 61766.',
      'Settings Sync: Account status changed from uninitialized to unavailable',
      'Extension host with pid 61766 exited with code: 0, signal: unknown.',
      'Exit code:   0',
      'VS Code 1.146.0 (stable, 69047191fc) · Copilot Chat 0.74.0',
      'FAIL G4 S5 file read not exercised',
      'compat:copilot FAIL',
    ]) {
      expect(out).toContain(kept);
    }
    // The tool failure stays visible as fixed metadata: the tool's name, never its input.
    expect(out).toContain('copilot_readFile');
    expect(out).toMatch(/hidden by compat:copilot/);
    // The profile paths stay as lines, with the temporary root redacted.
    expect(out).toContain('Loading development extension at <tmp>');
  });

  it('holds when the output arrives in arbitrary chunks, split mid-path and mid-character', () => {
    const unterminated = fixture.replace(/\n$/, '');
    for (const size of [1, 7, 64, 333, 4096]) {
      const out = throughSink(unterminated, size);
      expect(leaks(out)).toEqual([]);
      expect(out).toContain('VS Code 1.146.0 (stable, 69047191fc) · Copilot Chat 0.74.0');
      expect(out).toMatch(/compat:copilot FAIL$/);
    }
  });

  it('holds without the exact root: the temporary root is known by its shape', () => {
    const out = filterOutput(fixture);
    expect(leaks(out)).toEqual([]);
    expect(out).toContain('FAIL G4 S5 file read not exercised');
  });

  it('drops the D7a tool input in its other forms', () => {
    const workspace = join(TEMP_ROOT, 'workspace');
    const input = readToolInput(workspace);
    const lines = [
      `tool input ${input}`,
      `escaped ${JSON.stringify(input)}`,
      `url file://${encodeURI(workspace)}/docs/readme-read.ts`,
      `real /private${workspace}/docs/readme-read.ts`,
      'windows {"path":"C:\\\\Users\\\\A B\\\\AppData\\\\Local\\\\Temp\\\\magipilot-compat-Zz09Aa\\\\workspace\\\\docs\\\\readme-read.ts"}',
      'windows url file:///c%3A/Users/A/AppData/Local/Temp/magipilot-compat-Zz09Aa/workspace/docs/readme-read.ts',
      'kept line',
    ];
    const out = filterOutput(`${lines.join('\n')}\n`, { tempRoot: TEMP_ROOT });
    expect(leaks(out)).toEqual([]);
    expect(out).not.toContain('AppData');
    expect(out).toContain('kept line');
  });

  it('a filter keeps an unterminated line until it is flushed', () => {
    const filter = createOutputFilter({ tempRoot: TEMP_ROOT });
    expect(filter.write(`Loading development extension at ${TEMP_ROOT}/ext`)).toBe('');
    expect(filter.write('ension\nnext')).toBe('Loading development extension at <tmp>/extension\n');
    expect(filter.flush()).toBe('next');
  });

  it('compat-copilot.mjs gives runTests filtered stdout and stderr sinks', () => {
    const script = readFileSync(join(root, 'scripts', 'compat-copilot.mjs'), 'utf8');
    const call = script.slice(script.indexOf('await runTests({'));
    const options = call.slice(0, call.indexOf('\n    });'));
    expect(options).toMatch(/\n {6}stdout[,:]/);
    expect(options).toMatch(/\n {6}stderr[,:]/);
    expect(script).toMatch(/const stdout = filteredSink\(process\.stdout, \{ tempRoot \}\);/);
    expect(script).toMatch(/const stderr = filteredSink\(process\.stderr, \{ tempRoot \}\);/);
    expect(script).toMatch(/finally \{\n {4}stdout\.flush\(\);\n {4}stderr\.flush\(\);/);
  });
});
