// D7, D7a (docs/plans/compat-copilot-chat.md): the fake CLI's stateless tool pick,
// FAKE_CLI_TOOL_PICK, and the input of its call, FAKE_CLI_TOOL_INPUT.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const FAKE = resolve(__dirname, '../fixtures/fake-cli/fake-cli.mjs');
const TAG = 'a'.repeat(32);
const NONCE = 'b'.repeat(32);

describe('fake CLI: FAKE_CLI_TOOL_PICK', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mp-pick-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function run(
    tools: string[],
    stdin: string,
    pick = 'read.?file',
    extraEnv: Record<string, string> = {},
  ) {
    const system = join(dir, 'system.txt');
    const body = tools.map((name) => `## ${name}\nA tool.\nInput schema: {}`).join('\n\n');
    writeFileSync(
      system,
      `Copilot's system text\n## not_a_tool\n\n<tools-${TAG}>\n${body}\n</tools-${TAG}>`,
    );
    const log = join(dir, 'fake.jsonl');
    rmSync(log, { force: true });
    const result = spawnSync(
      process.execPath,
      [FAKE, '-p', '--json-schema', '{}', '--system-prompt-file', system],
      {
        input: stdin,
        encoding: 'utf8',
        env: {
          ...process.env,
          FAKE_CLI_TOOL_PICK: pick,
          FAKE_CLI_LOG: log,
          FAKE_CLI_TEXT: 'done',
          ...extraEnv,
        },
      },
    );
    const lines = result.stdout
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as never);
    const final = lines.find((l: { type?: string }) => l.type === 'result') as unknown as {
      structured_output: { message: string; tool_calls: { name: string; arguments: string }[] };
    };
    const entry = readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(
        (l) =>
          JSON.parse(l) as {
            answered?: boolean;
            toolPick?: string;
            answerKind?: string;
            request?: number;
            stdinMarkers?: Record<string, boolean>;
            resultMarkers?: Record<string, boolean>;
          },
      )
      .find((e) => e.answered)!;
    return { answer: final.structured_output, entry, logText: readFileSync(log, 'utf8') };
  }

  it('logs the test request id of its process (COMPAT-F2), and none without one', () => {
    const tagged = run(['read_file'], 'question', 'read.?file', { MAGIPILOT_TEST_REQUEST: '7' });
    expect(tagged.entry.request).toBe(7);
    expect(run(['read_file'], 'question').entry.request).toBeUndefined();
  });

  it('calls the first matching tool with input {}, and logs the class, not the name', () => {
    const { answer, entry, logText } = run(['grep_search', 'read_file', 'readFile2'], 'question');
    expect(answer).toEqual({ message: '', tool_calls: [{ name: 'read_file', arguments: '{}' }] });
    expect(entry).toMatchObject({ toolPick: 'match', answerKind: 'toolCall' });
    expect(logText).not.toContain('read_file');
  });

  it('falls back to the first listed tool, never one outside the catalogue', () => {
    const { answer, entry } = run(['grep_search', 'list_dir'], 'question');
    expect(answer.tool_calls).toEqual([{ name: 'grep_search', arguments: '{}' }]);
    expect(entry.toolPick).toBe('fallback');
  });

  it('answers in plain text once stdin holds a tool result', () => {
    const stdin = `question\n<tool-result-${NONCE} id="call_1">\nerror\n</tool-result-${NONCE}>`;
    const { answer, entry } = run(['read_file'], stdin);
    expect(answer).toEqual({ message: 'done', tool_calls: [] });
    expect(entry).toMatchObject({ toolPick: 'none', answerKind: 'text' });
  });

  // D7a / A18 (a): FAKE_CLI_TOOL_INPUT, the input of a `match` call; never logged.
  describe('FAKE_CLI_TOOL_INPUT (D7a)', () => {
    const PATH_TOKEN = 'mp-unique-path-token-7f3a';
    const input = { filePath: `/tmp/${PATH_TOKEN}/docs/readme-read.ts`, startLine: 1, endLine: 2 };

    it('a match pick carries that input, and the CLI log never holds it', () => {
      const { answer, entry, logText } = run(
        ['grep_search', 'copilot_readFile'],
        'question',
        'read.?file',
        {
          FAKE_CLI_TOOL_INPUT: JSON.stringify(input),
        },
      );
      expect(answer.tool_calls).toHaveLength(1);
      expect(answer.tool_calls[0]!.name).toBe('copilot_readFile');
      expect(JSON.parse(answer.tool_calls[0]!.arguments)).toEqual(input);
      expect(entry).toMatchObject({ toolPick: 'match', answerKind: 'toolCall' });
      expect(logText).not.toContain(PATH_TOKEN);
      expect(logText).not.toContain('FAKE_CLI_TOOL_INPUT');
    });

    it('a fallback pick calls with {}, even when the input is set', () => {
      const { answer, entry, logText } = run(
        ['grep_search', 'list_dir'],
        'question',
        'read.?file',
        {
          FAKE_CLI_TOOL_INPUT: JSON.stringify(input),
        },
      );
      expect(answer.tool_calls).toEqual([{ name: 'grep_search', arguments: '{}' }]);
      expect(entry.toolPick).toBe('fallback');
      expect(logText).not.toContain(PATH_TOKEN);
    });

    it('unset -> {}', () => {
      const { answer, entry } = run(['copilot_readFile'], 'question');
      expect(answer.tool_calls).toEqual([{ name: 'copilot_readFile', arguments: '{}' }]);
      expect(entry.toolPick).toBe('match');
    });

    it('invalid JSON, or JSON that is not an object -> {}, and the pick class is still logged', () => {
      for (const bad of [
        `{"filePath": "/tmp/${PATH_TOKEN}`,
        `["/tmp/${PATH_TOKEN}"]`,
        `"/tmp/${PATH_TOKEN}"`,
        'null',
      ]) {
        const { answer, entry, logText } = run(['copilot_readFile'], 'question', 'read.?file', {
          FAKE_CLI_TOOL_INPUT: bad,
        });
        expect(answer.tool_calls).toEqual([{ name: 'copilot_readFile', arguments: '{}' }]);
        expect(entry).toMatchObject({ toolPick: 'match', answerKind: 'toolCall' });
        expect(logText).not.toContain(PATH_TOKEN);
      }
    });

    it('once stdin holds a tool result, it answers in plain text whatever the input', () => {
      const stdin = `question\n<tool-result-${NONCE} id="call_1">\nfile text\n</tool-result-${NONCE}>`;
      const { answer, entry } = run(['copilot_readFile'], stdin, 'read.?file', {
        FAKE_CLI_TOOL_INPUT: JSON.stringify(input),
      });
      expect(answer).toEqual({ message: 'done', tool_calls: [] });
      expect(entry).toMatchObject({ toolPick: 'none', answerKind: 'text' });
    });
  });

  // R3V-G4-SCOPE: which FAKE_CLI_STDIN_MARKERS lie inside a tool-result block of stdin, yes/no
  // only. Stdin as Claude gets it: a stream-json user message, so quotes and newlines are escaped.
  describe('resultMarkers (R3V-G4-SCOPE)', () => {
    const MARK = 'COMPAT_READ_MARK';
    const env = { FAKE_CLI_STDIN_MARKERS: `COMPAT_Q5,${MARK}` };
    const userLine = (text: string) =>
      `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })}\n`;
    // The sentence of messages.ts that names the bare result tag: no block starts there.
    const preamble = `In this conversation, tool calls are enclosed in <tool-call-${NONCE}> tags and tool results in <tool-result-${NONCE}> tags.`;
    const call = `\n<tool-call-${NONCE} id="call_1" name="read_file">\n{}\n</tool-call-${NONCE}>\n`;
    const result = (body: string) =>
      `\n<tool-result-${NONCE} id="call_1">\n${body}\n</tool-result-${NONCE}>\n`;

    it('the marker inside the result block -> yes, and the log never holds the text', () => {
      const body = `export const x = '${MARK}';`;
      const stdin = userLine(`${preamble}\n\nCOMPAT_Q5${call}${result(body)}`);
      const { entry, logText } = run(['read_file'], stdin, 'read.?file', env);
      expect(entry.resultMarkers).toEqual({ COMPAT_Q5: false, [MARK]: true });
      expect(logText).not.toContain('export const x');
    });

    it('the marker in stdin outside the block, the block without it -> no', () => {
      const stdin = userLine(`${preamble}\n\nCOMPAT_Q5 ${MARK}${call}${result('error')}`);
      const { entry } = run(['read_file'], stdin, 'read.?file', env);
      expect(entry.stdinMarkers).toEqual({ COMPAT_Q5: true, [MARK]: true });
      expect(entry.resultMarkers).toEqual({ COMPAT_Q5: false, [MARK]: false });
    });

    it('the marker after the bare tag of the preamble but in no block -> no', () => {
      const stdin = userLine(`${preamble}\n\nCOMPAT_Q5 ${MARK}`);
      expect(run(['read_file'], stdin, 'read.?file', env).entry.resultMarkers).toEqual({
        COMPAT_Q5: false,
        [MARK]: false,
      });
    });

    it('unescaped stdin counts the same; a closing tag of another nonce ends no block', () => {
      const plain = `COMPAT_Q5${call}${result(MARK)}`;
      expect(run(['read_file'], plain, 'read.?file', env).entry.resultMarkers?.[MARK]).toBe(true);
      const other = 'c'.repeat(32);
      const nested = userLine(
        `COMPAT_Q5${call}\n<tool-result-${NONCE} id="call_1">\nhead\n</tool-result-${other}>\n${MARK}\n</tool-result-${NONCE}>\n`,
      );
      expect(run(['read_file'], nested, 'read.?file', env).entry.resultMarkers?.[MARK]).toBe(true);
      const stray = userLine(`COMPAT_Q5\n</tool-result-${NONCE}>\n${MARK}`);
      expect(run(['read_file'], stray, 'read.?file', env).entry.resultMarkers?.[MARK]).toBe(false);
      const unclosed = userLine(`COMPAT_Q5\n<tool-result-${NONCE} id="call_1">\n${MARK}`);
      expect(run(['read_file'], unclosed, 'read.?file', env).entry.resultMarkers?.[MARK]).toBe(
        false,
      );
    });
  });

  it('logs whether stdin held a tool-call block and a tool-result block, as yes/no only', () => {
    const call = `<tool-call-${NONCE} id="call_1" name="read_file">\n{}\n</tool-call-${NONCE}>`;
    const result = `<tool-result-${NONCE} id="call_1">\nerror\n</tool-result-${NONCE}>`;
    expect(run(['read_file'], `question\n${call}\n${result}`).entry).toMatchObject({
      toolBlocks: { call: true, result: true },
    });
    expect(run(['read_file'], `question\n${result}`).entry).toMatchObject({
      toolBlocks: { call: false, result: true },
    });
    expect(run(['read_file'], 'question').entry).toMatchObject({
      toolBlocks: { call: false, result: false },
    });
  });
});
