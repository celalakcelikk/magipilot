// WIN-INTEGRATION-COVERAGE-1 (Codex round 21, review log D38; docs/plans/phase-5-windows.md P16,
// "Index age at dispatch"): the chat request is filtered with the guard that `readForDispatch`
// judged (coverage and age), with no further guard read and no `await` between that decision and
// the backend's start. The behaviour is checked in the extension host (chatExclusion.test.ts,
// "a request is filtered with the guard that was judged, and no later guard read follows"); this
// structural check pins the source shape that the behavioural case cannot see, an `await` that reads
// nothing. provider.ts imports vscode and cannot load here, so its text is read (as in
// chatModels.test.ts). Mutant `r15-first-guard-provider` fails both cases.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(
  new URL('../../src/features/chat/provider.ts', import.meta.url),
  'utf8',
).replace(/\r\n/g, '\n');

/** The text with `//` comments removed (a comment may say "await"). */
const code = (text: string): string =>
  text
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');

/** The one span between two anchors, each asserted to occur exactly once. */
function between(start: string, end: string): string {
  expect(source.split(start)).toHaveLength(2);
  expect(source.split(end)).toHaveLength(2);
  const from = source.indexOf(start);
  const to = source.indexOf(end);
  expect(to).toBeGreaterThan(from);
  return source.slice(from, to);
}

describe('chat dispatch: the judged guard only (WIN-INTEGRATION-COVERAGE-1)', () => {
  it('the guard is read only inside readForDispatch, and dispatch takes read.guard', () => {
    const reads = code(source).split('this.deps.guard').length - 1;
    expect(reads, 'reads of this.deps.guard in provider.ts').toBe(1);
    const read = between('const read = await readForDispatch({', 'ttlMs: TTL_MS,');
    expect(code(read)).toContain('guard = await this.deps.guard?.();');
    expect(code(source)).toContain('    const guard = read.guard;\n');
  });

  it('no await lies between the refusal decision and the backend start', () => {
    const span = between('if (read.refuse !== undefined) {', 'const backend = this.backendFor(');
    expect(code(span).match(/\bawait\b/g) ?? [], 'await after readForDispatch').toEqual([]);
  });
});
