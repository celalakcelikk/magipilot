// phase-5-linux D3 and inspection LINUX-I003: the `--lm` smoke passes only on whole, clean answers.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { realpathSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { STUB_COMPLETION } from '../../scripts/lib/noCli.mjs';
// Round 19 (A21): the negative-control residue rules, looked up by name so the cases fail on a
// value where they do not exist (the red ref).
import * as smokeVerdict from '../../scripts/lib/smokeVerdict.mjs';
import {
  lmFailures,
  noCliFailures,
  RUN_FOLDER_PREFIXES,
  tempResidue,
  treeKillFailures,
} from '../../scripts/lib/smokeVerdict.mjs';

// Plan (f) (Codex round 21, D46): the file calls a removal makes, for fakes of the disk.
type Disk = {
  rmSync(path: string, options: object): void;
  readdirSync(path: string): string[];
  existsSync(path: string): boolean;
  realpathSync(path: string): string;
  lstatSync(path: string): { isSymbolicLink(): boolean; isDirectory(): boolean };
};
type Folder = { dir: string; parent: string; real?: string; parentReal?: string };
type Identity = (dir: string, parent: string, fs?: Partial<Disk>) => Folder;
const DIR_STAT = { isSymbolicLink: () => false, isDirectory: () => true };
/** A fake disk on which every path is a plain folder that is its own canonical path. */
const fakeDisk = (extra: Partial<Disk>): Partial<Disk> => ({
  realpathSync: (path) => path,
  lstatSync: () => DIR_STAT,
  ...extra,
});

const answer = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  ms: 1000,
  chars: 15,
  tokenFound: true,
  ...extra,
});

const passing = {
  claudeModels: 3,
  codexModels: 1,
  claude: answer('claude-cli.haiku'),
  codex: answer('codex-cli.gpt-6.1-sol'),
};

describe('smoke:lm verdict (phase-5-linux D3)', () => {
  it('passes whole answers with enough models and groups', () => {
    expect(lmFailures(passing, 5)).toEqual([]);
  });

  it('fails a stream that delivered the token and then failed (LINUX-I003)', () => {
    const failures = lmFailures(
      { ...passing, claude: answer('claude-cli.haiku', { error: 'The Claude CLI failed.' }) },
      5,
    );
    expect(failures).toEqual([
      'the claude request (claude-cli.haiku) failed: The Claude CLI failed.',
    ]);
  });

  it('fails an answer without the token', () => {
    const failures = lmFailures(
      { ...passing, codex: answer('codex-cli.gpt-6.1-sol', { tokenFound: false }) },
      5,
    );
    expect(failures).toEqual(['the codex answer (codex-cli.gpt-6.1-sol) lacks the token']);
  });

  it('fails a model that was never asked, too few models, and too few groups', () => {
    const failures = lmFailures({ claudeModels: 1, codexModels: 0, claude: undefined }, 2);
    expect(failures).toEqual([
      'no claude model was asked',
      'no codex model was asked',
      'only 1 Claude models listed',
      'no Codex model listed',
      'only 2 process groups recorded (discovery missing?)',
    ]);
  });

  it('fails without results', () => {
    expect(lmFailures(undefined, 0)).toEqual(['the in-VS Code smoke step produced no results']);
  });
});

// docs/plans/phase-5-windows.md T14, A26: the verdict of `smoke-processes.mjs --no-cli`, so each
// observer is seen red without starting VS Code (verifier findings at d3f460f).
describe('smoke:no-cli verdict (phase-5-windows T14)', () => {
  const tags = { method: 'GET', path: '/api/tags', status: 200, markerSeen: false };
  const generate = { method: 'POST', path: '/api/generate', status: 200, markerSeen: false };
  const stub = { log: [tags, generate] };
  const clean = { pids: [], groups: [] };
  const inside = {
    completion: STUB_COMPLETION,
    noCliPath: true,
    chatModels: 0,
    warningCount: 1,
    startedGroups: [],
    startedLeaders: [],
  };

  it('passes a run with no CLI started, the stub completion and nothing left', () => {
    expect(noCliFailures(inside, stub, clean)).toEqual([]);
    expect(noCliFailures({ ...inside, warningCount: 0 }, stub, clean)).toEqual([]);
    expect(noCliFailures({ ...inside, warningCount: 2 }, stub, clean)).toEqual([]);
  });

  it('fails without results', () => {
    expect(noCliFailures(undefined, stub, clean)).toEqual([
      'the in-VS Code smoke step produced no results',
    ]);
  });

  it('fails a started leader (the win32 observer) and a started group', () => {
    expect(noCliFailures({ ...inside, startedLeaders: [{ pid: 7 }] }, stub, clean)).toEqual([
      'startedLeaders() is not empty ([{"pid":7}])',
    ]);
    expect(noCliFailures({ ...inside, startedGroups: [1959] }, stub, clean)).toEqual([
      'startedGroups() is not empty ([1959])',
    ]);
    expect(
      noCliFailures(
        { ...inside, startedLeaders: undefined, startedGroups: undefined },
        stub,
        clean,
      ),
    ).toEqual([
      'startedLeaders() is not empty (undefined)',
      'startedGroups() is not empty (undefined)',
    ]);
  });

  it('fails more than 2 warnings or no count', () => {
    expect(noCliFailures({ ...inside, warningCount: 3 }, stub, clean)).toEqual([
      'warningCount() is 3, expected 0 to 2',
    ]);
    expect(noCliFailures({ ...inside, warningCount: undefined }, stub, clean)).toEqual([
      'warningCount() is undefined, expected 0 to 2',
    ]);
    expect(noCliFailures({ ...inside, warningCount: -1 }, stub, clean)).toEqual([
      'warningCount() is -1, expected 0 to 2',
    ]);
  });

  it('fails when the host PATH was not the no-CLI PATH, or a CLI model was offered', () => {
    expect(
      noCliFailures({ ...inside, noCliPath: false, chatModels: undefined }, stub, clean),
    ).toEqual([
      "the extension host's PATH is not the no-CLI PATH; the chat models were not asked",
      'chat models offered: undefined, expected 0',
    ]);
    // Only an explicit true passes: a missing flag means the step did not check the PATH.
    expect(noCliFailures({ ...inside, noCliPath: undefined }, stub, clean)).toEqual([
      "the extension host's PATH is not the no-CLI PATH; the chat models were not asked",
    ]);
    expect(noCliFailures({ ...inside, chatModels: 2 }, stub, clean)).toEqual([
      'chat models offered: 2, expected 0',
    ]);
  });

  it("fails a completion that is not the stub's", () => {
    expect(noCliFailures({ ...inside, completion: 'a - b;' }, stub, clean)).toEqual([
      "the completion is not the stub's",
    ]);
  });

  it('fails unless the stub saw exactly one generate call, and fails the marker text', () => {
    expect(noCliFailures(inside, { log: [tags] }, clean)).toEqual([
      'the stub saw 0 generate calls, expected 1',
    ]);
    expect(noCliFailures(inside, { log: [tags, generate, generate] }, clean)).toEqual([
      'the stub saw 2 generate calls, expected 1',
    ]);
    expect(noCliFailures(inside, undefined, clean)).toEqual([
      'the stub saw 0 generate calls, expected 1',
    ]);
    expect(
      noCliFailures(inside, { log: [tags, { ...generate, markerSeen: true }] }, clean),
    ).toEqual(["a request to the stub held the .env file's text"]);
  });

  it('fails leftovers', () => {
    expect(noCliFailures(inside, stub, { pids: [41, 42], groups: [] })).toEqual([
      'owned processes survived VS Code: 41 42',
    ]);
    expect(noCliFailures(inside, stub, { pids: [], groups: [], unbounded: [9] })).toHaveLength(1);
  });
});

describe('smoke tree kill verdict (phase-5-windows D4a, A21, A22)', () => {
  it('--d4a: passes the sync path with at least one flush call and no async /T', () => {
    expect(treeKillFailures({ mode: 'sync', sync: 1, async: 0 }, true)).toEqual([]);
    expect(treeKillFailures({ mode: 'sync', sync: 3, async: 0 }, true)).toEqual([]);
  });

  it('--d4a: fails the async mode, no flush call, or any async /T, one line each', () => {
    expect(treeKillFailures({ mode: 'async', sync: 1, async: 0 }, true)).toEqual([
      '--d4a: tree kill mode async, not sync',
    ]);
    expect(treeKillFailures({ mode: 'sync', sync: 0, async: 0 }, true)).toEqual([
      '--d4a: no synchronous tree kill ran',
    ]);
    expect(treeKillFailures({ mode: 'sync', sync: 1, async: 2 }, true)).toEqual([
      '--d4a: 2 async tree kill(s) ran',
    ]);
  });

  it('default gate: passes the async path with no flush call, whatever the async count', () => {
    expect(treeKillFailures({ mode: 'async', sync: 0, async: 0 }, false)).toEqual([]);
    expect(treeKillFailures({ mode: 'async', sync: 0, async: 4 }, false)).toEqual([]);
  });

  it('default gate: fails the sync mode or any flush call', () => {
    expect(treeKillFailures({ mode: 'sync', sync: 0, async: 0 }, false)).toEqual([
      'tree kill mode sync, not async',
    ]);
    expect(treeKillFailures({ mode: 'async', sync: 1, async: 0 }, false)).toEqual([
      '1 synchronous tree kill(s) ran',
    ]);
  });
});

// Round 14 (owner delegation, 2026-11-15; D9; rows A22 and §9 "Crash residue in TEMP"): the smoke
// lists the temp folders its own run made. One left after a normal close is red; one left by a host
// the smoke killed is accepted crash residue, listed. Folders that were there before the run, and
// names without a run prefix, are never the run's.
describe('smoke: run-owned temp folders (round 14)', () => {
  const before = ['magipilot-claude-old1', 'magipilot-smoke-x', 'other'];
  const after = [
    ...before,
    'magipilot-claude-AbC123',
    'magipilot-claude-system-Q9',
    'magipilot-probe-Zz1',
    'magipilot-smoke-y',
    'unrelated',
  ];

  it('the prefixes are the folders a CLI call makes', () => {
    expect(RUN_FOLDER_PREFIXES).toEqual([
      'magipilot-claude-',
      'magipilot-codex-',
      'magipilot-models-',
      'magipilot-probe-',
      'magipilot-window-',
    ]);
  });

  // (stage 6 fixer) Every prefix that src passes to `makeEmptyDir` is a run prefix, read from the
  // source, so a new temp folder kind cannot go unlisted; the smoke's own `magipilot-smoke-` root
  // is not one.
  it("every makeEmptyDir prefix in src is covered; the smoke's own temp root is not", () => {
    const root = fileURLToPath(new URL('../../src', import.meta.url));
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((name) =>
      name.endsWith('.ts'),
    );
    const prefixes = new Set<string>();
    for (const name of files) {
      const text = readFileSync(join(root, name), 'utf8');
      // Round 21 build (WIN-NORMAL-CLEANUP-1): the CLI calls make their folders through the
      // registry (`registry.makeDir`, and `privateDir(registry, ...)` in the model probes), whose
      // prefixes the smoke must cover as well.
      for (const match of text.matchAll(
        /(?:makeEmptyDir|makeDir|privateDir)\((?:\s*registry,)?\s*'([^']*)'\s*\)/g,
      ))
        prefixes.add(match[1]!);
    }
    expect(prefixes.size).toBeGreaterThanOrEqual(9);
    const uncovered = [...prefixes].filter(
      (prefix) => !RUN_FOLDER_PREFIXES.some((run: string) => prefix.startsWith(run)),
    );
    expect(uncovered).toEqual([]);
    expect(RUN_FOLDER_PREFIXES.some((run: string) => 'magipilot-smoke-x'.startsWith(run))).toBe(
      false,
    );
  });

  it('after a normal close: each new run-owned folder is a failure', () => {
    const residue = tempResidue(before, after, false);
    expect(residue.left).toEqual([
      'magipilot-claude-AbC123',
      'magipilot-claude-system-Q9',
      'magipilot-probe-Zz1',
    ]);
    expect(residue.accepted).toEqual([]);
    expect(residue.failures).toEqual([
      'run-owned temp folders left after a normal close: 3 (magipilot-claude-AbC123 magipilot-claude-system-Q9 magipilot-probe-Zz1)',
    ]);
  });

  it('after the killed host: the same folders are accepted crash residue, not failures', () => {
    const residue = tempResidue(before, after, true);
    expect(residue.accepted).toEqual(residue.left);
    expect(residue.left).toHaveLength(3);
    expect(residue.failures).toEqual([]);
  });

  it("nothing new: no failure; a folder that was there before is never the run's", () => {
    expect(tempResidue(before, before, false)).toEqual({ left: [], accepted: [], failures: [] });
  });
});

// A21's negative-control residue (round 19, Codex Q9c-d; docs/plans/phase-5-windows.md A21). Since
// commit 2b's run-owned folder check, exactly one `smoke temp residue:` line per run is allowed in
// two modes only, at the default gate and with `--d4a`: `--leak-control --by-leader` with `left=5
// accepted=0` (4 `magipilot-claude-*` folders and 1 `magipilot-probe-*` folder; amended from 7 in
// round 22, EFF-3, after the attribution: each left folder is the cwd of an exited leader whose
// planted grandchild still runs) and
// `--crash-no-watchdog` with `left=3 accepted=3` (3 `magipilot-claude-*` folders). Any other count
// fails the row. After the planted processes stop, the left folders are removed by literal path
// (never by a name prefix or a recursive glob) and their removal is verified by listing TEMP. These
// runs are never clean normal-close evidence; A22's zero residue for its normal PASS runs is
// unchanged. Red at the head (neither rule exists).
describe('A21: the negative-control residue (round 19)', () => {
  type Residue = { left: string[]; accepted: string[]; failures: string[] };
  type Expected = (mode: string, residue: Residue) => string[];
  // Plan (f) (Codex round 21, D46): the folder is a record of the identity taken when it was made
  // (folderIdentity); a bare path has none and removes nothing.
  type Remove = (folder: unknown, names: readonly string[], fs?: Partial<Disk>) => string[];
  const verdict = smokeVerdict as unknown as Record<string, unknown>;
  const identityOf = (): Identity => {
    expect(typeof verdict.folderIdentity, 'smokeVerdict exports folderIdentity').toBe('function');
    return verdict.folderIdentity as Identity;
  };
  const expected = (): Expected => {
    expect(
      typeof verdict.negativeControlResidue,
      'smokeVerdict exports negativeControlResidue',
    ).toBe('function');
    return verdict.negativeControlResidue as Expected;
  };
  const remove = (): Remove => {
    expect(typeof verdict.removeResidue, 'smokeVerdict exports removeResidue').toBe('function');
    return verdict.removeResidue as Remove;
  };
  const claude = (n: number): string[] =>
    Array.from({ length: n }, (_, i) => `magipilot-claude-A${i}b2C3`);
  const BY_LEADER = [...claude(4), 'magipilot-probe-Zz9q1x'].sort();
  const CRASH = claude(3);

  it('--leak-control --by-leader: exactly left=5 accepted=0, 4 magipilot-claude-* and 1 magipilot-probe-* folders', () => {
    const check = expected();
    expect(check('by-leader', { left: BY_LEADER, accepted: [], failures: [] })).toEqual([]);
    // Another count, another kind, or accepted folders fail the row.
    expect(
      check('by-leader', { left: BY_LEADER.slice(1), accepted: [], failures: [] }),
    ).toHaveLength(1);
    expect(
      check('by-leader', {
        left: [...claude(5)].sort(),
        accepted: [],
        failures: [],
      }),
    ).toHaveLength(1);
    // The count before round 22's attribution (7: 6 claude and 1 probe) and round 21's red one (8).
    expect(
      check('by-leader', {
        left: [...claude(6), 'magipilot-probe-Zz9q1x'].sort(),
        accepted: [],
        failures: [],
      }),
    ).toHaveLength(1);
    expect(
      check('by-leader', {
        left: [...claude(7), 'magipilot-probe-Zz9q1x'].sort(),
        accepted: [],
        failures: [],
      }),
    ).toHaveLength(1);
    expect(check('by-leader', { left: BY_LEADER, accepted: BY_LEADER, failures: [] })).toHaveLength(
      1,
    );
  });

  it('--crash-no-watchdog: exactly left=3 accepted=3, 3 magipilot-claude-* folders', () => {
    const check = expected();
    expect(check('crash-no-watchdog', { left: CRASH, accepted: CRASH, failures: [] })).toEqual([]);
    expect(check('crash-no-watchdog', { left: CRASH, accepted: [], failures: [] })).toHaveLength(1);
    expect(
      check('crash-no-watchdog', {
        left: [...claude(2), 'magipilot-probe-Q1'],
        accepted: [...claude(2), 'magipilot-probe-Q1'],
        failures: [],
      }),
    ).toHaveLength(1);
    expect(
      check('crash-no-watchdog', { left: claude(4), accepted: claude(4), failures: [] }),
    ).toHaveLength(1);
  });

  it('the failure line is fixed text with the counts and the folder names, never a path', () => {
    const [line] = expected()('crash-no-watchdog', {
      left: claude(2),
      accepted: claude(2),
      failures: [],
    });
    expect(line).toBe(
      `negative-control residue (crash-no-watchdog): expected left=3 accepted=3 (3 magipilot-claude-*), got left=2 accepted=2 (${claude(2).join(' ')})`,
    );
  });

  it('the left folders are removed by literal path and their removal is verified by listing TEMP', () => {
    const removeResidue = remove();
    // Plan (f) (round 21): the folder is handed over with the identity recorded when it was made.
    const dir = mkdtempSync(join(tmpdir(), 'magipilot-smoke-temp-'));
    try {
      const names = [...claude(2), 'magipilot-probe-Q1'];
      for (const name of names) {
        mkdirSync(join(dir, name));
        writeFileSync(join(dir, name, 'f.txt'), 'x');
      }
      // A run-prefixed folder that is not this run's stays: nothing goes by prefix.
      mkdirSync(join(dir, 'magipilot-claude-OTHER'));
      const calls: string[] = [];
      const failures = removeResidue(identityOf()(dir, tmpdir()), names, {
        rmSync: (path, options) => {
          calls.push(`rm ${path}`);
          rmSync(path, options);
        },
        readdirSync: (path) => {
          calls.push(`list ${path}`);
          return readdirSync(path);
        },
      });
      expect(failures).toEqual([]);
      expect(calls).toEqual([...names.map((name) => `rm ${join(dir, name)}`), `list ${dir}`]);
      expect(readdirSync(dir)).toEqual(['magipilot-claude-OTHER']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The wiring in scripts/smoke-processes.mjs, read from its source (the win32 runs stay the VM's):
  // the verdict in the two modes only, and the removal in runVsCode's finally, after the planted
  // processes stop (stopOwnSleepers) and before the smoke's own temp root goes.
  it('smoke-processes.mjs checks the residue in the two modes and removes it after the planted processes stop', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../scripts/smoke-processes.mjs', import.meta.url)),
      'utf8',
    );
    expect(source).toMatch(
      /negativeControlFolders\(\{\s*mode: byLeader \? 'by-leader' : 'crash-no-watchdog'/,
    );
    const finallyAt = source.indexOf('await stopOwnSleepers(');
    const removeAt = source.indexOf('removeResidue(hostTemp, negativeResidue.names)');
    // The first removal of the temp root after it (--leak-control has its own, earlier); plan (f)
    // (round 21) routes it through the canonical-path guard.
    const rootAt = source.indexOf('removeRunRoot();', removeAt);
    expect(finallyAt).toBeGreaterThan(0);
    expect(removeAt).toBeGreaterThan(finallyAt);
    expect(rootAt).toBeGreaterThan(removeAt);
    expect(source.slice(finallyAt, removeAt)).toMatch(
      /if \(\(byLeader \|\| crashNoWatchdog\) && negativeResidue\)/,
    );
  });

  // WIN-RESIDUE-1 (Codex round 20): matching counts do not establish ownership. In the two modes
  // the smoke gives the extension host a temp folder of its own (makeEmptyDir is
  // mkdtempSync(join(tmpdir(), prefix)), runner.ts), so the run's folders are told apart by where
  // they are, not by their number. Counts stay the verdict; the run's own folders are removed
  // whatever the counts; a run-prefixed folder new in the shared TEMP is never removed and is
  // named in a FAIL line, even when the counts match. This replaces the fixer pass's rule (removal
  // only on matching counts, a94d29b).
  type Folders = (
    run: {
      mode: 'by-leader' | 'crash-no-watchdog';
      crashed: boolean;
      temp: string;
      tempBefore: readonly string[];
      hostTemp: string;
    },
    fs?: { readdirSync(path: string): string[] },
  ) => {
    residue: Residue;
    failures: string[];
    removal: { dir: string; names: string[] };
  };
  type Temp = (options: { platform: string; env: Record<string, string>; temp: string }) => {
    dir: string;
    env: Record<string, string>;
    own: boolean;
  };
  const folders = (): Folders => {
    expect(
      typeof verdict.negativeControlFolders,
      'smokeVerdict exports negativeControlFolders',
    ).toBe('function');
    return verdict.negativeControlFolders as Folders;
  };
  const hostTempOf = (): Temp => {
    expect(typeof verdict.negativeControlTemp, 'smokeVerdict exports negativeControlTemp').toBe(
      'function',
    );
    return verdict.negativeControlTemp as Temp;
  };
  const FOREIGN = 'magipilot-claude-FOREIGN';
  // Plan (f): the record of a host folder on a fake disk (fakeDisk), made directly in /tmp-x.
  const FAKE_DIR = join('/tmp-x', 'magipilot-smoke-temp-X');
  const FAKE_FOLDER: Folder = {
    dir: FAKE_DIR,
    parent: dirname(FAKE_DIR),
    real: FAKE_DIR,
    parentReal: dirname(FAKE_DIR),
  };

  // The case Codex named: one of the run's folders goes during cleanup while another Magipilot
  // window makes a Claude folder (with its system prompt) in the shared TEMP; the count matches.
  // Red at the head: the host's folder is the shared TEMP, the counts match, the foreign folder is
  // handed to the removal and deleted.
  it('same-count substitution: a foreign folder in the shared TEMP is never removed and is named, even when the count matches', () => {
    const shared = mkdtempSync(join(tmpdir(), 'mp-a21-shared-'));
    try {
      mkdirSync(join(shared, 'magipilot-claude-BEFORE'));
      const tempBefore = readdirSync(shared);
      const host = hostTempOf()({ platform: process.platform, env: {}, temp: shared });
      // The run's host makes its 3 folders; one goes before the check.
      const own = claude(3);
      for (const name of own) mkdirSync(join(host.dir, name));
      rmSync(join(host.dir, own[2] as string), { recursive: true });
      // Another window makes one in the shared TEMP during the run.
      mkdirSync(join(shared, FOREIGN));
      writeFileSync(join(shared, FOREIGN, 'system.md'), 'not this run');
      const plan = folders()({
        mode: 'crash-no-watchdog',
        crashed: true,
        temp: shared,
        tempBefore,
        hostTemp: host.dir,
      });
      const removed = remove()(host, plan.removal.names);
      expect(existsSync(join(shared, FOREIGN, 'system.md')), 'the foreign folder deleted').toBe(
        true,
      );
      expect(existsSync(join(shared, 'magipilot-claude-BEFORE'))).toBe(true);
      // Named: the run's own count is wrong (2), and the foreign folder is reported, kept.
      expect(plan.failures).toEqual([
        `negative-control residue (crash-no-watchdog): expected left=3 accepted=3 (3 magipilot-claude-*), got left=2 accepted=2 (${own.slice(0, 2).join(' ')})`,
        `negative-control residue outside the run's temp folder, kept: 1 (${FOREIGN})`,
      ]);
      // The run's own folders are removed whatever the count.
      expect(removed).toEqual([]);
      expect(readdirSync(host.dir)).toEqual([]);
    } finally {
      rmSync(shared, { recursive: true, force: true });
    }
  });

  it("counts are the verdict only: the run's folders are removed whatever the counts, and a foreign folder fails the row even when they match", () => {
    const shared = mkdtempSync(join(tmpdir(), 'mp-a21-shared-'));
    try {
      const tempBefore = readdirSync(shared);
      const host = hostTempOf()({ platform: process.platform, env: {}, temp: shared });
      for (const name of CRASH) mkdirSync(join(host.dir, name));
      mkdirSync(join(shared, FOREIGN));
      const run = {
        mode: 'crash-no-watchdog' as const,
        crashed: true,
        temp: shared,
        tempBefore,
        hostTemp: host.dir,
      };
      const matching = folders()(run);
      expect(matching.residue.left).toEqual(CRASH);
      expect(matching.failures).toEqual([
        `negative-control residue outside the run's temp folder, kept: 1 (${FOREIGN})`,
      ]);
      expect(matching.removal).toEqual({ dir: host.dir, names: CRASH });
      // A wrong count is a failure, and the run's folders are still handed to the removal.
      mkdirSync(join(host.dir, 'magipilot-claude-EXTRA'));
      rmSync(join(shared, FOREIGN), { recursive: true });
      const wrong = folders()(run);
      expect(wrong.failures).toHaveLength(1);
      expect(wrong.failures[0]).toMatch(
        /^negative-control residue \(crash-no-watchdog\): expected/,
      );
      expect(wrong.removal).toEqual({
        dir: host.dir,
        names: [...CRASH, 'magipilot-claude-EXTRA'].sort(),
      });
      // Nothing outside the run's folder and the right count: no failure.
      rmSync(join(host.dir, 'magipilot-claude-EXTRA'), { recursive: true });
      expect(folders()(run).failures).toEqual([]);
    } finally {
      rmSync(shared, { recursive: true, force: true });
    }
  });

  it('the host gets a temp folder of its own in TEMP: TEMP and TMP on win32 (each spelling the environment has), TMPDIR elsewhere', () => {
    const shared = mkdtempSync(join(tmpdir(), 'mp-a21-shared-'));
    try {
      const make = hostTempOf();
      const win = make({
        platform: 'win32',
        env: { Temp: 'C:\\T', tmp: 'C:\\T', Path: 'C:\\x' },
        temp: shared,
      });
      expect(win.own).toBe(true);
      expect(dirname(win.dir)).toBe(shared);
      expect(basename(win.dir)).toMatch(/^magipilot-smoke-temp-/);
      expect(readdirSync(win.dir)).toEqual([]);
      expect(win.env).toEqual({ Temp: win.dir, tmp: win.dir });
      const bare = make({ platform: 'win32', env: {}, temp: shared });
      expect(bare.env).toEqual({ TEMP: bare.dir, TMP: bare.dir });
      const posix = make({ platform: 'darwin', env: { TMPDIR: '/var/x/' }, temp: shared });
      expect(posix.env).toEqual({ TMPDIR: posix.dir });
      // Not a run folder: the shared TEMP's residue never counts it.
      expect(RUN_FOLDER_PREFIXES.some((prefix) => basename(win.dir).startsWith(prefix))).toBe(
        false,
      );
    } finally {
      rmSync(shared, { recursive: true, force: true });
    }
  });

  // On Windows a folder can stay busy: the host's folder goes in runVsCode's finally, so nothing
  // may escape; a folder still there gives a fixed line with its name (never a path).
  it("the host's own temp folder is removed after the residue, and a removal that throws escapes nothing", () => {
    type RemoveHost = (hostTemp: unknown, fs?: Partial<Disk>) => string[];
    expect(typeof verdict.removeHostTemp, 'smokeVerdict exports removeHostTemp').toBe('function');
    const removeHost = verdict.removeHostTemp as RemoveHost;
    const shared = mkdtempSync(join(tmpdir(), 'mp-a21-shared-'));
    try {
      const dir = join(shared, 'magipilot-smoke-temp-Ab12');
      mkdirSync(join(dir, 'vscode-ipc'), { recursive: true });
      expect(removeHost(identityOf()(dir, shared))).toEqual([]);
      expect(existsSync(dir)).toBe(false);
    } finally {
      rmSync(shared, { recursive: true, force: true });
    }
    let failures: string[] = [];
    expect(() => {
      const dir = join('/tmp-x', 'magipilot-smoke-temp-Ab12');
      failures = removeHost(
        { dir, parent: dirname(dir), real: dir, parentReal: dirname(dir) },
        fakeDisk({
          rmSync: () => {
            throw Object.assign(new Error('busy'), { code: 'EBUSY' });
          },
          existsSync: () => true,
        }),
      );
    }).not.toThrow();
    expect(failures).toEqual([
      'negative-control temp folder not removed: magipilot-smoke-temp-Ab12',
    ]);
  });

  it("smoke-processes.mjs gives the host its temp folder in the two modes and removes it in the finally, after the residue and before the smoke's root", () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../scripts/smoke-processes.mjs', import.meta.url)),
      'utf8',
    );
    expect(source).toContain(
      '    if (byLeader || crashNoWatchdog) {\n      hostTemp = negativeControlTemp({\n',
    );
    expect(source).toContain('        ...(hostTemp ? hostTemp.env : {}),\n');
    expect(source).toContain('if (negative) negativeResidue = negative.removal;');
    expect(source.match(/negativeResidue = /g)).toHaveLength(1);
    const removeAt = source.indexOf('removeResidue(hostTemp, negativeResidue.names)');
    const hostAt = source.indexOf('removeHostTemp(hostTemp)');
    const rootAt = source.indexOf('removeRunRoot();', removeAt);
    expect(removeAt).toBeGreaterThan(0);
    expect(hostAt).toBeGreaterThan(removeAt);
    expect(rootAt).toBeGreaterThan(hostAt);
    expect(source.slice(removeAt, hostAt)).toContain('    if (hostTemp?.own) {\n');
  });

  // On Windows a killed CLI's folder can stay busy past rmSync's retries (EBUSY, EPERM): the
  // removal runs in runVsCode's finally, so nothing may escape it; the other names are still
  // removed, and the listing gives the fixed line for the folder still there.
  it('an rmSync that throws escapes nothing: the other names are still removed, and the listing reports the one left', () => {
    const removeResidue = remove();
    const calls: string[] = [];
    let failures: string[] = [];
    expect(() => {
      failures = removeResidue(
        FAKE_FOLDER,
        ['magipilot-claude-A1', 'magipilot-claude-A2'],
        fakeDisk({
          rmSync: (path) => {
            calls.push(path);
            if (path.endsWith('A1')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
          },
          readdirSync: () => ['magipilot-claude-A1'],
        }),
      );
    }).not.toThrow();
    expect(calls).toEqual([
      join(FAKE_FOLDER.dir, 'magipilot-claude-A1'),
      join(FAKE_FOLDER.dir, 'magipilot-claude-A2'),
    ]);
    expect(failures).toEqual(['negative-control residue not removed: magipilot-claude-A1']);
    // A listing that throws escapes nothing either: the removal cannot be verified.
    let unlisted: string[] = [];
    expect(() => {
      unlisted = removeResidue(
        FAKE_FOLDER,
        ['magipilot-claude-A1'],
        fakeDisk({
          rmSync: () => undefined,
          readdirSync: () => {
            throw Object.assign(new Error('denied'), { code: 'EACCES' });
          },
        }),
      );
    }).not.toThrow();
    expect(unlisted).toEqual([
      'negative-control residue not verified: TEMP could not be listed (EACCES)',
    ]);
  });

  it('a folder still listed after the removal, or a name that is not a literal run folder, fails', () => {
    const removeResidue = remove();
    const kept = removeResidue(
      FAKE_FOLDER,
      ['magipilot-claude-A1'],
      fakeDisk({ rmSync: () => undefined, readdirSync: () => ['magipilot-claude-A1'] }),
    );
    expect(kept).toEqual(['negative-control residue not removed: magipilot-claude-A1']);
    for (const name of [
      '../magipilot-claude-A1',
      'magipilot-claude-*',
      'other-A1',
      'magipilot-claude-a/b',
    ]) {
      const calls: string[] = [];
      const failures = removeResidue(
        FAKE_FOLDER,
        [name],
        fakeDisk({ rmSync: (path) => void calls.push(path), readdirSync: () => [] }),
      );
      expect(failures, name).toEqual([
        `negative-control residue: not a literal run folder name: ${name}`,
      ]);
      expect(calls, name).toEqual([]);
    }
  });
});

// Plan (f) (Codex round 21, D46; docs/plans/phase-5-windows.md §9 "Crash residue in TEMP"): every
// destructive cleanup entry point of the smoke compares canonical paths (realpath) before it
// removes anything, and an identity it cannot resolve preserves the folder. A folder the run made
// is handed to its removal with the identity recorded when it was made (folderIdentity): its
// canonical path and that of the folder it was made in. It is removed only while it is still that
// folder: a real folder (not a link or a junction), directly in that parent, not the parent
// itself, with the run's prefix. An empty list from negativeControlFolders does not protect TEMP by
// itself, so removeHostTemp checks too. Red at the head: no identity is recorded, a bare path is
// removed, and the TEMP guard compares strings.
describe('plan (f): canonical paths before every smoke cleanup (Codex round 21, D46)', () => {
  const verdict = smokeVerdict as unknown as Record<string, unknown>;
  type RemoveHost = (hostTemp: unknown, fs?: Partial<Disk>) => string[];
  type Remove = (folder: unknown, names: readonly string[], fs?: Partial<Disk>) => string[];
  type RemoveOwn = (
    folder: unknown,
    prefix: string,
    fs?: Partial<Disk>,
  ) => { removed: boolean; kept?: string };
  type Folders = (
    run: {
      mode: 'by-leader' | 'crash-no-watchdog';
      crashed: boolean;
      temp: string;
      tempBefore: readonly string[];
      hostTemp: string;
    },
    fs?: Partial<Disk>,
  ) => { failures: string[]; removal: { dir: string; names: string[] } };
  type Temp = (options: {
    platform: string;
    env: Record<string, string>;
    temp: string;
  }) => Folder & { env: Record<string, string>; own: boolean };
  const fn = <T>(name: string): T => {
    expect(typeof verdict[name], `smokeVerdict exports ${name}`).toBe('function');
    return verdict[name] as T;
  };
  // A junction on win32 (no privilege needed), a symbolic link elsewhere.
  const link = (target: string, path: string) => symlinkSync(target, path, 'junction');
  const canonical = (path: string) => realpathSync.native(path);
  const withShared = (body: (shared: string) => void) => {
    const shared = mkdtempSync(join(tmpdir(), 'mp-f-shared-'));
    try {
      body(shared);
    } finally {
      rmSync(shared, { recursive: true, force: true });
    }
  };
  const denied = () => {
    throw Object.assign(new Error('denied'), { code: 'EACCES' });
  };

  it('removeHostTemp: a bare path has no recorded identity and is kept, so TEMP handed over as a path loses nothing', () => {
    withShared((shared) => {
      writeFileSync(join(shared, 'keep.txt'), 'x');
      mkdirSync(join(shared, 'magipilot-claude-OLD'));
      const failures = fn<RemoveHost>('removeHostTemp')(shared);
      expect(existsSync(join(shared, 'keep.txt')), "TEMP's content deleted").toBe(true);
      expect(existsSync(join(shared, 'magipilot-claude-OLD'))).toBe(true);
      expect(failures).toEqual([
        `negative-control temp folder kept: ${basename(shared)} (no recorded identity)`,
      ]);
    });
  });

  it('removeHostTemp: a recorded folder that is TEMP itself, or was replaced by a link to TEMP, is kept', () => {
    withShared((shared) => {
      writeFileSync(join(shared, 'keep.txt'), 'x');
      const removeHost = fn<RemoveHost>('removeHostTemp');
      // TEMP itself (the guard compared strings only): its canonical path is TEMP's.
      const self = {
        dir: shared,
        parent: shared,
        real: canonical(shared),
        parentReal: canonical(shared),
      };
      expect(removeHost(self)).toEqual([
        `negative-control temp folder kept: ${basename(shared)} (TEMP itself)`,
      ]);
      // The run's folder, made and recorded, then replaced by a link to TEMP.
      const dir = join(shared, 'magipilot-smoke-temp-Sw4p');
      mkdirSync(dir);
      const recorded = fn<Identity>('folderIdentity')(dir, shared);
      rmSync(dir, { recursive: true });
      link(shared, dir);
      expect(removeHost(recorded)).toEqual([
        'negative-control temp folder kept: magipilot-smoke-temp-Sw4p (a link)',
      ]);
      expect(existsSync(join(shared, 'keep.txt')), "TEMP's content deleted").toBe(true);
    });
  });

  it("removeHostTemp removes the run's own folder while it is the recorded one, directly in TEMP, also when TEMP is named through a link", () => {
    withShared((shared) => {
      const removeHost = fn<RemoveHost>('removeHostTemp');
      const identity = fn<Identity>('folderIdentity');
      // TEMP as the process names it (on the Mac /var/folders/..., canonical /private/var/...).
      const plain = mkdtempSync(join(shared, 'magipilot-smoke-temp-'));
      mkdirSync(join(plain, 'magipilot-claude-A1'));
      const plainId = identity(plain, shared);
      expect(removeHost(plainId)).toEqual([]);
      expect(existsSync(plain)).toBe(false);
      // TEMP named through a link: the canonical paths still match.
      const real = join(shared, 'real-temp');
      mkdirSync(real);
      const named = join(shared, 'named-temp');
      link(real, named);
      const viaLink = mkdtempSync(join(named, 'magipilot-smoke-temp-'));
      expect(removeHost(identity(viaLink, named))).toEqual([]);
      expect(readdirSync(real)).toEqual([]);
      // Already gone: nothing to remove, no failure.
      expect(removeHost(plainId)).toEqual([]);
    });
  });

  it('a folder whose TEMP was named through a link that now points elsewhere is kept, and the folder behind the new link survives', () => {
    withShared((shared) => {
      const removeHost = fn<RemoveHost>('removeHostTemp');
      const identity = fn<Identity>('folderIdentity');
      const first = join(shared, 'first');
      const second = join(shared, 'second');
      mkdirSync(first);
      mkdirSync(second);
      const named = join(shared, 'named');
      link(first, named);
      const dir = mkdtempSync(join(named, 'magipilot-smoke-temp-'));
      const recorded = identity(dir, named);
      // The link is pointed at another folder that holds a folder of the same name.
      if (process.platform === 'win32') rmdirSync(named);
      else unlinkSync(named);
      link(second, named);
      mkdirSync(join(second, basename(dir)));
      writeFileSync(join(second, basename(dir), 'keep.txt'), 'x');
      expect(removeHost(recorded)).toEqual([
        `negative-control temp folder kept: ${basename(dir)} (canonical path changed since it was made)`,
      ]);
      expect(existsSync(join(second, basename(dir), 'keep.txt'))).toBe(true);
      expect(existsSync(join(first, basename(dir)))).toBe(true);
    });
  });

  it('negativeControlTemp records the canonical identity of the folder it makes and of TEMP', () => {
    withShared((shared) => {
      const host = fn<Temp>('negativeControlTemp')({ platform: 'darwin', env: {}, temp: shared });
      expect(host.dir.startsWith(shared)).toBe(true);
      expect(host.parent).toBe(shared);
      expect(host.real).toBe(canonical(host.dir));
      expect(host.parentReal).toBe(canonical(shared));
      expect(host.own).toBe(true);
    });
  });

  it('an identity that cannot be resolved keeps the folder: nothing is removed', () => {
    const removeHost = fn<RemoveHost>('removeHostTemp');
    const calls: string[] = [];
    const dir = join('/tmp-x', 'magipilot-smoke-temp-Ab12');
    // Not resolved when it was made.
    const unresolved = fn<Identity>('folderIdentity')(dir, dirname(dir), {
      realpathSync: denied,
    });
    expect(unresolved.real).toBeUndefined();
    expect(
      removeHost(
        unresolved,
        fakeDisk({ rmSync: (path) => void calls.push(path), existsSync: () => true }),
      ),
    ).toEqual([
      'negative-control temp folder kept: magipilot-smoke-temp-Ab12 (identity not resolved when it was made)',
    ]);
    // Recorded, but not resolved now.
    const recorded = { dir, parent: dirname(dir), real: dir, parentReal: dirname(dir) };
    expect(
      removeHost(
        recorded,
        fakeDisk({
          realpathSync: denied,
          rmSync: (path) => void calls.push(path),
          existsSync: () => true,
        }),
      ),
    ).toEqual([
      'negative-control temp folder kept: magipilot-smoke-temp-Ab12 (not resolved: EACCES)',
    ]);
    // TEMP not resolved now.
    expect(
      removeHost(
        recorded,
        fakeDisk({
          realpathSync: (path) => (path === dir ? dir : denied()),
          rmSync: (path) => void calls.push(path),
          existsSync: () => true,
        }),
      ),
    ).toEqual([
      'negative-control temp folder kept: magipilot-smoke-temp-Ab12 (TEMP not resolved: EACCES)',
    ]);
    expect(calls).toEqual([]);
  });

  it('negativeControlFolders: a host folder that resolves to TEMP attributes nothing, even when its path differs; one that cannot be resolved neither', () => {
    withShared((shared) => {
      mkdirSync(join(shared, 'magipilot-claude-OLD'));
      const tempBefore = readdirSync(shared);
      mkdirSync(join(shared, 'magipilot-claude-NEW'));
      const hostLink = join(shared, 'magipilot-smoke-temp-L1nk');
      link(shared, hostLink);
      const folders = fn<Folders>('negativeControlFolders');
      const run = {
        mode: 'crash-no-watchdog' as const,
        crashed: true,
        temp: shared,
        tempBefore,
        hostTemp: hostLink,
      };
      const viaLink = folders(run);
      expect(viaLink.removal.names, "TEMP's folders handed to the removal").toEqual([]);
      expect(viaLink.failures).toContain(
        'negative-control residue: the host had no temp folder of its own; nothing removed',
      );
      const own = mkdtempSync(join(shared, 'magipilot-smoke-temp-'));
      mkdirSync(join(own, 'magipilot-claude-A1'));
      const unresolved = folders(
        { ...run, hostTemp: own },
        { readdirSync: (path) => readdirSync(path), realpathSync: denied },
      );
      expect(unresolved.removal.names).toEqual([]);
      expect(unresolved.failures).toContain(
        "negative-control residue: the host's temp folder or TEMP could not be resolved (EACCES); nothing removed",
      );
      expect(existsSync(join(shared, 'magipilot-claude-OLD'))).toBe(true);
    });
  });

  it('removeResidue: a bare path, a folder replaced by a link, or an entry that is a link removes nothing there; the entry is named', () => {
    withShared((shared) => {
      const removeResidue = fn<Remove>('removeResidue');
      const outside = join(shared, 'outside');
      mkdirSync(outside);
      writeFileSync(join(outside, 'keep.txt'), 'x');
      // A bare path: no identity.
      const bare = mkdtempSync(join(shared, 'magipilot-smoke-temp-'));
      mkdirSync(join(bare, 'magipilot-claude-A1'));
      const bareFailures = removeResidue(bare, ['magipilot-claude-A1']);
      expect(existsSync(join(bare, 'magipilot-claude-A1')), 'a folder of a bare path removed').toBe(
        true,
      );
      expect(bareFailures).toEqual([
        'negative-control residue kept: its folder is not verified (no recorded identity)',
      ]);
      const identity = fn<Identity>('folderIdentity');
      // The folder, recorded, then replaced by a link to a folder that holds a same-named folder.
      const host = mkdtempSync(join(shared, 'magipilot-smoke-temp-'));
      const recorded = identity(host, shared);
      rmSync(host, { recursive: true });
      mkdirSync(join(outside, 'magipilot-claude-A1'));
      link(outside, host);
      expect(removeResidue(recorded, ['magipilot-claude-A1'])).toEqual([
        'negative-control residue kept: its folder is not verified (a link)',
      ]);
      expect(
        existsSync(join(outside, 'magipilot-claude-A1')),
        'a folder behind the link removed',
      ).toBe(true);
      // An entry that is a link: kept and named, link and target intact; a real entry beside it goes.
      const own = mkdtempSync(join(shared, 'magipilot-smoke-temp-'));
      mkdirSync(join(own, 'magipilot-claude-B1'));
      link(outside, join(own, 'magipilot-claude-B2'));
      expect(
        removeResidue(identity(own, shared), ['magipilot-claude-B1', 'magipilot-claude-B2']),
      ).toEqual(['negative-control residue kept: magipilot-claude-B2 (a link)']);
      expect(readdirSync(own)).toEqual(['magipilot-claude-B2']);
      expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
    });
  });

  it("removeOwnFolder (the smoke's own root): removed only with its prefix and recorded identity; another prefix or a link is kept", () => {
    withShared((shared) => {
      const removeOwn = fn<RemoveOwn>('removeOwnFolder');
      const identity = fn<Identity>('folderIdentity');
      const root = mkdtempSync(join(shared, 'magipilot-smoke-'));
      mkdirSync(join(root, 'workspace', 'src'), { recursive: true });
      expect(removeOwn(identity(root, shared), 'magipilot-smoke-')).toEqual({ removed: true });
      expect(existsSync(root)).toBe(false);
      const other = mkdtempSync(join(shared, 'other-'));
      expect(removeOwn(identity(other, shared), 'magipilot-smoke-')).toEqual({
        removed: false,
        kept: 'not a magipilot-smoke-* folder',
      });
      expect(existsSync(other)).toBe(true);
      const swapped = mkdtempSync(join(shared, 'magipilot-smoke-'));
      const recorded = identity(swapped, shared);
      rmSync(swapped, { recursive: true });
      link(other, swapped);
      expect(removeOwn(recorded, 'magipilot-smoke-')).toEqual({ removed: false, kept: 'a link' });
      expect(existsSync(other)).toBe(true);
      expect(removeOwn('/x/magipilot-smoke-Q', 'magipilot-smoke-')).toEqual({
        removed: false,
        kept: 'no recorded identity',
      });
    });
  });

  it('smoke-processes.mjs removes nothing by a bare path: its root, the host folder and the residue go through the guard', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../scripts/smoke-processes.mjs', import.meta.url)),
      'utf8',
    );
    expect(source).toContain('const runRoot = folderIdentity(tempRoot, tmpdir());');
    expect(source).toContain("removeOwnFolder(runRoot, 'magipilot-smoke-')");
    // The one rmSync left is the bench results file of the run (a fixed file, not a folder).
    expect(source.match(/rmSync\(/g)).toEqual(['rmSync(']);
    expect(source).toContain('rmSync(benchResults, { force: true });');
    expect(source).toContain('removeHostTemp(hostTemp)');
    expect(source).toContain('removeResidue(hostTemp, negativeResidue.names)');
    // --leak-control's finally, the two early returns of main and runVsCode's finally.
    expect(source.match(/removeRunRoot\(\);/g)?.length).toBeGreaterThanOrEqual(4);
  });
});

// Step 8 (A23 harness fix, 2026-11-17): the inline flow's verdict of smoke-processes.mjs, moved
// here so its strictness is pinned: on win32 the live CLIs come from the recorded leaders, and the
// checks still fail when no warm spare is alive or Codex never saw the request left for shutdown.
describe('A23: the inline verdict (step 8)', () => {
  type Mode = {
    realCli: boolean;
    real: boolean;
    codex: boolean;
    ownership: 'leader' | 'marker';
  };
  type Inline = (inside: Record<string, unknown>, mode: Mode) => string[];
  const verdict = smokeVerdict as unknown as Record<string, unknown>;
  const inline = (): Inline => {
    expect(typeof verdict.inlineFailures, 'smokeVerdict exports inlineFailures').toBe('function');
    return verdict.inlineFailures as Inline;
  };
  const REAL: Mode = { realCli: true, real: true, codex: false, ownership: 'leader' };
  const REAL_CODEX: Mode = { realCli: true, real: false, codex: true, ownership: 'leader' };
  const FAKE: Mode = { realCli: false, real: false, codex: false, ownership: 'marker' };
  const UNMARKED: Mode = { ...FAKE, ownership: 'leader' };
  const SPARE = 'expected warm spare processes while VS Code was running';
  const UNSEEN = 'the Codex request left for shutdown was never seen running';
  const ENDED = 'the Codex request left for shutdown ended before VS Code closed';
  const OWNERSHIP = 'the in-VS Code step did not count by recorded leader';

  it("passes A23's win32 shape: the marker saw nothing, the recorded leaders saw the spare", () => {
    const inside = {
      ownership: 'leader',
      completions: ['', '  return a + b;', ''],
      aliveAfterCompletions: [7088],
      markerAliveAfterCompletions: 0,
    };
    expect(inline()(inside, REAL)).toEqual([]);
  });

  it('fails when no warm spare is alive, by leader or by marker', () => {
    const real = { ownership: 'leader', completions: ['x'], aliveAfterCompletions: [] };
    expect(inline()(real, REAL)).toEqual([SPARE]);
    const fake = {
      ownership: 'marker',
      completions: ['a + b;'],
      aliveAfterCompletions: [41],
      hungRequest: true,
    };
    expect(inline()(fake, FAKE)).toEqual([SPARE]);
    expect(inline()({ ...fake, aliveAfterCompletions: [41, 42] }, FAKE)).toEqual([]);
    expect(inline()({ ...fake, ownership: 'leader' }, UNMARKED)).toEqual([SPARE]);
  });

  it('fails when Codex never saw the request left for shutdown, or it ended early', () => {
    const base = { ownership: 'leader', completions: ['x'], aliveAfterCompletions: [] };
    expect(inline()({ ...base, shutdownRequestSeen: false }, REAL_CODEX)).toEqual([UNSEEN]);
    expect(inline()(base, REAL_CODEX)).toEqual([UNSEEN]);
    expect(inline()({ ...base, shutdownRequestSeen: true }, REAL_CODEX)).toEqual([ENDED]);
    expect(
      inline()({ ...base, shutdownRequestSeen: true, shutdownRequestAliveAtEnd: true }, REAL_CODEX),
    ).toEqual([]);
    // Codex has no warm pool (D8): no spare is asked for.
    const fakeCodex = { ...UNMARKED, codex: true };
    expect(
      inline()(
        {
          ...base,
          completions: ['a + b;'],
          hungRequest: true,
          shutdownRequestSeen: true,
          shutdownRequestAliveAtEnd: true,
        },
        fakeCodex,
      ),
    ).toEqual([]);
  });

  it('fails when the step did not count by leader though the script asked for it', () => {
    const inside = { completions: ['x'], aliveAfterCompletions: [12] };
    expect(inline()({ ...inside, ownership: 'marker' }, REAL)).toEqual([OWNERSHIP]);
    expect(inline()(inside, REAL)).toEqual([OWNERSHIP]);
    // The marker runs ask for nothing of the kind (the step of an older build writes no field).
    expect(
      inline()({ completions: ['a + b;'], aliveAfterCompletions: [1, 2], hungRequest: true }, FAKE),
    ).toEqual([]);
  });

  it('keeps the completion and in-flight checks', () => {
    expect(
      inline()({ completions: ['nope'], aliveAfterCompletions: [1, 2], hungRequest: false }, FAKE),
    ).toEqual([
      'no completion came back from the fake CLI',
      'no request was in flight at shutdown',
    ]);
    expect(
      inline()({ ownership: 'leader', completions: [' ', ''], aliveAfterCompletions: [3] }, REAL),
    ).toEqual(['no completion came back from the real CLI']);
  });
});

// Step 8, round 2 (Codex A23-SHUTDOWN-OBSERVATION-1, 2026-11-17): a fake run cross-checks the shutdown
// request the step reported alive at the end against the fake's own log of the requests that ended
// by themselves (`selfExit`, the finite fixture): a pass must mean VS Code's shutdown met it.
describe('A23-SHUTDOWN-OBSERVATION-1: the self-exit cross-check (step 8 round 2)', () => {
  type Mode = { realCli: boolean; real: boolean; codex: boolean; ownership: 'leader' | 'marker' };
  type Inline = (inside: Record<string, unknown>, mode: Mode, selfExited?: number[]) => string[];
  const inline = smokeVerdict.inlineFailures as unknown as Inline;
  const FAKE_CODEX: Mode = { realCli: false, real: false, codex: true, ownership: 'leader' };
  const SELF =
    'the Codex request left for shutdown was reported alive at the end but ended by itself';
  const ENDED = 'the Codex request left for shutdown ended before VS Code closed';
  const base = {
    ownership: 'leader',
    completions: ['a + b;'],
    aliveAfterCompletions: [],
    hungRequest: true,
    shutdownRequestSeen: true,
    shutdownRequestPid: 9596,
  };

  it('fails when the request reported alive at the end ended by itself (the false pass)', () => {
    const inside = { ...base, shutdownRequestAliveAtEnd: true };
    expect(inline(inside, FAKE_CODEX, [9596])).toEqual([SELF]);
  });

  it('passes when the request reported alive never ended by itself (stopped at shutdown)', () => {
    const inside = { ...base, shutdownRequestAliveAtEnd: true };
    expect(inline(inside, FAKE_CODEX, [])).toEqual([]);
    expect(inline(inside, FAKE_CODEX, [4242])).toEqual([]);
    expect(inline(inside, FAKE_CODEX)).toEqual([]);
  });

  it('a request reported ended keeps its own failure only (the preserved failure)', () => {
    expect(inline(base, FAKE_CODEX, [9596])).toEqual([ENDED]);
  });
});
