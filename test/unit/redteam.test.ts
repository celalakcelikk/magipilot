// The red-team cases of the chat exclusion filters (docs/plans/phase-2-review.md, "Red-team pass",
// and docs/plans/phase-2-hardening-review.md, P6), run against real files in a temporary
// workspace. The oracle is the extension's own (`createPathOracle`, docs/plans/phase-5-windows.md
// P2) over Node's file system: the workspace-relative path (the absolute one outside the
// workspace), the existence rule, realpath, and diff paths under every repository root. The
// content net is built from the workspace files that match the patterns, as
// `ExcludedContentIndex` does.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { platformExcludeOptions } from '../../src/core/context/exclude';
import { resolveOnCurrentDrive } from '../../src/core/context/networkLinks';
import { createPathOracle } from '../../src/core/context/pathOracle';
import { FakeWinFs } from './helpers/fakeWinFs';
import { buildExcludedContent } from '../../src/features/chat/contentGuard';
import { toCliPrompt, type ChatTurn } from '../../src/features/chat/messages';

interface RedTeamCase {
  name: string;
  patterns?: string[];
  /** Git repository roots, relative to the workspace ('' is the workspace itself). */
  repoRoots?: string[];
  workspaceFiles: Record<string, string>;
  /** Link path → target, both relative to the workspace. */
  symlinks?: Record<string, string>;
  /** `{{WS}}` stands for the workspace root. */
  turns: ChatTurn[];
  secret: string[];
  keep: string[];
  /** Keeps that are removed by a documented cost (measured on darwin). */
  lost?: string[];
  lostBecause?: string;
  /** Platforms that can hold the case's files or need its matching rules. */
  platforms?: NodeJS.Platform[];
}

const DIR = join(__dirname, '..', 'fixtures', 'redteam');
const cases = readdirSync(DIR)
  .filter((file) => file.endsWith('.json'))
  .sort()
  .map((file) => [file.slice(0, -5), JSON.parse(readFileSync(join(DIR, file), 'utf8'))] as const)
  .map(([id, spec]) => [id, spec as RedTeamCase] as const);

// Windows (docs/plans/phase-5-windows.md T7): the temp folder may be reached through an 8.3 short
// name, which only the native real path expands.
const realBase = process.platform === 'win32' ? realpathSync.native : realpathSync;

/** `{{WS}}` in a turn: JSON-escaped inside a quoted attribute, as Copilot writes one. */
function fillWorkspace(text: string, ws: string): string {
  const escaped = JSON.stringify(ws).slice(1, -1);
  return text
    .replace(/(="[^"\n]*?)\{\{WS\}\}/g, (_match, before: string) => `${before}${escaped}`)
    .replaceAll('{{WS}}', ws);
}

function run(spec: RedTeamCase): string {
  const ws = realBase(mkdtempSync(join(tmpdir(), 'mp-redteam-')));
  try {
    for (const [path, content] of Object.entries(spec.workspaceFiles)) {
      mkdirSync(dirname(join(ws, path)), { recursive: true });
      writeFileSync(join(ws, path), content);
    }
    for (const [link, target] of Object.entries(spec.symlinks ?? {})) {
      mkdirSync(dirname(join(ws, link)), { recursive: true });
      symlinkSync(target, join(ws, link));
    }
    const patterns = spec.patterns ?? ['.env*', '*.pem', 'secrets/**'];
    const options = platformExcludeOptions();
    const relative = (path: string): string => {
      // A decoded attribute may mix "/" into a Windows path (`C:\…\ws/src/a.ts`).
      const native = sep === '\\' ? path.replaceAll('/', '\\') : path;
      return native.startsWith(`${ws}${sep}`) ? native.slice(ws.length + 1) : path;
    };
    const oracle = createPathOracle({
      fs: {
        exists: existsSync,
        realpath: (path) => realpathSync(path),
        realpathNative: (path) => realpathSync.native(path),
        stat: (path) => statSync(path),
        readdir: (path) => readdirSync(path),
        entries: (path) => readdirSync(path, { withFileTypes: true }),
        readlink: (path) => readlinkSync(path),
        resolveRootRelative: resolveOnCurrentDrive,
      },
      patterns: () => patterns,
      options: () => options,
      folders: () => [ws],
      asRelativePath: relative,
      gitRoots: () => (spec.repoRoots ?? ['']).map((root) => join(ws, root)),
    });
    const guard = buildExcludedContent(
      Object.entries(spec.workspaceFiles)
        .filter(([path]) => oracle.matches(join(ws, path)))
        .map(([path, text]) => ({ path: join(ws, path), text })),
      options,
    );
    const turns = spec.turns.map((turn) => ({ ...turn, text: fillWorkspace(turn.text, ws) }));
    const { system, prompt } = toCliPrompt(
      turns,
      (path, kind) => oracle.isExcludedPath(path, kind),
      guard,
    );
    return `${system}\n${prompt}`;
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

describe('red-team cases (test/fixtures/redteam)', () => {
  it('has the cases', () => {
    expect(cases.length).toBeGreaterThanOrEqual(39);
  });

  const applies = (spec: RedTeamCase): boolean =>
    !spec.platforms || spec.platforms.includes(process.platform);
  it.skip.each(cases.filter(([, spec]) => !applies(spec)))('%s (not on this platform)', () => {});

  it.each(cases.filter(([, spec]) => applies(spec)))('%s', (_id, spec) => {
    const sent = run(spec);
    expect(spec.secret.filter((secret) => sent.includes(secret))).toEqual([]);
    const missing = spec.keep.filter((keep) => !sent.includes(keep));
    // The documented over-redaction was measured on darwin; elsewhere it may only be smaller.
    if (process.platform === 'darwin') expect(missing).toEqual(spec.lost ?? []);
    else expect(missing.filter((keep) => !(spec.lost ?? []).includes(keep))).toEqual([]);
  });
});

describe('network', () => {
  // docs/plans/phase-5-windows.md O4, A7: a host URI and a network attachment path in a turn are
  // removed, and the oracle (with the win32 options) makes no file-system call for them.
  it('removes a malformed or host URI and a network attachment path with no lookup', () => {
    const fs = new FakeWinFs(['C:\\ws\\src\\a.ts']);
    const options = platformExcludeOptions('win32');
    const oracle = createPathOracle({
      fs,
      patterns: () => ['.env*', '*.pem', 'secrets/**'],
      options: () => options,
      folders: () => ['C:\\ws'],
      asRelativePath: (path) => path,
      gitRoots: () => ['C:\\ws'],
    });
    const text = [
      '<reference uri="file://evil/share/x">',
      'SECRET_HOST_URI',
      '</reference>',
      // JSON-escaped, as Copilot writes an attribute: the path is \\evil\share\x.
      '<attachment id="x" filePath="\\\\\\\\evil\\\\share\\\\x">',
      'SECRET_UNC_PATH',
      '</attachment>',
      '<attachment id="y" filePath="//evil/share/y">',
      'SECRET_SLASH_PATH',
      '</attachment>',
      '<prompt>',
      'KEEP_PROMPT',
      '</prompt>',
    ].join('\n');
    const { prompt } = toCliPrompt([{ role: 'user', text }], (path, kind) =>
      oracle.isExcludedPath(path, kind),
    );
    expect(prompt).not.toContain('SECRET_HOST_URI');
    expect(prompt).not.toContain('SECRET_UNC_PATH');
    expect(prompt).not.toContain('SECRET_SLASH_PATH');
    expect(prompt).toContain('KEEP_PROMPT');
    expect(fs.calls).toEqual([]);
  });
});
