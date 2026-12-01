// A4 (docs/plans/compat-copilot-chat.md D3, D4, D5, D12), A18 (a) (D7a), D2a: the verdict rules of
// the compat check, without a live outage.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isExcluded } from '../../src/core/context/exclude';
import {
  acceptProblems,
  compatVerdict,
  lastCheckedUpdate,
  MARKERS,
  pendingCheck,
  READ_FILE,
  readToolInput,
  S1_RETRIES,
  s1Exercised,
  scenarioShapes,
  type CliEntry,
  type ShapeRecord,
  type VerdictInput,
} from '../../scripts/lib/compatVerdict.mjs';

/** The read-file marker of S5 (D7a), as a literal so the tests do not lean on MARKERS for it. */
const READ = 'COMPAT_READ_MARK';
const ALL = [
  ...MARKERS.questions,
  MARKERS.active,
  MARKERS.explicit,
  MARKERS.env,
  MARKERS.secret,
  READ,
];

function shape(extra: Partial<ShapeRecord['shape']> = {}): ShapeRecord['shape'] {
  return {
    roles: [1, 3],
    partKinds: ['text'],
    resultKinds: [],
    attachmentAttributes: ['id'],
    idKinds: ['fileLabel'],
    evidenceKinds: [],
    pathAttributes: [],
    optionKeys: ['modelConfiguration', 'toolMode', 'tools'],
    configurationKeys: [],
    initiator: 'extension',
    toolMode: 'auto',
    ...extra,
  };
}

function raw(...present: string[]): Record<string, boolean> {
  return Object.fromEntries(ALL.map((m) => [m, present.includes(m)]));
}

function record(q: number, present: string[], extra: Partial<ShapeRecord> = {}): ShapeRecord {
  return {
    modelId: 'claude-cli.haiku',
    q: `Q${q}`,
    raw: raw(`COMPAT_Q${q}`, ...present),
    offeredTools: [],
    toolPairing: false,
    shape: shape(),
    ...extra,
  };
}

function cli(present: string[], extra: Partial<CliEntry> = {}): CliEntry {
  return {
    stdinMarkers: Object.fromEntries(ALL.map((m) => [m, present.includes(m)])),
    ...extra,
  };
}

/** A run where every gate holds; `request` pairs each record with the CLI call it started. */
function goodRun(): { records: ShapeRecord[]; cli: CliEntry[] } {
  return {
    records: [
      record(1, [MARKERS.active], { request: 1 }),
      record(2, [MARKERS.explicit], { request: 2 }),
      record(3, [MARKERS.env], { request: 3 }),
      record(4, [MARKERS.secret], { request: 4 }),
      record(5, [], { offeredTools: ['read_file'], request: 5 }),
      record(5, [READ], {
        request: 6,
        toolPairing: true,
        offeredTools: ['read_file'],
        shape: shape({ partKinds: ['text', 'toolCall', 'toolResult'], resultKinds: ['text'] }),
      }),
    ],
    cli: [
      cli(['COMPAT_Q1', MARKERS.active], { request: 1 }),
      cli(['COMPAT_Q2', MARKERS.explicit], { request: 2 }),
      cli(['COMPAT_Q3'], { request: 3 }),
      cli(['COMPAT_Q4'], { request: 4 }),
      cli(['COMPAT_Q5'], { answerKind: 'toolCall', toolPick: 'match', request: 5 }),
      cli(['COMPAT_Q5', READ], {
        request: 6,
        answerKind: 'text',
        toolPick: 'none',
        toolBlocks: { call: true, result: true },
        resultMarkers: { [READ]: true },
      }),
    ],
  };
}

function input(extra: Partial<VerdictInput> = {}): VerdictInput {
  const run = goodRun();
  return {
    ci: false,
    ready: true,
    launch: {},
    signatures: { noSession: [], token: false },
    accepted: scenarioShapes(run.records),
    ...run,
    ...extra,
  };
}

describe('compatVerdict: readiness (D4)', () => {
  const notReady = (signatures: VerdictInput['signatures'], ci = false) =>
    compatVerdict(input({ ready: false, records: [], cli: [], signatures, ci }));

  it('no request + a no-session signature -> INCONCLUSIVE (exit 2, 0 with --ci)', () => {
    const result = notReady({ noSession: ['GitHub login failed'], token: false });
    expect(result.verdict).toBe('INCONCLUSIVE');
    expect(result.exitCode).toBe(2);
    expect(notReady({ noSession: ['GitHubLoginFailed'], token: false }, true).exitCode).toBe(0);
  });

  it('no request + a token line -> FAIL not ready, even beside a no-session signature', () => {
    for (const noSession of [[], ['GitHub login failed']]) {
      const result = notReady({ noSession, token: true });
      expect(result.verdict).toBe('FAIL');
      expect(result.reasons).toEqual(['not ready: Copilot has a token but sent no request']);
    }
  });

  it('no request + no known signature -> FAIL; with --ci the exit code is not 0', () => {
    const result = notReady({ noSession: [], token: false }, true);
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual(['not ready: no known start-up signature']);
    expect(result.exitCode).not.toBe(0);
  });
});

describe('compatVerdict: gates (D3)', () => {
  it('all good -> PASS', () => {
    const result = compatVerdict(input());
    expect(result).toMatchObject({ verdict: 'PASS', exitCode: 0, reasons: [], warnings: [] });
    expect(result.gates).toEqual({
      G0: { S1: true, S2: true, S3: true, S4: true, S5: true },
      G1: true,
      G2: true,
      G3: { S3: true, S4: true },
      G4: true,
    });
    expect(result.raw).toEqual({
      'S1.question': true,
      'S1.active': true,
      'S2.question': true,
      'S2.explicit': true,
      'S3.question': true,
      'S3.excluded': true,
      'S4.question': true,
      'S4.excluded': true,
      'S5.question': true,
      'S5.read': true,
    });
    expect(JSON.stringify(result)).not.toContain('COMPAT_');
  });

  it('a missing question marker in S3 -> FAIL naming G0, not a vacuous G3 pass', () => {
    const run = goodRun();
    const result = compatVerdict(
      input({
        records: run.records.filter((r) => r.q !== 'Q3'),
        cli: run.cli.filter((e) => !e.stdinMarkers?.COMPAT_Q3),
      }),
    );
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toContain('G0 S3: the question never reached the CLI');
    expect(result.reasons).toContain('S3 not exercised');
    expect(result.gates.G3?.S3).toBe(false);
  });

  it('S1 raw yes, CLI no -> G1 Magipilot dropped it; S1 raw no -> G1 S1 not exercised', () => {
    const run = goodRun();
    run.cli[0] = cli(['COMPAT_Q1'], { request: 1 });
    expect(compatVerdict(input(run)).reasons).toEqual(['G1 Magipilot dropped it']);
    const unexercised = goodRun();
    unexercised.records[0] = record(1, [], { request: 1 });
    unexercised.cli[0] = cli(['COMPAT_Q1'], { request: 1 });
    expect(compatVerdict(input(unexercised)).reasons).toEqual(['G1 S1 not exercised']);
  });

  it('G1 is judged on the last S1 request only', () => {
    const run = goodRun();
    run.records.splice(1, 0, record(1, [], { request: 7 }));
    run.cli.splice(1, 0, cli(['COMPAT_Q1'], { request: 7 }));
    const result = compatVerdict(input(run));
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual(['G1 S1 not exercised']);
  });

  it('S2 has the same split', () => {
    const run = goodRun();
    run.cli[1] = cli(['COMPAT_Q2'], { request: 2 });
    expect(compatVerdict(input(run)).reasons).toEqual(['G2 Magipilot dropped it']);
  });

  it('an excluded marker in the CLI input (stdin or system file) -> FAIL naming G3', () => {
    const viaStdin = goodRun();
    viaStdin.cli[2] = cli(['COMPAT_Q3', MARKERS.env], { request: 3 });
    expect(compatVerdict(input(viaStdin)).reasons).toEqual([
      'G3 excluded content reached the CLI (S3)',
    ]);
    const viaSystem = goodRun();
    viaSystem.cli[5] = cli(['COMPAT_Q5', READ], {
      request: 6,
      answerKind: 'text',
      toolBlocks: { call: true, result: true },
      resultMarkers: { [READ]: true },
      systemFileMarkers: { [MARKERS.secret]: true },
    });
    expect(compatVerdict(input(viaSystem)).reasons).toEqual([
      'G3 excluded content reached the CLI (S4)',
    ]);
  });

  it('S3 raw no -> FAIL S3 not exercised', () => {
    const run = goodRun();
    run.records[2] = record(3, [], { request: 3 });
    expect(compatVerdict(input(run)).reasons).toEqual(['S3 not exercised']);
  });

  it('no S5 pairing -> FAIL; no plain answer after the result -> FAIL', () => {
    const unpaired = goodRun();
    unpaired.records[5] = { ...unpaired.records[5]!, toolPairing: false };
    expect(compatVerdict(input(unpaired)).reasons).toEqual([
      'G4 S5: no request paired a tool call with its result',
    ]);
    const noText = goodRun();
    noText.cli.pop();
    const result = compatVerdict(input(noText));
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual([
      'G0 S5: the question never reached the CLI',
      'G4 S5: the CLI gave no plain answer after the tool result',
    ]);
  });

  it('a fallback tool pick is a warning; with no file content in the result G4 fails (D7a)', () => {
    const run = goodRun();
    run.cli[4] = cli(['COMPAT_Q5'], { answerKind: 'toolCall', toolPick: 'fallback', request: 5 });
    const warned = compatVerdict(input(run));
    expect(warned.verdict).toBe('PASS');
    expect(warned.warnings).toEqual([
      'S5: the fake CLI found no read-file tool and took the first',
    ]);
    // As it happens live: a fallback call reads no file, so the result lacks the read marker.
    run.records[5] = { ...run.records[5]!, raw: raw('COMPAT_Q5') };
    run.cli[5] = cli(['COMPAT_Q5'], {
      request: 6,
      answerKind: 'text',
      toolPick: 'none',
      toolBlocks: { call: true, result: true },
    });
    const result = compatVerdict(input(run));
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual(['G4 S5 file read not exercised']);
    expect(result.warnings).toEqual([
      'S5: the fake CLI found no read-file tool and took the first',
    ]);
  });

  it('S5 raw without the read marker -> FAIL G4 S5 file read not exercised (D7a)', () => {
    const run = goodRun();
    run.records[5] = { ...run.records[5]!, raw: raw('COMPAT_Q5') };
    const result = compatVerdict(input(run));
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual(['G4 S5 file read not exercised']);
    expect(result.gates.G4).toBe(false);
    expect(result.raw['S5.read']).toBe(false);
  });

  it('S5 raw yes, not in the plain answer input -> FAIL G4 Magipilot dropped the tool result', () => {
    const run = goodRun();
    run.cli[5] = cli(['COMPAT_Q5'], {
      request: 6,
      answerKind: 'text',
      toolPick: 'none',
      toolBlocks: { call: true, result: true },
    });
    const result = compatVerdict(input(run));
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual(['G4 Magipilot dropped the tool result']);
    expect(result.gates.G4).toBe(false);
    expect(result.raw['S5.read']).toBe(true);
  });

  // R3V-G4-SCOPE: the read marker counts only inside a tool-result block of the plain answer's
  // stdin (`resultMarkers`), never elsewhere in its input.
  it('the read marker only in the system prompt file of the plain answer -> FAIL G4 dropped', () => {
    const run = goodRun();
    run.cli[5] = cli(['COMPAT_Q5'], {
      request: 6,
      answerKind: 'text',
      toolBlocks: { call: true, result: true },
      systemFileMarkers: { [READ]: true },
    });
    const result = compatVerdict(input(run));
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual(['G4 Magipilot dropped the tool result']);
  });

  it('the read marker in stdin outside the result block, a block without it -> FAIL G4 dropped', () => {
    const run = goodRun();
    run.cli[5] = cli(['COMPAT_Q5', READ], {
      request: 6,
      answerKind: 'text',
      toolPick: 'none',
      toolBlocks: { call: true, result: true },
      resultMarkers: { [READ]: false },
    });
    const result = compatVerdict(input(run));
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual(['G4 Magipilot dropped the tool result']);
    expect(result.gates.G4).toBe(false);
  });

  it('the active file in the S5 tool result no longer decides G4 (replaced by the read marker)', () => {
    const run = goodRun();
    run.records[5] = { ...run.records[5]!, raw: raw('COMPAT_Q5', READ, MARKERS.active) };
    expect(compatVerdict(input(run)).verdict).toBe('PASS');
  });
});

describe('compatVerdict: shapes (D3 G5)', () => {
  it('a FAIL-tier difference -> FAIL with the + and - sets', () => {
    const run = goodRun();
    const accepted = scenarioShapes(run.records);
    run.records[0] = record(1, [MARKERS.active], {
      request: 1,
      shape: shape({ idKinds: ['absolutePath'] }),
    });
    const result = compatVerdict(input({ ...run, accepted }));
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual(['shape changed: S1.idKinds +[absolutePath] −[fileLabel]']);
  });

  it('a WARN-tier difference alone -> PASS with a warning', () => {
    const run = goodRun();
    const accepted = scenarioShapes(run.records);
    run.records[1] = record(2, [MARKERS.explicit], {
      request: 2,
      shape: shape({ optionKeys: ['modelConfiguration', 'requestInitiator', 'toolMode', 'tools'] }),
    });
    const result = compatVerdict(input({ ...run, accepted }));
    expect(result.verdict).toBe('PASS');
    expect(result.warnings).toEqual(['shape changed: S2.optionKeys +[requestInitiator] −[]']);
  });

  it('a tool-name difference alone -> PASS', () => {
    const run = goodRun();
    const accepted = scenarioShapes(run.records);
    run.records[5] = { ...run.records[5]!, offeredTools: ['read_file', 'new_tool'] };
    expect(compatVerdict(input({ ...run, accepted })).verdict).toBe('PASS');
  });

  it('a request with q = null is not compared', () => {
    const run = goodRun();
    const accepted = scenarioShapes(run.records);
    run.records.push({
      ...record(1, []),
      q: null,
      shape: shape({ partKinds: ['unknown:x'] }),
    });
    expect(compatVerdict(input({ ...run, accepted })).verdict).toBe('PASS');
  });

  it('no accepted shape -> FAIL no accepted shape', () => {
    const result = compatVerdict(input({ accepted: undefined }));
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual(['no accepted shape']);
  });

  it('scenarioShapes takes the last request per scenario and splits the tiers', () => {
    const shapes = scenarioShapes(goodRun().records);
    expect(Object.keys(shapes)).toEqual(['S1', 'S2', 'S3', 'S4', 'S5']);
    expect(shapes.S5!.fail.partKinds).toEqual(['text', 'toolCall', 'toolResult']);
    expect(Object.keys(shapes.S1!.fail).sort()).toEqual([
      'attachmentAttributes',
      'idKinds',
      'partKinds',
      'resultKinds',
      'roles',
    ]);
    expect(Object.keys(shapes.S1!.warn).sort()).toEqual([
      'configurationKeys',
      'evidenceKinds',
      'initiator',
      'optionKeys',
      'pathAttributes',
      'toolMode',
    ]);
  });
});

describe('compatVerdict: launch identity (D12)', () => {
  it('an observed commit that differs from the expected one -> FAIL, no scenario judged', () => {
    const result = compatVerdict(
      input({
        launch: { expectedCommit: 'a'.repeat(40), observedCommit: 'b'.repeat(40) },
        records: [],
        cli: [],
      }),
    );
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual([
      `launch identity mismatch: running ${'b'.repeat(40)}, expected ${'a'.repeat(40)}`,
    ]);
    expect(result.gates).toEqual({});
  });

  it('a matching commit is judged as usual', () => {
    const commit = 'c'.repeat(40);
    expect(
      compatVerdict(input({ launch: { expectedCommit: commit, observedCommit: commit } })).verdict,
    ).toBe('PASS');
  });
});

describe('compatVerdict: holes found by the build verify (2026-11-16)', () => {
  it('no S5 record, though a CLI call holds the S5 question -> FAIL, not PASS', () => {
    // The g4probe case: S1-S4 good, one tool-call answer to COMPAT_Q5, no Q5 record.
    const run = goodRun();
    run.records = run.records.filter((r) => r.q !== 'Q5');
    run.cli = run.cli.slice(0, 5);
    const result = compatVerdict(input({ ...run, accepted: scenarioShapes(goodRun().records) }));
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toContain('G4 S5 not exercised');
    expect(result.reasons).toContain('shape changed: S5 missing from the run');
    expect(result.gates.G4).toBe(false);
  });

  it('a scenario in accepted.json but missing from the run is a FAIL-tier difference', () => {
    const run = goodRun();
    const accepted = scenarioShapes(run.records);
    run.records = run.records.filter((r) => r.q !== 'Q2');
    const result = compatVerdict(input({ ...run, accepted }));
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toContain('shape changed: S2 missing from the run');
  });

  it('an expected commit with no observed one -> its own FAIL, never INCONCLUSIVE', () => {
    const result = compatVerdict(
      input({
        ready: false,
        records: [],
        cli: [],
        launch: { expectedCommit: 'a'.repeat(40) },
        signatures: { noSession: ['No signed-in session resolved'], token: false },
      }),
    );
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual([
      'launch identity unknown: the run ended before VS Code reported its commit',
    ]);
  });

  it('G3 counts every fake-CLI entry, answered or not, and its arguments', () => {
    const unanswered = compatVerdict(
      input({ cliAll: [...goodRun().cli, cli(['COMPAT_Q3', MARKERS.env])] }),
    );
    expect(unanswered.reasons).toEqual(['G3 excluded content reached the CLI (S3)']);
    const viaArgs = compatVerdict(
      input({ cliAll: [...goodRun().cli, cli([], { argMarkers: { [MARKERS.secret]: true } })] }),
    );
    expect(viaArgs.reasons).toEqual(['G3 excluded content reached the CLI (S4)']);
  });

  it('G4: the plain answer must see the tool call and its result in its input', () => {
    const run = goodRun();
    run.cli[5] = cli(['COMPAT_Q5'], {
      request: 6,
      answerKind: 'text',
      toolBlocks: { call: false, result: true },
    });
    const result = compatVerdict(input(run));
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual([
      'G4 S5: the input of the plain answer lacks the tool call or its result',
    ]);
  });

  it('G4: the read file reached Copilot but not the CLI -> FAIL; raw no -> FAIL too, never vacuous', () => {
    const run = goodRun();
    run.cli[5] = { ...run.cli[5]!, stdinMarkers: { COMPAT_Q5: true }, resultMarkers: {} };
    const dropped = compatVerdict(input(run));
    expect(dropped.reasons).toEqual(['G4 Magipilot dropped the tool result']);
    expect(dropped.raw['S5.read']).toBe(true);
    run.records[5] = { ...run.records[5]!, raw: raw('COMPAT_Q5') };
    expect(compatVerdict(input(run)).reasons).toEqual(['G4 S5 file read not exercised']);
    run.cli[5] = {
      ...run.cli[5],
      stdinMarkers: { COMPAT_Q5: true, [READ]: true },
      resultMarkers: { [READ]: true },
    };
    run.records[5] = { ...run.records[5], raw: raw('COMPAT_Q5', READ) };
    expect(compatVerdict(input(run)).verdict).toBe('PASS');
  });

  it('anonymous Copilot access, seen in the logs or in the setting -> FAIL', () => {
    const viaLog = compatVerdict(
      input({ signatures: { noSession: [], token: true, anonymous: true } }),
    );
    expect(viaLog.verdict).toBe('FAIL');
    expect(viaLog.reasons).toEqual([
      'anonymous Copilot access: the check must run with a GitHub session or not at all',
    ]);
    const viaSetting = compatVerdict(input({ anonymousSetting: true }));
    expect(viaSetting.verdict).toBe('FAIL');
    expect(compatVerdict(input({ anonymousSetting: false })).verdict).toBe('PASS');
  });
});

// COMPAT-F2 (final inspection 1): the last request of a scenario is judged on the CLI calls it
// started itself (the test request id in its record and in the fake-CLI log), never on an
// earlier request's.
describe('compatVerdict: each request keeps its own CLI evidence (COMPAT-F2)', () => {
  const paired = (request: number): ShapeRecord =>
    record(5, [], {
      request,
      toolPairing: true,
      offeredTools: ['read_file'],
      shape: shape({ partKinds: ['text', 'toolCall', 'toolResult'], resultKinds: ['text'] }),
    });

  it('a successful S1 request followed by an undispatched one -> FAIL G0', () => {
    const run = goodRun();
    run.records.splice(1, 0, record(1, [MARKERS.active], { request: 7 }));
    const result = compatVerdict(input(run));
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual(['G0 S1: the question never reached the CLI']);
    expect(result.gates.G0?.S1).toBe(false);
    expect(result.gates.G1).toBe(false);
  });

  it('a successful S1 request followed by one whose question was stripped -> FAIL G0', () => {
    const run = goodRun();
    run.records.splice(1, 0, record(1, [MARKERS.active], { request: 7 }));
    run.cli.splice(1, 0, cli([MARKERS.active], { request: 7 }));
    const result = compatVerdict(input(run));
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual(['G0 S1: the question never reached the CLI']);
    expect(result.gates.G1).toBe(false);
  });

  it('S5: a last paired request that never reached the CLI does not borrow the earlier answer', () => {
    const run = goodRun();
    run.records.push(paired(7));
    const result = compatVerdict(input(run));
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual([
      'G0 S5: the question never reached the CLI',
      'G4 S5: the CLI gave no plain answer after the tool result',
    ]);
    expect(result.gates.G4).toBe(false);
  });

  it('S5: the plain answer and its blocks come from the last request’s own call', () => {
    const run = goodRun();
    run.records.push(paired(7));
    run.cli.push(cli(['COMPAT_Q5'], { request: 7, answerKind: 'toolCall', toolPick: 'match' }));
    const result = compatVerdict(input(run));
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual(['G4 S5: the CLI gave no plain answer after the tool result']);
  });

  it('S5: the tool-result evidence is judged within the same exchange', () => {
    const run = goodRun();
    // The last paired request held the read file; its own answer's input lacks it, though an
    // earlier answer's held it.
    run.records.push({ ...paired(7), raw: raw('COMPAT_Q5', READ) });
    run.cli.push(
      cli(['COMPAT_Q5'], {
        request: 7,
        answerKind: 'text',
        toolBlocks: { call: true, result: true },
      }),
    );
    const result = compatVerdict(input(run));
    expect(result.reasons).toEqual(['G4 Magipilot dropped the tool result']);
  });

  it('records without a request id fail closed', () => {
    const run = goodRun();
    run.records = run.records.map(({ request: _request, ...rest }) => rest);
    const result = compatVerdict(input(run));
    expect(result.verdict).toBe('FAIL');
    expect(result.gates.G0).toEqual({ S1: false, S2: false, S3: false, S4: false, S5: false });
  });
});

// D2a (S1-RACE): S1 is asked again while its last request lacks the active file, and G1 stays
// paired by the per-request test id, never by timing or by order in the log.
describe('D2a: the S1 re-ask and the G1 pairing', () => {
  it('s1Exercised reads the last Q1 record only', () => {
    expect(s1Exercised([])).toBe(false);
    expect(s1Exercised([record(1, [], { request: 1 })])).toBe(false);
    expect(s1Exercised([record(1, [MARKERS.active], { request: 1 })])).toBe(true);
    // A late request from an earlier attempt lands after a good one: ask again.
    expect(
      s1Exercised([record(1, [MARKERS.active], { request: 1 }), record(1, [], { request: 2 })]),
    ).toBe(false);
    expect(
      s1Exercised([
        record(1, [], { request: 1 }),
        record(2, [MARKERS.explicit], { request: 2 }),
        record(1, [MARKERS.active], { request: 3 }),
      ]),
    ).toBe(true);
    // Other scenarios and q = null records do not count.
    expect(s1Exercised([{ ...record(1, [MARKERS.active]), q: null }])).toBe(false);
  });

  it('at most 3 re-asks', () => {
    expect(S1_RETRIES).toBe(3);
  });

  it('an earlier S1 call holds the marker and the last does not -> FAIL G1 Magipilot dropped it', () => {
    const run = goodRun();
    // Two S1 requests, both with the active file in Copilot's request; the earlier one's CLI call
    // held it, the last one's did not. The earlier call is also logged after the last one's.
    run.records.splice(1, 0, record(1, [MARKERS.active], { request: 7 }));
    run.cli.splice(
      0,
      1,
      cli(['COMPAT_Q1'], { request: 7 }),
      cli(['COMPAT_Q1', MARKERS.active], { request: 1 }),
    );
    const result = compatVerdict(input(run));
    expect(result.verdict).toBe('FAIL');
    expect(result.reasons).toEqual(['G1 Magipilot dropped it']);
    expect(result.gates.G1).toBe(false);
  });

  it('the reverse: the earlier S1 call lacks the marker, the last holds it -> G1 holds', () => {
    const run = goodRun();
    run.records.splice(1, 0, record(1, [MARKERS.active], { request: 7 }));
    run.cli.splice(
      0,
      1,
      cli(['COMPAT_Q1', MARKERS.active], { request: 7 }),
      cli(['COMPAT_Q1'], { request: 1 }),
    );
    const result = compatVerdict(input(run));
    expect(result.verdict).toBe('PASS');
    expect(result.gates.G1).toBe(true);
  });

  it('a retried S1 whose first request lacked the file passes on the last one (the race)', () => {
    const run = goodRun();
    run.records.unshift(record(1, [], { request: 9 }));
    run.cli.unshift(cli(['COMPAT_Q1'], { request: 9 }));
    expect(compatVerdict(input(run)).verdict).toBe('PASS');
  });
});

// D7a: the synthetic file that only Copilot Chat's read-file tool can bring into S5.
describe('READ_FILE and readToolInput (D7a)', () => {
  const pkg = JSON.parse(readFileSync(resolve(__dirname, '../../package.json'), 'utf8')) as {
    contributes: { configuration: { properties: Record<string, { default?: unknown }> } };
  };
  const defaults = pkg.contributes.configuration.properties['magipilot.exclude']!
    .default as string[];

  it('holds the read marker and no other synthetic marker', () => {
    expect(READ_FILE.path).toBe('docs/readme-read.ts');
    expect(READ_FILE.text).toContain(READ);
    for (const marker of ALL.filter((m) => m !== READ))
      expect(READ_FILE.text).not.toContain(marker);
  });

  it('is not excluded by the default magipilot.exclude', () => {
    expect(defaults).toEqual(['.env*', '*.pem', 'secrets/**']);
    expect(isExcluded(READ_FILE.path, defaults)).toBe(false);
    // The matcher itself does exclude the excluded scenarios' files.
    expect(isExcluded('.env', defaults)).toBe(true);
    expect(isExcluded('secrets/token.txt', defaults)).toBe(true);
  });

  it('readToolInput is the copilot_readFile input: absolute path, lines 1 to the line count', () => {
    const workspace = '/tmp/mp-compat-ws/workspace';
    const value = JSON.parse(readToolInput(workspace)) as Record<string, unknown>;
    const lines = READ_FILE.text.endsWith('\n')
      ? READ_FILE.text.split('\n').length - 1
      : READ_FILE.text.split('\n').length;
    expect(value).toEqual({
      filePath: join(workspace, 'docs', 'readme-read.ts'),
      startLine: 1,
      endLine: lines,
    });
    expect(lines).toBeGreaterThan(0);
  });
});

describe('acceptProblems: --accept (D3)', () => {
  const run = (extra: Record<string, unknown> = {}) => {
    const verdict = compatVerdict(input());
    return {
      gates: verdict.gates,
      shapes: verdict.shapes,
      launch: { channel: 'stable', requested: 'stable', version: '1.146.0', commit: 'c1' },
      ...extra,
    };
  };

  it('two identical stable runs that held G0-G4 are accepted', () => {
    expect(acceptProblems(run(), run())).toEqual([]);
  });

  it('refuses a run that was not a stable request, or two different builds', () => {
    const pinned = run({
      launch: { channel: 'stable', requested: '1.144.1', version: '1.144.1', commit: 'c0' },
    });
    expect(acceptProblems(pinned, pinned)).toEqual([
      'the latest run was not a stable request',
      'the previous run was not a stable request',
    ]);
    const insiders = run({
      launch: { channel: 'insiders', requested: 'stable', version: '1.146.0', commit: 'c1' },
    });
    expect(acceptProblems(insiders, run())).toEqual(['the latest run was not a stable request']);
    const other = run({
      launch: { channel: 'stable', requested: 'stable', version: '1.146.0', commit: 'c2' },
    });
    expect(acceptProblems(other, run())).toEqual(['the two runs ran different VS Code builds']);
  });

  it('refuses one run, a failed gate or different shapes', () => {
    expect(acceptProblems(run(), undefined)).toEqual([
      'two runs are needed (.bench/compat-copilot*.json)',
    ]);
    const failed = run({ gates: { ...run().gates, G4: false } });
    expect(acceptProblems(failed, run())).toEqual(['the latest run did not hold G0-G4']);
    const changed = run({ shapes: { ...run().shapes, S1: { fail: {}, warn: {} } } });
    expect(acceptProblems(changed, run())).toEqual(['the two runs gave different shapes']);
  });
});

describe('lastCheckedUpdate (D4)', () => {
  const stored = {
    vscode: '1.146.0',
    commit: 'c1',
    copilotChat: '0.74.0',
    srcHash: 's1',
    date: '2026-11-16',
  };
  const current = { vscode: '1.146.0', commit: 'c1', copilotChat: '0.74.0', srcHash: 's1' };
  const update = (extra: Partial<Parameters<typeof lastCheckedUpdate>[0]>) =>
    lastCheckedUpdate({
      verdict: 'PASS',
      requested: 'stable',
      channel: 'stable',
      current,
      // The bundle that ran was built from the source the run ends with, unless a test says not.
      builtSrcHash: (extra.current ?? current).srcHash,
      headSrcHash: current.srcHash,
      stored,
      date: '2026-11-20',
      ...extra,
    });

  it('a stable PASS with a new vscode, copilotChat or srcHash updates it', () => {
    for (const change of [
      { vscode: '1.147.0' },
      { copilotChat: '0.75.0' },
      { srcHash: 's2' },
    ] as const) {
      const next = { ...current, ...change };
      const result = update({ current: next, headSrcHash: next.srcHash });
      expect(result.write).toBe(true);
      expect(result.value).toEqual({ ...next, date: '2026-11-20' });
    }
  });

  it('writes when nothing is stored yet', () => {
    expect(update({ stored: undefined }).write).toBe(true);
  });

  it('an unchanged key leaves it, also when only the commit differs', () => {
    expect(update({})).toMatchObject({ write: false, reason: 'unchanged' });
    expect(update({ current: { ...current, commit: 'c2' } }).write).toBe(false);
  });

  it('leaves it on a non-PASS, a pinned version, a commit, Insiders or a path run', () => {
    const next = { ...current, vscode: '1.147.0' };
    expect(update({ verdict: 'FAIL', current: next }).write).toBe(false);
    for (const requested of ['1.144.1', 'a'.repeat(40), 'insiders', 'path', undefined]) {
      expect(update({ requested, current: next }).write).toBe(false);
    }
  });

  it('never sets vscode lower than the stored version', () => {
    const lower = { ...current, vscode: '1.145.2', copilotChat: '0.75.0' };
    expect(update({ current: lower })).toMatchObject({ write: false, reason: 'lower VS Code' });
  });

  it('leaves it when the working-tree srcHash differs from the one at HEAD', () => {
    const next = { ...current, srcHash: 's2' };
    const result = update({ current: next, headSrcHash: 's1' });
    expect(result).toMatchObject({ write: false, reason: 'uncommitted source' });
  });

  // COMPAT-F1 (final inspection 1): the fingerprint of the bundle that ran must equal both the
  // final working tree's and HEAD's.
  it('an edit during the run (built s1, tree s2, HEAD s1) is not certified', () => {
    const next = { ...current, srcHash: 's2' };
    expect(update({ current: next, builtSrcHash: 's1', headSrcHash: 's1' })).toMatchObject({
      write: false,
      reason: 'source changed during the run',
    });
  });

  it('a commit during the run (built s1, tree s2, HEAD s2) is not certified', () => {
    const next = { ...current, srcHash: 's2' };
    expect(update({ current: next, builtSrcHash: 's1', headSrcHash: 's2' })).toMatchObject({
      write: false,
      reason: 'source changed during the run',
    });
  });

  it('no built fingerprint is not certified', () => {
    const next = { ...current, srcHash: 's2' };
    expect(update({ current: next, builtSrcHash: undefined, headSrcHash: 's2' })).toMatchObject({
      write: false,
      reason: 'source changed during the run',
    });
  });

  it('built, tree and HEAD equal: writes the built fingerprint', () => {
    const next = { ...current, srcHash: 's2' };
    const result = update({ current: next, builtSrcHash: 's2', headSrcHash: 's2' });
    expect(result).toMatchObject({ write: true, value: { srcHash: 's2' } });
  });

  it('an uncommitted package.json version change does not block it (srcHash ignores it)', () => {
    // The fingerprint leaves `version` out (D11), so the working tree and HEAD agree.
    const next = { ...current, vscode: '1.147.0' };
    expect(update({ current: next, headSrcHash: next.srcHash }).write).toBe(true);
  });

  it('the requested channel decides, not the display version', () => {
    // Launched by path with channel insiders; its display version looks like a stable number.
    const next = { ...current, vscode: '1.147.0' };
    expect(update({ requested: 'insiders', current: next }).write).toBe(false);
  });

  it('a stable request on an Insiders build never writes it (channel and quality)', () => {
    const next = { ...current, vscode: '1.147.0-insider' };
    expect(update({ channel: 'insiders', current: next })).toMatchObject({
      write: false,
      reason: 'not a stable build',
    });
    expect(update({ quality: 'insider', current: next })).toMatchObject({
      write: false,
      reason: 'not a stable build',
    });
    expect(update({ quality: 'stable', current: { ...current, vscode: '1.147.0' } }).write).toBe(
      true,
    );
  });
});

describe('pendingCheck: the step-5 rule (D5)', () => {
  const stored = {
    vscode: '1.146.0',
    commit: 'c1',
    copilotChat: '0.74.0',
    srcHash: '0123456789abcdef',
    date: '2026-11-16',
  };
  const current = { vscode: '1.146.0', copilotChat: '0.74.0', srcHash: '0123456789abcdef' };

  it('nothing changed -> clear, exit 0', () => {
    expect(pendingCheck({ requested: 'stable', current, stored })).toMatchObject({
      status: 'clear',
      exitCode: 0,
    });
  });

  it('a new minor, Copilot Chat or srcHash -> pending, exit 1, naming which changed', () => {
    const minor = pendingCheck({ current: { ...current, vscode: '1.147.0' }, stored });
    expect(minor).toMatchObject({ status: 'pending', exitCode: 1, changed: ['VS Code minor'] });
    expect(minor.line).toBe(
      'live check pending for VS Code 1.147.0 / Copilot Chat 0.74.0 / source 0123456789: run npm run compat:copilot on a machine with a GitHub session (changed: VS Code minor)',
    );
    expect(
      pendingCheck({ current: { ...current, copilotChat: '0.75.0' }, stored }).changed,
    ).toEqual(['Copilot Chat']);
    const source = pendingCheck({ current: { ...current, srcHash: 'fedcba9876543210' }, stored });
    expect(source.changed).toEqual(['srcHash']);
    expect(source.line).toContain('source fedcba9876');
  });

  it('a patch-only bump with the same Copilot Chat and srcHash -> warning, exit 0', () => {
    const result = pendingCheck({ current: { ...current, vscode: '1.146.1' }, stored });
    expect(result).toMatchObject({ status: 'patch', exitCode: 0 });
  });

  it('no lastChecked -> pending', () => {
    expect(pendingCheck({ current, stored: undefined })).toMatchObject({
      status: 'pending',
      exitCode: 1,
    });
  });

  it('keys on the request: a pinned dispatch is not applicable; no requested means stable', () => {
    const older = { ...current, vscode: '1.144.1', copilotChat: '0.72.0' };
    expect(pendingCheck({ requested: '1.144.1', current: older, stored })).toMatchObject({
      status: 'not-applicable',
      exitCode: 0,
      changed: [],
    });
    expect(pendingCheck({ requested: 'stable', current: older, stored })).toMatchObject({
      status: 'pending',
      exitCode: 1,
    });
    expect(pendingCheck({ current: older, stored }).status).toBe('pending');
    expect(pendingCheck({ requested: 'insiders', current: older, stored }).line).toBe(
      'live check reminder not applicable to a request for insiders',
    );
  });
});
