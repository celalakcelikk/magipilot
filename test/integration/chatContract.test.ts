// The API-layer contract of the Copilot Chat compat check (docs/plans/compat-copilot-chat.md D6):
// requests go through vscode.lm and sendRequest to the fake-CLI model, so VS Code's own
// marshalling is in the path. Runs on every VS Code version without a GitHub session. No real
// CLI is called. C5 and C2's content check were added after the build verify (2026-11-16): a
// conversion that dropped tool-result content or a later text part passed every other test.
import * as assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as vscode from 'vscode';
import type { TestApi } from '../../src/extension';
import { fakeCliCommand } from '../../scripts/lib/fakeCli.mjs';

// The .mjs on POSIX, out/test/fake-cli/fake-cli.exe on win32 (docs/plans/phase-5-windows.md T2).
const FAKE = fakeCliCommand(resolve(__dirname, '../../..'));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const CLAUDE = 'claude-cli.fake-a';

interface FakeEntry {
  answered?: boolean;
  version?: boolean;
  stdinMarkers?: Record<string, boolean>;
  systemFileMarkers?: Record<string, boolean>;
  toolBlocks?: { call: boolean; result: boolean };
  /** Which markers lie inside a tool-result block of stdin (R3V-G4-SCOPE). */
  resultMarkers?: Record<string, boolean>;
  /** The test request id of the chat request that started this process (COMPAT-F2). */
  request?: number;
}

const READ: vscode.LanguageModelChatTool = {
  name: 'read_file',
  description: 'Reads a file of the workspace.',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};

function config(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('magipilot');
}

async function api(): Promise<TestApi> {
  return vscode.extensions.getExtension<TestApi>('celalakcelikk.magipilot')!.activate();
}

async function model(id: string): Promise<vscode.LanguageModelChat> {
  for (let i = 0; i < 50; i++) {
    const found = (await vscode.lm.selectChatModels({ vendor: 'magipilot' })).find(
      (m) => m.id === id,
    );
    if (found) return found;
    await sleep(100);
  }
  throw new Error(`model ${id} did not appear`);
}

async function send(
  messages: vscode.LanguageModelChatMessage[],
  options: vscode.LanguageModelChatRequestOptions = {},
): Promise<void> {
  const response = await (
    await model(CLAUDE)
  ).sendRequest(messages, options, new vscode.CancellationTokenSource().token);
  for await (const _part of response.stream) {
    // drained
  }
}

describe('Copilot Chat compat: API-layer contract (fake CLI)', () => {
  let logDir: string;
  let logFile: string;

  const answered = (): FakeEntry[] =>
    existsSync(logFile)
      ? readFileSync(logFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as FakeEntry)
          .filter((entry) => !entry.version && entry.answered)
      : [];

  before(async () => {
    const global = vscode.ConfigurationTarget.Global;
    await config().update('claude.path', FAKE, global);
    await config().update('chat.claude.models', ['fake-a'], global);
    await config().update('chat.toolCalling', false, global);
  });

  beforeEach(() => {
    logDir = mkdtempSync(join(tmpdir(), 'mp-contract-it-'));
    logFile = join(logDir, 'fake.jsonl');
    process.env.FAKE_CLI_LOG = logFile;
    process.env.FAKE_CLI_MODE = 'ok';
  });

  afterEach(async () => {
    rmSync(logDir, { recursive: true, force: true });
    delete process.env.FAKE_CLI_STDIN_MARKERS;
    delete process.env.MAGIPILOT_PROMPT_MARKERS;
    await config().update('chat.toolCalling', false, vscode.ConfigurationTarget.Global);
  });

  after(async () => {
    const global = vscode.ConfigurationTarget.Global;
    for (const key of ['claude.path', 'chat.claude.models', 'chat.toolCalling']) {
      await config().update(key, undefined, global);
    }
    delete process.env.FAKE_CLI_LOG;
    delete process.env.FAKE_CLI_MODE;
  });

  it('C1: a `file:` label id reaches the CLI; a `file:.env` label id does not', async () => {
    // The integration workspace holds src/a.ts and .env (.vscode-test.mjs).
    process.env.FAKE_CLI_STDIN_MARKERS = 'C1-KEEP-7a1c,C1-DROP-4b2e';
    await send([
      vscode.LanguageModelChatMessage.User(
        [
          'What does the active file do?',
          '<attachment id="file:a.ts">',
          "User's active file:",
          'export const kept = 1; // C1-KEEP-7a1c',
          '</attachment>',
          '<attachment id="file:.env">',
          'API_KEY=C1-DROP-4b2e',
          '</attachment>',
        ].join('\n'),
      ),
    ]);
    const entries = answered();
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.stdinMarkers?.['C1-KEEP-7a1c'], true, 'the label-id file was dropped');
    assert.equal(
      entries[0]!.stdinMarkers?.['C1-DROP-4b2e'],
      false,
      'the excluded file reached stdin',
    );
  });

  it('C2: a tool call and a tool result arrive as known part kinds, with their content', async () => {
    await config().update('chat.toolCalling', true, vscode.ConfigurationTarget.Global);
    process.env.MAGIPILOT_PROMPT_MARKERS = 'COMPAT_C2';
    process.env.FAKE_CLI_STDIN_MARKERS = 'C2-TEXT-5d1e,C2-DATA-9f3a,C2-ASK-2c7b';
    await send(
      [
        vscode.LanguageModelChatMessage.User('COMPAT_C2 What does the file say? C2-ASK-2c7b'),
        vscode.LanguageModelChatMessage.Assistant([
          new vscode.LanguageModelToolCallPart('call_c2', 'read_file', { path: 'src/a.ts' }),
        ]),
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart('call_c2', [
            new vscode.LanguageModelTextPart('the file says hello C2-TEXT-5d1e'),
            vscode.LanguageModelDataPart.text('more of it C2-DATA-9f3a', 'text/plain'),
          ]),
        ]),
      ],
      { tools: [READ] },
    );
    const record = (await api())
      .requestShapes()
      .filter((r) => r.raw.COMPAT_C2)
      .at(-1);
    assert.ok(record, 'no shape record');
    const { partKinds, resultKinds, roles } = record.shape;
    assert.deepEqual(partKinds, ['text', 'toolCall', 'toolResult']);
    assert.deepEqual(resultKinds, ['data:text', 'text']);
    assert.deepEqual(roles, [1, 2]);
    assert.equal(record.toolPairing, true);
    assert.deepEqual(record.offeredTools, ['read_file']);
    // Both kinds of result content reach the CLI's input, not only the shape.
    const entry = answered().at(-1);
    assert.ok(entry, 'the fake CLI was not called');
    const holds = (marker: string): boolean =>
      entry.stdinMarkers?.[marker] === true || entry.systemFileMarkers?.[marker] === true;
    assert.equal(holds('C2-TEXT-5d1e'), true, 'the text part of the tool result was dropped');
    assert.equal(
      holds('C2-DATA-9f3a'),
      true,
      'the text/plain data part of the tool result was dropped',
    );
    // The compat check's G4 reads these from the fake CLI: the provider's real follow-up stdin.
    assert.deepEqual(entry.toolBlocks, { call: true, result: true });
    // R3V-G4-SCOPE: G4 reads the read marker inside the result block only; the question's marker
    // is in stdin but in no result block.
    assert.deepEqual(entry.resultMarkers, {
      'C2-TEXT-5d1e': true,
      'C2-DATA-9f3a': true,
      'C2-ASK-2c7b': false,
    });
    assert.equal(entry.stdinMarkers?.['C2-ASK-2c7b'], true, 'the question did not reach stdin');
    // COMPAT-F2: the record and the CLI call it started carry the same test request id.
    assert.equal(typeof record.request, 'number', 'the shape record has no request id');
    assert.equal(entry.request, record.request, 'the CLI call names another request');
  });

  it('C3: every request leaves exactly one shape record', async () => {
    process.env.MAGIPILOT_PROMPT_MARKERS = 'COMPAT_C3';
    const count = async (): Promise<number> =>
      (await api()).requestShapes().filter((r) => r.raw.COMPAT_C3).length;
    const before = await count();
    for (let i = 0; i < 3; i++) {
      await send([vscode.LanguageModelChatMessage.User(`COMPAT_C3 request ${i}`)]);
    }
    assert.equal(await count(), before + 3);
    assert.equal(answered().length, 3);
    // COMPAT-F2: each record names exactly one answered CLI call, its own.
    const records = (await api())
      .requestShapes()
      .filter((r) => r.raw.COMPAT_C3)
      .slice(before);
    const ids = records.map((r) => r.request);
    assert.equal(new Set(ids).size, 3, `request ids not distinct: ${JSON.stringify(ids)}`);
    for (const id of ids) {
      assert.equal(typeof id, 'number', 'a shape record has no request id');
      assert.equal(answered().filter((e) => e.request === id).length, 1);
    }
  });

  it('C5: a later text part of a message reaches the CLI', async () => {
    process.env.FAKE_CLI_STDIN_MARKERS = 'C5-FIRST-8e0a,C5-SECOND-2c7b';
    await send([
      vscode.LanguageModelChatMessage.User([
        new vscode.LanguageModelTextPart('What does the second part say? C5-FIRST-8e0a'),
        new vscode.LanguageModelTextPart('The second part: C5-SECOND-2c7b'),
      ]),
    ]);
    const entries = answered();
    assert.equal(entries.length, 1);
    assert.equal(
      entries[0]!.stdinMarkers?.['C5-FIRST-8e0a'],
      true,
      'the first text part was dropped',
    );
    assert.equal(
      entries[0]!.stdinMarkers?.['C5-SECOND-2c7b'],
      true,
      'the second text part was dropped',
    );
  });

  it('C4: the running VS Code is the expected build', () => {
    const product = JSON.parse(readFileSync(join(vscode.env.appRoot, 'product.json'), 'utf8')) as {
      commit?: string;
    };
    console.log(`VS Code ${vscode.version} commit ${product.commit ?? 'unknown'}`);
    const expected = process.env.MAGIPILOT_EXPECT_COMMIT;
    if (expected) {
      assert.equal(
        product.commit,
        expected,
        `launch identity mismatch: running ${product.commit ?? 'unknown'}, expected ${expected}`,
      );
    }
  });
});
