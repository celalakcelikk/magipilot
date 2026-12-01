#!/usr/bin/env node
// Fake `claude` / `codex` executable for unit, integration and smoke tests. It speaks just enough
// of the real output formats (test/fixtures/claude, test/fixtures/codex). Never calls any API.
//   FAKE_CLI_MODE  ok (default) | hang | exit-after-result | error-result | fail-turn | auth | limit
//                  | context | catalog-hang | prompt-hang | native-tool | finite
//                  auth: replays the real auth-failure capture (../claude, ../codex) and exits 1;
//                  limit: a usage-limit failure (phrases from the CLI binaries, docs/cli-notes.md);
//                  context: a context overflow (phrases from the CLI binaries, unverified)
//                  and exit 1 (phase-3-errors). All of these act on the request, not on Codex's
//                  preparation (phase-6-codex-isolation.md D14): catalog-hang hangs `debug models`,
//                  prompt-hang hangs `debug prompt-input`, native-tool starts a `web_search` item
//                  and then hangs; finite (step 8, A23-SHUTDOWN-OBSERVATION-1): a request that
//                  hangs as `hang` does (logged `hung`) but lives a bounded, controlled time: it
//                  exits 0 by itself as soon as FAKE_CLI_RELEASE_FILE exists (polled every 20 ms),
//                  or after FAKE_CLI_FINITE_MS (default 60 s), logging `selfExit` with its pid first
//   FAKE_CLI_TEXT  answer text (default "a + b;")
//   FAKE_CLI_LOG   file that receives JSON lines per invocation (argv, cwd, stdin facts: length,
//                  SHA-256, markers; never the text)
//   FAKE_CLI_MARKER  text echoed into stderr, the Claude error-result subtype and the Codex
//                    error message (tests that errors never carry CLI text)
//   FAKE_CLI_MODELS  set: `codex debug models` and Claude's `initialize` answer with the real lists
//                    (../codex/models.json, ../claude/models.json); unset: with empty lists
//   FAKE_CLI_PRIVACY_LIST  set: with CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1, Claude's
//                    `initialize` answers with the privacy list (../claude/models-privacy.json)
//   FAKE_CLI_CATALOG  fail: `debug models` exits 1; garbage: it prints no JSON
//   FAKE_CLI_TOOLS  set: `debug prompt-input` lists tools even with a catalog (a patch that is ignored)
//   FAKE_CLI_CHECK  `debug prompt-input`: refuse (Unknown feature flag, exit 1) | exit (exit 3) |
//                    garbage (no JSON) | flood (9 MiB, no newline, then hangs) | no-control (lists no tools even on the unpatched entry)
//   FAKE_CLI_WINDOWS  JSON object, model → `rawMaxTokens` of the `get_context_usage` answer
//                    (../claude/context-usage.json); default: 1 000 000 for the 5.x aliases and
//                    claude-opus-4-8, 200 000 otherwise, as measured (phase-4-context.md §1)
//   FAKE_CLI_STRUCTURED  with --json-schema / --output-schema (tool calling): the answer, raw
//                    (default: the envelope with FAKE_CLI_TEXT and no tool call). Claude gets it as
//                    `structured_output` (parsed when it is JSON), Codex as its last message
//   FAKE_CLI_GRANDCHILD  detached: a request process (not --version, not `debug`) starts itself
//                    again as a detached sleeper that inherits stdout and stderr, and logs its pid
//                    as `grandchild` (docs/plans/phase-5-windows.md T3; the only shape that escapes
//                    libuv's kill-on-close job on Windows). detached-quiet: every process does so
//                    with stdio ignored, so `close` comes on time and only a leader walk finds it
//                    (I6 --by-leader). FAKE_CLI_GRANDCHILD_EXE: the executable the sleeper runs
//                    (default: this one); FAKE_CLI_SLEEP_MS: how long it sleeps (default 60 s)
//   FAKE_CLI_TOOL_PICK  Claude with --json-schema: a regex (case-insensitive) that picks a tool from
//                    the tools listed in the --system-prompt-file; the first match, else the first
//                    listed tool. Answers with one call to it, input {} (or FAKE_CLI_TOOL_INPUT on a
//                    match), unless stdin already holds a tool result; then with plain text
//                    (FAKE_CLI_TEXT). Stateless. Logs the pick class (match | fallback | none) and
//                    the answer kind, never the tool name (docs/plans/compat-copilot-chat.md D7).
//                    Every log line also says whether stdin held a Magipilot tool-call block and a
//                    tool-result block (`toolBlocks`, yes/no), and which FAKE_CLI_STDIN_MARKERS lie
//                    inside a tool-result block (`resultMarkers`, yes/no; R3V-G4-SCOPE: the compat
//                    check's G4 reads the S5 file's marker there only, never elsewhere in stdin)
//   FAKE_CLI_TOOL_INPUT  with FAKE_CLI_TOOL_PICK: a JSON object, the input of the call when the pick
//                    class is `match` (D7a: the read-file input of the compat check's S5); `{}` on a
//                    fallback, or when it is not a JSON object. Never logged: it may hold a path
//   MAGIPILOT_TEST_REQUEST  set by Magipilot in test mode: the id of the chat request that started
//                    this process, logged as `request` (a number; COMPAT-F2)
//   On win32 this file runs as out/test/fake-cli/fake-cli.exe (T2); FAKE_CLI_ACL: the catalog and
//   system prompt facts also carry the file's ACL as icacls prints it (T9)
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';

// The sleeper of FAKE_CLI_GRANDCHILD: it only waits, holding whatever stdio it was given.
const sleeper = process.env.FAKE_CLI_SLEEP === '1';
if (sleeper) setTimeout(() => process.exit(0), Number(process.env.FAKE_CLI_SLEEP_MS ?? 60_000));
const args = sleeper ? [] : process.argv.slice(2);

/** True when `file` lies inside the working folder (any separator, any letter case on Windows). */
function insideCwd(file) {
  const rel = relative(process.cwd(), file);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/** The ACL of `file` as icacls prints it, on win32 with FAKE_CLI_ACL only (T9). */
function aclOf(file) {
  if (process.platform !== 'win32' || !process.env.FAKE_CLI_ACL) return undefined;
  const root = process.env.SystemRoot ?? '';
  const run = spawnSync(`${root}\\System32\\icacls.exe`, [file], { encoding: 'utf8', windowsHide: true });
  return run.status === 0 ? run.stdout : `icacls failed: ${run.status}`;
}

/** FAKE_CLI_MODE finite: the request ends by itself on release (or at the cap), never by a kill. */
function endWhenReleased() {
  const release = process.env.FAKE_CLI_RELEASE_FILE;
  const cap = Date.now() + Number(process.env.FAKE_CLI_FINITE_MS ?? 60_000);
  const timer = setInterval(() => {
    const released = Boolean(release) && existsSync(release);
    if (!released && Date.now() < cap) return;
    clearInterval(timer);
    log({ selfExit: true, released, at: Date.now() });
    process.exit(0);
  }, 20);
}

/** Starts the detached sleeper of FAKE_CLI_GRANDCHILD and logs its pid. */
function startGrandchild(quiet) {
  const own = /\.m?js$/i.test(process.argv[1] ?? '') ? [process.argv[1]] : [];
  const exe = process.env.FAKE_CLI_GRANDCHILD_EXE || process.execPath;
  const child = spawn(exe, process.env.FAKE_CLI_GRANDCHILD_EXE ? [] : own, {
    detached: true,
    stdio: quiet ? 'ignore' : ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, FAKE_CLI_SLEEP: '1', FAKE_CLI_GRANDCHILD: '' },
    windowsHide: true,
  });
  child.unref();
  log({ grandchild: child.pid });
}
// FAKE_CLI_MODE_FILE (smoke test): the mode is re-read when a request arrives, so a test can
// switch already running spare processes to "hang".
function currentMode() {
  const file = process.env.FAKE_CLI_MODE_FILE;
  if (file && existsSync(file)) return readFileSync(file, 'utf8').trim();
  return process.env.FAKE_CLI_MODE ?? 'ok';
}
const text = process.env.FAKE_CLI_TEXT ?? 'a + b;';
const isCodex = args[0] === 'exec';
const streamInput = args.includes('--input-format');
const structured = args.includes('--json-schema') || args.includes('--output-schema');
const structuredRaw =
  process.env.FAKE_CLI_STRUCTURED ?? JSON.stringify({ message: text, tool_calls: [] });
function structuredValue() {
  try {
    return JSON.parse(structuredRaw);
  } catch {
    return structuredRaw;
  }
}
/** The --output-schema file: whether it exists, and whether it lies inside the agent's cwd. */
function schemaFacts() {
  const at = args.indexOf('--output-schema');
  if (at < 0) return {};
  const file = args[at + 1];
  return { schemaExists: existsSync(file), schemaInCwd: insideCwd(file) };
}

/** The model_catalog_json file of this call: where it is, who may read it, what it holds. */
function catalogFacts() {
  const value = args.find((a) => a.startsWith('model_catalog_json='));
  if (value === undefined) return {};
  const file = JSON.parse(value.slice('model_catalog_json='.length));
  const models = JSON.parse(readFileSync(file, 'utf8')).models;
  return {
    catalogMode: statSync(file).mode & 0o777,
    catalogFile: file,
    catalogInCwd: insideCwd(file),
    catalogModels: models.map((m) => m.slug),
    catalogEntry: models[0],
    catalogAcl: aclOf(file),
  };
}

/** The --system-prompt-file: where it is, its mode and hash, and which stdin markers it holds. */
function systemFileFacts() {
  const at = args.indexOf('--system-prompt-file');
  if (at < 0) return {};
  const file = args[at + 1];
  if (!existsSync(file)) return { systemFile: file, systemFileExists: false };
  const content = readFileSync(file, 'utf8');
  const markers = (process.env.FAKE_CLI_STDIN_MARKERS ?? '').split(',').filter(Boolean);
  return {
    systemFile: file,
    systemFileExists: true,
    systemFileInCwd: insideCwd(file),
    systemFileMode: statSync(file).mode & 0o777,
    systemFileAcl: aclOf(file),
    systemFileSha256: createHash('sha256').update(content).digest('hex'),
    systemFileMarkers: Object.fromEntries(markers.map((m) => [m, content.includes(m)])),
  };
}

/** The tool names of the catalogue block in the --system-prompt-file (`renderTools`). */
function offeredToolNames() {
  const at = args.indexOf('--system-prompt-file');
  if (at < 0 || !existsSync(args[at + 1])) return [];
  const content = readFileSync(args[at + 1], 'utf8');
  const block = /<tools-([0-9a-f]{32})>\n([\s\S]*?)\n<\/tools-\1>/.exec(content);
  if (!block) return [];
  return [...block[2].matchAll(/^## ([A-Za-z0-9_.-]+)$/gm)].map((m) => m[1]);
}

/** FAKE_CLI_TOOL_PICK: the answer envelope and what was picked; undefined when it is unset. */
function toolPick() {
  const pattern = process.env.FAKE_CLI_TOOL_PICK;
  if (pattern === undefined || !structured || isCodex) return undefined;
  const plain = { raw: JSON.stringify({ message: text, tool_calls: [] }), toolPick: 'none', answerKind: 'text' };
  // A tool result is already in the conversation (`<tool-result-<nonce> id=…>`): answer it.
  if (/<tool-result-[0-9a-f]{32} id=/.test(stdin)) return plain;
  const names = offeredToolNames();
  if (names.length === 0) return plain;
  const regex = new RegExp(pattern, 'i');
  const match = names.find((name) => regex.test(name));
  const name = match ?? names[0];
  return {
    raw: JSON.stringify({ message: '', tool_calls: [{ name, arguments: match ? toolInput() : '{}' }] }),
    toolPick: match ? 'match' : 'fallback',
    answerKind: 'toolCall',
  };
}

/** FAKE_CLI_TOOL_INPUT as the `arguments` string of a call: a JSON object, else `{}` (D7a). */
function toolInput() {
  const value = process.env.FAKE_CLI_TOOL_INPUT;
  if (value === undefined) return '{}';
  try {
    const parsed = JSON.parse(value);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return '{}';
    return JSON.stringify(parsed);
  } catch {
    return '{}';
  }
}

let stdin = '';
let stdinEnded = false;
let answered = false;
let initialized = false;
let windowAnswered = false;

function fixture(path) {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
}

if (process.env.FAKE_CLI_GRANDCHILD === 'detached-quiet') startGrandchild(true);

if (args[0] === '--version') {
  log({ version: true });
  console.log('0.0.0 (fake)');
  process.exit(0);
}

// `codex debug models` (phase-4-models.md): the catalog, or an empty one.
if (args[0] === 'debug' && args[1] === 'models') {
  if (currentMode() === 'catalog-hang') {
    log({ catalog: true, hung: true });
    setInterval(() => {}, 1000);
  } else if (process.env.FAKE_CLI_CATALOG === 'fail') {
    log({ catalog: true });
    process.exit(1);
  } else if (process.env.FAKE_CLI_CATALOG === 'garbage') {
    process.stdout.write('not a catalog\n');
    log({ catalog: true });
    process.exit(0);
  } else {
    const catalog = process.env.FAKE_CLI_MODELS ? fixture('../codex/models.json') : { models: [] };
    // Hidden, so discovery does not list them: the models that tests run (phase-6 B4, D14).
    for (const slug of ['fake-c', 'gpt-6-luna']) {
      if (catalog.models.some((m) => m.slug === slug)) continue;
      catalog.models.push({
        slug,
        visibility: 'hide',
        tool_mode: 'code_mode_only',
        multi_agent_version: 'v2',
        apply_patch_tool_type: 'freeform',
        supports_search_tool: true,
        experimental_supported_tools: ['clock'],
      });
    }
    // Pretty-printed like the real catalog, so the reader must join lines.
    process.stdout.write(`${JSON.stringify(catalog, null, 2)}\n`);
    log({ catalog: true });
    process.exit(0);
  }
}

// `codex debug prompt-input` (phase-6-codex-isolation.md C4): real output, reduced.
if (args[0] === 'debug' && args[1] === 'prompt-input') {
  const facts = catalogFacts();
  const patched = facts.catalogEntry?.tool_mode === 'direct';
  const home = process.env.CODEX_HOME ?? '';
  log({ promptInput: true, ...facts, homeEntries: existsSync(home) ? readdirSync(home) : null, homePath: home });
  const check = process.env.FAKE_CLI_CHECK;
  if (currentMode() === 'prompt-hang') {
    setInterval(() => {}, 1000);
  } else if (check === 'refuse') {
    process.stderr.write('Error: Unknown feature flag: goals\n');
    process.exit(1);
  } else if (check === 'exit') {
    process.exit(3);
  } else if (check === 'garbage') {
    process.stdout.write('not a prompt\n');
    process.exit(0);
  } else if (check === 'flood') {
    // More than the 8 MiB cap, with no newline, then waits: only the cap ends it in time.
    const block = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 9; i++) process.stdout.write(block);
    setInterval(() => {}, 1000);
  } else {
    const tools = process.env.FAKE_CLI_TOOLS !== undefined || (!patched && check !== 'no-control');
    const items = fixture(`../codex/prompt-input-${tools ? 'tools' : 'none'}.json`);
    process.stdout.write(`${JSON.stringify(items)}\n`);
    process.exit(0);
  }
}

/** Claude's SDK `initialize` answer: the models, beside an account block that must be ignored. */
function answerInitialize() {
  initialized = true;
  const privacy =
    process.env.FAKE_CLI_PRIVACY_LIST && process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC === '1';
  const models = process.env.FAKE_CLI_MODELS
    ? fixture(privacy ? '../claude/models-privacy.json' : '../claude/models.json')
    : [];
  emit({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'magipilot-models',
      response: { models, account: { email: 'not-a-real-account@example.invalid' }, commands: [] },
    },
  });
  log({ initialized: true, nonessential: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ?? null });
}

/** Claude's `get_context_usage` answer for the `--model` of this process (phase-4-context.md W1). */
function answerContextUsage() {
  windowAnswered = true;
  const at = args.indexOf('--model');
  const model = at >= 0 ? args[at + 1] : 'default';
  const measured = ['opus', 'sonnet', 'haiku', 'fable', 'claude-opus-4-8'].includes(model)
    ? 1_000_000
    : 200_000;
  let windows = {};
  try {
    windows = JSON.parse(process.env.FAKE_CLI_WINDOWS ?? '{}');
  } catch {
    windows = {};
  }
  const answer = fixture('../claude/context-usage.json');
  answer.response.response.rawMaxTokens = model in windows ? windows[model] : measured;
  answer.response.response.model = model;
  emit(answer);
  log({ windowAsked: model, nonessential: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ?? null });
}

/**
 * The text of every Magipilot tool-result block in stdin (`renderMessage`): from an opening tag
 * with an `id=` attribute (the preamble names the bare tag, which opens no block) to the closing
 * tag of the same nonce. Works on the escaped stream-json line too: neither tag holds a quote or
 * a newline up to `id=`, and JSON keeps `</` as it is.
 */
function toolResultBlocks() {
  return [...stdin.matchAll(/<tool-result-([0-9a-f]{32}) id=([\s\S]*?)<\/tool-result-\1>/g)].map(
    (m) => m[2],
  );
}

// FAKE_CLI_STDIN_MARKERS: comma-separated strings; the log reports which of them stdin contains,
// and which of them a tool-result block of stdin contains (yes/no only, never the text).
function log(extra) {
  if (!process.env.FAKE_CLI_LOG) return;
  const markers = (process.env.FAKE_CLI_STDIN_MARKERS ?? '').split(',').filter(Boolean);
  const stdinMarkers = Object.fromEntries(markers.map((marker) => [marker, stdin.includes(marker)]));
  const blocks = toolResultBlocks();
  const resultMarkers = Object.fromEntries(
    markers.map((marker) => [marker, blocks.some((block) => block.includes(marker))]),
  );
  const toolBlocks = { call: /<tool-call-[0-9a-f]{32} id=/.test(stdin), result: /<tool-result-[0-9a-f]{32} id=/.test(stdin) };
  const request = process.env.MAGIPILOT_TEST_REQUEST === undefined ? undefined : Number(process.env.MAGIPILOT_TEST_REQUEST);
  const entry = { pid: process.pid, ...(request === undefined ? {} : { request }), args, cwd: process.cwd(), cwdEntries: readdirSync('.'), stdinEnded, stdinChars: stdin.length, stdinSha256: createHash('sha256').update(stdin).digest('hex'), stdinMarkers, resultMarkers, toolBlocks, mode: currentMode(), ...schemaFacts(), ...(isCodex ? catalogFacts() : {}), ...systemFileFacts(), ...extra };
  appendFileSync(process.env.FAKE_CLI_LOG, `${JSON.stringify(entry)}\n`);
}

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

/** Replays a real capture line by line, then exits 1 like the CLI did. */
function replay(fixture) {
  const lines = readFileSync(new URL(fixture, import.meta.url), 'utf8').split('\n').filter(Boolean);
  for (const line of lines) process.stdout.write(`${line}\n`);
  log({ answered: true });
  process.exit(1);
}

function answerClaude() {
  answered = true;
  if (currentMode() === 'auth') replay('../claude/auth-failure.jsonl');
  if (currentMode() === 'limit') {
    emit({ type: 'system', subtype: 'init', model: 'fake-haiku', tools: [], mcp_servers: [] });
    emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' } });
    emit({ type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: "You've hit your limit" });
    log({ answered: true });
    process.exit(1);
  }
  if (currentMode() === 'context') {
    emit({ type: 'system', subtype: 'init', model: 'fake-haiku', tools: [], mcp_servers: [] });
    emit({ type: 'result', subtype: 'success', is_error: true, api_error_status: 400, result: 'Prompt is too long: 250000 tokens > 200000 maximum' });
    log({ answered: true });
    process.exit(1);
  }
  if (structured) {
    // As Claude Code 2.1.312 with --json-schema: one internal tool, the answer as its input.
    emit({ type: 'system', subtype: 'init', model: 'fake-haiku', tools: ['StructuredOutput'], mcp_servers: [] });
    const pick = toolPick();
    const raw = pick?.raw ?? structuredRaw;
    const value = pick ? JSON.parse(pick.raw) : structuredValue();
    // FAKE_CLI_API_USAGE: a JSON array, the usage of each API call; the result sums them.
    const apiUsage = JSON.parse(process.env.FAKE_CLI_API_USAGE ?? '[{"input_tokens":10,"output_tokens":3}]');
    for (const usage of apiUsage) {
      emit({ type: 'assistant', message: { usage, content: [{ type: 'tool_use', id: 'toolu_fake', name: 'StructuredOutput', input: value }] } });
    }
    const sum = (key) => apiUsage.reduce((total, usage) => total + (usage[key] ?? 0), 0);
    const isError = currentMode() === 'error-result';
    emit({ type: 'result', subtype: isError ? 'error_during_execution' : 'success', is_error: isError, result: raw, structured_output: value, usage: { input_tokens: sum('input_tokens'), cache_creation_input_tokens: sum('cache_creation_input_tokens'), cache_read_input_tokens: sum('cache_read_input_tokens'), output_tokens: sum('output_tokens') } });
    log({ answered: true, ...(pick ? { toolPick: pick.toolPick, answerKind: pick.answerKind } : {}) });
    return;
  }
  emit({ type: 'system', subtype: 'init', model: 'fake-haiku', tools: [], mcp_servers: [] });
  if (args.includes('--include-partial-messages')) {
    for (const chunk of [text.slice(0, 2), text.slice(2)]) {
      if (chunk === '') continue;
      emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: chunk } } });
    }
  }
  emit({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  const isError = currentMode() === 'error-result';
  const marker = process.env.FAKE_CLI_MARKER;
  const subtype = isError ? (marker ?? 'error_during_execution') : 'success';
  emit({ type: 'result', subtype, is_error: isError, usage: { input_tokens: 10, output_tokens: 3 } });
  log({ answered: true });
  if (currentMode() === 'exit-after-result') {
    if (marker) process.stderr.write(`${marker}\n`);
    process.exit(3);
  }
}

function answerCodex() {
  answered = true;
  if (currentMode() === 'auth') replay('../codex/auth-failure.jsonl');
  if (currentMode() === 'limit') {
    emit({ type: 'thread.started', thread_id: 'fake-thread' });
    emit({ type: 'turn.started' });
    emit({ type: 'turn.failed', error: { message: 'You\u2019ve hit your usage limit. Upgrade to Plus to continue using Codex.' } });
    log({ answered: true });
    process.exit(1);
  }
  if (currentMode() === 'context') {
    emit({ type: 'thread.started', thread_id: 'fake-thread' });
    emit({ type: 'turn.started' });
    emit({ type: 'turn.failed', error: { message: "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying." } });
    log({ answered: true });
    process.exit(1);
  }
  emit({ type: 'thread.started', thread_id: 'fake-thread' });
  emit({ type: 'turn.started' });
  if (currentMode() === 'native-tool') {
    log({ answered: false, nativeTool: true });
    emit({ type: 'item.started', item: { id: 'item_0', type: 'web_search', query: 'https://example.com' } });
    setInterval(() => {}, 1000); // only a kill ends it
    return;
  }
  if (currentMode() === 'fail-turn') {
    emit({ type: 'turn.failed', error: { message: process.env.FAKE_CLI_MARKER ?? 'fake failure' } });
    if (process.env.FAKE_CLI_MARKER) process.stderr.write(`${process.env.FAKE_CLI_MARKER}\n`);
    log({ answered: true });
    process.exit(1);
  }
  const answer = structured ? structuredRaw : text;
  emit({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: answer } });
  emit({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 3 } });
  const out = args.indexOf('-o');
  if (out >= 0) writeFileSync(args[out + 1], answer);
  log({ answered: true });
  if (currentMode() === 'exit-after-result') process.exit(3);
}

if (process.env.FAKE_CLI_GRANDCHILD === 'detached' && args[0] !== 'debug') startGrandchild(false);

const keepAlive = sleeper ? undefined : setInterval(() => {}, 1000);

if (!sleeper) process.stdin.setEncoding('utf8');
if (!sleeper) process.stdin.on('data', (chunk) => {
  stdin += chunk;
  if (answered) return;
  if (currentMode() === 'hang' || currentMode() === 'finite') {
    const finite = currentMode() === 'finite';
    log({ answered: false, hung: true, ...(finite ? { finite } : {}) });
    answered = true; // never answers
    if (finite) endWhenReleased();
    return;
  }
  if (!isCodex && streamInput && !initialized && stdin.includes('"subtype":"initialize"')) {
    answerInitialize();
  }
  if (
    !isCodex &&
    streamInput &&
    initialized &&
    !windowAnswered &&
    stdin.includes('"subtype":"get_context_usage"')
  ) {
    answerContextUsage();
  }
  if (!isCodex && streamInput && stdin.includes('"type":"user"')) answerClaude();
});
if (!sleeper) process.stdin.on('end', () => {
  stdinEnded = true;
  if (currentMode() === 'hang' || currentMode() === 'finite') {
    log({ answered: false });
    return; // keeps running after EOF, like a CLI busy with a request
  }
  if (!answered && !initialized) {
    if (isCodex) answerCodex();
    else answerClaude();
  }
  log({ event: 'stdin-end', userMessage: stdin.includes('"type":"user"') });
  // A valid initialize answer followed by a failed exit (inspection P4M-I003).
  if (initialized && currentMode() === 'exit-after-result') process.exit(3);
  clearInterval(keepAlive);
});
