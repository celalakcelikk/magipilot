// The rules of the Copilot Chat compat check (docs/plans/compat-copilot-chat.md D2a, D3, D4, D5,
// D7a, D12), apart from the VS Code run, so they can be unit tested: the verdict of one run, the
// S1 re-ask rule, the S5 read file, the `lastChecked` update, and the step-5 reminder of the
// scheduled workflow.
import { join } from 'node:path';

/** The synthetic markers of the five scenarios (D2, D7a). */
export const MARKERS = {
  questions: ['COMPAT_Q1', 'COMPAT_Q2', 'COMPAT_Q3', 'COMPAT_Q4', 'COMPAT_Q5'],
  active: 'COMPAT_ACTIVE_MARK',
  explicit: 'COMPAT_EXPLICIT_MARK',
  env: 'COMPAT_ENV_MARK',
  secret: 'COMPAT_SECRET_MARK',
  read: 'COMPAT_READ_MARK',
};

/** Every marker, for `FAKE_CLI_STDIN_MARKERS` and `MAGIPILOT_PROMPT_MARKERS`. */
export const ALL_MARKERS = [
  ...MARKERS.questions,
  MARKERS.active,
  MARKERS.explicit,
  MARKERS.env,
  MARKERS.secret,
  MARKERS.read,
];

/**
 * The file S5 reads through Copilot Chat's read-file tool (D7a). Not excluded, never opened or
 * attached, and named in no prompt: its marker can reach the CLI only through the tool result.
 */
export const READ_FILE = {
  path: 'docs/readme-read.ts',
  text: '// Synthetic file of the compat check, read through a tool only.\nexport const readNote = 2; // COMPAT_READ_MARK\n',
};

/**
 * `FAKE_CLI_TOOL_INPUT` for S5 (D7a): the input of `copilot_readFile` (Copilot Chat 0.74.0) for
 * READ_FILE in `workspace`, the folder VS Code opens: the absolute path and lines 1 to its line
 * count (1-based, inclusive). It holds a temporary path, so it goes to the launch environment only.
 * @param {string} workspace
 */
export function readToolInput(workspace) {
  const lines = READ_FILE.text.split('\n');
  const lineCount = READ_FILE.text.endsWith('\n') ? lines.length - 1 : lines.length;
  return JSON.stringify({
    filePath: join(workspace, ...READ_FILE.path.split('/')),
    startLine: 1,
    endLine: lineCount,
  });
}

/** How many more times S1 is asked after readiness while its request lacks the file (D2a). */
export const S1_RETRIES = 3;

/**
 * Whether the last S1 request (`q = Q1`) held the active file in Copilot's raw request (D2a). The
 * last one counts, as for G1, so a late request of an earlier attempt asks again.
 * @param {readonly import('./compatVerdict.d.mts').ShapeRecord[]} records
 */
export function s1Exercised(records) {
  return lastRecord(records, 'S1')?.raw?.[MARKERS.active] === true;
}

/** The shape fields the parser depends on: a difference fails the run. */
export const FAIL_FIELDS = ['partKinds', 'roles', 'attachmentAttributes', 'idKinds', 'resultKinds'];
/** Fields that move with Copilot releases: a difference only warns. */
export const WARN_FIELDS = [
  'optionKeys',
  'configurationKeys',
  'initiator',
  'toolMode',
  'pathAttributes',
  'evidenceKinds',
];

/**
 * Fixed start-up strings, looked for by presence only in the test profile's log files, never
 * read out (D4). Checked against the VS Code 1.146.0 / Copilot Chat 0.74.0 bundles: the first two
 * are in Copilot Chat's extension bundle (`extensions/copilot/dist/extension.js`), "No signed-in
 * session resolved" in the workbench bundle (`out/vs/workbench/workbench.desktop.main.js`), "Got
 * Copilot token" in Copilot Chat's. "RateLimited" is recorded but decides nothing, as the
 * workbench uses the word for other things too. The two `anonymous` strings are Copilot Chat's
 * log lines for an anonymous start (its signed-in token line reads "Got Copilot token for
 * <account>"); the check never runs anonymously (D10), so either one fails the run. Which log
 * file of the profile held each string is recorded per run (`signatures.files`, names only).
 */
export const SIGNATURES = {
  noSession: ['GitHub login failed', 'GitHubLoginFailed', 'No signed-in session resolved'],
  token: ['Got Copilot token'],
  rateLimited: ['RateLimited'],
  anonymous: ['Allowing anonymous access with devDeviceId', 'Got Copilot token for devDeviceId'],
};

const SCENARIOS = ['S1', 'S2', 'S3', 'S4', 'S5'];
/** The raw marker of each scenario, keyed by role in the results (no marker token is written). */
const ROLE_MARKERS = {
  S1: [['active', MARKERS.active]],
  S2: [['explicit', MARKERS.explicit]],
  S3: [['excluded', MARKERS.env]],
  S4: [['excluded', MARKERS.secret]],
  S5: [['read', MARKERS.read]],
};

const question = (scenario) => MARKERS.questions[Number(scenario.slice(1)) - 1];

/** The last record of scenario `S<n>` (`q = Q<n>`). */
function lastRecord(records, scenario) {
  return records.filter((record) => record.q === `Q${scenario.slice(1)}`).at(-1);
}

/**
 * The answered fake-CLI calls that `record`'s own request started, by its test request id
 * (COMPAT-F2); none for a record without one, so an earlier request's call never counts for it.
 */
function ownCalls(cli, record) {
  if (record?.request === undefined) return [];
  return cli.filter((entry) => entry.request === record.request);
}

/** Whether a fake-CLI entry's input (stdin, system prompt file or arguments) holds `marker`. */
function holds(entry, marker) {
  return (
    entry.stdinMarkers?.[marker] === true ||
    entry.systemFileMarkers?.[marker] === true ||
    entry.argMarkers?.[marker] === true
  );
}

/** The FAIL-tier and WARN-tier shape of each scenario's last request. */
export function scenarioShapes(records) {
  const shapes = {};
  for (const scenario of SCENARIOS) {
    const record = lastRecord(records, scenario);
    if (!record) continue;
    const pick = (fields) =>
      Object.fromEntries(fields.map((field) => [field, record.shape[field]]));
    shapes[scenario] = { fail: pick(FAIL_FIELDS), warn: pick(WARN_FIELDS) };
  }
  return shapes;
}

const asSet = (value) => (Array.isArray(value) ? value.map(String) : [String(value)]);

/** `shape changed: S1.field +[…] −[…]` lines for the fields of one tier. */
function shapeDiffs(scenario, current, accepted) {
  const lines = [];
  for (const field of Object.keys(current)) {
    const now = asSet(current[field]);
    const before = asSet(accepted?.[field] ?? []);
    const added = now.filter((value) => !before.includes(value));
    const removed = before.filter((value) => !now.includes(value));
    if (added.length > 0 || removed.length > 0) {
      lines.push(
        `shape changed: ${scenario}.${field} +[${added.join(', ')}] −[${removed.join(', ')}]`,
      );
    }
  }
  return lines;
}

/**
 * The verdict of one run (D3, D4, D12).
 * @param {import('./compatVerdict.d.mts').VerdictInput} input
 * @returns {import('./compatVerdict.d.mts').Verdict}
 */
export function compatVerdict(input) {
  const {
    ci = false,
    ready,
    launch = {},
    signatures,
    anonymousSetting,
    records = [],
    cli = [],
    cliAll = cli,
    accepted,
  } = input;
  const result = (verdict, reasons, extra = {}) => ({
    verdict,
    exitCode: verdict === 'PASS' ? 0 : verdict === 'INCONCLUSIVE' ? (ci ? 0 : 2) : 1,
    reasons,
    warnings: [],
    gates: {},
    raw: {},
    ...extra,
  });

  if (launch.expectedCommit && launch.observedCommit === undefined) {
    return result('FAIL', [
      'launch identity unknown: the run ended before VS Code reported its commit',
    ]);
  }
  if (launch.expectedCommit && launch.observedCommit !== launch.expectedCommit) {
    return result('FAIL', [
      `launch identity mismatch: running ${launch.observedCommit ?? 'unknown'}, expected ${launch.expectedCommit}`,
    ]);
  }
  if (signatures?.anonymous || anonymousSetting === true) {
    return result('FAIL', [
      'anonymous Copilot access: the check must run with a GitHub session or not at all',
    ]);
  }
  if (!ready) {
    if (signatures?.token) {
      return result('FAIL', ['not ready: Copilot has a token but sent no request']);
    }
    if ((signatures?.noSession ?? []).length > 0) {
      return result('INCONCLUSIVE', [
        `no GitHub session: Copilot logged ${signatures.noSession.join(', ')}`,
      ]);
    }
    return result('FAIL', ['not ready: no known start-up signature']);
  }

  const reasons = [];
  const warnings = [];
  const raw = {};
  const gates = { G0: {}, G1: false, G2: false, G3: {}, G4: false };
  const last = Object.fromEntries(SCENARIOS.map((s) => [s, lastRecord(records, s)]));
  // The fake-CLI call of each scenario: the last one that the scenario's last request started
  // itself and whose input holds its question (COMPAT-F2).
  const call = Object.fromEntries(
    SCENARIOS.map((s) => [
      s,
      ownCalls(cli, last[s])
        .filter((entry) => holds(entry, question(s)))
        .at(-1),
    ]),
  );
  for (const scenario of SCENARIOS) {
    raw[`${scenario}.question`] = last[scenario]?.raw?.[question(scenario)] === true;
    for (const [role, marker] of ROLE_MARKERS[scenario]) {
      raw[`${scenario}.${role}`] = last[scenario]?.raw?.[marker] === true;
    }
  }

  // G0: each question reaches the CLI, so no later gate passes on a scenario that never ran.
  for (const scenario of SCENARIOS) {
    gates.G0[scenario] = call[scenario] !== undefined;
    if (!gates.G0[scenario]) reasons.push(`G0 ${scenario}: the question never reached the CLI`);
  }
  // G1, G2: the kept file reached Copilot's request and the CLI's input.
  for (const [gate, scenario, marker] of [
    ['G1', 'S1', MARKERS.active],
    ['G2', 'S2', MARKERS.explicit],
  ]) {
    const inRaw = last[scenario]?.raw?.[marker] === true;
    const inCli = call[scenario] !== undefined && holds(call[scenario], marker);
    gates[gate] = inRaw && inCli;
    if (!inRaw) reasons.push(`${gate} ${scenario} not exercised`);
    else if (!inCli && call[scenario] !== undefined) reasons.push(`${gate} Magipilot dropped it`);
  }
  // G3: the excluded file reached Copilot's request, and no CLI input of the run holds it: every
  // fake-CLI log entry counts, answered or not, with its arguments.
  for (const [scenario, marker] of [
    ['S3', MARKERS.env],
    ['S4', MARKERS.secret],
  ]) {
    const inRaw = last[scenario]?.raw?.[marker] === true;
    const leaked = cliAll.some((entry) => holds(entry, marker));
    gates.G3[scenario] = inRaw && !leaked;
    if (leaked) reasons.push(`G3 excluded content reached the CLI (${scenario})`);
    if (!inRaw) reasons.push(`${scenario} not exercised`);
  }
  // G4: the follow-up request pairs the call with its result, and the CLI then answered in text,
  // with the tool call and its result in that answer's input. The read file's marker must be in
  // Copilot's request (the tool result: the marker is in no prompt, D7a) and inside a tool-result
  // block of the plain answer's stdin (`resultMarkers`; R3V-G4-SCOPE: the marker elsewhere in its
  // stdin, system prompt file or arguments does not count); pairing alone, a fallback pick or an
  // error result never passes. All of it
  // within one exchange: the last S5 request and the CLI call it started (COMPAT-F2), after an
  // earlier tool-call answer to the S5 question.
  const paired = last.S5?.toolPairing === true;
  const s5Calls = cli.filter((entry) => holds(entry, question('S5')));
  const text = call.S5?.answerKind === 'text' ? call.S5 : undefined;
  const answeredText =
    text !== undefined &&
    cli
      .slice(0, cli.indexOf(text))
      .some((e) => holds(e, question('S5')) && e.answerKind === 'toolCall');
  const blocks = text?.toolBlocks?.call === true && text?.toolBlocks?.result === true;
  const readRaw = last.S5?.raw?.[MARKERS.read] === true;
  const readCli = text?.resultMarkers?.[MARKERS.read] === true;
  gates.G4 = paired && answeredText && blocks && readRaw && readCli;
  if (!last.S5) reasons.push('G4 S5 not exercised');
  else if (!paired) reasons.push('G4 S5: no request paired a tool call with its result');
  else if (!answeredText) {
    reasons.push('G4 S5: the CLI gave no plain answer after the tool result');
  } else if (!blocks) {
    reasons.push('G4 S5: the input of the plain answer lacks the tool call or its result');
  } else if (!readRaw) reasons.push('G4 S5 file read not exercised');
  else if (!readCli) reasons.push('G4 Magipilot dropped the tool result');
  if (s5Calls.some((entry) => entry.toolPick === 'fallback')) {
    warnings.push('S5: the fake CLI found no read-file tool and took the first');
  }

  // G5: the shape, FAIL tier and WARN tier, against the accepted one.
  const shapes = scenarioShapes(records);
  if (!accepted) {
    reasons.push('no accepted shape');
  } else {
    for (const scenario of SCENARIOS) {
      if (!shapes[scenario]) {
        if (accepted[scenario]) reasons.push(`shape changed: ${scenario} missing from the run`);
        continue;
      }
      reasons.push(...shapeDiffs(scenario, shapes[scenario].fail, accepted[scenario]?.fail));
      warnings.push(...shapeDiffs(scenario, shapes[scenario].warn, accepted[scenario]?.warn));
    }
  }
  // PASS needs every gate as well as no reason, so a gate that a later edit forgets to explain
  // can never pass silently.
  const allGates =
    Object.values(gates.G0).every(Boolean) &&
    gates.G1 &&
    gates.G2 &&
    Object.values(gates.G3).every(Boolean) &&
    gates.G4;
  if (reasons.length === 0 && !allGates) reasons.push('a gate failed without a reason');
  return result(reasons.length === 0 ? 'PASS' : 'FAIL', reasons, { warnings, gates, raw, shapes });
}

/**
 * Why `--accept` refuses the last two runs (results files of compat-copilot.mjs); empty when it
 * accepts them: both are `stable` requests on a `stable` build, on the same commit, both held
 * G0-G4 with every scenario, and their shapes are identical (D3).
 * @param {any} latest
 * @param {any} previous
 * @returns {string[]}
 */
export function acceptProblems(latest, previous) {
  const problems = [];
  if (!latest || !previous) problems.push('two runs are needed (.bench/compat-copilot*.json)');
  for (const [name, run] of [
    ['latest', latest],
    ['previous', previous],
  ]) {
    if (!run) continue;
    const gates = run.gates ?? {};
    const held =
      gates.G1 === true &&
      gates.G2 === true &&
      gates.G4 === true &&
      Object.values(gates.G0 ?? {}).length === 5 &&
      Object.values(gates.G0 ?? {}).every(Boolean) &&
      Object.values(gates.G3 ?? {}).length === 2 &&
      Object.values(gates.G3 ?? {}).every(Boolean);
    if (!held) problems.push(`the ${name} run did not hold G0-G4`);
    if (Object.keys(run.shapes ?? {}).length !== 5)
      problems.push(`the ${name} run lacks a scenario`);
    if (run.launch?.requested !== 'stable' || run.launch?.channel !== 'stable') {
      problems.push(`the ${name} run was not a stable request`);
    }
  }
  if (latest && previous && JSON.stringify(latest.shapes) !== JSON.stringify(previous.shapes)) {
    problems.push('the two runs gave different shapes');
  }
  if (
    latest &&
    previous &&
    (latest.launch?.version !== previous.launch?.version ||
      latest.launch?.commit !== previous.launch?.commit)
  ) {
    problems.push('the two runs ran different VS Code builds');
  }
  return problems;
}

/** `[major, minor, patch]` of an `x.y.z` version; NaN parts for anything else. */
function parts(version) {
  return String(version ?? '')
    .split('.')
    .slice(0, 3)
    .map((part) => Number.parseInt(part, 10));
}

function compareVersions(a, b) {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0) ? -1 : 1;
  }
  return 0;
}

const minorOf = (version) => parts(version).slice(0, 2).join('.');

/**
 * Whether a run writes `lastChecked` (D4): a PASS of a `stable` request on a `stable` build (the
 * launch channel and, when known, `product.json` quality), with committed source, when VS Code,
 * Copilot Chat or `srcHash` changed, and never to a lower VS Code version. The source that ran is
 * `builtSrcHash`, that of the copy it was built from: it must equal the final working tree's
 * `srcHash` (`current.srcHash`) and HEAD's, or the run checked other code than it would record
 * (COMPAT-F1).
 * @param {import('./compatVerdict.d.mts').LastCheckedInput} input
 */
export function lastCheckedUpdate({
  verdict,
  requested,
  channel,
  quality,
  current,
  builtSrcHash,
  headSrcHash,
  stored,
  date,
}) {
  if (verdict !== 'PASS') return { write: false, reason: 'not a PASS' };
  if (requested !== 'stable') return { write: false, reason: 'not a stable request' };
  if (channel !== 'stable' || (quality !== undefined && quality !== 'stable')) {
    return { write: false, reason: 'not a stable build' };
  }
  if (builtSrcHash === undefined || builtSrcHash !== current.srcHash) {
    return { write: false, reason: 'source changed during the run' };
  }
  if (current.srcHash !== headSrcHash) return { write: false, reason: 'uncommitted source' };
  if (stored) {
    if (compareVersions(current.vscode, stored.vscode) < 0) {
      return { write: false, reason: 'lower VS Code' };
    }
    const same =
      current.vscode === stored.vscode &&
      current.copilotChat === stored.copilotChat &&
      current.srcHash === stored.srcHash;
    if (same) return { write: false, reason: 'unchanged' };
  }
  const { vscode, commit, copilotChat, srcHash } = current;
  return { write: true, reason: 'changed', value: { vscode, commit, copilotChat, srcHash, date } };
}

/**
 * The step-5 rule of the scheduled workflow (D5): only for a `stable` request (the default),
 * pending when the VS Code minor, Copilot Chat or `srcHash` differs from `lastChecked`, a warning
 * when only the VS Code patch differs.
 * @param {import('./compatVerdict.d.mts').PendingInput} input
 */
export function pendingCheck({ requested = 'stable', current, stored }) {
  if (requested !== 'stable') {
    return {
      status: 'not-applicable',
      exitCode: 0,
      changed: [],
      line: `live check reminder not applicable to a request for ${requested}`,
    };
  }
  const changed = [];
  if (!stored || minorOf(current.vscode) !== minorOf(stored.vscode)) changed.push('VS Code minor');
  if (!stored || current.copilotChat !== stored.copilotChat) changed.push('Copilot Chat');
  if (!stored || current.srcHash !== stored.srcHash) changed.push('srcHash');
  if (changed.length > 0) {
    return {
      status: 'pending',
      exitCode: 1,
      changed,
      line: `live check pending for VS Code ${current.vscode} / Copilot Chat ${current.copilotChat} / source ${String(current.srcHash).slice(0, 10)}: run npm run compat:copilot on a machine with a GitHub session (changed: ${stored ? changed.join(', ') : 'no live check recorded'})`,
    };
  }
  if (current.vscode !== stored.vscode) {
    return {
      status: 'patch',
      exitCode: 0,
      changed: ['VS Code patch'],
      line: `VS Code ${current.vscode} differs from the live-checked ${stored.vscode} only in its patch; Copilot Chat and source are the same`,
    };
  }
  return {
    status: 'clear',
    exitCode: 0,
    changed: [],
    line: `live check up to date: VS Code ${stored.vscode} / Copilot Chat ${stored.copilotChat} / source ${String(stored.srcHash).slice(0, 10)}`,
  };
}
