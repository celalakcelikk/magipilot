import { describe, expect, it } from 'vitest';
import {
  requestShape,
  shapeRecord,
  type RawMessage,
  type RawRequest,
} from '../../src/features/chat/requestShape';

const MARKERS = [
  'COMPAT_Q1',
  'COMPAT_Q2',
  'COMPAT_Q3',
  'COMPAT_Q4',
  'COMPAT_Q5',
  'COMPAT_ACTIVE_MARK',
  'COMPAT_ENV_MARK',
];

function request(messages: RawMessage[], extra: Partial<RawRequest> = {}): RawRequest {
  return {
    messages,
    optionKeys: ['tools', 'toolMode'],
    configurationKeys: [],
    initiator: undefined,
    toolMode: 'auto',
    offeredTools: [],
    ...extra,
  };
}

function user(text: string): RawMessage {
  return { role: 1, parts: [{ kind: 'text', text }] };
}

function attachment(id: string, body = 'x'): string {
  return `<attachment id=${JSON.stringify(id)}>\n${body}\n</attachment>`;
}

describe('requestShape: id kinds (A3)', () => {
  it.each([
    ['a.ts', 'bare'],
    ['file:a.ts', 'fileLabel'],
    ['file:///x/a.ts', 'fileUri'],
    ['file:/x/a.ts', 'fileUri'],
    ['/x/a.ts', 'absolutePath'],
    ['C:\\x\\a.ts', 'absolutePath'],
    ['vscode-remote:/a', 'otherScheme'],
    ['untitled:Untitled-1', 'otherScheme'],
  ])('%s -> %s', (id, kind) => {
    expect(requestShape(request([user(attachment(id))])).idKinds).toEqual([kind]);
  });

  it('collects the attribute-name set of each attachment, sorted', () => {
    const text = [
      '<attachment id="file:a.ts" filePath="/x/a.ts">',
      'x',
      '</attachment>',
      '<attachment isSummarized="true" id="b.bin">',
      'y',
      '</attachment>',
    ].join('\n');
    const shape = requestShape(request([user(text)]));
    expect(shape.attachmentAttributes).toEqual(['filePath,id', 'id,isSummarized']);
    expect(shape.idKinds).toEqual(['bare', 'fileLabel']);
    expect(shape.pathAttributes).toEqual(['attachment@filePath']);
  });
});

describe('requestShape: parts, roles and options (A3)', () => {
  it('keeps role 3 as 3 and classes known and unknown parts', () => {
    const shape = requestShape(
      request([
        { role: 3, parts: [{ kind: 'text', text: 'system' }] },
        { role: 1, parts: [{ kind: 'unknown', keys: ['mimeType', 'data'] }] },
        { role: 2, parts: [{ kind: 'toolCall', callId: 'c1' }] },
        {
          role: 1,
          parts: [
            {
              kind: 'toolResult',
              callId: 'c1',
              content: [
                { kind: 'text', text: 'r' },
                { kind: 'data', mime: 'text/plain', text: 'r2' },
                { kind: 'data', mime: 'image/png' },
                { kind: 'promptTsx', text: 'r3' },
                { kind: 'unknown' },
              ],
            },
          ],
        },
      ]),
    );
    expect(shape.roles).toEqual([1, 2, 3]);
    expect(shape.partKinds).toEqual(['text', 'toolCall', 'toolResult', 'unknown:data,mimeType']);
    expect(shape.resultKinds).toEqual(['data:image', 'data:text', 'promptTsx', 'text', 'unknown']);
  });

  it.each([
    [undefined, 'absent'],
    ['core', 'core'],
    ['github.copilot-chat', 'extension'],
    ['GitHub.copilot-chat', 'extension'],
    ['', 'other'],
    [42, 'other'],
    ['no publisher', 'other'],
  ])('requestInitiator %j -> %s', (initiator, kind) => {
    expect(requestShape(request([user('q')], { initiator })).initiator).toBe(kind);
  });

  it('keeps option and modelConfiguration keys sorted, and the tool mode', () => {
    const shape = requestShape(
      request([user('q')], {
        optionKeys: ['tools', 'modelConfiguration', 'toolMode', 'requestInitiator'],
        configurationKeys: ['reasoningEffort', 'contextTier'],
        toolMode: 'required',
      }),
    );
    expect(shape.optionKeys).toEqual([
      'modelConfiguration',
      'requestInitiator',
      'toolMode',
      'tools',
    ]);
    expect(shape.configurationKeys).toEqual(['contextTier', 'reasoningEffort']);
    expect(shape.toolMode).toBe('required');
  });

  it('finds the kinds of line evidence', () => {
    const text = [
      '// filepath: /x/a.ts',
      'Excerpt from /x/b.ts, lines 1 to 9:',
      'Excerpt from active file c.ts, lines 1 to 2:',
      'From the file: d.ts',
      'Here is a potentially relevant text excerpt in `e.ts` starting at line 1:',
      'Here is the full text of `f.ts`:',
    ].join('\n');
    expect(requestShape(request([user(text)])).evidenceKinds).toEqual([
      'excerpt',
      'excerptActive',
      'filepathMarker',
      'fromTheFile',
      'fullTextHeader',
      'searchHeader',
    ]);
  });

  it('records sets, not counts', () => {
    const one = requestShape(request([user(attachment('a.ts'))]));
    const two = requestShape(request([user(attachment('a.ts')), user(attachment('b.ts'))]));
    expect(two).toEqual(one);
  });

  it('scans tool-result text for attachments too', () => {
    const shape = requestShape(
      request([
        {
          role: 1,
          parts: [
            {
              kind: 'toolResult',
              callId: 'c',
              content: [{ kind: 'text', text: attachment('file:z.ts') }],
            },
          ],
        },
      ]),
    );
    expect(shape.idKinds).toEqual(['fileLabel']);
  });
});

describe('shapeRecord: q, raw and pairing (A3)', () => {
  it('sets q from the question marker and raw from the marker list', () => {
    const record = shapeRecord(
      'claude-cli.haiku',
      request([
        { role: 3, parts: [{ kind: 'text', text: 'system' }] },
        user(`COMPAT_Q1 what is this? ${attachment('file:cart.ts', 'COMPAT_ACTIVE_MARK')}`),
      ]),
      MARKERS,
    );
    expect(record.q).toBe('Q1');
    expect(record.raw).toEqual({
      COMPAT_Q1: true,
      COMPAT_Q2: false,
      COMPAT_Q3: false,
      COMPAT_Q4: false,
      COMPAT_Q5: false,
      COMPAT_ACTIVE_MARK: true,
      COMPAT_ENV_MARK: false,
    });
    expect(record.toolPairing).toBe(false);
  });

  it('has q = null without a question marker', () => {
    expect(shapeRecord('m', request([user('a title request')]), MARKERS).q).toBeNull();
  });

  it('uses only COMPAT_ tokens of the marker list', () => {
    const record = shapeRecord('m', request([user('ORCHID-42 COMPAT_Q2')]), [
      'ORCHID-42',
      'COMPAT_Q2',
    ]);
    expect(record.raw).toEqual({ COMPAT_Q2: true });
    expect(record.q).toBe('Q2');
  });

  it('sees raw markers in tool results, before any filtering', () => {
    const record = shapeRecord(
      'm',
      request([
        {
          role: 1,
          parts: [
            {
              kind: 'toolResult',
              callId: 'c',
              content: [{ kind: 'text', text: 'COMPAT_ENV_MARK' }],
            },
          ],
        },
      ]),
      MARKERS,
    );
    expect(record.raw.COMPAT_ENV_MARK).toBe(true);
  });

  it('pairs a tool call and a tool result by call id', () => {
    const paired = request([
      { role: 2, parts: [{ kind: 'toolCall', callId: 'call_1' }] },
      { role: 1, parts: [{ kind: 'toolResult', callId: 'call_1', content: [] }] },
    ]);
    const unpaired = request([
      { role: 2, parts: [{ kind: 'toolCall', callId: 'call_1' }] },
      { role: 1, parts: [{ kind: 'toolResult', callId: 'call_2', content: [] }] },
    ]);
    expect(shapeRecord('m', paired, MARKERS).toolPairing).toBe(true);
    expect(shapeRecord('m', unpaired, MARKERS).toolPairing).toBe(false);
  });

  it('keeps the offered tool names outside the shape', () => {
    const record = shapeRecord(
      'm',
      request([user('q')], { offeredTools: ['read_file', 'grep_search'] }),
      MARKERS,
    );
    expect(record.offeredTools).toEqual(['read_file', 'grep_search']);
    expect(JSON.stringify(record.shape)).not.toContain('read_file');
  });
});

describe('shapeRecord holds no content (A2)', () => {
  it('leaks no id, path, text, tool input or option value', () => {
    const tokens = {
      id: 'TOKEN_ID_7f3a',
      path: '/TOKEN_PATH_91bc/file.ts',
      text: 'TOKEN_TEXT_c0de',
      toolInput: 'TOKEN_INPUT_55aa',
      option: 'TOKEN_OPTION_e1e1',
      result: 'TOKEN_RESULT_0b0b',
      callId: 'TOKEN_CALLID_4242',
      tool: 'TOKEN_TOOL_9999',
      mime: 'TOKEN_MIME_1717/x',
    };
    const text = [
      `<attachment id="file:${tokens.id}" filePath="${tokens.path}">`,
      tokens.text,
      '</attachment>',
      `// filepath: ${tokens.path}`,
      `<errors path="${tokens.path}">`,
      `COMPAT_Q1 ${tokens.text}`,
    ].join('\n');
    const record = shapeRecord(
      'claude-cli.haiku',
      request(
        [
          { role: 3, parts: [{ kind: 'text', text: `system ${tokens.text}` }] },
          user(text),
          { role: 2, parts: [{ kind: 'toolCall', callId: tokens.callId }] },
          {
            role: 1,
            parts: [
              {
                kind: 'toolResult',
                callId: tokens.callId,
                content: [
                  { kind: 'text', text: `${tokens.result} ${tokens.toolInput}` },
                  { kind: 'data', mime: tokens.mime, text: tokens.result },
                ],
              },
            ],
          },
        ],
        {
          optionKeys: ['tools', 'modelConfiguration'],
          configurationKeys: ['contextTier'],
          initiator: tokens.option,
          offeredTools: [tokens.tool],
        },
      ),
      MARKERS,
    );
    const { offeredTools: _offered, ...rest } = record;
    const serialized = JSON.stringify(rest);
    for (const token of Object.values(tokens)) {
      expect(serialized).not.toContain(token.split('/')[0] === '' ? token.split('/')[1]! : token);
    }
    expect(serialized).not.toContain('TOKEN_');
    expect(record.q).toBe('Q1');
  });
});
