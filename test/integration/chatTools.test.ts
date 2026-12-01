// P5 of docs/plans/phase-4-tools.md: tool calling through the public LM API with the fake CLI as
// `claude` and `codex` (AC1–AC4, AC12). No real CLI is called.
import * as assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as vscode from 'vscode';
import type { TestApi } from '../../src/extension';
import { skipUnlessWin32 } from '../support/skip5c.mjs';
import { fakeCliCommand } from '../../scripts/lib/fakeCli.mjs';

// The .mjs on POSIX, out/test/fake-cli/fake-cli.exe on win32 (docs/plans/phase-5-windows.md T2).
const FAKE = fakeCliCommand(resolve(__dirname, '../../..'));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const CLAUDE = 'claude-cli.fake-a';
const CODEX = 'codex-cli.fake-c';
const EXCLUDED_TEXT = '[content excluded by magipilot.exclude]';

interface FakeEntry {
  args: string[];
  cwdEntries: string[];
  stdinMarkers?: Record<string, boolean>;
  answered?: boolean;
  version?: boolean;
  schemaExists?: boolean;
  schemaInCwd?: boolean;
  systemFile?: string;
  systemFileInCwd?: boolean;
  systemFileMarkers?: Record<string, boolean>;
  pid?: number;
  hung?: boolean;
}

const READ: vscode.LanguageModelChatTool = {
  name: 'read_file',
  description: 'Reads a file of the workspace.',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};
const SEARCH: vscode.LanguageModelChatTool = {
  name: 'search',
  description: 'Searches the workspace.',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
};

function config(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('magipilot');
}

async function api(): Promise<TestApi> {
  const extension = vscode.extensions.getExtension<TestApi>('celalakcelikk.magipilot')!;
  return extension.activate();
}

async function modelById(id: string): Promise<vscode.LanguageModelChat> {
  for (let i = 0; i < 50; i++) {
    // One vendor per CLI (phase-4-context.md G1).
    const vendor = id.startsWith('codex-cli.') ? 'magipilot-codex' : 'magipilot';
    const found = (await vscode.lm.selectChatModels({ vendor })).find((m) => m.id === id);
    if (found) return found;
    await sleep(100);
  }
  throw new Error(`model ${id} did not appear`);
}

async function send(
  id: string,
  messages: vscode.LanguageModelChatMessage[],
  options: vscode.LanguageModelChatRequestOptions,
): Promise<unknown[]> {
  const response = await (
    await modelById(id)
  ).sendRequest(messages, options, new vscode.CancellationTokenSource().token);
  const parts: unknown[] = [];
  for await (const part of response.stream) parts.push(part);
  return parts;
}

/** A conversation where the model read `path` and the editor answered with `result`. */
function readConversation(path: string, result: string): vscode.LanguageModelChatMessage[] {
  return [
    vscode.LanguageModelChatMessage.User('What does the file say?'),
    vscode.LanguageModelChatMessage.Assistant([
      new vscode.LanguageModelToolCallPart('call_t1', 'read_file', { path }),
    ]),
    vscode.LanguageModelChatMessage.User([
      new vscode.LanguageModelToolResultPart('call_t1', [new vscode.LanguageModelTextPart(result)]),
    ]),
  ];
}

describe('Magipilot chat tool calling (fake CLI)', () => {
  let logDir: string;
  let logFile: string;
  let root: string;
  let dir: string;

  const requests = (): FakeEntry[] =>
    existsSync(logFile)
      ? readFileSync(logFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as FakeEntry)
          .filter((e) => !e.version)
      : [];
  const answered = (): FakeEntry => requests().find((e) => e.answered)!;

  before(async () => {
    const global = vscode.ConfigurationTarget.Global;
    await config().update('claude.path', FAKE, global);
    await config().update('codex.path', FAKE, global);
    await config().update('chat.claude.models', ['fake-a'], global);
    await config().update('chat.codex.models', ['fake-c'], global);
    await config().update('chat.toolCalling', true, global);
    root = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    dir = join(root, 'tooltest');
    // Excluded files whose lines are all shorter than the content net's 8 characters (T8).
    mkdirSync(join(dir, 'sp ace'), { recursive: true });
    writeFileSync(join(dir, '.env.short'), 'Q7=z\nW8=y\n');
    writeFileSync(join(dir, 'sp ace', '.env.sp'), 'R5=x\n');
    writeFileSync(join(dir, 'allowed.txt'), 'fine\n');
    symlinkSync('.env.short', join(dir, 'link-short.txt'));
    (await api()).invalidateExcludedIndex();
  });

  beforeEach(() => {
    logDir = mkdtempSync(join(tmpdir(), 'mp-tools-it-'));
    logFile = join(logDir, 'fake.jsonl');
    process.env.FAKE_CLI_LOG = logFile;
    process.env.FAKE_CLI_MODE = 'ok';
    delete process.env.FAKE_CLI_STRUCTURED;
    delete process.env.FAKE_CLI_STDIN_MARKERS;
    delete process.env.FAKE_CLI_TEXT;
  });

  afterEach(() => rmSync(logDir, { recursive: true, force: true }));

  after(async () => {
    const global = vscode.ConfigurationTarget.Global;
    for (const key of [
      'claude.path',
      'codex.path',
      'chat.claude.models',
      'chat.codex.models',
      'chat.toolCalling',
    ]) {
      await config().update(key, undefined, global);
    }
    rmSync(dir, { recursive: true, force: true });
    delete process.env.FAKE_CLI_LOG;
    delete process.env.FAKE_CLI_MODE;
    delete process.env.FAKE_CLI_STRUCTURED;
    delete process.env.FAKE_CLI_STDIN_MARKERS;
  });

  it('declares tool calling only while the setting is on (AC1)', async function () {
    const declared = async (): Promise<unknown[]> =>
      (await (await api()).chatModelInfo())
        .filter((m) => m.id === CLAUDE || m.id === CODEX)
        .map((m) => m.capabilities.toolCalling);
    assert.deepEqual(await declared(), [true, true]);
    await config().update('chat.toolCalling', false, vscode.ConfigurationTarget.Global);
    try {
      assert.deepEqual(await declared(), [false, false]);
    } finally {
      await config().update('chat.toolCalling', true, vscode.ConfigurationTarget.Global);
    }
  });

  it('reports a Claude tool call as a tool call part; the CLI stays without tools (AC2)', async function () {
    process.env.FAKE_CLI_STRUCTURED = JSON.stringify({
      message: 'Reading it.',
      tool_calls: [{ name: 'read_file', arguments: '{"path":"README.md"}' }],
    });
    process.env.FAKE_CLI_STDIN_MARKERS = '## read_file,Reads a file of the workspace.';
    // Test only: whether the CLI prompt holds each word (phase-6-agents-docs.md A3).
    process.env.MAGIPILOT_PROMPT_MARKERS = 'Reads a file of the workspace.,NOT-IN-THE-PROMPT-71';
    let parts: unknown[];
    try {
      parts = await send(CLAUDE, [vscode.LanguageModelChatMessage.User('read the readme')], {
        tools: [READ],
      });
    } finally {
      delete process.env.MAGIPILOT_PROMPT_MARKERS;
    }
    assert.equal(parts.length, 2);
    assert.ok(parts[0] instanceof vscode.LanguageModelTextPart);
    assert.equal(parts[0].value, 'Reading it.');
    const call = parts[1];
    assert.ok(call instanceof vscode.LanguageModelToolCallPart);
    assert.equal(call.name, 'read_file');
    assert.deepEqual(call.input, { path: 'README.md' });
    assert.match(call.callId, /^call_[0-9a-f]{24}$/);
    const entry = answered();
    assert.ok(entry.args.includes('--json-schema'));
    assert.equal(entry.args[entry.args.indexOf('--tools') + 1], '');
    assert.ok(entry.args.includes('--safe-mode'));
    // The catalogue goes into the system prompt file, not on stdin (phase-6-step-cost.md C1).
    assert.ok(entry.args.includes('--system-prompt-file'));
    assert.equal(entry.systemFileInCwd, false);
    assert.deepEqual(entry.cwdEntries, []);
    assert.deepEqual(entry.systemFileMarkers, {
      '## read_file': true,
      'Reads a file of the workspace.': true,
    });
    assert.deepEqual(entry.stdinMarkers, {
      '## read_file': false,
      'Reads a file of the workspace.': false,
    });
    assert.equal(existsSync(entry.systemFile!), false);
    const record = (await api()).chatRecords().at(-1)!;
    assert.equal(record.tools, 1);
    assert.equal(record.toolCalls, 1);
    assert.equal(record.inputTokens, 10);
    assert.equal(record.cachedTokens, 0);
    assert.equal(record.firstCallInputTokens, 10);
    assert.equal(record.firstCallCachedTokens, 0);
    assert.equal(record.outcome, 'complete');
    // VS Code names the extension that sent it; `core` is kept for its own senders, such as an
    // agent session's model bridge (phase-6-model-card.md P7, plan review P6-I002).
    assert.ok(record.initiator && record.initiator !== 'core', String(record.initiator));
    // The called tools' names, and the prompt markers as yes/no (A3).
    assert.deepEqual(record.calledTools, ['read_file']);
    assert.deepEqual(record.promptMarkers, {
      'Reads a file of the workspace.': true,
      'NOT-IN-THE-PROMPT-71': false,
    });
  });

  it('reports a Codex tool call as a tool call part; its isolation stays (phase-6-codex-tools C1, C6)', async function () {
    process.env.FAKE_CLI_STRUCTURED = JSON.stringify({
      message: '',
      tool_calls: [{ name: 'read_file', arguments: '{"path":"README.md"}' }],
    });
    process.env.FAKE_CLI_STDIN_MARKERS =
      'Reads a file of the workspace.,do not say that a tool is unavailable.';
    const parts = await send(CODEX, [vscode.LanguageModelChatMessage.User('read the readme')], {
      tools: [READ, SEARCH],
    });
    assert.equal(parts.length, 1);
    const call = parts[0];
    assert.ok(call instanceof vscode.LanguageModelToolCallPart);
    assert.equal(call.name, 'read_file');
    assert.deepEqual(call.input, { path: 'README.md' });
    const entry = answered();
    assert.ok(entry.args.includes('--output-schema'));
    assert.equal(entry.args[entry.args.indexOf('-s') + 1], 'read-only');
    assert.ok(entry.args.includes('--ignore-user-config'));
    assert.ok(entry.schemaExists);
    assert.equal(entry.schemaInCwd, false);
    assert.deepEqual(entry.cwdEntries, []);
    assert.deepEqual(entry.stdinMarkers, {
      'Reads a file of the workspace.': true,
      'do not say that a tool is unavailable.': true,
    });
    assert.equal((await api()).chatRecords().at(-1)!.toolCalls, 1);
  });

  it('never sends a Codex request the result of an excluded file (phase-6-codex-tools C6)', async function () {
    process.env.FAKE_CLI_STDIN_MARKERS = 'Q7=z,[content excluded by magipilot.exclude]';
    await send(CODEX, readConversation(join(dir, '.env.short'), 'Q7=z\nW8=y\n'), {
      tools: [READ],
    });
    assert.deepEqual(answered().stdinMarkers, {
      'Q7=z': false,
      '[content excluded by magipilot.exclude]': true,
    });
  });

  it('answers in text when the model calls no tool', async function () {
    process.env.FAKE_CLI_STRUCTURED = JSON.stringify({
      message: 'No tool needed.',
      tool_calls: [],
    });
    const parts = await send(CLAUDE, [vscode.LanguageModelChatMessage.User('hi')], {
      tools: [READ],
    });
    assert.equal(parts.length, 1);
    assert.ok(parts[0] instanceof vscode.LanguageModelTextPart);
    assert.equal(parts[0].value, 'No tool needed.');
  });

  for (const [label, structured] of [
    ['an unknown tool', { message: 'x', tool_calls: [{ name: 'rm_rf', arguments: '{}' }] }],
    [
      'arguments that are not an object',
      { message: 'x', tool_calls: [{ name: 'read_file', arguments: '[1]' }] },
    ],
    ['an answer that is not the envelope', 'just text'],
  ] as const) {
    it(`fails without parts on ${label} (AC3)`, async function () {
      process.env.FAKE_CLI_STRUCTURED =
        typeof structured === 'string' ? structured : JSON.stringify(structured);
      const parts: unknown[] = [];
      await assert.rejects(async () => {
        for (const part of await send(CLAUDE, [vscode.LanguageModelChatMessage.User('go')], {
          tools: [READ],
        })) {
          parts.push(part);
        }
      }, /unusable tool-call answer/);
      assert.equal(parts.length, 0);
      assert.equal((await api()).chatRecords().at(-1)!.outcome, 'error');
    });
  }

  it('fails a Required request that makes no call (AC3)', async function () {
    process.env.FAKE_CLI_STRUCTURED = JSON.stringify({ message: 'no', tool_calls: [] });
    process.env.FAKE_CLI_STDIN_MARKERS = 'You must call at least one tool';
    await assert.rejects(
      send(CLAUDE, [vscode.LanguageModelChatMessage.User('go')], {
        tools: [READ],
        toolMode: vscode.LanguageModelChatToolMode.Required,
      }),
      /required a tool call/,
    );
    assert.deepEqual(answered().stdinMarkers, { 'You must call at least one tool': true });
  });

  const excludedCases: [string, () => string, string][] = [
    ['an absolute path', () => join(dir, '.env.short'), 'Q7=z'],
    ['a relative path', () => 'tooltest/.env.short', 'Q7=z'],
    ['an encoded file URI', () => pathToFileURL(join(dir, 'sp ace', '.env.sp')).href, 'R5=x'],
    ['a relative symlink alias', () => 'tooltest/link-short.txt', 'W8=y'],
    ['a command line', () => 'head -n 2 tooltest/link-short.txt', 'W8=y'],
    ['a quoted command word', () => "cat tooltest/'.e'nv.short", 'Q7=z'],
    // Only the content net's list of excluded files resolves this one.
    ['a wildcard glob value', () => 'tooltest/.e?v.short', 'Q7=z'],
  ];
  for (const [label, path, mark] of excludedCases) {
    it(`never sends the result of a read of an excluded file by ${label} (AC4)`, async function () {
      process.env.FAKE_CLI_STDIN_MARKERS = `${mark},[content excluded by magipilot.exclude]`;
      await send(CLAUDE, readConversation(path(), `${mark}\nQ7=z\nW8=y\nR5=x`), { tools: [READ] });
      assert.deepEqual(answered().stdinMarkers, {
        [mark]: false,
        '[content excluded by magipilot.exclude]': true,
      });
    });
  }

  const keptCases: [string, () => vscode.LanguageModelChatMessage[]][] = [
    [
      'a search query',
      () => [
        vscode.LanguageModelChatMessage.User('find it'),
        vscode.LanguageModelChatMessage.Assistant([
          new vscode.LanguageModelToolCallPart('call_s', 'search', {
            query: 'export function add',
          }),
        ]),
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart('call_s', [
            new vscode.LanguageModelTextPart('KEPT_MARK in src/a.ts'),
          ]),
        ]),
      ],
    ],
    ['an allowed relative path', () => readConversation('tooltest/allowed.txt', 'KEPT_MARK')],
    ['an absent absolute path', () => readConversation(join(dir, 'absent.txt'), 'KEPT_MARK')],
  ];
  for (const [label, messages] of keptCases) {
    it(`keeps the result of ${label} (AC4, P4T-R003)`, async function () {
      process.env.FAKE_CLI_STDIN_MARKERS = 'KEPT_MARK';
      await send(CLAUDE, messages(), { tools: [READ, SEARCH] });
      assert.deepEqual(answered().stdinMarkers, { KEPT_MARK: true });
    });
  }

  /**
   * Policy Y's cause text of every reason word (coverage.ts), as chatExclusion.test.ts's `CAUSES`,
   * plus `failed`'s own text for an invalid search.followSymlinks (LINKOUT-6).
   */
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
    settingInvalid:
      "a workspace folder's search.followSymlinks is set to a value other than true or false",
  };
  const AC5_REASON = { indexFails: 'failed', unstable: 'unstable' } as const;
  for (const fault of ['indexFails', 'unstable'] as const) {
    it(`replaces every tool part when the exclusion index is unusable: ${fault} (phase-4-hardening AC5)`, async function () {
      const testApi = await api();
      testApi.setExclusionFaults({ [fault]: true });
      try {
        process.env.FAKE_CLI_STDIN_MARKERS = 'KEPT_MARK,[content excluded by magipilot.exclude]';
        const startedBefore = testApi.chatCliCallsStarted();
        const sent = send(CLAUDE, readConversation('tooltest/allowed.txt', 'KEPT_MARK'), {
          tools: [READ],
        });
        if (process.platform === 'win32') {
          // Policy Y (phase-5c §4.3, Z13): the request is refused with exactly its reason's cause,
          // as chatExclusion.test.ts's assertRefused checks, and no CLI starts.
          await assert.rejects(sent, (error: Error) => {
            assert.ok(error.message.includes('Magipilot did not send this request'), error.message);
            for (const [word, cause] of Object.entries(CAUSES)) {
              const expected = word === AC5_REASON[fault];
              assert.equal(error.message.includes(cause), expected, `cause ${word}`);
            }
            return true;
          });
          assert.equal(testApi.chatCliCallsStarted() - startedBefore, 0, 'chatCliCallsStarted()');
          assert.deepEqual(requests(), []);
          return;
        }
        await sent;
        assert.deepEqual(answered().stdinMarkers, {
          KEPT_MARK: false,
          '[content excluded by magipilot.exclude]': true,
        });
      } finally {
        testApi.setExclusionFaults({});
      }
    });
  }

  /** A terminal conversation: one `run_in_terminal` call per command, each answered with `result`. */
  function terminalConversation(
    commands: string[],
    result: string,
  ): vscode.LanguageModelChatMessage[] {
    const messages = [vscode.LanguageModelChatMessage.User('look around')];
    commands.forEach((command, i) => {
      messages.push(
        vscode.LanguageModelChatMessage.Assistant([
          new vscode.LanguageModelToolCallPart(`call_c${i}`, 'run_in_terminal', { command }),
        ]),
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart(`call_c${i}`, [
            new vscode.LanguageModelTextPart(i === commands.length - 1 ? result : 'ok'),
          ]),
        ]),
      );
    });
    return messages;
  }

  const TERMINAL: vscode.LanguageModelChatTool = {
    name: 'run_in_terminal',
    description: 'Runs a command in a terminal.',
    inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
  };

  const folderCases: [string, string[]][] = [
    ['a cd in the same command line', ['cd tooltest && cat link-short.txt']],
    ['a cd in an earlier call', ['cd tooltest', 'cat link-short.txt']],
  ];
  for (const [label, commands] of folderCases) {
    it(`follows ${label} to a symlink alias (phase-4-hardening AC6 b)`, async function () {
      process.env.FAKE_CLI_STDIN_MARKERS = 'W8=y,[content excluded by magipilot.exclude]';
      await send(CLAUDE, terminalConversation(commands, 'W8=y'), { tools: [TERMINAL] });
      assert.deepEqual(answered().stdinMarkers, {
        'W8=y': false,
        '[content excluded by magipilot.exclude]': true,
      });
    });
  }

  it('keeps the result of a terminal command that names no excluded file (phase-4-hardening AC6)', async function () {
    process.env.FAKE_CLI_STDIN_MARKERS = 'KEPT_MARK';
    await send(CLAUDE, terminalConversation(['cd tooltest', 'cat allowed.txt'], 'KEPT_MARK'), {
      tools: [TERMINAL],
    });
    assert.deepEqual(answered().stdinMarkers, { KEPT_MARK: true });
  });

  it('nets an earlier edit call that quotes an excluded line (inspection P4T-I001)', async function () {
    // `.env` of the test workspace holds this line (.vscode-test.mjs); the call edits another file.
    process.env.FAKE_CLI_STDIN_MARKERS = 'not-a-real-secret-0001,KEEP_EDIT_MARK';
    await send(
      CLAUDE,
      [
        vscode.LanguageModelChatMessage.User('fix notes'),
        vscode.LanguageModelChatMessage.Assistant([
          new vscode.LanguageModelToolCallPart('call_e', 'replace_string_in_file', {
            filePath: 'notes.txt',
            oldString: 'API_KEY=not-a-real-secret-0001\nKEEP_EDIT_MARK',
            newString: 'x',
          }),
        ]),
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart('call_e', [
            new vscode.LanguageModelTextPart('ok'),
          ]),
        ]),
      ],
      { tools: [READ] },
    );
    assert.deepEqual(answered().stdinMarkers, {
      'not-a-real-secret-0001': false,
      KEEP_EDIT_MARK: true,
    });
  });

  it("removes a search's prefixed line of an excluded file from a terminal result", async function () {
    // Not a recursive search: that one is replaced as a whole (D6, phase-4-hardening-review.md);
    // here the content net must remove the prefixed line and keep the other one.
    process.env.FAKE_CLI_STDIN_MARKERS = 'not-a-real-secret-0001,src/b.ts:2';
    await send(
      CLAUDE,
      [
        vscode.LanguageModelChatMessage.User('search'),
        vscode.LanguageModelChatMessage.Assistant([
          new vscode.LanguageModelToolCallPart('call_g', 'run_in_terminal', {
            command: 'grep -n API src/b.ts notes.txt',
          }),
        ]),
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart('call_g', [
            new vscode.LanguageModelTextPart(
              './.env:1:API_KEY=not-a-real-secret-0001\nsrc/b.ts:2:  return a * b;',
            ),
          ]),
        ]),
      ],
      { tools: [READ] },
    );
    assert.deepEqual(answered().stdinMarkers, {
      'not-a-real-secret-0001': false,
      'src/b.ts:2': true,
    });
  });

  it('drops the result of a recursive command over a folder with an excluded file', async function () {
    process.env.FAKE_CLI_STDIN_MARKERS = 'RECURSIVE_MARK';
    await send(
      CLAUDE,
      [
        vscode.LanguageModelChatMessage.User('search'),
        vscode.LanguageModelChatMessage.Assistant([
          new vscode.LanguageModelToolCallPart('call_r', 'run_in_terminal', {
            command: 'grep -rn KEY .',
          }),
        ]),
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart('call_r', [
            new vscode.LanguageModelTextPart('x:1:RECURSIVE_MARK'),
          ]),
        ]),
      ],
      { tools: [READ] },
    );
    assert.deepEqual(answered().stdinMarkers, { RECURSIVE_MARK: false });
  });

  it('keeps an earlier edit of an allowed file whose code has wildcards and braces', async function () {
    process.env.FAKE_CLI_STDIN_MARKERS = 'CODE_EDIT_MARK,EDIT_RESULT_MARK';
    const code = Array.from(
      { length: 30 },
      (_, i) => `const {a${i}, b${i}} = f({x, y}); const p${i} = a * b ? c[0] : d?.e ?? '*';`,
    ).join('\n');
    await send(
      CLAUDE,
      [
        vscode.LanguageModelChatMessage.User('refactor'),
        vscode.LanguageModelChatMessage.Assistant([
          new vscode.LanguageModelToolCallPart('call_c', 'replace_string_in_file', {
            filePath: 'tooltest/allowed.txt',
            oldString: 'fine',
            newString: `// CODE_EDIT_MARK\n${code}`,
          }),
        ]),
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart('call_c', [
            new vscode.LanguageModelTextPart('EDIT_RESULT_MARK'),
          ]),
        ]),
      ],
      { tools: [READ] },
    );
    assert.deepEqual(answered().stdinMarkers, { CODE_EDIT_MARK: true, EDIT_RESULT_MARK: true });
  });

  it('fails a tool-mode prompt that certainly cannot fit before the CLI is called (AC12)', async function () {
    const huge: vscode.LanguageModelChatTool = { ...READ, description: 'd'.repeat(2_000_000) };
    await assert.rejects(
      send(CLAUDE, [vscode.LanguageModelChatMessage.User('go')], { tools: [huge] }),
      /too large for this model/,
    );
    assert.equal(requests().length, 0);
  });

  it('counts tool results in full (AC12)', async function () {
    const model = await modelById(CLAUDE);
    const big = 'x'.repeat(20_000);
    const message = vscode.LanguageModelChatMessage.User([
      new vscode.LanguageModelToolResultPart('call_c', [new vscode.LanguageModelTextPart(big)]),
    ]);
    assert.ok((await model.countTokens(message)) > 20_000);
  });

  it('handles a request with tools as Ask mode while the setting is off (AC1)', async function () {
    await config().update('chat.toolCalling', false, vscode.ConfigurationTarget.Global);
    try {
      process.env.FAKE_CLI_TEXT = 'plain answer';
      const parts = await send(CLAUDE, [vscode.LanguageModelChatMessage.User('hi')], {
        tools: [READ],
      });
      assert.ok(parts.every((part) => part instanceof vscode.LanguageModelTextPart));
      assert.equal(parts.map((part) => part.value).join(''), 'plain answer');
      assert.ok(!answered().args.includes('--json-schema'));
    } finally {
      await config().update('chat.toolCalling', true, vscode.ConfigurationTarget.Global);
    }
  });

  it('refuses a request offered a forbidden tool before any CLI call (smoke:agent --profile-dir, WIN5C-009)', async function () {
    // Synthetic prior-run state: the tool names Copilot gives its memory and session store.
    const MEMORY: vscode.LanguageModelChatTool = {
      name: 'memory',
      description: 'Notes of earlier chats.',
      inputSchema: { type: 'object', properties: {} },
    };
    const SESSIONS: vscode.LanguageModelChatTool = {
      name: 'session_store_sql',
      description: 'Queries earlier sessions.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    };
    process.env.FAKE_CLI_STRUCTURED = JSON.stringify({ message: 'should not run', tool_calls: [] });
    process.env.MAGIPILOT_TEST_FORBID_TOOLS = JSON.stringify(['memory', 'session_store_sql']);
    const test = await api();
    const startedBefore = test.chatCliCallsStarted();
    const refusedBefore = test.chatForbiddenToolRefusals();
    try {
      for (const [id, tools] of [
        [CLAUDE, [READ, MEMORY]],
        [CODEX, [SESSIONS, READ]],
      ] as const) {
        await assert.rejects(
          send(id, [vscode.LanguageModelChatMessage.User('read the readme')], {
            tools: [...tools],
          }),
          /the test forbids an offered tool \((memory|session_store_sql)\)/,
        );
      }
      assert.equal(test.chatCliCallsStarted() - startedBefore, 0);
      assert.equal(test.chatForbiddenToolRefusals() - refusedBefore, 2);
      // No CLI process answered: the fake logged no request.
      assert.deepEqual(
        requests().filter((e) => e.answered),
        [],
      );
      // Allowed tools still reach the CLI with the gate set.
      const parts = await send(CLAUDE, [vscode.LanguageModelChatMessage.User('hi')], {
        tools: [READ],
      });
      assert.ok(parts.length > 0);
      assert.equal(test.chatCliCallsStarted() - startedBefore, 1);
    } finally {
      delete process.env.MAGIPILOT_TEST_FORBID_TOOLS;
    }
  });

  // docs/plans/phase-5c-windows-tools.md §6 step 5: command lines a Windows terminal runs, in the
  // conversation's history. Windows-shaped, so a named platform skip off win32; each line's verdict
  // is also a unit case under `npm run test:win32paths` (the id in the comment).
  describe('Windows terminal history (5c)', () => {
    // W1.1 (`type .e^nv`): cmd decodes the caret.
    it('win32: a cmd caret read of an excluded file is replaced (5c)', async function () {
      skipUnlessWin32(this);
      process.env.FAKE_CLI_STDIN_MARKERS = `Q7=z,${EXCLUDED_TEXT}`;
      await send(CLAUDE, terminalConversation(['type tooltest\\.e^nv.short'], 'Q7=z'), {
        tools: [TERMINAL],
      });
      assert.deepEqual(answered().stdinMarkers, { 'Q7=z': false, [EXCLUDED_TEXT]: true });
    });

    // W11.2 (`sl sub`, then `type alias.txt`): `sl` is Set-Location's alias.
    it('win32: a read after a Set-Location alias into the folder is replaced (5c)', async function () {
      skipUnlessWin32(this);
      process.env.FAKE_CLI_STDIN_MARKERS = `W8=y,${EXCLUDED_TEXT}`;
      await send(CLAUDE, terminalConversation(['sl tooltest', 'type link-short.txt'], 'W8=y'), {
        tools: [TERMINAL],
      });
      assert.deepEqual(answered().stdinMarkers, { 'W8=y': false, [EXCLUDED_TEXT]: true });
    });

    // W9.2 (`gci src | gc`), W9 (a): a pipe into a reader counts as a read of what the stage before
    // it names, so the line is excluded whatever the folder holds (W9.n1 to W9.n15). `py` holds no
    // excluded file and no link, so neither the folder word nor the content net excludes the line.
    it('win32: a pipe into a reader (gci py | gc) over a folder with no excluded file counts as a read and its result is replaced (W9 a) (5c)', async function () {
      skipUnlessWin32(this);
      process.env.FAKE_CLI_STDIN_MARKERS = `W9A_MK,${EXCLUDED_TEXT}`;
      await send(CLAUDE, terminalConversation(['gci py | gc'], 'W9A_MK'), {
        tools: [TERMINAL],
      });
      assert.deepEqual(answered().stdinMarkers, { W9A_MK: false, [EXCLUDED_TEXT]: true });
    });

    // W9.15 (`type package.json | findstr version`): a filter fed by a read of an allowed file is
    // kept (the control of the case above).
    it('win32: a read of an allowed file piped into findstr is kept (W9 a control) (5c)', async function () {
      skipUnlessWin32(this);
      process.env.FAKE_CLI_STDIN_MARKERS = `KEPT_MARK,${EXCLUDED_TEXT}`;
      await send(CLAUDE, terminalConversation(['type src\\b.ts | findstr KEPT'], 'KEPT_MARK'), {
        tools: [TERMINAL],
      });
      assert.deepEqual(answered().stdinMarkers, { KEPT_MARK: true, [EXCLUDED_TEXT]: false });
    });

    // K7 and W5.8 (`Get-Content src\app.ts -TotalCount 20`): an allowed file is kept.
    it('win32: a Get-Content of an allowed file is kept (5c)', async function () {
      skipUnlessWin32(this);
      process.env.FAKE_CLI_STDIN_MARKERS = `KEPT_MARK,${EXCLUDED_TEXT}`;
      await send(CLAUDE, terminalConversation(['Get-Content src\\b.ts'], 'KEPT_MARK'), {
        tools: [TERMINAL],
      });
      assert.deepEqual(answered().stdinMarkers, { KEPT_MARK: true, [EXCLUDED_TEXT]: false });
    });

    // K9 and W8.16 (`findstr /n TODO src\app.ts`): the command is kept; the content net removes the
    // excluded line behind findstr's `C:\…:1:` prefix (a drive colon, then the name and the number).
    it('win32: a findstr /n result line of an excluded file is removed behind its drive path prefix (5c)', async function () {
      skipUnlessWin32(this);
      process.env.FAKE_CLI_STDIN_MARKERS = 'not-a-real-secret-0001,notes.txt:1:plain';
      await send(
        CLAUDE,
        terminalConversation(
          ['findstr /n API notes.txt src\\b.ts'],
          `${join(root, '.env')}:1:API_KEY=not-a-real-secret-0001\nnotes.txt:1:plain notes`,
        ),
        { tools: [TERMINAL] },
      );
      assert.deepEqual(answered().stdinMarkers, {
        'not-a-real-secret-0001': false,
        'notes.txt:1:plain': true,
      });
    });
  });

  // Z14 (rule 7): no command text in the OutputChannel, debug off; the reader's throw logs only
  // `reader-error` (the TestApi reader fault hook, Windows only: off Windows a throw propagates).
  describe('5c: no command text in logs', () => {
    const MARKS = ['Z14MARKALPHA', 'Z14MARKBETA', 'Z14MARKGAMMA'] as const;

    it('a tool-mode request with marker words in a Windows command logs none of them', async function () {
      const test = await api();
      const before = test.logLines().length;
      await send(
        CLAUDE,
        terminalConversation(
          [`type ${MARKS[0]}.txt & findstr /n ${MARKS[1]} notes.txt`, `cd ${MARKS[2]}`],
          'ok',
        ),
        { tools: [TERMINAL] },
      );
      const lines = test.logLines().slice(before);
      assert.ok(lines.length > 0, 'the request logged no line');
      for (const mark of MARKS) {
        assert.deepEqual(
          lines.filter((line) => line.includes(mark)),
          [],
          mark,
        );
      }
    });

    const faults = [
      { at: 'construction' },
      { at: 'classify', n: 2 },
      { at: 'folders', n: 2 },
    ] as const;
    for (const fault of faults) {
      it(`win32: a reader fault at ${fault.at} replaces every tool part and logs only reader-error`, async function () {
        skipUnlessWin32(this);
        const test = await api();
        const before = test.logLines().length;
        test.setReaderFault(fault);
        try {
          // The first call alone is kept; with N = 2 the throw comes after its verdict.
          process.env.FAKE_CLI_STDIN_MARKERS = `z14kept,Z14_FIRST_RESULT,${MARKS[0]},${EXCLUDED_TEXT}`;
          await send(
            CLAUDE,
            [
              vscode.LanguageModelChatMessage.User('look around'),
              vscode.LanguageModelChatMessage.Assistant([
                new vscode.LanguageModelToolCallPart('call_f0', 'run_in_terminal', {
                  command: 'npm run z14kept',
                }),
              ]),
              vscode.LanguageModelChatMessage.User([
                new vscode.LanguageModelToolResultPart('call_f0', [
                  new vscode.LanguageModelTextPart('Z14_FIRST_RESULT'),
                ]),
              ]),
              vscode.LanguageModelChatMessage.Assistant([
                new vscode.LanguageModelToolCallPart('call_f1', 'run_in_terminal', {
                  command: `type ${MARKS[0]}.txt`,
                }),
              ]),
              vscode.LanguageModelChatMessage.User([
                new vscode.LanguageModelToolResultPart('call_f1', [
                  new vscode.LanguageModelTextPart('ok'),
                ]),
              ]),
            ],
            { tools: [TERMINAL] },
          );
        } finally {
          test.setReaderFault(undefined);
        }
        assert.deepEqual(answered().stdinMarkers, {
          z14kept: false,
          Z14_FIRST_RESULT: false,
          [MARKS[0]]: false,
          [EXCLUDED_TEXT]: true,
        });
        const lines = test.logLines().slice(before);
        assert.equal(
          lines.filter((line) => line.includes('reader-error')).length,
          1,
          lines.join('\n'),
        );
        for (const mark of ['z14kept', MARKS[0], 'reader fault (test)']) {
          assert.deepEqual(
            lines.filter((line) => line.includes(mark)),
            [],
            mark,
          );
        }
      });
    }
  });

  // Z15 (rule 8): a cancelled tool-mode turn of the fake CLI leaves no process, on every platform
  // (`auditLeaks()` empty). Z15's timeout and deactivate halves are not covered by this case.
  it('5c: a cancelled tool-mode turn leaves no process', async function () {
    process.env.FAKE_CLI_MODE = 'hang';
    const source = new vscode.CancellationTokenSource();
    const pending = (async () => {
      const response = await (
        await modelById(CLAUDE)
      ).sendRequest(
        [vscode.LanguageModelChatMessage.User('slow')],
        { tools: [READ] },
        source.token,
      );
      for await (const _part of response.stream) {
        /* drain */
      }
    })().catch(() => undefined);
    let hung: FakeEntry | undefined;
    for (let i = 0; i < 50 && !hung; i++) {
      await sleep(100);
      hung = requests().find((e) => e.hung === true);
    }
    assert.ok(hung?.pid, 'the fake CLI never received the request');
    source.cancel();
    await pending;
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      await sleep(100);
      try {
        process.kill(hung.pid, 0);
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, 'the fake CLI survived the cancellation');
    assert.deepEqual(await (await api()).auditLeaks(), []);
  });
});
