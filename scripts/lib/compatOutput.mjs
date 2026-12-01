// What compat:copilot forwards from VS Code's own stdout and stderr (COMPAT-R3-F1,
// docs/plans/compat-copilot-chat.md D7a, AGENTS.md rule 7). VS Code prints its diagnostics there,
// and a failed tool call prints the tool's parameters: for S5 that is FAKE_CLI_TOOL_INPUT, a
// temporary path that must stay in the launch environment. The filter works on whole lines:
//   • a tool-service diagnostic becomes one fixed line with the tool's name, and the lines that
//     continue it (error detail, stack) are dropped;
//   • a line that names a tool parameter (`filePath`, `startLine`, `endLine`) is replaced by one
//     fixed line;
//   • a line that names anything under the temporary root's workspace is replaced by one fixed
//     line, so no file name of the run is printed;
//   • every other temporary path becomes `<tmp>`.
// The verdict lines are printed by compat-copilot.mjs itself and never pass through here.
import { existsSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

/** The prefix of the temporary root that compat-copilot.mjs makes with mkdtemp. */
export const TEMP_PREFIX = 'magipilot-compat-';

const TMP = '<tmp>';
/** Any path token that ends in a temporary root of the check, in any spelling (raw, URL, JSON). */
const SHAPE = new RegExp(`[^\\s"'\`<>()]*${TEMP_PREFIX}[A-Za-z0-9]{6}`, 'g');
/** A path under the temporary root's workspace, after the root became `<tmp>`. */
const IN_WORKSPACE = /<tmp>(?:[\\/]|%5c|%2f)+workspace/i;
/** VS Code's tool-service diagnostics, e.g. `[LanguageModelToolsService#invokeTool] Error …`. */
const TOOL_SERVICE = /\[LanguageModelToolsService[^\]]*\]/;
const TOOL_PARAMETER = /filePath|startLine|endLine/;
/** The start of a new VS Code log entry: `[…]`, possibly after an ANSI colour code. */
// eslint-disable-next-line no-control-regex
const NEW_ENTRY = /^(?:\x1b\[[0-9;]*m)*\[/;
/** At most this many lines after a tool-service diagnostic count as its continuation. */
const MAX_CONTINUATION = 200;

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The spellings of `tempRoot` that the shape alone may miss (a root with a space in it). */
function exactForms(tempRoot) {
  if (!tempRoot) return [];
  const forms = new Set([tempRoot]);
  if (existsSync(tempRoot)) forms.add(realpathSync(tempRoot));
  for (const form of [...forms]) {
    const slashed = form.replace(/\\/g, '/');
    forms.add(slashed);
    forms.add(encodeURI(slashed));
    forms.add(JSON.stringify(form).slice(1, -1));
  }
  return [...forms].filter(Boolean).sort((a, b) => b.length - a.length);
}

export function createOutputFilter({ tempRoot } = {}) {
  const forms = exactForms(tempRoot);
  // A root made elsewhere than mkdtemp's prefix: its own name counts as the shape too.
  const own =
    tempRoot && !basename(tempRoot).startsWith(TEMP_PREFIX)
      ? new RegExp(`[^\\s"'\`<>()]*${escape(basename(tempRoot))}`, 'g')
      : null;
  let pending = '';
  let continuation = 0;

  function redact(line) {
    let out = line;
    for (const form of forms) out = out.split(form).join(TMP);
    if (own) out = out.replace(own, TMP);
    return out.replace(SHAPE, TMP);
  }

  /** One complete line (without its newline): the line to print, or null to drop it. */
  function line(text) {
    if (continuation > 0) {
      if (!NEW_ENTRY.test(text)) {
        continuation--;
        return null;
      }
      continuation = 0;
    }
    const service = TOOL_SERVICE.exec(text);
    if (service) {
      continuation = MAX_CONTINUATION;
      const tool = /\bfrom tool ([\w.-]+)/.exec(text)?.[1];
      return `${service[0]} ${tool ? `tool ${tool}: ` : ''}diagnostic hidden by compat:copilot (it can hold tool input)`;
    }
    if (TOOL_PARAMETER.test(text)) return '[compat:copilot] a line with tool parameters hidden';
    const redacted = redact(text);
    if (IN_WORKSPACE.test(redacted))
      return '[compat:copilot] a line naming a workspace path hidden';
    return redacted;
  }

  function release(lines) {
    let out = '';
    for (const text of lines) {
      const kept = line(text);
      if (kept !== null) out += `${kept}\n`;
    }
    return out;
  }

  return {
    write(text) {
      const lines = (pending + text).split('\n');
      pending = lines.pop() ?? '';
      return release(lines);
    },
    flush() {
      const last = pending;
      pending = '';
      if (last === '') return '';
      return release([last]).replace(/\n$/, '');
    },
  };
}

/** `text` through a fresh filter, the unterminated last line included. */
export function filterOutput(text, options) {
  const filter = createOutputFilter(options);
  return filter.write(text) + filter.flush();
}

/**
 * A stdout or stderr sink for runTests (`@vscode/test-electron`), which only calls `write` with
 * Buffers. It decodes UTF-8 across chunks, filters whole lines into `target`, and holds an
 * unterminated line until `flush`, which the caller runs once runTests settles.
 */
export function filteredSink(target, options) {
  const decoder = new StringDecoder('utf8');
  const filter = createOutputFilter(options);
  return {
    write(chunk) {
      const out = filter.write(typeof chunk === 'string' ? chunk : decoder.write(chunk));
      if (out) target.write(out);
      return true;
    },
    flush() {
      const out = filter.write(decoder.end()) + filter.flush();
      if (out) target.write(out);
    },
  };
}
