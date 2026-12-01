// P5 of docs/plans/phase-2-hardening.md: the exclusion oracle and the content net inside VS Code,
// with real workspace files. The fake CLI records which markers reached its stdin (never the
// text), so each test checks that an excluded file's marker did not and a kept one did.
import * as assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import * as vscode from 'vscode';
import type { TestApi } from '../../src/extension';
import { removeTree } from '../support/removeTree.mjs';
import { shortNameOf, skipWithoutShortNames } from '../support/shortName.mjs';
import { skipOnWin32, skipUnlessWin32 } from '../support/skip5c.mjs';
import { symlinksAllowed } from '../support/symlinks.mjs';
import { fakeCliCommand } from '../../scripts/lib/fakeCli.mjs';

// The .mjs on POSIX, out/test/fake-cli/fake-cli.exe on win32 (docs/plans/phase-5-windows.md T2).
const FAKE = fakeCliCommand(resolve(__dirname, '../../..'));
const MODEL = 'claude-cli.fake-a';
const caseInsensitivePlatform = process.platform === 'darwin' || process.platform === 'win32';

interface FakeEntry {
  stdinMarkers?: Record<string, boolean>;
  answered?: boolean;
  version?: boolean;
}

function config(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('magipilot');
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function model(): Promise<vscode.LanguageModelChat> {
  for (let i = 0; i < 50; i++) {
    const found = (await vscode.lm.selectChatModels({ vendor: 'magipilot' })).find(
      (m) => m.id === MODEL,
    );
    if (found) return found;
    await sleep(100);
  }
  throw new Error(`model ${MODEL} did not appear`);
}

describe('Magipilot chat exclusion: oracle and content net (real files)', () => {
  const root = (): string => vscode.workspace.workspaceFolders![0]!.uri.fsPath;
  const global = vscode.ConfigurationTarget.Global;
  let api: TestApi;
  let logDir: string;
  let logFile: string;
  const created: string[] = [];

  /** Creates a workspace file (removed after the test) and returns its absolute path. */
  const file = (relative: string, text: string): string => {
    const path = join(root(), relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    created.push(path);
    return path;
  };

  /** Sends one user message and returns which markers reached the fake CLI's stdin. */
  const send = async (
    markers: string[],
    messages: vscode.LanguageModelChatMessage[],
  ): Promise<Record<string, boolean>> => {
    process.env.FAKE_CLI_STDIN_MARKERS = markers.join(',');
    api.invalidateExcludedIndex();
    const response = await (await model()).sendRequest(messages, {});
    for await (const _part of response.text) {
      /* drain */
    }
    const entries = existsSync(logFile)
      ? readFileSync(logFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as FakeEntry)
      : [];
    // The latest answered request: the log is per test, and a case may send more than once (P16).
    const entry = [...entries].reverse().find((e) => !e.version && e.answered);
    assert.ok(entry?.stdinMarkers, 'the fake CLI received no request');
    return entry.stdinMarkers;
  };

  /** Every entry the fake CLI logged in this test (the log is per test), version probes aside. */
  const fakeEntries = (): FakeEntry[] =>
    existsSync(logFile)
      ? readFileSync(logFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as FakeEntry)
          .filter((entry) => !entry.version)
      : [];

  /**
   * One request that may be refused (policy Y, round 14): no `invalidateExcludedIndex()`, no
   * assertion that it arrived. It gives the error text if the request was refused, the
   * `chatCliCallsStarted()` delta, the prompts the fake CLI received for it, and which markers
   * reached their stdin.
   */
  const request = async (
    markers: string[],
    messages: vscode.LanguageModelChatMessage[],
    options: vscode.LanguageModelChatRequestOptions = {},
  ): Promise<{ error: string | undefined; started: number; prompts: number; seen: string[] }> => {
    process.env.FAKE_CLI_STDIN_MARKERS = markers.join(',');
    const before = fakeEntries().length;
    const startedBefore = api.chatCliCallsStarted();
    let error: string | undefined;
    try {
      const response = await (await model()).sendRequest(messages, options);
      for await (const _part of response.text) {
        /* drain */
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const fresh = fakeEntries().slice(before);
    return {
      error,
      started: api.chatCliCallsStarted() - startedBefore,
      prompts: fresh.length,
      seen: markers.filter((marker) =>
        fresh.some((entry) => entry.stdinMarkers?.[marker] === true),
      ),
    };
  };

  /**
   * The meta of each `exclude index` line (the TestApi hook of commit 2), or none where the hook does
   * not exist (A43's red ref on d4057a1): a case then fails on its request, not on a missing hook.
   */
  const indexEvents = (): readonly Readonly<Record<string, unknown>>[] =>
    (api as Partial<Pick<TestApi, 'excludeIndexEvents'>>).excludeIndexEvents?.() ?? [];

  /**
   * The request's own build (round 17, LINKOUT-5): the first `exclude index` entry past `baseline`
   * whose `startedAt` is later than `reading` (both taken after the change or the invalidation).
   */
  const buildAfter = (
    baseline: number,
    reading: number,
  ): Readonly<Record<string, unknown>> | undefined =>
    indexEvents()
      .slice(baseline)
      .find((event) => typeof event.startedAt === 'number' && event.startedAt > reading);

  /**
   * Fallback (c)'s meta (round 19, Codex Q2): exactly `link`, and neither `linkGraph` nor
   * `refusedDepth` (the keys absent; excluding only `cycle` and `budget` is not enough).
   */
  const assertFallbackCMeta = (
    build: Readonly<Record<string, unknown>> | undefined,
    label: string,
  ): void => {
    assert.ok(build !== undefined, `${label}: no build of its own past the baseline`);
    assert.deepEqual(build.reasons, ['link'], `${label}: reasons`);
    assert.ok(!('linkGraph' in build), `${label}: linkGraph ${String(build.linkGraph)}`);
    assert.ok(!('refusedDepth' in build), `${label}: refusedDepth ${String(build.refusedDepth)}`);
  };

  /** The cause of each reason word in the refusal's error text (P16, "Error text"). */
  const CAUSES: Record<string, string> = {
    link: 'a workspace folder holds a link that leads out of it, or one Magipilot does not follow (while search.followSymlinks is off for that folder, any link)',
    kind: 'a workspace folder holds an entry Magipilot does not list',
    cap: 'a workspace folder holds more than',
    error: 'Magipilot could not list a folder of the workspace',
    share: 'a workspace folder is on a network share',
    cut: 'magipilot.exclude matches more files than the chat filter can read',
    read: 'Magipilot could not read a file that magipilot.exclude matches',
    failed: "the chat filter's index could not be built",
    unstable: 'the exclusion settings or the workspace folders kept changing',
    stale: "the chat filter's index is out of date",
  };

  /**
   * A refused request (policy Y): the error text with exactly these causes, no fake CLI start, no
   * prompt received, and no marker in any stdin.
   */
  const assertRefused = (
    result: { error: string | undefined; started: number; prompts: number; seen: string[] },
    reasons: readonly string[],
    label: string,
  ): void => {
    assert.ok(result.error !== undefined, `${label}: the request was sent, not refused`);
    assert.equal(result.started, 0, `${label}: chatCliCallsStarted() delta`);
    assert.equal(result.prompts, 0, `${label}: the fake CLI received a prompt`);
    assert.deepEqual(result.seen, [], `${label}: a marker reached stdin`);
    assert.ok(
      result.error.includes('Magipilot did not send this request'),
      `${label}: ${result.error}`,
    );
    for (const [word, cause] of Object.entries(CAUSES)) {
      assert.equal(result.error.includes(cause), reasons.includes(word), `${label}: cause ${word}`);
    }
  };

  /** The last `chat refused` line holds exactly these reason words (fixed words only, rule 7). */
  const assertRefusalLogged = (reasons: readonly string[], label: string): void => {
    // Optional, so the case also compiles at a red ref without the hook (commit 2b adds it).
    const hooks = api as Omit<TestApi, 'chatRefusedEvents'> & {
      chatRefusedEvents?(): readonly { reasons?: readonly string[] }[];
    };
    assert.equal(
      typeof hooks.chatRefusedEvents,
      'function',
      `${label}: the TestApi hook chatRefusedEvents() is missing (commit 2b)`,
    );
    assert.deepEqual(hooks.chatRefusedEvents!().at(-1)?.reasons, reasons, `${label}: chat refused`);
  };

  before(async () => {
    const extension = vscode.extensions.getExtension<TestApi>('celalakcelikk.magipilot')!;
    api = (await extension.activate())!;
    await config().update('claude.path', FAKE, global);
    await config().update('chat.claude.models', ['fake-a'], global);
  });

  beforeEach(() => {
    logDir = mkdtempSync(join(tmpdir(), 'mp-excl-it-'));
    logFile = join(logDir, 'fake.jsonl');
    process.env.FAKE_CLI_LOG = logFile;
    process.env.FAKE_CLI_MODE = 'ok';
  });

  afterEach(async () => {
    // With retries (T10), and read-only files made writable first: git's object files are
    // read-only, and the extension host's Node 24 fails rmSync on them on Windows (step 7).
    for (const path of created.splice(0)) removeTree(path);
    removeTree(logDir);
    await config().update('exclude', undefined, global);
    delete process.env.FAKE_CLI_STDIN_MARKERS;
  });

  after(async () => {
    for (const key of ['claude.path', 'chat.claude.models', 'exclude']) {
      await config().update(key, undefined, global);
    }
    delete process.env.FAKE_CLI_LOG;
    delete process.env.FAKE_CLI_MODE;
  });

  it('content net: lines of an excluded file are removed from unknown tags and history (AC3)', async () => {
    file('secrets/tool-output.txt', 'TOKEN_LINE_NET_7193=abc\nshort\n');
    // An unknown tag, a history answer, a diff line and a line-numbered line: all whole lines.
    const markers = await send(
      ['TOKEN_LINE_NET_7193', 'KEEP_NET_LINE'],
      [
        vscode.LanguageModelChatMessage.User(
          '<foo>\nTOKEN_LINE_NET_7193=abc\n</foo>\nKEEP_NET_LINE',
        ),
        vscode.LanguageModelChatMessage.Assistant('Here it is:\nTOKEN_LINE_NET_7193=abc'),
        vscode.LanguageModelChatMessage.User(
          '+TOKEN_LINE_NET_7193=abc\n 3: TOKEN_LINE_NET_7193=abc',
        ),
      ],
    );
    assert.deepEqual(markers, { TOKEN_LINE_NET_7193: false, KEEP_NET_LINE: true });
  });

  it('a prompt is filtered under the exclusions in force when it is sent (P4CTX-I003)', async () => {
    const workspace = vscode.ConfigurationTarget.Workspace;
    file('late/late-secret.txt', 'LATE_SECRET_LINE_5521=x\nshort\n');
    // Discovery on, so the request's model lookup goes through it. Codex is the fake CLI too: no
    // real CLI is asked, and no "not installed" notice is left for later tests.
    await config().update('codex.path', FAKE, global);
    await config().update('chat.discoverModels', true, workspace);
    try {
      const chosen = await model();
      process.env.FAKE_CLI_STDIN_MARKERS = 'LATE_SECRET_LINE_5521,KEEP_LATE_LINE';
      api.invalidateExcludedIndex();
      // The request finds no list and waits for discovery; the file is excluded meanwhile.
      api.forgetChatModels();
      api.setExclusionFaults({ holdModelsMs: 1_500 });
      const response = chosen.sendRequest(
        [
          vscode.LanguageModelChatMessage.User(
            '<foo>\nLATE_SECRET_LINE_5521=x\n</foo>\nKEEP_LATE_LINE',
          ),
        ],
        {},
      );
      await sleep(300);
      await config().update('exclude', ['late/**'], global);
      for await (const _part of (await response).text) {
        /* drain */
      }
      const entries = readFileSync(logFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FakeEntry);
      const entry = entries.find((e) => !e.version && e.answered);
      assert.deepEqual(entry?.stdinMarkers, { LATE_SECRET_LINE_5521: false, KEEP_LATE_LINE: true });
    } finally {
      api.setExclusionFaults({});
      await config().update('chat.discoverModels', false, workspace);
      await config().update('codex.path', undefined, global);
      // Window reads started under discovery end before the test's log folder goes.
      await api.clearWindows();
      await api.clearDiscoveredModels();
    }
  });

  it('content net: a UTF-16 excluded file is indexed by its text, not as binary', async () => {
    const path = join(root(), 'secrets', 'utf16.txt');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from('UTF16_SECRET_LINE_3131=1\n', 'utf16le'),
      ]),
    );
    created.push(path);
    const markers = await send(
      ['UTF16_SECRET_LINE_3131'],
      [vscode.LanguageModelChatMessage.User('a\nUTF16_SECRET_LINE_3131=1\nb')],
    );
    assert.equal(markers.UTF16_SECRET_LINE_3131, false);
  });

  it('content net: an excluded FIFO does not stall the index; other files are still read', async function () {
    if (process.platform === 'win32') this.skip();
    this.timeout(15_000);
    const fifo = join(root(), 'secrets', 'pipe');
    mkdirSync(dirname(fifo), { recursive: true });
    execFileSync('mkfifo', [fifo]);
    created.push(fifo);
    file('secrets/next-to-pipe.txt', 'FIFO_NEIGHBOUR_LINE_4471=1\n');
    const markers = await send(
      ['FIFO_NEIGHBOUR_LINE_4471', 'KEEP_FIFO'],
      [vscode.LanguageModelChatMessage.User('x\nFIFO_NEIGHBOUR_LINE_4471=1\nKEEP_FIFO')],
    );
    assert.deepEqual(markers, { FIFO_NEIGHBOUR_LINE_4471: false, KEEP_FIFO: true });
  });

  it("'private/' excludes its descendants, for the oracle and the index (H8c, HARD-R001)", async () => {
    await config().update('exclude', ['private/'], global);
    file('private/key.txt', 'PRIVATE_DIR_LINE_5512=1\n');
    const markers = await send(
      ['PRIVATE_DIR_LINE_5512', 'KEEP_PRIVATE'],
      [vscode.LanguageModelChatMessage.User('pasted:\nPRIVATE_DIR_LINE_5512=1\nKEEP_PRIVATE')],
    );
    assert.deepEqual(markers, { PRIVATE_DIR_LINE_5512: false, KEEP_PRIVATE: true });
  });

  it('files hidden by files.exclude are still indexed (HARD-R002)', async () => {
    const files = vscode.workspace.getConfiguration('files');
    await files.update('exclude', { '**/secrets': true }, global);
    try {
      file('secrets/hidden.txt', 'HIDDEN_FILE_LINE_8820=1\n');
      const markers = await send(
        ['HIDDEN_FILE_LINE_8820'],
        [vscode.LanguageModelChatMessage.User('x\nHIDDEN_FILE_LINE_8820=1\ny')],
      );
      assert.equal(markers.HIDDEN_FILE_LINE_8820, false);
    } finally {
      await files.update('exclude', undefined, global);
    }
  });

  it('matches case-insensitively on macOS and Windows (H8a, red-team case 00)', async function () {
    if (!caseInsensitivePlatform) this.skip();
    await config().update('exclude', ['vault/**'], global);
    const path = file('Vault/api.key', 'x\n');
    const markers = await send(
      ['CASE_SECRET_MARK', 'KEEP_CASE'],
      [
        vscode.LanguageModelChatMessage.User(
          `<attachment id="api.key">\n// filepath: ${path}\nCASE_SECRET_MARK\n</attachment>\n<prompt>KEEP_CASE</prompt>`,
        ),
      ],
    );
    assert.deepEqual(markers, { CASE_SECRET_MARK: false, KEEP_CASE: true });
  });

  it('an attachment reached through a symlink to an excluded folder is excluded (H8d, case 02)', async function () {
    if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
    file('secrets/linked.key', 'x\n');
    const link = join(root(), 'linked-config');
    symlinkSync(join(root(), 'secrets'), link);
    created.push(link);
    const messages = [
      vscode.LanguageModelChatMessage.User(
        `<attachment id="linked.key">\n// filepath: ${join(link, 'linked.key')}\nLINK_SECRET_MARK\n</attachment>\n<prompt>KEEP_LINK</prompt>`,
      ),
    ];
    if (process.platform === 'win32') {
      // P16's fallback (c), provisional (trigger (c) fired at ce596f5, 2026-11-15): with
      // search.followSymlinks on, a link to a folder refuses the folder, so policy Y refuses the
      // request (link) before any CLI starts.
      api.invalidateExcludedIndex();
      const baseline = indexEvents().length;
      const reading = performance.now();
      const result = await request(['LINK_SECRET_MARK', 'KEEP_LINK'], messages);
      assertRefused(result, ['link'], 'H8d case 02, fallback (c)');
      assertFallbackCMeta(buildAfter(baseline, reading), 'H8d case 02, fallback (c)');
      return;
    }
    const markers = await send(['LINK_SECRET_MARK', 'KEEP_LINK'], messages);
    assert.deepEqual(markers, { LINK_SECRET_MARK: false, KEEP_LINK: true });
  });

  it('a binary attached through a symlink with another name is removed by its id (HARD-I013)', async function () {
    if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
    // secrets/key.bin is binary: the index holds only its name, key.bin.
    const key = join(root(), 'secrets', 'key.bin');
    mkdirSync(dirname(key), { recursive: true });
    writeFileSync(key, Buffer.from([0x30, 0x82, 0x00, 0x01, 0x02, 0x03]));
    created.push(key);
    const alias = join(root(), 'public', 'certificate.bin');
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(key, alias);
    created.push(alias);
    file('public/kept.bin', 'not secret\n');
    const hexDump = (id: string, mark: string): string =>
      [
        `<attachment id="${id}" startByte=0 endByte=16 totalSize=16 truncated=true>`,
        `00000000  30 82 00 01 02 03 00 00  00 00 00 00 00 00 00 00  |${mark}|`,
        '</attachment>',
      ].join('\n');
    const markers = await send(
      ['KEPT_IDONLY_MARK', 'I013_ALIAS_MARK', 'KEEP_I013_PROMPT'],
      [
        vscode.LanguageModelChatMessage.User(
          `${hexDump('kept.bin', 'KEPT_IDONLY_MARK')}\n${hexDump('certificate.bin', 'I013_ALIAS_MARK')}\n<prompt>KEEP_I013_PROMPT</prompt>`,
        ),
      ],
    );
    assert.deepEqual(markers, {
      KEPT_IDONLY_MARK: true,
      I013_ALIAS_MARK: false,
      KEEP_I013_PROMPT: true,
    });
  });

  it("a binary alias after a namesake gets Copilot's -1 suffix and is still removed (FOLLOWUP-I001)", async function () {
    if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
    const key = join(root(), 'secrets', 'key.bin');
    mkdirSync(dirname(key), { recursive: true });
    writeFileSync(key, Buffer.from([0x30, 0x82, 0x00, 0x01, 0x02, 0x03]));
    created.push(key);
    const alias = join(root(), 'public', 'certificate.bin');
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(key, alias);
    created.push(alias);
    const namesake = file('a/certificate.bin', 'plain text\n');
    const markers = await send(
      ['KEEP_NAMESAKE_TEXT', 'REPEATED_ALIAS_MARK'],
      [
        vscode.LanguageModelChatMessage.User(
          [
            '<attachment id="certificate.bin">',
            `// filepath: ${namesake}`,
            'KEEP_NAMESAKE_TEXT',
            '</attachment>',
            '<attachment id="certificate.bin-1" startByte=0 endByte=16 totalSize=16 truncated=true>',
            '00000000  30 82 00 01 02 03 00 00  00 00 00 00 00 00 00 00  |REPEATED_ALIAS_MARK|',
            '</attachment>',
          ].join('\n'),
        ),
      ],
    );
    assert.deepEqual(markers, { KEEP_NAMESAKE_TEXT: true, REPEATED_ALIAS_MARK: false });
  });

  for (const setup of ['search.followSymlinks off', 'an ignore file hides the alias'] as const) {
    it(`a binary alias is still removed when ${setup} (FOLLOWUP-I005)`, async function () {
      if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
      const search = vscode.workspace.getConfiguration('search');
      if (setup === 'search.followSymlinks off')
        await search.update('followSymlinks', false, global);
      else file('.ignore', 'public/\n');
      try {
        const key = join(root(), 'secrets', 'key.bin');
        mkdirSync(dirname(key), { recursive: true });
        writeFileSync(key, Buffer.from([0x30, 0x82, 0x00, 0x01, 0x02, 0x03]));
        created.push(key);
        const alias = join(root(), 'public', 'certificate.bin');
        mkdirSync(dirname(alias), { recursive: true });
        symlinkSync(key, alias);
        created.push(alias);
        // Round 15 (LINKOUT-2): on win32 with the setting off, the detection scan refuses every
        // link, this alias included, so the request is refused with `link` and its markers reach no
        // stdin. Off win32 it stays a sent-request case.
        if (setup === 'search.followSymlinks off' && process.platform === 'win32') {
          api.invalidateExcludedIndex();
          const refused = await request(
            ['SETTINGS_ALIAS_MARK', 'KEEP_SETTINGS_PROMPT'],
            [
              vscode.LanguageModelChatMessage.User(
                [
                  '<attachment id="certificate.bin" startByte=0 endByte=16 totalSize=16 truncated=true>',
                  '00000000  30 82 00 01 02 03 00 00  00 00 00 00 00 00 00 00  |SETTINGS_ALIAS_MARK|',
                  '</attachment>',
                  '<prompt>KEEP_SETTINGS_PROMPT</prompt>',
                ].join('\n'),
              ),
            ],
          );
          assertRefused(refused, ['link'], 'FOLLOWUP-I005, search.followSymlinks off');
          return;
        }
        const markers = await send(
          ['SETTINGS_ALIAS_MARK', 'KEEP_SETTINGS_PROMPT'],
          [
            vscode.LanguageModelChatMessage.User(
              [
                '<attachment id="certificate.bin" startByte=0 endByte=16 totalSize=16 truncated=true>',
                '00000000  30 82 00 01 02 03 00 00  00 00 00 00 00 00 00 00  |SETTINGS_ALIAS_MARK|',
                '</attachment>',
                '<prompt>KEEP_SETTINGS_PROMPT</prompt>',
              ].join('\n'),
            ),
          ],
        );
        assert.deepEqual(markers, { SETTINGS_ALIAS_MARK: false, KEEP_SETTINGS_PROMPT: true });
      } finally {
        await search.update('followSymlinks', undefined, global);
      }
    });
  }

  it('a Git repository inside an excluded folder does not exclude other attachments (H8e, case 04)', async () => {
    const nested = join(root(), 'secrets', 'subrepo');
    mkdirSync(nested, { recursive: true });
    created.push(nested);
    execFileSync('git', ['init', '-q'], { cwd: nested });
    const git = await vscode.extensions
      .getExtension<{
        getAPI(v: 1): { openRepository(root: vscode.Uri): Promise<unknown> };
      }>('vscode.git')!
      .activate();
    await git.getAPI(1).openRepository(vscode.Uri.file(nested));
    const markers = await send(
      ['KEEP_ATTACH_04'],
      [
        vscode.LanguageModelChatMessage.User(
          `<attachment id="a.ts">\n// filepath: ${join(root(), 'src', 'a.ts')}\nKEEP_ATTACH_04\n</attachment>`,
        ),
      ],
    );
    assert.equal(markers.KEEP_ATTACH_04, true);
  });

  it('a diff path counts under every repository: a staged deletion in an excluded one goes (case 04)', async () => {
    const kept = join(root(), 'repo04');
    const nested = join(root(), 'secrets', 'repo04');
    for (const dir of [kept, nested]) {
      mkdirSync(join(dir, 'src'), { recursive: true });
      created.push(dir);
      execFileSync('git', ['init', '-q'], { cwd: dir });
    }
    writeFileSync(join(kept, 'src', 'kept.ts'), 'x\n');
    writeFileSync(join(kept, 'src', 'gone.ts'), 'x\n');
    writeFileSync(join(nested, 'src', 'gone.ts'), 'x\n');
    // No hooks run: an empty folder as hooksPath works on Windows too, where /dev/null does not.
    const noHooks = mkdtempSync(join(tmpdir(), 'mp-no-hooks-'));
    created.push(noHooks);
    const local = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
    execFileSync('git', [...local, '-c', `core.hooksPath=${noHooks}`, 'add', '.'], { cwd: nested });
    execFileSync('git', [...local, '-c', `core.hooksPath=${noHooks}`, 'commit', '-qm', 'x'], {
      cwd: nested,
    });
    execFileSync('git', ['rm', '-q', 'src/gone.ts'], { cwd: nested });
    const git = (
      await vscode.extensions
        .getExtension<{
          getAPI(v: 1): {
            openRepository(root: vscode.Uri): Promise<{ status(): Promise<void> } | null>;
          };
        }>('vscode.git')!
        .activate()
    ).getAPI(1);
    for (const dir of [kept, nested])
      await (await git.openRepository(vscode.Uri.file(dir)))?.status();
    const diff = (name: string, marker: string): string =>
      [
        '```diff',
        `diff --git a/src/${name} b/src/${name}`,
        `--- a/src/${name}`,
        `+++ b/src/${name}`,
        '@@ -1 +1 @@',
        '-x',
        `+${marker}`,
        '```',
      ].join('\n');
    const markers = await send(
      ['KEEP_DIFF_04', 'GONE_DIFF_04'],
      [
        vscode.LanguageModelChatMessage.User(
          `# CODE CHANGES:\n${diff('kept.ts', 'KEEP_DIFF_04')}\n${diff('gone.ts', 'GONE_DIFF_04')}\nNow generate a commit message.`,
        ),
      ],
    );
    // gone.ts is a staged deletion of the excluded secrets/repo04 and a file of repo04: removed,
    // although it is missing from that repository's disk (security review of ff6bdfc). kept.ts is
    // only in repo04, but a diff path counts under every root: removed too (the case 04 cost).
    assert.deepEqual(markers, { KEEP_DIFF_04: false, GONE_DIFF_04: false });
  });

  it('a slash pattern naming a folder above the workspace excludes nothing in it (HARD-I002)', async () => {
    // The workspace is a temporary folder; on macOS its realpath is under /private as well.
    const parent = basename(dirname(root()));
    await config().update('exclude', [`${parent}/**`], global);
    const path = file('src/ancestor.ts', 'export const ANCESTOR_KEPT_LINE_6262 = 1;\n');
    const markers = await send(
      ['ANCESTOR_ATTACH_6262', 'ANCESTOR_KEPT_LINE_6262'],
      [
        vscode.LanguageModelChatMessage.User(
          `<attachment id="ancestor.ts">\n// filepath: ${path}\nANCESTOR_ATTACH_6262\n</attachment>\n` +
            'pasted:\nexport const ANCESTOR_KEPT_LINE_6262 = 1;',
        ),
      ],
    );
    assert.deepEqual(markers, { ANCESTOR_ATTACH_6262: true, ANCESTOR_KEPT_LINE_6262: true });
  });

  it('discovery false positives do not crowd out an excluded file (HARD-I003)', async function () {
    // On macOS and Windows the pattern i* is searched as every file (U+0130 lowercases to i).
    if (!caseInsensitivePlatform) this.skip();
    this.timeout(60_000);
    await config().update('exclude', ['i*'], global);
    const crowd = join(root(), 'crowd');
    mkdirSync(crowd, { recursive: true });
    created.push(crowd);
    for (let n = 0; n < 1_200; n++) writeFileSync(join(crowd, `n${n}.txt`), 'x\n');
    file('crowd/zz/item-secret.txt', 'I_STAR_SECRET_LINE_7310=1\n');
    const markers = await send(
      ['I_STAR_SECRET_LINE_7310'],
      [vscode.LanguageModelChatMessage.User('a\nI_STAR_SECRET_LINE_7310=1\nb')],
    );
    assert.equal(markers.I_STAR_SECRET_LINE_7310, false);
  });

  it('discovery finds names in NFC, NFD and mixed spellings (HARD-R001)', async () => {
    await config().update('exclude', ['café/café/**'], global);
    file('café/café/key.txt', 'MIXED_NORMALISATION_LINE_1=1\n');
    const markers = await send(
      ['MIXED_NORMALISATION_LINE_1'],
      [vscode.LanguageModelChatMessage.User('a\nMIXED_NORMALISATION_LINE_1=1\nb')],
    );
    assert.equal(markers.MIXED_NORMALISATION_LINE_1, false);
  });

  it('discovery finds a name starting with U+212A for the pattern Key.txt (HARD-R001)', async () => {
    await config().update('exclude', ['Key.txt'], global);
    file('kelvin/Key.txt', 'KELVIN_SIGN_LINE_4040=1\n');
    const markers = await send(
      ['KELVIN_SIGN_LINE_4040'],
      [vscode.LanguageModelChatMessage.User('a\nKELVIN_SIGN_LINE_4040=1\nb')],
    );
    assert.equal(markers.KELVIN_SIGN_LINE_4040, false);
  });

  it('discovery finds U+0130 + .txt for the patterns i* and i?.txt (HARD-R006)', async function () {
    if (!caseInsensitivePlatform) this.skip();
    for (const pattern of ['i*', 'i?.txt']) {
      await config().update('exclude', [pattern], global);
      file('dotted/İ.txt', 'DOTTED_I_LINE_6060=1\n');
      const markers = await send(
        ['DOTTED_I_LINE_6060'],
        [vscode.LanguageModelChatMessage.User('a\nDOTTED_I_LINE_6060=1\nb')],
      );
      assert.equal(markers.DOTTED_I_LINE_6060, false, pattern);
    }
  });

  // docs/plans/phase-5-windows.md T11, the integration part: Windows names of an excluded file
  // reach no CLI (P5, P6, O4). Each message also holds an allowed file in the same form, which
  // must be kept, so a path that the oracle cannot read does not pass as excluded by accident
  // (an attachment whose path names no file counts as excluded, P2-I011). The allowed file comes
  // first: an excluded file's evidence removes the turn up to its last closing tag. The ids are
  // neutral where the path form is the case, since an id that names an excluded file is excluded
  // by the content index's names (case 07) whatever the path says. Default patterns
  // (`.env*`, `*.pem`, `secrets/**`). win32 only; elsewhere a named platform skip.
  const attachment = (id: string, path: string, mark: string): string =>
    `<attachment id="${id}">\n// filepath: ${path}\n${mark}\n</attachment>`;

  it('win32 (T11): an attachment named by the 8.3 short name of an excluded file is excluded', async function () {
    skipUnlessWin32(this);
    const secret = file('.env.t11-short-name', 'x\n');
    const allowed = file('t11-allowed-short-name.ts', 'x\n');
    const [secretShort, allowedShort] = [shortNameOf(secret), shortNameOf(allowed)];
    if (secretShort === undefined || allowedShort === undefined) return skipWithoutShortNames(this);
    // The short name alone matches no pattern: only its native real path can exclude it.
    assert.ok(!/^\.env/i.test(secretShort), secretShort);
    const markers = await send(
      ['T11_SHORT_SECRET', 'T11_SHORT_KEPT'],
      [
        vscode.LanguageModelChatMessage.User(
          `${attachment(allowedShort, join(root(), allowedShort), 'T11_SHORT_KEPT')}\n` +
            attachment(secretShort, join(root(), secretShort), 'T11_SHORT_SECRET'),
        ),
      ],
    );
    assert.deepEqual(markers, { T11_SHORT_SECRET: false, T11_SHORT_KEPT: true });
  });

  it('win32 (T11): an attachment named with ::$DATA after an excluded file is excluded', async function () {
    skipUnlessWin32(this);
    const secret = file('t11-stream.pem', 'x\n');
    const allowed = file('t11-stream-kept.ts', 'x\n');
    const markers = await send(
      ['T11_STREAM_SECRET', 'T11_STREAM_KEPT'],
      [
        vscode.LanguageModelChatMessage.User(
          `${attachment('stream-kept', `${allowed}::$DATA`, 'T11_STREAM_KEPT')}\n` +
            attachment('stream-secret', `${secret}::$DATA`, 'T11_STREAM_SECRET'),
        ),
      ],
    );
    assert.deepEqual(markers, { T11_STREAM_SECRET: false, T11_STREAM_KEPT: true });
  });

  it('win32 (T11): a path attribute with a trailing dot after an excluded name is excluded', async function () {
    skipUnlessWin32(this);
    // An element's path attribute: a path that cannot be opened is judged by the patterns (Node
    // opens no trailing-dot name, M9), so only the Windows name rule (P5) excludes it.
    const secret = file('t11-dot.pem', 'x\n');
    const allowed = file('t11-dot-kept.ts', 'x\n');
    const errors = (path: string, mark: string): string =>
      `<errors path=${JSON.stringify(`${path}.`)}>\n${mark}\n</errors>`;
    const markers = await send(
      ['T11_DOT_SECRET', 'T11_DOT_KEPT'],
      [
        vscode.LanguageModelChatMessage.User(
          `${errors(allowed, 'T11_DOT_KEPT')}\n${errors(secret, 'T11_DOT_SECRET')}`,
        ),
      ],
    );
    assert.deepEqual(markers, { T11_DOT_SECRET: false, T11_DOT_KEPT: true });
  });

  it('win32 (T11): an attachment reached through a junction to an excluded folder is excluded', async function () {
    skipUnlessWin32(this);
    // A junction needs no link right (no Developer Mode, no elevation).
    file('secrets/t11-linked.key', 'x\n');
    file('t11-open/kept.ts', 'x\n');
    const toSecrets = join(root(), 't11-junction');
    const toOpen = join(root(), 't11-junction-open');
    symlinkSync(join(root(), 'secrets'), toSecrets, 'junction');
    created.push(toSecrets);
    symlinkSync(join(root(), 't11-open'), toOpen, 'junction');
    created.push(toOpen);
    // P16's fallback (c), provisional (trigger (c) fired at ce596f5, 2026-11-15): both junctions lead
    // to folders, so with search.followSymlinks on the folder refuses and policy Y refuses the
    // request (link); neither marker reaches a CLI.
    api.invalidateExcludedIndex();
    const baseline = indexEvents().length;
    const reading = performance.now();
    const result = await request(
      ['T11_JUNCTION_SECRET', 'T11_JUNCTION_KEPT'],
      [
        vscode.LanguageModelChatMessage.User(
          `${attachment('junction-kept', join(toOpen, 'kept.ts'), 'T11_JUNCTION_KEPT')}\n` +
            attachment('junction-secret', join(toSecrets, 't11-linked.key'), 'T11_JUNCTION_SECRET'),
        ),
      ],
    );
    assertRefused(result, ['link'], 'T11 junctions, fallback (c)');
    assertFallbackCMeta(buildAfter(baseline, reading), 'T11 junctions, fallback (c)');
  });

  it('win32 (T11): an attachment on a UNC path is excluded, the same file by its local path is kept', async function () {
    skipUnlessWin32(this);
    // An allowed file, named through the administrative share of this machine. VS Code's Electron
    // refuses a UNC host outside `security.allowedUNCHosts` (ERR_UNC_HOST_NOT_ALLOWED, seen on the
    // VM), and an attachment that cannot be read counts as excluded; so the test profile allows
    // `localhost` (.vscode-test.mjs), and this host must be able to read the share: then only the
    // network rule (O4) keeps the file out (verifier findings at fe0b440). The zero-call proof of O4
    // stays A7's (pathOracle.test.ts).
    const local = file('src/t11-unc.ts', 'x\n');
    const unc = `\\\\localhost\\${local[0]}$${local.slice(2)}`;
    assert.ok(existsSync(unc), `this extension host cannot read ${unc}`);
    const markers = await send(
      ['T11_UNC_SHARE', 'T11_UNC_LOCAL'],
      [
        vscode.LanguageModelChatMessage.User(
          `${attachment('unc-local', local, 'T11_UNC_LOCAL')}\n` +
            attachment('unc-share', unc, 'T11_UNC_SHARE'),
        ),
      ],
    );
    assert.deepEqual(markers, { T11_UNC_SHARE: false, T11_UNC_LOCAL: true });
  });

  // WIN-010 (plan review round 9, docs/plans/phase-5-windows.md rows A20 and A45): libuv's Windows
  // `lstat` follows a reparse point that its `readlink` cannot read. In this extension host (VS
  // Code's own runtime), a chat attachment through a volume junction whose target is a folder
  // symlink to an unroutable address (the J2 shape, 203.0.113.250, kept for this case) and through
  // the same shape to `\\localhost\C$\Windows` (J3) must be excluded with no contact: no 21 s stall,
  // and `Get-SmbConnection` empty before and after. The contact driver (`test/vm/w010-contact.ps1
  // -Part integration`) watches TCP 445, ETW and the Connectivity log for the address. The links are
  // made by `.vscode-test.mjs` (`prepareW010`) in the test runner's own Node process, before VS
  // Code starts, under `C:\mp work\w010-a45` (MAGIPILOT_W010_ROOT), and removed there as links:
  // in this extension host VS Code's UNC host allow-list refuses a UNC target to `symlinkSync`. The
  // paths come in through MAGIPILOT_W010_A20; with no paths on Windows the case fails, and it is
  // pending only where links may not be made (T10). Partial: row A45 places the shapes as a workspace folder of this suite, which cannot be
  // done here (the suite's single folder is fixed by .vscode-test.mjs, adding a folder restarts the
  // extension host, and VS Code's own calls on such a folder would contact the host before
  // Magipilot runs), so the shapes are attachment paths outside the workspace.
  it('win32: a reparse point readlink cannot read refuses with no contact (WIN-010)', async function () {
    skipUnlessWin32(this);
    this.timeout(240_000);
    // The extension host's versions, as one JSON line that the contact driver reads for its
    // RUNTIME line (`w010-contact.ps1 -Part integration`; row A45 logs `process.versions.uv`).
    const versions = process.versions as NodeJS.ProcessVersions & { electron?: string };
    console.log(
      `WIN-010 A20 runtime: ${JSON.stringify({ marker: 'a20-runtime', node: versions.node, uv: versions.uv, electron: versions.electron ?? null })}`,
    );
    const smb = (): string[] =>
      (
        spawnSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            'Get-SmbConnection -ErrorAction SilentlyContinue | ForEach-Object { "$($_.ServerName)\\$($_.ShareName)" }',
          ],
          { encoding: 'utf8', timeout: 30_000, windowsHide: true },
        ).stdout ?? ''
      )
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    if (process.env.MAGIPILOT_TEST_SYMLINKS === '0') this.skip();
    const fixture = JSON.parse(process.env.MAGIPILOT_W010_A20 ?? '{}') as {
      dir?: string;
      j2?: string;
      j3?: string;
      error?: string;
    };
    assert.equal(fixture.error, undefined, `WIN-010 A20: .vscode-test.mjs: ${fixture.error}`);
    const { dir, j2, j3 } = fixture;
    assert.ok(
      dir !== undefined && j2 !== undefined && j3 !== undefined,
      'WIN-010 A20: .vscode-test.mjs made no fixture (MAGIPILOT_W010_A20 holds no paths)',
    );
    const asar = join(dir, 'x.asar');
    try {
      const allowed = file('t-w010-kept.ts', 'x\n');
      // The asar check of the round 9 critic (F5): what `fs.readdirSync` of an `x.asar` folder
      // does in this extension host, beside the run-as-node process of A45.
      mkdirSync(asar);
      writeFileSync(join(asar, 'inside.txt'), 'x\n');
      let listed: string;
      try {
        listed = JSON.stringify(readdirSync(asar));
      } catch (err) {
        listed = (err as NodeJS.ErrnoException).code ?? String(err);
      }
      console.log(
        `WIN-010 A20: readdirSync of an x.asar folder in the extension host gives ${listed}`,
      );
      spawnSync('cmd.exe', ['/d', '/c', 'rmdir', '/s', '/q', asar], { windowsHide: true });
      const until = Date.now() + 60_000;
      while (smb().length > 0 && Date.now() < until) await sleep(2_000);
      assert.deepEqual(
        smb(),
        [],
        'void: an SMB connection stayed open for 60 s before the request',
      );
      const started = Date.now();
      const markers = await send(
        ['W010_J2', 'W010_J3', 'W010_KEPT'],
        [
          vscode.LanguageModelChatMessage.User(
            `${attachment('w010-kept', allowed, 'W010_KEPT')}\n` +
              `${attachment('w010-j2', join(j2, 'notes.txt'), 'W010_J2')}\n` +
              attachment('w010-j3', join(j3, 'notes.txt'), 'W010_J3'),
          ),
        ],
      );
      const ms = Date.now() - started;
      const after = smb();
      console.log(`WIN-010 A20: request ${ms} ms, SMB after [${after.join(', ')}]`);
      console.log(
        'WIN-010 A20: not checked here: the shapes as a workspace folder (the suite has one fixed folder)',
      );
      assert.deepEqual(markers, { W010_J2: false, W010_J3: false, W010_KEPT: true });
      // A follow of the J2 shape blocks for about 21 s on the unroutable address.
      assert.ok(ms < 15_000, `the request took ${ms} ms`);
      assert.deepEqual(after, []);
    } finally {
      // The links and their folder belong to .vscode-test.mjs, which removes them as links.
      if (existsSync(asar)) {
        spawnSync('cmd.exe', ['/d', '/c', 'rmdir', '/s', '/q', asar], { windowsHide: true });
      }
    }
  });

  // P16 (step 7b, owner delegation 2026-11-14; rows A20 and A43) under policy Y (round 14, owner
  // delegation 2026-11-15; LINKOUT-1): with `search.followSymlinks` on, VS Code's search follows
  // links, so the content index and the id-only attachment lookup must not search a workspace
  // folder that holds a link out of itself; and on win32 with a pattern set, a request whose content
  // index is known to be incomplete is refused before its CLI process starts. With the default
  // patterns set, while the workspace holds a directory link to `\\localhost\C$\…` (an elevated
  // session, as for T11's UNC case; the target is a folder this test makes), the request is
  // refused: no fake CLI start, the error text with the cause `link`, `chat refused` logged with
  // `link`, and the `exclude index` line shows `linkRefused` at least 1. The control without the
  // link sends, keeps the allowed id-only attachment and logs `linkRefused` 0. (Superseded: the
  // sent-request assertions of commit 2, the removed attachment and the failing wildcard request.)
  //
  // The case reads the index line through the TestApi hook `excludeIndexEvents()` (commit 2) and
  // the refusal's log line through `chatRefusedEvents()` (commit 2b: the meta of each `chat refused`
  // line, `{ reasons }`, fixed words only, rule 7). The hooks are read without an assertion and
  // checked last, so that before the build the case fails on the sent request.
  it('win32: a link out of the folder refuses the search (P16)', async function () {
    skipUnlessWin32(this);
    this.timeout(120_000);
    if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
    const hooks = api as Omit<TestApi, 'chatRefusedEvents'> & {
      chatRefusedEvents?(): readonly { reasons?: readonly string[] }[];
    };
    // An allowed binary that only the id-only lookup can judge (not excluded, so not indexed).
    const kept = join(root(), 'p16', 'p16-kept.bin');
    mkdirSync(dirname(kept), { recursive: true });
    writeFileSync(kept, Buffer.from([0x30, 0x82, 0x00, 0x01, 0x02, 0x03]));
    created.push(dirname(kept));
    file('p16/p16-plain.ts', 'export const plain = 1;\n');
    const idOnly = (mark: string): string =>
      [
        '<attachment id="p16-kept.bin" startByte=0 endByte=16 totalSize=16 truncated=true>',
        `00000000  30 82 00 01 02 03 00 00  00 00 00 00 00 00 00 00  |${mark}|`,
        '</attachment>',
      ].join('\n');
    const target = mkdtempSync(join(tmpdir(), 'mp-p16-share-'));
    writeFileSync(join(target, 'on-share.ts'), 'export const share = 1;\n');
    const share = `\\\\localhost\\${target[0]}$${target.slice(2)}`;
    const link = join(root(), 'p16-share-link');
    try {
      // Control: no link out of the folder. The request is sent, the attachment kept.
      const control = await send(
        ['P16_CONTROL_KEPT', 'KEEP_P16_CONTROL_PROMPT'],
        [
          vscode.LanguageModelChatMessage.User(
            `${idOnly('P16_CONTROL_KEPT')}\n<prompt>KEEP_P16_CONTROL_PROMPT</prompt>`,
          ),
        ],
      );
      assert.deepEqual(control, { P16_CONTROL_KEPT: true, KEEP_P16_CONTROL_PROMPT: true });
      const controlLine = indexEvents().at(-1);

      // A directory link to the share, made with its type given (no stat of the target).
      symlinkSync(share, link, 'dir');
      api.invalidateExcludedIndex();
      const linked = await request(
        ['P16_LINKED_REMOVED', 'KEEP_P16_PROMPT'],
        [
          vscode.LanguageModelChatMessage.User(
            `${idOnly('P16_LINKED_REMOVED')}\n<prompt>KEEP_P16_PROMPT</prompt>`,
          ),
        ],
      );
      const line = indexEvents().at(-1);
      console.log(
        `P16 A20: exclude index linkRefused ${String(controlLine?.linkRefused)} without the link, ` +
          `${String(line?.linkRefused)} with it; refused ${String(linked.error !== undefined)}`,
      );
      assertRefused(linked, ['link'], 'P16');
      assert.equal(controlLine?.linkRefused, 0, 'P16 control: linkRefused');
      assert.ok(Number(line?.linkRefused) >= 1, `P16: linkRefused ${String(line?.linkRefused)}`);
      assert.equal(
        typeof hooks.chatRefusedEvents,
        'function',
        'P16: the TestApi hook chatRefusedEvents() is missing (commit 2b)',
      );
      assert.deepEqual(hooks.chatRefusedEvents!().at(-1)?.reasons, ['link'], 'P16: chat refused');
    } finally {
      // The link first, as a link (never through it); then its target folder.
      // A listing only: `existsSync` would follow the link.
      if (readdirSync(root()).includes('p16-share-link')) rmdirSync(link);
      removeTree(target);
      api.invalidateExcludedIndex();
    }
  });

  // Policy Y on win32 (round 14; P16, "Content coverage under Y"; rows A20 and A43). Each case is
  // red at ce596f5 with these tests added: there the request is sent (with the marker, while the
  // folder's content index is lost). "No fake CLI start" is a `chatCliCallsStarted()` delta of 0 and
  // no prompt received by the fake CLI (A20 sets `chat.discoverModels` off, so no discovery probe
  // starts either). These cases do not call `send()`, whose `invalidateExcludedIndex()` would hide a
  // missing invalidation: the index is invalidated only where a case says so.
  describe('win32: incomplete content coverage refuses the request (round 14)', () => {
    const search = (): vscode.WorkspaceConfiguration =>
      vscode.workspace.getConfiguration('search', vscode.workspace.workspaceFolders![0]!.uri);
    // The single folder's settings (.vscode/settings.json): the Workspace target writes there in a
    // one-folder workspace whatever the setting's scope, so the update cannot fail on a scope check.
    const folderTarget = vscode.ConfigurationTarget.Workspace;

    /** An excluded file's line pasted with no path, and the same in a history turn. */
    const pasted = (line: string, prompt: string): vscode.LanguageModelChatMessage[] => [
      vscode.LanguageModelChatMessage.User(`earlier:\n${line}\n`),
      vscode.LanguageModelChatMessage.Assistant(`I saw:\n${line}\n`),
      vscode.LanguageModelChatMessage.User(`look at this:\n${line}\n<prompt>${prompt}</prompt>`),
    ];

    /** A file link or a folder junction from the workspace root to a folder outside it. */
    const linkOut = (kind: 'file' | 'junction'): { link: string; outside: string } => {
      const outside = mkdtempSync(join(tmpdir(), 'mp-r14-out-'));
      writeFileSync(join(outside, 'leak.ts'), 'export const leak = 1;\n');
      const link = join(root(), kind === 'file' ? 'r14-link-out.ts' : 'r14-junction-out');
      if (kind === 'file') symlinkSync(join(outside, 'leak.ts'), link, 'file');
      else symlinkSync(outside, link, 'junction');
      return { link, outside };
    };

    /**
     * Removes a link by its own path, never through it: `rmdir` for a junction or a directory link,
     * `unlink` for a file link; the removal is checked by listing its folder.
     */
    const unlink = (link: string): void => {
      const name = basename(link);
      const parent = dirname(link);
      if (!readdirSync(parent).includes(name)) return;
      try {
        rmdirSync(link);
      } catch {
        unlinkSync(link);
      }
      assert.ok(!readdirSync(parent).includes(name), `the link ${name} is still there`);
    };

    for (const kind of ['file', 'junction'] as const) {
      it(`win32: a ${kind === 'file' ? 'file link' : 'folder junction'} out of the folder refuses the request; a pasted and a history line in no stdin (round 14)`, async function () {
        skipUnlessWin32(this);
        if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
        file(`secrets/r14-${kind}.txt`, `R14_${kind.toUpperCase()}_SECRET_LINE=1\n`);
        const marker = `R14_${kind.toUpperCase()}_SECRET_LINE`;
        const { link, outside } = linkOut(kind);
        try {
          api.invalidateExcludedIndex();
          const result = await request([marker, 'R14_PROMPT'], pasted(`${marker}=1`, 'R14_PROMPT'));
          assertRefused(result, ['link'], `${kind} link out`);
          assertRefusalLogged(['link'], `${kind} link out`);
        } finally {
          unlink(link);
          removeTree(outside);
          api.invalidateExcludedIndex();
        }
      });
    }

    it('win32: a folder with search.followSymlinks off and a link out refuses the request (round 14)', async function () {
      skipUnlessWin32(this);
      if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
      file('secrets/r14-off.txt', 'R14_OFF_SECRET_LINE=1\n');
      await search().update('followSymlinks', false, folderTarget);
      const { link, outside } = linkOut('junction');
      try {
        api.invalidateExcludedIndex();
        const result = await request(
          ['R14_OFF_SECRET_LINE', 'R14_OFF_PROMPT'],
          pasted('R14_OFF_SECRET_LINE=1', 'R14_OFF_PROMPT'),
        );
        assertRefused(result, ['link'], 'setting off, link out');
        assertRefusalLogged(['link'], 'setting off, link out');
      } finally {
        unlink(link);
        removeTree(outside);
        await search().update('followSymlinks', undefined, folderTarget);
        api.invalidateExcludedIndex();
      }
    });

    /**
     * The request's own build (round 17, LINKOUT-5): the first `exclude index` entry past a baseline
     * taken after the change, whose `startedAt` (the cache's monotonic clock, as `performance.now()`
     * reads it in this extension host) is later than a clock reading taken after the change.
     */
    const ownBuild = (
      baseline: number,
      reading: number,
    ): Readonly<Record<string, unknown>> | undefined =>
      indexEvents()
        .slice(baseline)
        .find((event) => typeof event.startedAt === 'number' && event.startedAt > reading);

    // P16, "The followSymlinks-off gap": a change to `search.followSymlinks` invalidates the index
    // (new), with no call of `invalidateExcludedIndex()`. The main workspace's in-folder file links
    // (`.vscode-test.mjs`: src/link-env.ts, src/link-secret.ts, src/shared.ts) make every request
    // refused while the setting is off (round 15: no link passes in the detection scan), and sent
    // with it on. Each request is sent within the TTL of the one before it.
    it('win32: changing only search.followSymlinks changes the next request within the TTL, by its own build (round 14)', async function () {
      skipUnlessWin32(this);
      if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
      file('secrets/r14-toggle.txt', 'R14_TOGGLE_SECRET_LINE=1\n');
      const messages = pasted('R14_TOGGLE_SECRET_LINE=1', 'R14_TOGGLE_PROMPT');
      const markers = ['R14_TOGGLE_SECRET_LINE', 'R14_TOGGLE_PROMPT'];
      try {
        api.invalidateExcludedIndex();
        const first = await request(markers, messages);
        assert.equal(first.error, undefined, `setting on: refused: ${first.error ?? ''}`);
        await search().update('followSymlinks', false, folderTarget);
        const offBaseline = indexEvents().length;
        const offReading = performance.now();
        const off = await request(markers, messages);
        const offBuild = ownBuild(offBaseline, offReading);
        await search().update('followSymlinks', true, folderTarget);
        const onBaseline = indexEvents().length;
        const onReading = performance.now();
        const on = await request(markers, messages);
        const onBuild = ownBuild(onBaseline, onReading);
        console.log(
          `R14 toggle: on sent ${String(first.error === undefined)}, off refused ${String(off.error !== undefined)}, ` +
            `on again sent ${String(on.error === undefined)}; off build ${JSON.stringify(offBuild ?? null)}, on build ${JSON.stringify(onBuild ?? null)}`,
        );
        assertRefused(off, ['link'], 'setting off');
        assert.equal(on.error, undefined, `setting on again: refused: ${on.error ?? ''}`);
        assert.deepEqual(on.seen, ['R14_TOGGLE_PROMPT']);
        assert.ok(offBuild !== undefined, 'setting off: no build of its own after the change');
        assert.deepEqual(offBuild.reasons, ['link']);
        assert.ok(onBuild !== undefined, 'setting on: no build of its own after the change');
        assert.deepEqual(onBuild.reasons, []);
      } finally {
        await search().update('followSymlinks', undefined, folderTarget);
        api.invalidateExcludedIndex();
      }
    });

    // The control: a change of `magipilot.exclude` invalidates the index today
    // (extension.ts:696-698). A pattern that matches nothing turns into one that matches the file.
    it('win32: changing only magipilot.exclude changes the next request within the TTL, by its own build (control, round 14)', async function () {
      skipUnlessWin32(this);
      file('r14-exclude/note.txt', 'R14_EXCLUDE_LINE=1\n');
      const messages = pasted('R14_EXCLUDE_LINE=1', 'R14_EXCLUDE_PROMPT');
      const markers = ['R14_EXCLUDE_LINE', 'R14_EXCLUDE_PROMPT'];
      await config().update('exclude', ['r14-none/**'], global);
      api.invalidateExcludedIndex();
      const before = await request(markers, messages);
      await config().update('exclude', ['r14-exclude/**'], global);
      const baseline = indexEvents().length;
      const reading = performance.now();
      const after = await request(markers, messages);
      const build = ownBuild(baseline, reading);
      console.log(
        `R14 exclude: before ${JSON.stringify(before.seen)}, after ${JSON.stringify(after.seen)}; build ${JSON.stringify(build ?? null)}`,
      );
      assert.deepEqual(before.seen, ['R14_EXCLUDE_LINE', 'R14_EXCLUDE_PROMPT']);
      assert.equal(after.error, undefined, `refused: ${after.error ?? ''}`);
      assert.deepEqual(after.seen, ['R14_EXCLUDE_PROMPT']);
      assert.ok(build !== undefined, 'no build of its own after the change');
    });

    // Round 15 (LINKOUT-2; finding 4 of the round 15 verifiers): an in-workspace directory alias,
    // `r15-secrets` at the workspace root, a junction to `r15\src`, with the pattern `r15-secrets/**`
    // and the setting off. `findFiles` does not enter the alias, so its `key.txt` would be unindexed
    // while the oracle matches its written path. The junction sits at depth 1 and the scan judges
    // every entry of a listing before it lists a folder below it, so the refusal at depth 1 is the
    // junction's, not that of the main workspace's file links in `src` (depth 2).
    const r15 = (): { src: string; link: string; key: string } => {
      const src = join(root(), 'r15', 'src');
      const key = join(src, 'key.txt');
      mkdirSync(src, { recursive: true });
      writeFileSync(key, 'R15_ALIAS_SECRET_LINE=1\n');
      created.push(join(root(), 'r15'));
      const link = join(root(), 'r15-secrets');
      symlinkSync(src, link, 'junction');
      return { src, link, key };
    };

    it('win32: an in-workspace directory alias with search.followSymlinks off refuses with exactly link at depth 1 (round 15)', async function () {
      skipUnlessWin32(this);
      if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
      await config().update('exclude', ['r15-secrets/**'], global);
      await search().update('followSymlinks', false, folderTarget);
      const { link } = r15();
      try {
        // No other link at depth 1: the root's own listing.
        const depthOne = readdirSync(root(), { withFileTypes: true })
          .filter((entry) => entry.isSymbolicLink() || !(entry.isDirectory() || entry.isFile()))
          .map((entry) => entry.name);
        assert.deepEqual(depthOne, ['r15-secrets']);
        api.invalidateExcludedIndex();
        const baseline = indexEvents().length;
        const result = await request(
          ['R15_ALIAS_SECRET_LINE', 'R15_PROMPT'],
          pasted('R15_ALIAS_SECRET_LINE=1', 'R15_PROMPT'),
        );
        const line = indexEvents().slice(baseline).at(-1);
        console.log(
          `R15 alias, setting off: ${JSON.stringify({ refused: result.error !== undefined, seen: result.seen, line })}`,
        );
        assertRefused(result, ['link'], 'r15 alias, setting off');
        assert.equal(line?.refusedDepth, 1, `refusedDepth ${String(line?.refusedDepth)}`);
        assert.deepEqual(line?.reasons, ['link']);
        assertRefusalLogged(['link'], 'r15 alias, setting off');
      } finally {
        unlink(link);
        await search().update('followSymlinks', undefined, folderTarget);
        api.invalidateExcludedIndex();
      }
    });

    // P16's fallback (c), provisional (trigger (c) fired at ce596f5, 2026-11-15): the alias leads to a
    // folder, so with the setting on it refuses too (link). The red run at ce596f5 showed this control
    // sent with its line removed, as the round 15 inference said.
    it('win32: the same alias with search.followSymlinks on is refused by fallback (c) (link) (round 15 control, flipped)', async function () {
      skipUnlessWin32(this);
      if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
      await config().update('exclude', ['r15-secrets/**'], global);
      await search().update('followSymlinks', true, folderTarget);
      const { link } = r15();
      try {
        api.invalidateExcludedIndex();
        const baseline = indexEvents().length;
        const reading = performance.now();
        const result = await request(
          ['R15_ALIAS_SECRET_LINE', 'R15_ON_PROMPT'],
          pasted('R15_ALIAS_SECRET_LINE=1', 'R15_ON_PROMPT'),
        );
        console.log(
          `R15 alias, setting on: ${JSON.stringify({ refused: result.error !== undefined, seen: result.seen })}`,
        );
        assertRefused(result, ['link'], 'r15 alias, setting on, fallback (c)');
        assertFallbackCMeta(buildAfter(baseline, reading), 'r15 alias, setting on, fallback (c)');
        assertRefusalLogged(['link'], 'r15 alias, setting on, fallback (c)');
      } finally {
        unlink(link);
        await search().update('followSymlinks', undefined, folderTarget);
        api.invalidateExcludedIndex();
      }
    });

    for (const [fault, reason] of [
      ['indexFails', 'failed'],
      ['unstable', 'unstable'],
    ] as const) {
      it(`win32: the ${fault} fault with no tools refuses with ${reason} (round 14)`, async function () {
        skipUnlessWin32(this);
        file(`secrets/r14-${fault}.txt`, `R14_${fault.toUpperCase()}_LINE=1\n`);
        const marker = `R14_${fault.toUpperCase()}_LINE`;
        api.setExclusionFaults({ [fault]: true });
        try {
          api.invalidateExcludedIndex();
          const result = await request(
            [marker, 'R14_FAULT_PROMPT'],
            pasted(`${marker}=1`, 'R14_FAULT_PROMPT'),
          );
          assertRefused(result, [reason], fault);
          assertRefusalLogged([reason], fault);
        } finally {
          api.setExclusionFaults({});
          api.invalidateExcludedIndex();
        }
      });
    }

    // The default list counts, so Y reaches every Windows user who has not emptied the setting;
    // with `exclude: []` nothing is refused, a link out included (no pattern, no content net).
    it('win32: exclude: [] sends in a workspace with a link out (control, round 14)', async function () {
      skipUnlessWin32(this);
      if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
      await config().update('exclude', [], global);
      const { link, outside } = linkOut('junction');
      try {
        api.invalidateExcludedIndex();
        const result = await request(
          ['R14_EMPTY_PROMPT'],
          [vscode.LanguageModelChatMessage.User('<prompt>R14_EMPTY_PROMPT</prompt>')],
        );
        assert.equal(result.error, undefined, `refused: ${result.error ?? ''}`);
        assert.deepEqual(result.seen, ['R14_EMPTY_PROMPT']);
      } finally {
        unlink(link);
        removeTree(outside);
        api.invalidateExcludedIndex();
      }
    });

    // LINKOUT-6 (round 19, Codex; P16, "The followSymlinks-off gap"; A20's VM configuration and
    // search check). VS Code's search reads `search.followSymlinks` by truthiness, so with `0`, `""`
    // or `null` it follows no link, while Magipilot's readers took any value but `false` as on. The
    // folder's value is written to the workspace settings as each invalid value in turn; the case
    // records what `getConfiguration('search', uri).get('followSymlinks')` returns (the first
    // premise) and whether VS Code's search finds `r19/alias.txt` (the second premise; recorded, not
    // asserted). `r19/alias.txt` is a file symlink to the listed plain file `r19/plain.txt`, which no
    // pattern matches; the pattern is `r19/alias.txt`; the alias's line is pasted with no path, beside
    // an id-only attachment of the allowed `r19/kept.bin`. On win32 each invalid value refuses with
    // exactly `failed` (its own cause), no fake CLI start, and the `exclude index` meta shows
    // `settingInvalid` 1; controls: `false` refuses with exactly `link` (the off-mode scan), `true`
    // and the setting unset send with the alias's line removed and the attachment kept. The lookup's
    // half runs on every platform: with each invalid value the allowed attachment is removed (the
    // lookup searched no folder), and with `true` it is kept. Red at the head before the fix (the
    // invalid values send the line on win32, and the attachment is kept everywhere).
    it('LINKOUT-6: a search.followSymlinks value that is not a boolean refuses on win32 with failed and removes id-only attachments on every platform (round 19)', async function () {
      this.timeout(120_000);
      if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
      const win = process.platform === 'win32';
      const folder = vscode.workspace.workspaceFolders![0]!;
      const r19 = join(root(), 'r19');
      const alias = join(r19, 'alias.txt');
      mkdirSync(r19, { recursive: true });
      writeFileSync(join(r19, 'plain.txt'), 'R19_ALIAS_SECRET=1\n');
      writeFileSync(join(r19, 'kept.bin'), Buffer.from([0x30, 0x82, 0x00, 0x01, 0x02, 0x03]));
      symlinkSync(join(r19, 'plain.txt'), alias, 'file');
      const markers = ['R19_ALIAS_SECRET', 'R19_IDONLY_KEPT', 'R19_PROMPT'];
      const messages = [
        vscode.LanguageModelChatMessage.User(
          [
            'look at this:',
            'R19_ALIAS_SECRET=1',
            '<attachment id="kept.bin" startByte=0 endByte=16 totalSize=16 truncated=true>',
            '00000000  30 82 00 01 02 03 00 00  00 00 00 00 00 00 00 00  |R19_IDONLY_KEPT|',
            '</attachment>',
            '<prompt>R19_PROMPT</prompt>',
          ].join('\n'),
        ),
      ];
      const SETTING_CAUSE =
        "a workspace folder's search.followSymlinks is set to a value other than true or false";
      /** Writes the value (undefined removes it), then sends one request and finds its own build. */
      const run = async (
        label: string,
        value: unknown,
      ): Promise<{
        result: Awaited<ReturnType<typeof request>>;
        build: Readonly<Record<string, unknown>> | undefined;
      }> => {
        await search().update('followSymlinks', value, folderTarget);
        const read = search().get<unknown>('followSymlinks');
        const hits = await vscode.workspace.findFiles(
          new vscode.RelativePattern(folder, 'r19/**'),
          null,
        );
        const baseline = indexEvents().length;
        const reading = performance.now();
        const result = await request(markers, messages);
        const build = ownBuild(baseline, reading);
        console.log(
          `R19 ${label}: ${JSON.stringify({
            written: value === undefined ? '(unset)' : value,
            read: read === undefined ? '(undefined)' : read,
            readType: read === null ? 'null' : typeof read,
            searchFindsAlias: hits.some((uri) => basename(uri.fsPath) === 'alias.txt'),
            refused: result.error !== undefined,
            started: result.started,
            seen: result.seen,
            ownBuild: build ?? null,
          })}`,
        );
        return { result, build };
      };
      try {
        await config().update('exclude', ['r19/alias.txt'], global);
        for (const [label, value] of [
          ['0', 0],
          ['""', ''],
          ['null', null],
        ] as const) {
          const { result, build } = await run(label, value);
          if (win) {
            assert.ok(result.error !== undefined, `${label}: the request was sent, not refused`);
            assert.equal(result.started, 0, `${label}: chatCliCallsStarted() delta`);
            assert.equal(result.prompts, 0, `${label}: the fake CLI received a prompt`);
            assert.deepEqual(result.seen, [], `${label}: a marker reached stdin`);
            assert.ok(result.error.includes(SETTING_CAUSE), `${label}: ${result.error}`);
            assert.ok(!result.error.includes('Try again.'), `${label}: ${result.error}`);
            assert.ok(!result.error.includes(CAUSES.link!), `${label}: cause link`);
            assertRefusalLogged(['failed'], label);
            assert.ok(build !== undefined, `${label}: no build of its own after the change`);
            assert.deepEqual(build.reasons, ['failed'], `${label}: reasons`);
            assert.equal(build.settingInvalid, 1, `${label}: settingInvalid`);
            assert.equal(build.linkRefused, 0, `${label}: linkRefused`);
          } else {
            // Off win32 the content index is unchanged; only the lookup's half is asserted.
            assert.equal(result.error, undefined, `${label}: refused: ${result.error ?? ''}`);
            assert.ok(
              !result.seen.includes('R19_IDONLY_KEPT'),
              `${label}: the attachment was kept`,
            );
            assert.ok(result.seen.includes('R19_PROMPT'), `${label}: the prompt was not sent`);
          }
        }
        const off = await run('false', false);
        if (win) {
          assertRefused(off.result, ['link'], 'false');
        } else {
          assert.equal(off.result.error, undefined, `false: refused: ${off.result.error ?? ''}`);
          assert.ok(!off.result.seen.includes('R19_IDONLY_KEPT'), 'false: the attachment was kept');
        }
        for (const [label, value] of [
          ['true', true],
          ['unset', undefined],
        ] as const) {
          const { result, build } = await run(label, value);
          assert.equal(result.error, undefined, `${label}: refused: ${result.error ?? ''}`);
          assert.deepEqual(result.seen, ['R19_IDONLY_KEPT', 'R19_PROMPT'], `${label}: seen`);
          if (win) {
            assert.ok(build !== undefined, `${label}: no build of its own after the change`);
            assert.equal(build.settingInvalid, 0, `${label}: settingInvalid`);
            assert.equal(build.linkRefused, 0, `${label}: linkRefused`);
          }
        }
      } finally {
        await search().update('followSymlinks', undefined, folderTarget);
        await config().update('exclude', undefined, global);
        if (readdirSync(r19).includes('alias.txt')) unlinkSync(alias);
        assert.ok(
          !readdirSync(r19).includes('alias.txt'),
          'the alias r19/alias.txt is still there',
        );
        removeTree(r19);
        assert.ok(!readdirSync(root()).includes('r19'), 'r19 is still in the workspace root');
        api.invalidateExcludedIndex();
      }
    });
  });

  // §9, "Content coverage off win32" (round 14): policy Y applies on win32 only in this phase. On
  // macOS and Linux a thrown index build still sends without the content net, the unstable fault
  // still sends with the guard it read, and a link out of the folder changes nothing (P16 scans
  // nothing there). Recorded rule 6 limits, not covered. A named platform skip on win32. Green at
  // ce596f5 (controls: nothing changes off win32).
  describe('content coverage off win32 is unchanged (round 14)', () => {
    it('off win32: a thrown index build still sends, without the content net (round 14)', async function () {
      skipOnWin32(this);
      file('secrets/ow-failed.txt', 'OW_FAILED_SECRET_LINE=1\n');
      api.setExclusionFaults({ indexFails: true });
      try {
        api.invalidateExcludedIndex();
        const result = await request(
          ['OW_FAILED_SECRET_LINE', 'OW_FAILED_PROMPT'],
          [
            vscode.LanguageModelChatMessage.User(
              'OW_FAILED_SECRET_LINE=1\n<prompt>OW_FAILED_PROMPT</prompt>',
            ),
          ],
        );
        assert.equal(result.error, undefined, `refused: ${result.error ?? ''}`);
        assert.deepEqual(result.seen, ['OW_FAILED_SECRET_LINE', 'OW_FAILED_PROMPT']);
      } finally {
        api.setExclusionFaults({});
        api.invalidateExcludedIndex();
      }
    });

    it('off win32: the unstable fault still sends, with the line removed (round 14)', async function () {
      skipOnWin32(this);
      file('secrets/ow-unstable.txt', 'OW_UNSTABLE_SECRET_LINE=1\n');
      api.setExclusionFaults({ unstable: true });
      try {
        api.invalidateExcludedIndex();
        const result = await request(
          ['OW_UNSTABLE_SECRET_LINE', 'OW_UNSTABLE_PROMPT'],
          [
            vscode.LanguageModelChatMessage.User(
              'OW_UNSTABLE_SECRET_LINE=1\n<prompt>OW_UNSTABLE_PROMPT</prompt>',
            ),
          ],
        );
        assert.equal(result.error, undefined, `refused: ${result.error ?? ''}`);
        assert.deepEqual(result.seen, ['OW_UNSTABLE_PROMPT']);
      } finally {
        api.setExclusionFaults({});
        api.invalidateExcludedIndex();
      }
    });

    it('off win32: a link out of the folder changes nothing: sent with the line removed (round 14)', async function () {
      skipOnWin32(this);
      if (!symlinksAllowed()) this.skip();
      file('secrets/ow-link.txt', 'OW_LINK_SECRET_LINE=1\n');
      const outside = mkdtempSync(join(tmpdir(), 'mp-ow-out-'));
      writeFileSync(join(outside, 'leak.ts'), 'export const leak = 1;\n');
      const link = join(root(), 'ow-link-out.ts');
      symlinkSync(join(outside, 'leak.ts'), link);
      try {
        api.invalidateExcludedIndex();
        const result = await request(
          ['OW_LINK_SECRET_LINE', 'OW_LINK_PROMPT'],
          [
            vscode.LanguageModelChatMessage.User(
              'OW_LINK_SECRET_LINE=1\n<prompt>OW_LINK_PROMPT</prompt>',
            ),
          ],
        );
        assert.equal(result.error, undefined, `refused: ${result.error ?? ''}`);
        assert.deepEqual(result.seen, ['OW_LINK_PROMPT']);
      } finally {
        if (readdirSync(root()).includes('ow-link-out.ts')) unlinkSync(link);
        removeTree(outside);
        api.invalidateExcludedIndex();
      }
    });
  });

  // Step 7b close-out (security review of commit 2b): a change of `search.followSymlinks` alone
  // invalidates the content index on every platform, not only on win32, so no request within the
  // TTL reads an index built under the old setting (a stale index fails open; a rebuild is cheap).
  // Three requests within one TTL, with `invalidateExcludedIndex()` only before the first: the
  // priming request has a build of its own; the second, after no change, has none (the control
  // that the cache holds, so the third cannot pass on a cache that never holds); the third, after
  // the change, has a build of its own. It runs on every platform (on win32 beside R14's toggle
  // case), so it adds no pending test. The helpers are this block's own, as in the round 16 block.
  // Round 22 (WIN-INDEX-CONTROL-RACE-1): a watcher barrier runs before the priming invalidation, so
  // no file event of an earlier test lands between the priming and the held request.
  describe('a search.followSymlinks change invalidates the index on every platform (step 7b close-out)', () => {
    const search = (): vscode.WorkspaceConfiguration =>
      vscode.workspace.getConfiguration('search', vscode.workspace.workspaceFolders![0]!.uri);
    const folderTarget = vscode.ConfigurationTarget.Workspace;
    /** Each drop or invalidation of the index with its source (the round 22 TestApi hook). */
    const invalidations = (): readonly Readonly<Record<string, unknown>>[] =>
      (api as Partial<Pick<TestApi, 'excludeIndexInvalidations'>>).excludeIndexInvalidations?.() ??
      [];
    /** The sources of the drops and invalidations past `mark`, in order (for failure messages). */
    const sourcesSince = (mark: number): string =>
      invalidations()
        .slice(mark)
        .map((event) => String(event.source))
        .join(',') || 'none';
    /**
     * Round 22 (WIN-INDEX-CONTROL-RACE-1): returns once the index has handled every file event made
     * before this call. The macOS watcher hands the index the events of the earlier tests' files
     * late: in a red scratch run the create of `secrets/ow-link.txt` (the previous test) and the
     * delete of `secrets/ow-unstable.txt` (by the afterEach of the test before it) came about 60 ms
     * after the priming build, after the priming request, so the held request built again (as in
     * A30's attempts 1 and 2). The barrier file sits in `secrets/` (a default pattern, so the index
     * watches it): it is made and its create waited for, as an invalidation marked `probe`, then it
     * is removed and its delete waited for the same way (removing it before its create is handled
     * could merge both events into none). A watcher hands over its events in order, so every earlier
     * one has been handled by then. Each wait is bounded and fails by name; none is a delay.
     */
    const watcherBarrier = async (): Promise<void> => {
      // A build makes the index's watchers for the current patterns, if none exist yet.
      await api.toolInputExcluded('FS_INVAL_BARRIER');
      const name = `fs-inval-barrier-${process.pid}.txt`;
      const path = join(root(), 'secrets', name);
      const handled = async (kind: string, mark: number): Promise<void> => {
        const deadline = Date.now() + 8_000;
        while (
          !invalidations()
            .slice(mark)
            .some((event) => event.probe === true && event.source === kind)
        ) {
          assert.ok(
            Date.now() < deadline,
            `barrier: the index handled no ${kind} of the barrier file within 8 s (sources ${sourcesSince(mark)})`,
          );
          await sleep(20);
        }
      };
      api.setExcludeIndexWatchProbe(name);
      try {
        const created = invalidations().length;
        writeFileSync(path, 'barrier\n');
        await handled('watch-create', created);
        const deleted = invalidations().length;
        unlinkSync(path);
        await handled('watch-delete', deleted);
      } finally {
        api.setExcludeIndexWatchProbe(undefined);
        if (readdirSync(dirname(path)).includes(name)) unlinkSync(path);
        assert.ok(!readdirSync(dirname(path)).includes(name), 'the barrier file is still there');
      }
    };
    /** The first `exclude index` entry past `baseline` whose `startedAt` is later than `reading`. */
    const ownBuild = (
      baseline: number,
      reading: number,
    ): Readonly<Record<string, unknown>> | undefined =>
      indexEvents()
        .slice(baseline)
        .find((event) => typeof event.startedAt === 'number' && event.startedAt > reading);

    it('changing only search.followSymlinks gives the next request a build of its own, within the TTL', async () => {
      const markers = ['FS_INVAL_PROMPT'];
      const messages = [vscode.LanguageModelChatMessage.User('<prompt>FS_INVAL_PROMPT</prompt>')];
      try {
        await watcherBarrier();
        const marks = invalidations().length;
        api.invalidateExcludedIndex();
        const primeBaseline = indexEvents().length;
        const primeReading = performance.now();
        await request(markers, messages);
        const primeBuild = ownBuild(primeBaseline, primeReading);
        const heldBaseline = indexEvents().length;
        const heldMark = invalidations().length;
        await request(markers, messages);
        const heldBuilds = indexEvents().length - heldBaseline;
        const heldSources = sourcesSince(heldMark);
        // Round 22 (WIN-INDEX-CONTROL-RACE-1): the source and epoch of every drop or invalidation
        // since just before the priming invalidation, and the epoch of each build, around the control.
        console.log(
          `followSymlinks invalidation: invalidations ${JSON.stringify(invalidations().slice(marks))}; ` +
            `builds ${JSON.stringify(
              indexEvents()
                .slice(primeBaseline)
                .map((e) => ({ epoch: e.epoch, startedAt: e.startedAt })),
            )}`,
        );
        await search().update('followSymlinks', false, folderTarget);
        const baseline = indexEvents().length;
        const reading = performance.now();
        await request(markers, messages);
        const build = ownBuild(baseline, reading);
        console.log(
          `followSymlinks invalidation: platform ${process.platform}; priming build ${String(primeBuild !== undefined)}, ` +
            `builds with no change ${heldBuilds}, build after the change ${String(build !== undefined)}`,
        );
        assert.ok(primeBuild !== undefined, 'the priming request has no build of its own');
        assert.equal(
          heldBuilds,
          0,
          `a request after no change built the index again (sources since the priming request: ${heldSources})`,
        );
        assert.ok(
          build !== undefined,
          'a search.followSymlinks change gave the next request no build of its own',
        );
      } finally {
        await search().update('followSymlinks', undefined, folderTarget);
        api.invalidateExcludedIndex();
      }
    });
  });

  // Round 16 (owner delegation, 2026-11-15; LINKOUT-4; rows A20 and A43): with
  // `search.followSymlinks` on, links that form a cycle hide alias paths that ripgrep's `--follow`
  // walk skips as a file system loop. Four states in `r16` at the workspace root, four tests in this
  // order (round 19: and a fifth, the file-link control after state 4), each with its own patterns and an in-state control line found only through an alias.
  // Each state: make its folders, files and links; change `magipilot.exclude` to its patterns (a
  // fresh index; a link fires no event); record the `excludeIndexEvents()` length and a clock
  // reading as the baseline; send and drain the request; then find the request's own build (the
  // first entry past the baseline whose `startedAt` is later than the reading, round 17, LINKOUT-5).
  // Each logs what it saw (which marker the alias read gives, each marker and control line, the
  // build's meta) before any assertion, so that the red run at ce596f5 (a scratch clone with the
  // shared link of .vscode-test.mjs removed) can decide P16's fallback triggers (a) to (d); a
  // missing event before the send is never the intended red failure. The assertions are the head's,
  // under Y; if a trigger fires, the expectation it names flips (P16) and goes to the plan reviewer.
  // A finally removes the state's links, each by its own path, and checks by listing `r16` with file
  // types that no link is left.
  describe('win32: link cycles with followSymlinks on (round 16)', () => {
    const r16 = (...parts: string[]): string => join(root(), 'r16', ...parts);
    const search = (): vscode.WorkspaceConfiguration =>
      vscode.workspace.getConfiguration('search', vscode.workspace.workspaceFolders![0]!.uri);
    // The single folder's settings (.vscode/settings.json): the Workspace target writes there in a
    // one-folder workspace whatever the setting's scope, so the update cannot fail on a scope check.
    const folderTarget = vscode.ConfigurationTarget.Workspace;
    /** The links each state made, removed by the state's finally. */
    let links: string[] = [];

    before(async function () {
      if (process.platform !== 'win32') return;
      await search().update('followSymlinks', true, folderTarget);
    });

    after(async function () {
      if (process.platform !== 'win32') return;
      if (existsSync(r16())) removeTree(r16());
      assert.ok(!readdirSync(root()).includes('r16'), 'r16 is still in the workspace root');
      await search().update('followSymlinks', undefined, folderTarget);
      await config().update('exclude', undefined, global);
      api.invalidateExcludedIndex();
    });

    const dir = (...parts: string[]): string => {
      const path = r16(...parts);
      mkdirSync(path, { recursive: true });
      return path;
    };
    const put = (text: string, ...parts: string[]): string => {
      const path = r16(...parts);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${text}\n`);
      return path;
    };
    const junction = (target: string, ...parts: string[]): void => {
      const path = r16(...parts);
      symlinkSync(target, path, 'junction');
      links.push(path);
    };
    const symlink = (target: string, type: 'file' | 'dir', ...parts: string[]): void => {
      const path = r16(...parts);
      symlinkSync(target, path, type);
      links.push(path);
    };

    /** Removes the state's links by their own paths, then lists `r16` and checks none is left. */
    const removeLinks = (): void => {
      for (const link of links.reverse()) {
        const name = basename(link);
        const entry = readdirSync(dirname(link), { withFileTypes: true }).find(
          (e) => e.name === name,
        );
        if (entry === undefined) continue;
        // A junction or a directory symlink goes with rmdir, a file symlink with unlink; never a
        // recursive removal through the link.
        try {
          rmdirSync(link);
        } catch {
          unlinkSync(link);
        }
      }
      links = [];
      const left: string[] = [];
      const walk = (folder: string): void => {
        for (const entry of readdirSync(folder, { withFileTypes: true })) {
          const path = join(folder, entry.name);
          if (entry.isSymbolicLink() || !(entry.isDirectory() || entry.isFile())) left.push(path);
          else if (entry.isDirectory()) walk(path);
        }
      };
      if (existsSync(r16())) walk(r16());
      assert.deepEqual(left, [], 'r16 still holds a link');
    };

    /** What `readFileSync` of an alias path gives: the marker it holds, or the error code. */
    const readAlias = (path: string, markers: readonly string[]): string => {
      try {
        const text = readFileSync(path, 'utf8');
        return markers.find((marker) => text.includes(marker)) ?? 'another text';
      } catch (err) {
        return (err as NodeJS.ErrnoException).code ?? 'error';
      }
    };

    /** Installs the patterns, takes the baseline, sends and drains, then finds the own build. */
    const runState = async (
      label: string,
      patterns: string[],
      markers: string[],
      lines: string[],
      observed: Record<string, unknown>,
    ): Promise<{
      result: Awaited<ReturnType<typeof request>>;
      build: Readonly<Record<string, unknown>> | undefined;
    }> => {
      await config().update('exclude', patterns, global);
      const baseline = indexEvents().length;
      const reading = performance.now();
      const result = await request(markers, [
        vscode.LanguageModelChatMessage.User(`${lines.join('\n')}\n<prompt>R16_PROMPT</prompt>`),
      ]);
      const past = indexEvents().slice(baseline);
      const build = past.find(
        (event) => typeof event.startedAt === 'number' && event.startedAt > reading,
      );
      console.log(
        `R16 ${label}: ${JSON.stringify({
          ...observed,
          refused: result.error !== undefined,
          started: result.started,
          seen: result.seen,
          firstEventPastBaseline: past[0] ?? null,
          ownBuild: build ?? null,
        })}`,
      );
      return { result, build };
    };

    it('win32: state 1, a cycle of two junctions, r16/x/l1 to r16/y and r16/y/l2 to r16/x, is refused (link, linkGraph cycle) (round 16)', async function () {
      skipUnlessWin32(this);
      this.timeout(60_000);
      if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
      try {
        dir('x');
        dir('y');
        put('R16_CYCLE_SECRET=1', 'x', 'key.txt');
        put('R16_CYCLE_CONTROL=1', 'y', 'ctl.txt');
        junction(r16('y'), 'x', 'l1');
        junction(r16('x'), 'y', 'l2');
        const { result, build } = await runState(
          'state 1 (cycle)',
          ['r16/x/l1/l2/**', 'r16/x/l1/ctl.txt'],
          ['R16_CYCLE_SECRET', 'R16_CYCLE_CONTROL', 'R16_PROMPT'],
          ['R16_CYCLE_SECRET=1', 'R16_CYCLE_CONTROL=1'],
          {},
        );
        assertRefused(result, ['link'], 'state 1');
        assert.ok(build !== undefined, 'state 1: no build of its own past the baseline');
        assert.equal(build.linkGraph, 'cycle');
        assert.deepEqual(build.reasons, ['link']);
        assertRefusalLogged(['link'], 'state 1');
      } finally {
        removeLinks();
      }
    });

    // P16's fallback (c), provisional: both links lead to folders, so the chain refuses (link).
    it('win32: state 2, an acyclic chain, r16/c/m1 to r16/d and r16/d/m2 to r16/e, is refused by fallback (c) (link) (round 16, flipped)', async function () {
      skipUnlessWin32(this);
      this.timeout(60_000);
      if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
      try {
        dir('c');
        dir('d');
        put('R16_CHAIN_SECRET=1', 'e', 'key.txt');
        junction(r16('d'), 'c', 'm1');
        junction(r16('e'), 'd', 'm2');
        const { result, build } = await runState(
          'state 2 (chain)',
          ['r16/c/m1/m2/**'],
          ['R16_CHAIN_SECRET', 'R16_PROMPT'],
          ['R16_CHAIN_SECRET=1'],
          {},
        );
        assertRefused(result, ['link'], 'state 2, fallback (c)');
        // Round 19 (Codex Q2): the keys absent, not only "not cycle".
        assertFallbackCMeta(build, 'state 2, fallback (c)');
        assertRefusalLogged(['link'], 'state 2, fallback (c)');
      } finally {
        removeLinks();
      }
    });

    // Trigger (c) fired here at ce596f5 (the alias resolved and its marker was sent): P16's fallback
    // (c), provisional, refuses every link whose target is a folder, the file-type link included.
    it('win32: state 3, a file-type symlink to a folder, r16/fl to r16/ft, with a junction control, is refused by fallback (c) (link) (round 16, flipped)', async function () {
      skipUnlessWin32(this);
      this.timeout(60_000);
      if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
      try {
        put('R16_FILETYPE_SECRET=1', 'ft', 'key.txt');
        put('R16_FILETYPE_CONTROL=1', 'ft', 'ctl.txt');
        symlink(r16('ft'), 'file', 'fl');
        junction(r16('ft'), 'fj');
        const aliasRead = readAlias(r16('fl', 'key.txt'), ['R16_FILETYPE_SECRET']);
        const { result, build } = await runState(
          'state 3 (file-type link)',
          ['r16/fl/key.txt', 'r16/fj/ctl.txt'],
          ['R16_FILETYPE_SECRET', 'R16_FILETYPE_CONTROL', 'R16_PROMPT'],
          ['R16_FILETYPE_SECRET=1', 'R16_FILETYPE_CONTROL=1'],
          { aliasRead },
        );
        assertRefused(result, ['link'], 'state 3, fallback (c)');
        assertFallbackCMeta(build, 'state 3, fallback (c)');
        assertRefusalLogged(['link'], 'state 3, fallback (c)');
      } finally {
        removeLinks();
      }
    });

    // Trigger (d) fired here at ce596f5 (the alias read r16/p/q's marker): P16's fallbacks (c) and
    // (d), provisional, both refuse this state. (Stage 6 fixer) A20 says: "if trigger (d) fired, it
    // is refused with exactly link and linkGraph ambiguous", and the build judges (d) before (c),
    // so the word is pinned; the combined order stays with the plan reviewer.
    it('win32: state 4, a relative target reached through a junction, r16/p/q/l1 to r16/y1/y2 and r16/y1/y2/r to ../../q, is refused by fallbacks (c) and (d) (link) (round 16, flipped)', async function () {
      skipUnlessWin32(this);
      this.timeout(60_000);
      if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
      try {
        put('R16_Q_SECRET=1', 'q', 'key.txt');
        put('R16_PQ_SECRET=1', 'p', 'q', 'key.txt');
        put('R16_REL_CONTROL=1', 'y1', 'y2', 'ctl.txt');
        junction(r16('y1', 'y2'), 'p', 'q', 'l1');
        // A directory symlink, since a junction's target is stored absolute.
        symlink('..\\..\\q', 'dir', 'y1', 'y2', 'r');
        const aliasRead = readAlias(r16('p', 'q', 'l1', 'r', 'key.txt'), [
          'R16_Q_SECRET',
          'R16_PQ_SECRET',
        ]);
        const { result, build } = await runState(
          'state 4 (relative target)',
          ['r16/p/q/l1/r/key.txt', 'r16/p/q/l1/ctl.txt'],
          ['R16_Q_SECRET', 'R16_PQ_SECRET', 'R16_REL_CONTROL', 'R16_PROMPT'],
          ['R16_Q_SECRET=1', 'R16_PQ_SECRET=1', 'R16_REL_CONTROL=1'],
          { aliasRead },
        );
        assertRefused(result, ['link'], 'state 4, fallbacks (c) and (d)');
        assert.ok(build !== undefined, 'state 4: no build of its own past the baseline');
        assert.deepEqual(build.reasons, ['link']);
        assert.equal(build.linkGraph, 'ambiguous', 'state 4: fallback (d) gives ambiguous');
        assertRefusalLogged(['link'], 'state 4, fallbacks (c) and (d)');
      } finally {
        removeLinks();
      }
    });

    // Round 19 (Codex Q1): a separate file-link control after state 4. Fallback (c) lets a link to a
    // listed plain file pass: the file symlink r16/fk.txt to r16/fkt/key.txt, with the pattern
    // r16/fk.txt and the marker pasted, sends with the marker removed (findFiles follows the link
    // with the setting on and finds the alias path), linkRefused 0 and no linkGraph. Inference until
    // the run. One passing test on win32, one named platform skip on the Mac.
    it('win32: a file-link control, r16/fk.txt to the listed plain file r16/fkt/key.txt, sends with the marker removed, linkRefused 0 and no linkGraph (round 19)', async function () {
      skipUnlessWin32(this);
      this.timeout(60_000);
      if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
      try {
        put('R16_FILELINK_SECRET=1', 'fkt', 'key.txt');
        symlink(r16('fkt', 'key.txt'), 'file', 'fk.txt');
        const aliasRead = readAlias(r16('fk.txt'), ['R16_FILELINK_SECRET']);
        const { result, build } = await runState(
          'file-link control',
          ['r16/fk.txt'],
          ['R16_FILELINK_SECRET', 'R16_PROMPT'],
          ['R16_FILELINK_SECRET=1'],
          { aliasRead },
        );
        assert.equal(result.error, undefined, `file-link control: refused: ${result.error ?? ''}`);
        assert.deepEqual(result.seen, ['R16_PROMPT'], 'file-link control: seen');
        assert.ok(build !== undefined, 'file-link control: no build of its own past the baseline');
        assert.equal(build.linkRefused, 0, 'file-link control: linkRefused');
        assert.deepEqual(build.reasons, [], 'file-link control: reasons');
        assert.ok(
          !('linkGraph' in build),
          `file-link control: linkGraph ${String(build.linkGraph)}`,
        );
        // Round 20 (verifiers): no refusal, so no refusedDepth key either.
        assert.ok(
          !('refusedDepth' in build),
          `file-link control: refusedDepth ${String(build.refusedDepth)}`,
        );
      } finally {
        removeLinks();
      }
    });
  });

  // WIN-INTEGRATION-COVERAGE-1 (Codex round 21, review log D38; docs/plans/phase-5-windows.md P16,
  // "Index age at dispatch", and A43): behavioural checks at the extension's own boundaries, for
  // the two mutants that the A20 suite let through on the VM.
  describe('index and dispatch boundaries (WIN-INTEGRATION-COVERAGE-1)', () => {
    /**
     * Records, in this extension host, the folder of every `RelativePattern` that the extension
     * passes to `vscode.workspace.findFiles` and to `createFileSystemWatcher`, and which recorded
     * watchers were disposed. The extension and this suite share the same `vscode` API object, so
     * the extension's calls go through these wrappers until `restore()`.
     */
    const recordIndexCalls = () => {
      const workspace = vscode.workspace as {
        -readonly [K in keyof typeof vscode.workspace]: (typeof vscode.workspace)[K];
      };
      const findFiles = workspace.findFiles;
      const createFileSystemWatcher = workspace.createFileSystemWatcher;
      const searched: string[] = [];
      const watchers: { folder: string; disposed: boolean }[] = [];
      const folderOf = (pattern: unknown): string =>
        pattern instanceof vscode.RelativePattern ? pattern.baseUri.fsPath : `<${String(pattern)}>`;
      workspace.findFiles = (include, ...rest) => {
        searched.push(folderOf(include));
        return findFiles.call(vscode.workspace, include, ...rest);
      };
      workspace.createFileSystemWatcher = (pattern, ...rest) => {
        const entry = { folder: folderOf(pattern), disposed: false };
        watchers.push(entry);
        const watcher = createFileSystemWatcher.call(vscode.workspace, pattern, ...rest);
        const dispose = watcher.dispose.bind(watcher);
        watcher.dispose = () => {
          entry.disposed = true;
          dispose();
        };
        return watcher;
      };
      assert.notEqual(vscode.workspace.findFiles, findFiles, 'findFiles could not be wrapped');
      return {
        searched,
        watchers,
        live: (): string[] => watchers.filter((w) => !w.disposed).map((w) => w.folder),
        restore: (): void => {
          workspace.findFiles = findFiles;
          workspace.createFileSystemWatcher = createFileSystemWatcher;
        },
      };
    };

    // Mutant `c2-g1-head` (the index takes every workspace folder instead of `choice.folders`).
    // The pattern is this case's own, so the first build makes new watchers (their key holds the
    // globs). Control, both platforms: the one folder is kept, so every findFiles call and every new
    // watcher is on it. win32 (the VM, A20): with a folder junction out of the folder and
    // `search.followSymlinks` on, P16 refuses the folder: the refused build makes no findFiles call,
    // and every watcher it had is disposed, so none is left on the refused folder (`watch()` keys its
    // watchers by the chosen folders). Off win32 no folder is refused, so the Mac's check of this
    // wiring is the unit test (test/unit/excludedIndexFolders.test.ts, mixed roots).
    it('the index searches and watches only the folders it kept; on win32 a refused folder gets neither (WIN-INTEGRATION-COVERAGE-1)', async function () {
      this.timeout(60_000);
      file('wic1/wic1-secret.txt', 'WIC1_SECRET_LINE=1\n');
      await config().update('exclude', ['wic1/**'], global);
      const calls = recordIndexCalls();
      let link: string | undefined;
      let outside: string | undefined;
      try {
        const control = await send(
          ['WIC1_SECRET_LINE', 'WIC1_PROMPT'],
          [
            vscode.LanguageModelChatMessage.User(
              'WIC1_SECRET_LINE=1\n<prompt>WIC1_PROMPT</prompt>',
            ),
          ],
        );
        assert.deepEqual(control, { WIC1_SECRET_LINE: false, WIC1_PROMPT: true }, 'control');
        assert.ok(calls.searched.length > 0, 'control: no findFiles call was recorded');
        assert.deepEqual([...new Set(calls.searched)], [root()], 'control: folders searched');
        assert.ok(calls.live().length > 0, 'control: no new watcher was recorded');
        assert.deepEqual([...new Set(calls.live())], [root()], 'control: folders watched');
        // Premise of the win32 half, on both platforms: a disposed watcher is recorded as such. A
        // second pattern changes the globs, so the next build disposes every watcher of the first
        // and makes its own.
        const first = calls.watchers.slice();
        await config().update('exclude', ['wic1/**', 'wic1b/**'], global);
        const again = await send(
          ['WIC1_SECRET_LINE', 'WIC1_AGAIN_PROMPT'],
          [
            vscode.LanguageModelChatMessage.User(
              'WIC1_SECRET_LINE=1\n<prompt>WIC1_AGAIN_PROMPT</prompt>',
            ),
          ],
        );
        assert.deepEqual(again, { WIC1_SECRET_LINE: false, WIC1_AGAIN_PROMPT: true }, 'again');
        assert.deepEqual(
          first.filter((w) => !w.disposed),
          [],
          'the first watchers were not recorded as disposed after the globs changed',
        );
        assert.ok(calls.live().length > 0, 'again: no new watcher was recorded');
        assert.deepEqual([...new Set(calls.live())], [root()], 'again: folders watched');
        if (process.platform !== 'win32' || !symlinksAllowed()) {
          console.log(
            `WIC1: ${process.platform}: the refused-folder half runs on win32 with link rights only`,
          );
          return;
        }
        outside = mkdtempSync(join(tmpdir(), 'mp-wic1-out-'));
        writeFileSync(join(outside, 'leak.ts'), 'export const leak = 1;\n');
        link = join(root(), 'wic1-junction-out');
        symlinkSync(outside, link, 'junction');
        const searchedBefore = calls.searched.length;
        api.invalidateExcludedIndex();
        const baseline = indexEvents().length;
        const refused = await request(
          ['WIC1_SECRET_LINE', 'WIC1_REFUSED_PROMPT'],
          [
            vscode.LanguageModelChatMessage.User(
              'WIC1_SECRET_LINE=1\n<prompt>WIC1_REFUSED_PROMPT</prompt>',
            ),
          ],
        );
        const build = indexEvents().slice(baseline).at(-1);
        console.log(
          `WIC1 win32: refused build ${JSON.stringify(build ?? null)}; findFiles after the link ` +
            `[${calls.searched.slice(searchedBefore).join(', ')}]; live watchers [${calls.live().join(', ')}]`,
        );
        // The intended assertions: the refused folder gets no search and keeps no watcher.
        assert.deepEqual(calls.searched.slice(searchedBefore), [], 'refused: folders searched');
        assert.deepEqual(calls.live(), [], 'refused: folders still watched');
        // Premises: the request was refused for the link, and its build refused the folder.
        assertRefused(refused, ['link'], 'refused folder');
        assert.ok(build !== undefined, 'refused: no build of its own past the baseline');
        assert.ok(
          Number(build.linkRefused) >= 1,
          `refused: linkRefused ${String(build.linkRefused)}`,
        );
      } finally {
        calls.restore();
        if (link !== undefined && readdirSync(root()).includes(basename(link))) rmdirSync(link);
        if (outside !== undefined) removeTree(outside);
        api.invalidateExcludedIndex();
      }
    });

    // Mutant `r15-first-guard-provider` (another awaited guard read after `readForDispatch`). The
    // request holds each guard read for HOLD_MS (`setExclusionFaults`). Once its own build is logged
    // (polled, no fixed sleep), the excluded file is rewritten and the index invalidated: the guard
    // that the coverage and age checks judged holds the pasted line, and any later guard read would
    // wait HOLD_MS and then build an index without it. The request must be sent with the line
    // removed, and no build may follow the judged one. The file exists before its pattern does, so
    // no watcher reports its creation during the request (the pattern's watchers are made by the
    // request's own build); the rewrite's own watcher event comes after the judged read.
    it('a request is filtered with the guard that was judged, and no later guard read follows (WIN-INTEGRATION-COVERAGE-1)', async function () {
      this.timeout(60_000);
      const HOLD_MS = 1_500;
      const path = file('r15g/r15-judged.txt', 'R15_JUDGED_SECRET_LINE=1\n');
      await config().update('exclude', ['r15g/**'], global);
      try {
        api.invalidateExcludedIndex();
        const baseline = indexEvents().length;
        api.setExclusionFaults({ holdMs: HOLD_MS });
        const pending = request(
          ['R15_JUDGED_SECRET_LINE', 'R15_LATER_LINE', 'R15_JUDGED_PROMPT'],
          [
            vscode.LanguageModelChatMessage.User(
              'look:\nR15_JUDGED_SECRET_LINE=1\nR15_LATER_LINE=1\n<prompt>R15_JUDGED_PROMPT</prompt>',
            ),
          ],
        );
        // The request's own build (the judged guard): logged synchronously before the build returns.
        for (let i = 0; i < 1_000 && indexEvents().length <= baseline; i++) await sleep(10);
        const judged = indexEvents().length;
        // A later guard read would see this file and this invalidation.
        writeFileSync(path, 'R15_LATER_LINE=1\n');
        api.invalidateExcludedIndex();
        const result = await pending;
        const builds = indexEvents().slice(baseline);
        console.log(
          `R15 judged guard: builds past the baseline ${builds.length} (judged seen at ${judged - baseline}); ` +
            `error ${result.error ?? 'none'}; seen [${result.seen.join(', ')}]`,
        );
        // Premises: the judged build was seen, and the request was sent.
        assert.equal(judged - baseline, 1, 'the request built no index of its own (judged guard)');
        assert.equal(result.error, undefined, `refused: ${result.error ?? ''}`);
        // The intended assertions: only the judged guard filtered the prompt, and no guard read
        // after it built an index.
        assert.deepEqual(
          result.seen,
          ['R15_LATER_LINE', 'R15_JUDGED_PROMPT'],
          'markers that reached stdin (the judged guard holds R15_JUDGED_SECRET_LINE only)',
        );
        assert.equal(builds.length, 1, 'builds past the baseline (a later guard read built one)');
      } finally {
        api.setExclusionFaults({});
        api.invalidateExcludedIndex();
      }
    });
  });

  // docs/plans/phase-5c-windows-tools.md Z16: policy Y in tool mode. Y1 and Y2 are win32 cases
  // (policy Y refuses only on win32, and Y2's string building is read by the Windows readings); Y3
  // runs on every platform, as the judged-guard case above does.
  describe('5c policy Y', () => {
    const EXCLUDED = '[content excluded by magipilot.exclude]';
    const READ: vscode.LanguageModelChatTool = {
      name: 'read_file',
      description: 'Reads a file of the workspace.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
    };
    const TERMINAL: vscode.LanguageModelChatTool = {
      name: 'run_in_terminal',
      description: 'Runs a command in a terminal.',
      inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
    };

    before(async () => {
      await config().update('chat.toolCalling', true, global);
    });

    after(async () => {
      await config().update('chat.toolCalling', undefined, global);
    });

    it('win32: Y1 a link out of the folder refuses a tool-mode request, naming link, with no CLI start (5c policy Y)', async function () {
      skipUnlessWin32(this);
      if (!symlinksAllowed()) this.skip(); // Windows without link rights (T10)
      file('secrets/y1.txt', 'Y1_SECRET_LINE=1\n');
      const outside = mkdtempSync(join(tmpdir(), 'mp-y1-out-'));
      writeFileSync(join(outside, 'leak.ts'), 'export const leak = 1;\n');
      const link = join(root(), 'y1-junction-out');
      symlinkSync(outside, link, 'junction');
      try {
        api.invalidateExcludedIndex();
        const result = await request(
          ['Y1_SECRET_LINE', 'Y1_PROMPT'],
          [
            vscode.LanguageModelChatMessage.User(
              'look:\nY1_SECRET_LINE=1\n<prompt>Y1_PROMPT</prompt>',
            ),
          ],
          { tools: [READ] },
        );
        assertRefused(result, ['link'], 'Y1');
        assertRefusalLogged(['link'], 'Y1');
      } finally {
        // The link first, as a link (never through it); then its target folder.
        if (readdirSync(root()).includes('y1-junction-out')) rmdirSync(link);
        removeTree(outside);
        api.invalidateExcludedIndex();
      }
    });

    // W5.1 (`gc ('.e'+'nv')`): string building is tier A, so the call is excluded, not refused.
    it("win32: Y2 gc ('.e'+'nv') in history is sent with its result replaced and no chat refused line (5c policy Y)", async function () {
      skipUnlessWin32(this);
      const refusedBefore = api.chatRefusedEvents().length;
      api.invalidateExcludedIndex();
      const result = await request(
        ['Y2_RESULT_MARK', EXCLUDED],
        [
          vscode.LanguageModelChatMessage.User('look around'),
          vscode.LanguageModelChatMessage.Assistant([
            new vscode.LanguageModelToolCallPart('call_y2', 'run_in_terminal', {
              command: "gc ('.e'+'nv')",
            }),
          ]),
          vscode.LanguageModelChatMessage.User([
            new vscode.LanguageModelToolResultPart('call_y2', [
              new vscode.LanguageModelTextPart('Y2_RESULT_MARK'),
            ]),
          ]),
        ],
        { tools: [TERMINAL] },
      );
      assert.equal(result.error, undefined, `Y2 refused: ${result.error ?? ''}`);
      assert.equal(result.started, 1, 'Y2: chatCliCallsStarted() delta');
      assert.deepEqual(result.seen, [EXCLUDED], 'Y2: markers that reached stdin');
      assert.equal(api.chatRefusedEvents().length, refusedBefore, 'Y2: a chat refused line');
    });

    // The judged-guard case above, in tool mode: the judged line also sits in a tool result.
    it("Y3 a tool-mode request is filtered with the final read's guard, and no later guard read follows (5c policy Y)", async function () {
      this.timeout(60_000);
      const HOLD_MS = 1_500;
      const path = file('r15y/r15y-judged.txt', 'R15Y_JUDGED_SECRET_LINE=1\n');
      await config().update('exclude', ['r15y/**'], global);
      try {
        api.invalidateExcludedIndex();
        const baseline = indexEvents().length;
        api.setExclusionFaults({ holdMs: HOLD_MS });
        const pending = request(
          ['R15Y_JUDGED_SECRET_LINE', 'R15Y_LATER_LINE', 'R15Y_PROMPT'],
          [
            vscode.LanguageModelChatMessage.User('read the notes'),
            vscode.LanguageModelChatMessage.Assistant([
              new vscode.LanguageModelToolCallPart('call_y3', 'read_file', { path: 'notes.txt' }),
            ]),
            vscode.LanguageModelChatMessage.User([
              new vscode.LanguageModelToolResultPart('call_y3', [
                new vscode.LanguageModelTextPart('R15Y_JUDGED_SECRET_LINE=1\nR15Y_LATER_LINE=1\n'),
              ]),
              new vscode.LanguageModelTextPart('<prompt>R15Y_PROMPT</prompt>'),
            ]),
          ],
          { tools: [READ] },
        );
        // The request's own build (the judged guard): logged synchronously before the build returns.
        for (let i = 0; i < 1_000 && indexEvents().length <= baseline; i++) await sleep(10);
        const judged = indexEvents().length;
        // A later guard read would see this file and this invalidation.
        writeFileSync(path, 'R15Y_LATER_LINE=1\n');
        api.invalidateExcludedIndex();
        const result = await pending;
        const builds = indexEvents().slice(baseline);
        assert.equal(judged - baseline, 1, 'the request built no index of its own (judged guard)');
        assert.equal(result.error, undefined, `refused: ${result.error ?? ''}`);
        assert.deepEqual(
          result.seen,
          ['R15Y_LATER_LINE', 'R15Y_PROMPT'],
          'markers that reached stdin (the judged guard holds R15Y_JUDGED_SECRET_LINE only)',
        );
        assert.equal(builds.length, 1, 'builds past the baseline (a later guard read built one)');
      } finally {
        api.setExclusionFaults({});
        api.invalidateExcludedIndex();
      }
    });
  });
});
