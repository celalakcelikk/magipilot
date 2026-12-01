// A content-free shape of a Copilot Chat request (docs/plans/compat-copilot-chat.md D1), recorded
// in test mode only, so the compat check can see when Copilot changes what it sends. Pure and
// `vscode`-free: the provider builds the raw descriptor from the request before any conversion,
// and this module turns it into classes only, as sorted sets. Text is scanned here, never stored.

/** A tool result's content item, as the provider found it (`instanceof`). */
export type RawResultItem =
  | { kind: 'text'; text: string }
  | { kind: 'data'; mime: string; text?: string }
  | { kind: 'promptTsx'; text?: string }
  | { kind: 'unknown' };

/** A message part, as the provider found it: a known class, or its own property names. */
export type RawPart =
  | { kind: 'text'; text: string }
  | { kind: 'toolCall'; callId: string }
  | { kind: 'toolResult'; callId: string; content: RawResultItem[] }
  | { kind: 'unknown'; keys: string[] };

export interface RawMessage {
  /** The role number as VS Code passed it (Copilot sends 3 for its system prompt). */
  role: number;
  parts: RawPart[];
}

/** The raw descriptor of one request; built by the provider before `roleOf` and `textOf`. */
export interface RawRequest {
  messages: RawMessage[];
  /** Top-level keys of the request options. */
  optionKeys: string[];
  /** Keys of `options.modelConfiguration`. */
  configurationKeys: string[];
  /** `options.requestInitiator` as passed; only its kind is kept. */
  initiator: unknown;
  toolMode: 'auto' | 'required' | 'absent' | 'other';
  /** The offered tool names (logs only, never part of the shape). */
  offeredTools: string[];
}

export type InitiatorKind = 'core' | 'extension' | 'other' | 'absent';

/** Classes only, each a sorted set. */
export interface RequestShape {
  roles: number[];
  /** `text`, `toolCall`, `toolResult`, `unknown:<sorted own property names>`. */
  partKinds: string[];
  /** `text`, `data:<text|image|other>`, `promptTsx`, `unknown`. */
  resultKinds: string[];
  /** The attribute names of each `<attachment>` tag, sorted and comma-joined. */
  attachmentAttributes: string[];
  /** `bare`, `fileLabel`, `fileUri`, `absolutePath`, `otherScheme`, of each attachment `id`. */
  idKinds: string[];
  /** The kinds of line evidence that name a file. */
  evidenceKinds: string[];
  /** `tag@attribute` for each path attribute of an opening tag. */
  pathAttributes: string[];
  optionKeys: string[];
  configurationKeys: string[];
  initiator: InitiatorKind;
  toolMode: RawRequest['toolMode'];
}

export interface ShapeRecord {
  modelId: string;
  /** `Q1` … `Q5` when the raw text holds that scenario's question marker, else null. */
  q: string | null;
  /** Per `COMPAT_*` marker: whether the raw request text holds it, before any filtering. */
  raw: Record<string, boolean>;
  /** The offered tool names, for logs only. */
  offeredTools: string[];
  /** A tool call and a tool result with the same call id. */
  toolPairing: boolean;
  shape: RequestShape;
  /**
   * The test request id (COMPAT-F2): the CLI processes this request starts get it as
   * `MAGIPILOT_TEST_REQUEST`, and the fake CLI logs it, so the compat verdict pairs the record
   * with its own calls. A counter, never content.
   */
  request?: number;
}

const TAG =
  /<([A-Za-z][\w-]*)((?:[ \t]+[A-Za-z_][\w:.-]*(?:=(?:"(?:[^"\\\n]|\\[^\n])*"|[^\s"'>]+))?)*)[ \t]*\/?>/g;
const ATTRIBUTE = /[ \t]+([A-Za-z_][\w:.-]*)(?:=("(?:[^"\\\n]|\\[^\n])*"|[^\s"'>]+))?/g;
/** The path attributes the parser reads (`PATH_ATTRIBUTES` in messages.ts). */
const PATH_ATTRIBUTES = new Set(['filePath', 'path', 'notebookPath', 'uri']);
const URI_SCHEME = /^[A-Za-z][\w+.-]+:/;
const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/;
const TEXT_MIME = /^(?:text\/|application\/(?:json|xml)\b)/i;
const EXTENSION_ID = /^[A-Za-z0-9][\w-]*\.[A-Za-z0-9][\w.-]*$/;
const QUESTION = /^COMPAT_Q(\d)$/;

/** Line evidence, as messages.ts reads it (`linePaths`). */
const EVIDENCE: readonly [string, RegExp][] = [
  ['filepathMarker', /^[ \t]*(?:\S{1,4}[ \t]*)?filepath:/m],
  ['excerptActive', /^[ \t]*Excerpt from active file [^\n]*:[ \t\r]*$/m],
  ['excerpt', /^[ \t]*Excerpt from (?!active file )[^\n]*:[ \t\r]*$/m],
  ['fromTheFile', /^[ \t]*From the file: [^\n]*$/m],
  ['searchHeader', /\bin `[^\n]*?` starting at line \d+/],
  ['fullTextHeader', /\bthe full text of `[^\n]*?`/],
];

function sorted<T extends string | number>(values: Iterable<T>): T[] {
  return [...new Set(values)].sort((a, b) =>
    typeof a === 'number' && typeof b === 'number' ? a - b : String(a) < String(b) ? -1 : 1,
  );
}

function decodeValue(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (!raw.startsWith('"')) return raw;
  try {
    return JSON.parse(raw) as string;
  } catch {
    return undefined;
  }
}

export function idKind(id: string): string {
  if (/^file:(?!\/)/i.test(id)) return 'fileLabel';
  if (/^file:\//i.test(id)) return 'fileUri';
  if (id.startsWith('/') || WINDOWS_ABSOLUTE.test(id)) return 'absolutePath';
  if (URI_SCHEME.test(id)) return 'otherScheme';
  return 'bare';
}

function initiatorKind(value: unknown): InitiatorKind {
  if (value === undefined) return 'absent';
  if (value === 'core') return 'core';
  if (typeof value === 'string' && EXTENSION_ID.test(value)) return 'extension';
  return 'other';
}

function resultKind(item: RawResultItem): string {
  if (item.kind !== 'data') return item.kind;
  if (TEXT_MIME.test(item.mime)) return 'data:text';
  if (/^image\//i.test(item.mime)) return 'data:image';
  return 'data:other';
}

/** Every text of the request, tool-result text included: what Copilot wrote. */
function texts(raw: RawRequest): string[] {
  const out: string[] = [];
  for (const message of raw.messages) {
    for (const part of message.parts) {
      if (part.kind === 'text') out.push(part.text);
      if (part.kind === 'toolResult') {
        for (const item of part.content) {
          if ('text' in item && typeof item.text === 'string') out.push(item.text);
        }
      }
    }
  }
  return out;
}

export function requestShape(raw: RawRequest): RequestShape {
  const roles: number[] = [];
  const partKinds: string[] = [];
  const resultKinds: string[] = [];
  for (const message of raw.messages) {
    roles.push(message.role);
    for (const part of message.parts) {
      partKinds.push(
        part.kind === 'unknown' ? `unknown:${sorted(part.keys).join(',')}` : part.kind,
      );
      if (part.kind === 'toolResult') resultKinds.push(...part.content.map(resultKind));
    }
  }
  const attachmentAttributes: string[] = [];
  const idKinds: string[] = [];
  const evidenceKinds: string[] = [];
  const pathAttributes: string[] = [];
  for (const text of texts(raw)) {
    for (const tag of text.matchAll(TAG)) {
      const name = tag[1]!;
      const names: string[] = [];
      let id: string | undefined;
      for (const attribute of (tag[2] ?? '').matchAll(ATTRIBUTE)) {
        const key = attribute[1]!;
        names.push(key);
        if (PATH_ATTRIBUTES.has(key)) pathAttributes.push(`${name}@${key}`);
        if (key === 'id') id = decodeValue(attribute[2]);
      }
      if (name !== 'attachment') continue;
      attachmentAttributes.push(sorted(names).join(','));
      if (id !== undefined) idKinds.push(idKind(id));
    }
    for (const [kind, pattern] of EVIDENCE) if (pattern.test(text)) evidenceKinds.push(kind);
  }
  return {
    roles: sorted(roles),
    partKinds: sorted(partKinds),
    resultKinds: sorted(resultKinds),
    attachmentAttributes: sorted(attachmentAttributes),
    idKinds: sorted(idKinds),
    evidenceKinds: sorted(evidenceKinds),
    pathAttributes: sorted(pathAttributes),
    optionKeys: sorted(raw.optionKeys),
    configurationKeys: sorted(raw.configurationKeys),
    initiator: initiatorKind(raw.initiator),
    toolMode: raw.toolMode,
  };
}

/**
 * The record of one request: its shape, plus `q`, `raw` and `toolPairing`, which the gates read.
 * `markers` is the `MAGIPILOT_PROMPT_MARKERS` list; only its `COMPAT_*` tokens are used.
 */
export function shapeRecord(
  modelId: string,
  raw: RawRequest,
  markers: readonly string[],
): ShapeRecord {
  const all = texts(raw);
  const holds = (marker: string): boolean => all.some((text) => text.includes(marker));
  const compat = markers.filter((marker) => marker.startsWith('COMPAT_'));
  const question = compat
    .map((marker) => QUESTION.exec(marker))
    .filter((match): match is RegExpExecArray => match !== null)
    .sort((a, b) => Number(a[1]) - Number(b[1]))
    .find((match) => holds(match[0]));
  const calls = new Set<string>();
  const results = new Set<string>();
  for (const message of raw.messages) {
    for (const part of message.parts) {
      if (part.kind === 'toolCall') calls.add(part.callId);
      if (part.kind === 'toolResult') results.add(part.callId);
    }
  }
  return {
    modelId,
    q: question ? `Q${question[1]}` : null,
    raw: Object.fromEntries(compat.map((marker) => [marker, holds(marker)])),
    offeredTools: [...raw.offeredTools],
    toolPairing: [...calls].some((id) => results.has(id)),
    shape: requestShape(raw),
  };
}
