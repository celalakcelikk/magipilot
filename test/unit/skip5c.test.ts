// The named platform skips of the integration tests (docs/plans/phase-5-windows.md T15, §8). The
// helpers run under mocha in VS Code; their rules (the platform, the fixed reason, one log line) and
// the lists of call sites are checked here on every OS. Phase 5c removed the `5c` skips of T15
// (docs/plans/phase-5c-windows-tools.md §4.3): the first describe proves that none is left.
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { removeTree } from '../support/removeTree.mjs';
import {
  REASON_NO_SHORT_NAMES,
  shortNameOf,
  skipWithoutShortNames,
} from '../support/shortName.mjs';
import {
  REASON_OFF_WIN32,
  REASON_WIN32_ONLY,
  skipOnWin32,
  skipUnlessWin32,
} from '../support/skip5c.mjs';

/**
 * A fake test `this`. Its `skip()` throws, as mocha's does, so a log line written after the skip
 * would never be seen (verifier findings at c66d457). `log` records into the same `events` list.
 */
function context(title: string): {
  skip(): never;
  test: { fullTitle(): string };
  skips: number;
  events: string[];
  log(line: string): void;
} {
  const ctx = {
    skips: 0,
    events: [] as string[],
    skip(): never {
      ctx.skips += 1;
      ctx.events.push('skip');
      throw new Error('mocha skip');
    },
    log(line: string): void {
      ctx.events.push(line);
    },
    test: { fullTitle: () => title },
  };
  return ctx;
}

const read = (file: string): string =>
  readFileSync(new URL(`../integration/${file}`, import.meta.url), 'utf8');

/** Each `it(` of a suite with the text up to the next `it(` (enough for these flat suites). */
function tests(source: string): { title: string; body: string }[] {
  const starts = [...source.matchAll(/^\s*it\((['"`])((?:(?!\1)[^\\]|\\.)*)\1, /gm)];
  return starts.map((match, i) => ({
    title: match[2]!,
    body: source.slice(match.index, starts[i + 1]?.index ?? source.length),
  }));
}

// Phase 5c (docs/plans/phase-5c-windows-tools.md §4.3, Z11): T15's `5c` skip helper and its
// reason are gone, and no test calls them. The names are built here, so this file does not hold
// them either (Z11's grep runs over `test/`).
const GONE_HELPER = ['skip', 'For5c'].join('');
const GONE_REASON = ['REASON', '5C'].join('_');

/** Every file under `dir`, recursively (`node_modules` aside). */
function filesUnder(dir: URL): URL[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules') return [];
    const url = new URL(entry.isDirectory() ? `${entry.name}/` : entry.name, dir);
    return entry.isDirectory() ? filesUnder(url) : [url];
  });
}

describe('5c: no 5c skip is left', () => {
  it('no file under test/ or scripts/ names the 5c skip helper or its reason', () => {
    const roots = [new URL('../', import.meta.url), new URL('../../scripts/', import.meta.url)];
    const files = roots
      .flatMap(filesUnder)
      .filter((url) => /\.(?:[cm]?[jt]s|d\.mts)$/.test(url.pathname));
    expect(files.length).toBeGreaterThan(50);
    const naming = files.filter((url) => {
      const text = readFileSync(url, 'utf8');
      return text.includes(GONE_HELPER) || text.includes(GONE_REASON);
    });
    expect(naming.map((url) => url.pathname)).toEqual([]);
  });

  it('chatTools.test.ts has its 5c test count; only its Windows-shaped cases skip, first, by platform', () => {
    const all = tests(read('chatTools.test.ts'));
    const first = (body: string): string | undefined =>
      body.match(/^\s*it\([\s\S]*?async function \(\) \{\n\s*(\S[^\n]*)\n/)?.[1];
    const win32Only = [
      // Phase-5c step 5: "Windows terminal history (5c)" and Z14's reader fault cases.
      'win32: a cmd caret read of an excluded file is replaced (5c)',
      'win32: a read after a Set-Location alias into the folder is replaced (5c)',
      'win32: a pipe into a reader (gci py | gc) over a folder with no excluded file counts as a read and its result is replaced (W9 a) (5c)',
      'win32: a read of an allowed file piped into findstr is kept (W9 a control) (5c)',
      'win32: a Get-Content of an allowed file is kept (5c)',
      'win32: a findstr /n result line of an excluded file is removed behind its drive path prefix (5c)',
      'win32: a reader fault at ${fault.at} replaces every tool part and logs only reader-error',
    ];
    // `it(` sites, not runs: a loop's site counts once, so mocha runs 43 cases of this file (Z13).
    expect(all).toHaveLength(29);
    expect(all.filter((t) => /skipUnlessWin32/.test(t.body)).map((t) => t.title)).toEqual(
      win32Only,
    );
    expect(
      all.filter((t) => first(t.body) === 'skipUnlessWin32(this);').map((t) => t.title),
    ).toEqual(win32Only);
    // "win32: no tools are sent" is gone: AC1 and AC2 now run on win32 and prove the opposite.
    expect(all.map((t) => t.title)).not.toContain('win32: no tools are sent');
    expect(read('chatTools.test.ts')).not.toMatch(/skipOnWin32/);
  });

  it('chat.test.ts and chatSizes.test.ts run their tests that turn tool calling on, unskipped', () => {
    const expected: Record<string, string[]> = {
      'chat.test.ts': ['uses the chosen effort in a tool-mode turn too (P4E-I001)'],
      'chatSizes.test.ts': ['keeps a tool call with its result when tool calling is on (S3, S4)'],
    };
    for (const [file, titles] of Object.entries(expected)) {
      const all = tests(read(file));
      expect(
        all.filter((t) => /'chat\.toolCalling', true/.test(t.body)).map((t) => t.title),
        file,
      ).toEqual(titles);
      expect(read(file), file).not.toMatch(/skip5c|skipUnlessWin32|skipOnWin32/);
    }
    expect(read('extension.test.ts')).not.toMatch(/skip5c|skipUnlessWin32|skipOnWin32/);
  });
});

describe('named platform skips', () => {
  it('runs a win32-only case on win32 and skips it by name elsewhere', () => {
    expect(REASON_WIN32_ONLY).toBe('win32 only');
    const onWin = context('x');
    expect(skipUnlessWin32(onWin, 'win32', (line) => onWin.log(line))).toBe(false);
    expect(onWin.skips).toBe(0);
    expect(onWin.events).toEqual([]);
    for (const platform of ['darwin', 'linux']) {
      const ctx = context('suite win32: a case');
      expect(() => skipUnlessWin32(ctx, platform, (line) => ctx.log(line))).toThrow('mocha skip');
      expect(ctx.skips).toBe(1);
      expect(ctx.events).toEqual(['skipped (win32 only): suite win32: a case', 'skip']);
    }
  });

  // Round 14: the cases of "content coverage off win32 is unchanged" are a named platform skip on
  // win32 (a darwin/linux-only case on win32, §8's third rule), with their own fixed reason.
  it('skips the off-win32 cases on win32 only, with the fixed reason and one log line (round 14)', () => {
    expect(REASON_OFF_WIN32).toBe('off win32 only');
    for (const platform of ['darwin', 'linux']) {
      const ctx = context('x');
      expect(skipOnWin32(ctx, platform, (line) => ctx.log(line))).toBe(false);
      expect(ctx.skips).toBe(0);
      expect(ctx.events).toEqual([]);
    }
    const ctx = context('suite off win32: a case');
    expect(() => skipOnWin32(ctx, 'win32', (line) => ctx.log(line))).toThrow('mocha skip');
    expect(ctx.skips).toBe(1);
    expect(ctx.events).toEqual(['skipped (off win32 only): suite off win32: a case', 'skip']);
  });

  it('chatExclusion.test.ts skips by platform on win32 exactly its off-win32 cases (round 14)', () => {
    const all = tests(read('chatExclusion.test.ts'));
    const offWin32 = [
      'off win32: a thrown index build still sends, without the content net (round 14)',
      'off win32: the unstable fault still sends, with the line removed (round 14)',
      'off win32: a link out of the folder changes nothing: sent with the line removed (round 14)',
    ];
    expect(all.filter((t) => /skipOnWin32/.test(t.body)).map((t) => t.title)).toEqual(offWin32);
    expect(
      all
        .filter((t) =>
          /^\s*it\([\s\S]*?async function \(\) \{\n\s*skipOnWin32\(this\);\n/.test(t.body),
        )
        .map((t) => t.title),
    ).toEqual(offWin32);
    for (const file of [
      'chatTools.test.ts',
      'chat.test.ts',
      'inline.test.ts',
      'extension.test.ts',
    ]) {
      expect(read(file), file).not.toMatch(/skipOnWin32/);
    }
  });

  // The Windows cases of T11 (step 7), of A42 (step 7b, D4a), A20's WIN-010 case (step 7b (v),
  // round 9) and A43's P16 case (step 7b (v), commit 2) are the only other users of
  // skipUnlessWin32, each as its first statement, so they are a named platform skip on macOS and
  // Linux.
  it('chatExclusion.test.ts, inline.test.ts and processHost.test.ts skip by platform exactly their win32 cases', () => {
    const expected: Record<string, string[]> = {
      'chatExclusion.test.ts': [
        'win32 (T11): an attachment named by the 8.3 short name of an excluded file is excluded',
        'win32 (T11): an attachment named with ::$DATA after an excluded file is excluded',
        'win32 (T11): a path attribute with a trailing dot after an excluded name is excluded',
        'win32 (T11): an attachment reached through a junction to an excluded folder is excluded',
        'win32 (T11): an attachment on a UNC path is excluded, the same file by its local path is kept',
        'win32: a reparse point readlink cannot read refuses with no contact (WIN-010)',
        'win32: a link out of the folder refuses the search (P16)',
        // Commit 2b (round 14, 15 and 16): policy Y's cases and the four link-cycle states.
        "win32: a ${kind === 'file' ? 'file link' : 'folder junction'} out of the folder refuses the request; a pasted and a history line in no stdin (round 14)",
        'win32: a folder with search.followSymlinks off and a link out refuses the request (round 14)',
        'win32: changing only search.followSymlinks changes the next request within the TTL, by its own build (round 14)',
        'win32: changing only magipilot.exclude changes the next request within the TTL, by its own build (control, round 14)',
        'win32: an in-workspace directory alias with search.followSymlinks off refuses with exactly link at depth 1 (round 15)',
        'win32: the same alias with search.followSymlinks on is refused by fallback (c) (link) (round 15 control, flipped)',
        'win32: the ${fault} fault with no tools refuses with ${reason} (round 14)',
        'win32: exclude: [] sends in a workspace with a link out (control, round 14)',
        'win32: state 1, a cycle of two junctions, r16/x/l1 to r16/y and r16/y/l2 to r16/x, is refused (link, linkGraph cycle) (round 16)',
        'win32: state 2, an acyclic chain, r16/c/m1 to r16/d and r16/d/m2 to r16/e, is refused by fallback (c) (link) (round 16, flipped)',
        'win32: state 3, a file-type symlink to a folder, r16/fl to r16/ft, with a junction control, is refused by fallback (c) (link) (round 16, flipped)',
        'win32: state 4, a relative target reached through a junction, r16/p/q/l1 to r16/y1/y2 and r16/y1/y2/r to ../../q, is refused by fallbacks (c) and (d) (link) (round 16, flipped)',
        // Round 19: the file-link control after state 4.
        'win32: a file-link control, r16/fk.txt to the listed plain file r16/fkt/key.txt, sends with the marker removed, linkRefused 0 and no linkGraph (round 19)',
        // Phase-5c step 5: Z16's win32 cases.
        'win32: Y1 a link out of the folder refuses a tool-mode request, naming link, with no CLI start (5c policy Y)',
        "win32: Y2 gc ('.e'+'nv') in history is sent with its result replaced and no chat refused line (5c policy Y)",
      ],
      'inline.test.ts': [
        'win32 (T11): the dotenv file opened by its 8.3 short name gets no request',
        'win32 (T11): the dotenv file open by its 8.3 short name never becomes a snippet',
      ],
      'processHost.test.ts': [
        'H1: the host reports its versions; libuv is 1.52.1 and a registry takes the async path',
        'H2: a leader that exits inside a busy turn: exitCode null, kill(0) false, taskkill /T exits 128 with no SUCCESS line; a forced registry starts no taskkill',
        "H3 forced: one kill() of the fake CLI with its detached grandchild: one flush call with the leader's own SUCCESS line, no leftover",
        'H4 default: the same kill takes the async path, no leftover',
      ],
    };
    for (const [file, titles] of Object.entries(expected)) {
      const all = tests(read(file));
      expect(all, file).toHaveLength(file === 'processHost.test.ts' ? 4 : all.length);
      expect(
        all.filter((t) => /skipUnlessWin32/.test(t.body)).map((t) => t.title),
        file,
      ).toEqual(titles);
      expect(
        all
          .filter((t) =>
            /^\s*it\([\s\S]*?async function \(\) \{\n\s*skipUnlessWin32\(this\);\n/.test(t.body),
          )
          .map((t) => t.title),
        file,
      ).toEqual(titles);
    }
    // The UNC case's precondition (verifier findings at c9d7e1c): without it, a host that cannot
    // read the share counts the file as excluded and the case passes without testing O4.
    const unc = tests(read('chatExclusion.test.ts')).find((t) =>
      t.title.startsWith('win32 (T11): an attachment on a UNC path'),
    )!.body;
    const precondition =
      '    assert.ok(existsSync(unc), `this extension host cannot read ${unc}`);\n';
    expect(unc.split(precondition)).toHaveLength(2);
    expect(unc.indexOf(precondition)).toBeLessThan(unc.indexOf('const markers = await send('));
    expect(unc.indexOf('const markers = await send(')).toBeGreaterThan(0);
  });

  // T11's other named skip (verifier findings at fe0b440): on a volume without 8.3 names the cases
  // that need one log the fixed reason, then skip, so the skip is never silent (§8).
  it('skips a T11 case without short names with the fixed reason, logged before the skip', () => {
    expect(REASON_NO_SHORT_NAMES).toBe('no 8.3 short names on this volume');
    const ctx = context('chat exclusion win32 (T11): an attachment named by the 8.3 short name');
    expect(() => skipWithoutShortNames(ctx, (line) => ctx.log(line))).toThrow('mocha skip');
    expect(ctx.skips).toBe(1);
    expect(ctx.events).toEqual([
      'skipped (no 8.3 short names on this volume): chat exclusion win32 (T11): an attachment named by the 8.3 short name',
      'skip',
    ]);
    // Exactly three cases call it, each as `return skipWithoutShortNames(this);` right after the
    // short names are read (T11, A20 notes).
    const callers: Record<string, string[]> = {
      'chatExclusion.test.ts': [
        'win32 (T11): an attachment named by the 8.3 short name of an excluded file is excluded',
      ],
      'inline.test.ts': [
        'win32 (T11): the dotenv file opened by its 8.3 short name gets no request',
        'win32 (T11): the dotenv file open by its 8.3 short name never becomes a snippet',
      ],
    };
    for (const [file, titles] of Object.entries(callers)) {
      const all = tests(read(file));
      expect(
        all.filter((t) => /skipWithoutShortNames/.test(t.body)).map((t) => t.title),
        file,
      ).toEqual(titles);
      for (const t of all.filter((entry) => titles.includes(entry.title))) {
        expect(t.body.match(/skipWithoutShortNames\(/g), t.title).toHaveLength(1);
        expect(t.body, t.title).toMatch(
          /\n\s*if \([^\n]*=== undefined[^\n]*\) return skipWithoutShortNames\(this\);\n/,
        );
      }
    }
    // Whether those cases run rests on shortNameOf giving undefined when `%~s` returns the name
    // unchanged; returned as the "short name", the long name would make them pass vacuously with
    // no skip line (verifier findings at 32ac28a). Pinned as text so that every OS checks it.
    const helper = readFileSync(new URL('../support/shortName.mjs', import.meta.url), 'utf8');
    expect(
      helper
        .split('\n')
        .filter(
          (line) =>
            line ===
            '  return short.toLowerCase() === basename(path).toLowerCase() ? undefined : short;',
        ),
    ).toHaveLength(1);
    expect(helper.match(/^\s*return\b/gm)).toHaveLength(1);
  });

  // The same rule, run: a name that is already 8.3 has no short name of its own, on any volume
  // (verifier findings at 32ac28a). Windows-shaped: shortNameOf calls cmd.exe.
  it.skipIf(process.platform !== 'win32')(
    'shortNameOf gives undefined for a name that is already 8.3, and a ~ name otherwise',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'mp-short-'));
      try {
        const plain = join(dir, 'a.txt');
        const long = join(dir, 'a long file name.txt');
        writeFileSync(plain, '');
        writeFileSync(long, '');
        expect(shortNameOf(plain)).toBeUndefined();
        // A volume without 8.3 names gives undefined here too (the T11 skip); otherwise a ~ name.
        const short = shortNameOf(long);
        if (short !== undefined) expect(short).toMatch(/^[^ ]{1,8}~\d+\.TXT$/i);
      } finally {
        removeTree(dir);
      }
    },
    // T12: a test that starts a process gets an explicit 10 s bound (cmd.exe, twice).
    10_000,
  );
});
