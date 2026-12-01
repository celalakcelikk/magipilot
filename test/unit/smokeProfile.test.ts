// smoke:agent's profile (docs/plans/phase-5c-windows-tools.md O-3, 5c round 6, A18): the settings
// written at every start, cross-session memory and history off, the --profile-dir refusal rule,
// the tool-name check against the first, fresh launch, and the script's promise never to read the
// folder.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  APPROVAL_SETTINGS,
  MEMORY_SETTINGS,
  MEMORY_TOOL_IDS,
  MEMORY_TOOL_NAMES,
  PROFILE_EXCLUDED_TOOL_IDS,
  PROFILE_FORBIDDEN_TOOL_NAMES,
  SESSION_STORE_SETTINGS,
  SESSION_STORE_TOOL_IDS,
  SESSION_STORE_TOOL_NAMES,
  approvalSettingsProblem,
  priorRunToolProblem,
  probeToolNames,
  profileBaseline,
  profileBaselineProblem,
  profileDirProblem,
  sessionStoreSettingProblem,
  smokeSettings,
  toolGateProblem,
  toolNamesProblem,
} from '../../scripts/lib/smokeProfile.mjs';

const read = (file: string): string =>
  readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');

describe('smoke:agent settings (A18, guarantee 1)', () => {
  it('switches cross-session chat restore and session sync off', () => {
    // The keys the test build registers (VS Code 1.146.0, commit 6904719, Mac and VM); Copilot
    // Chat 0.74.0 has no setting for its own memory tool (review log, A18 build).
    expect(MEMORY_SETTINGS).toEqual({
      'chat.restoreLastPanelSession': false,
      'chat.sessionSync.enabled': false,
    });
    for (const large of [false, true])
      expect(smokeSettings({ large })).toMatchObject(MEMORY_SETTINGS);
  });

  it('keeps every key the smoke wrote before 5c round 6', () => {
    expect(smokeSettings({ large: false })).toEqual({
      'workbench.startupEditor': 'none',
      'security.workspace.trust.enabled': false,
      'telemetry.telemetryLevel': 'off',
      'update.mode': 'none',
      'extensions.autoUpdate': false,
      'chat.defaultToCopilotHarness': false,
      'chat.editor.preferCopilotHarness': false,
      'magipilot.chat.claude.models': ['haiku'],
      'magipilot.chat.codex.models': ['gpt-6-luna'],
      'magipilot.chat.toolCalling': true,
      'chat.useClaudeMdFile': false,
      'chat.useAgentsMdFile': false,
      'chat.useAgentSkills': false,
      'chat.useClaudeSkills': false,
      'chat.useHooks': false,
      'chat.useClaudeHooks': false,
      'chat.includeReferencedInstructions': false,
      'chat.includeApplyingInstructions': false,
      ...MEMORY_SETTINGS,
      ...SESSION_STORE_SETTINGS,
      ...APPROVAL_SETTINGS,
    });
    expect(smokeSettings({ large: true })['chat.useAgentsMdFile']).toBe(true);
  });

  it("switches Copilot's session store off at every start (WIN5C-009)", () => {
    // Copilot Chat 0.74.0: the tool's `when` key and the store's writer follow this setting, and a
    // configured value wins over an experiment treatment (review log, WIN5C-009 build).
    expect(SESSION_STORE_SETTINGS).toEqual({ 'github.copilot.chat.localIndex.enabled': false });
    for (const large of [false, true])
      expect(smokeSettings({ large })).toMatchObject(SESSION_STORE_SETTINGS);
    expect(sessionStoreSettingProblem({ 'github.copilot.chat.localIndex.enabled': false })).toBe(
      undefined,
    );
    for (const value of [true, null, 'false']) {
      expect(sessionStoreSettingProblem({ 'github.copilot.chat.localIndex.enabled': value })).toBe(
        "the session store setting is not in effect (github.copilot.chat.localIndex.enabled), so earlier runs' turns could reach this one",
      );
    }
    expect(sessionStoreSettingProblem(undefined)).toBe(
      'the session store setting was not read in VS Code',
    );
  });

  it('switches every auto-approval of a tool call off, so Z19 always meets a confirmation (guarantee 7)', () => {
    // The keys the test build registers (VS Code 1.146.0, commit 6904719). The workbench's
    // shouldAutoConfirm takes a Bypass or Autopilot session first, then refuses every remembered
    // approval of a tool that `chat.tools.eligibleForAutoApproval` sets false; the terminal tool
    // is keyed by its reference name.
    expect(APPROVAL_SETTINGS).toEqual({
      'chat.tools.global.autoApprove': false,
      'chat.tools.terminal.enableAutoApprove': false,
      'chat.tools.eligibleForAutoApproval': { runInTerminal: false },
      'chat.permissions.default': 'default',
    });
    for (const large of [false, true])
      expect(smokeSettings({ large })).toMatchObject(APPROVAL_SETTINGS);
  });

  it('the effective values VS Code reports must be the written ones', () => {
    const effective = {
      'chat.tools.global.autoApprove': false,
      'chat.tools.terminal.enableAutoApprove': false,
      // VS Code merges an object setting with its default: other tools may appear.
      'chat.tools.eligibleForAutoApproval': { runInTerminal: false, fetch: true },
      'chat.permissions.default': 'default',
    };
    expect(approvalSettingsProblem(effective)).toBeUndefined();
    expect(
      approvalSettingsProblem({ ...effective, 'chat.permissions.default': 'autoApprove' }),
    ).toBe(
      'the auto-approval settings are not in effect (chat.permissions.default), so a remembered approval could skip a confirmation',
    );
    expect(
      approvalSettingsProblem({
        ...effective,
        'chat.tools.eligibleForAutoApproval': { runInTerminal: true },
        'chat.tools.global.autoApprove': true,
      }),
    ).toBe(
      'the auto-approval settings are not in effect (chat.tools.global.autoApprove, chat.tools.eligibleForAutoApproval), so a remembered approval could skip a confirmation',
    );
    expect(approvalSettingsProblem(undefined)).toBe(
      'the auto-approval settings were not read in VS Code',
    );
  });

  it('smoke-agent.mjs writes these settings into User/settings.json at every start', () => {
    const script = read('scripts/smoke-agent.mjs');
    expect(script).toContain(
      "join(userDataDir, 'User', 'settings.json'),\n    `${JSON.stringify(smokeSettings({ large }), null, 2)}\\n`,",
    );
  });
});

describe('--profile-dir refusal (A18, guarantee 5)', () => {
  const places = {
    repo: ['C:\\mp work\\c5smk', 'C:\\mp work\\c5smk'],
    tempRoot: 'C:\\Users\\USER\\AppData\\Local\\Temp\\magipilot-smoke-agent-ab12',
  };

  it('accepts an absolute drive path outside the repository and the temporary root', () => {
    expect(profileDirProblem('C:\\mp work\\owner-profile', places)).toBeUndefined();
    expect(profileDirProblem('D:/profiles/owner', places)).toBeUndefined();
  });

  it('refuses everything else', () => {
    expect(profileDirProblem(undefined, places)).toBe('no folder given');
    expect(profileDirProblem('', places)).toBe('no folder given');
    // A POSIX host refuses every value: none is a drive path.
    expect(profileDirProblem('/tmp/profile', places)).toBe('not an absolute drive path');
    expect(profileDirProblem('profile', places)).toBe('not an absolute drive path');
    expect(profileDirProblem('C:profile', places)).toBe('not an absolute drive path');
    expect(profileDirProblem('\\\\server\\share\\profile', places)).toBe(
      'a network or device path',
    );
    expect(profileDirProblem('//server/share/profile', places)).toBe('a network or device path');
    expect(profileDirProblem('\\\\?\\C:\\profile', places)).toBe('a network or device path');
    expect(profileDirProblem('C:\\', places)).toBe('a drive root');
    expect(profileDirProblem('C:\\x\\..', places)).toBe('a drive root');
    expect(profileDirProblem('C:\\mp work\\c5smk\\.profile', places)).toBe(
      'inside the repository or the clone',
    );
    // Any letter case, and a folder that holds the repository.
    expect(profileDirProblem('c:\\MP WORK\\C5SMK\\p', places)).toBe(
      'inside the repository or the clone',
    );
    expect(profileDirProblem('C:\\mp work', places)).toBe('inside the repository or the clone');
    // A child whose name starts with two dots is inside too.
    expect(profileDirProblem('C:\\mp work\\c5smk\\..profile', places)).toBe(
      'inside the repository or the clone',
    );
    expect(profileDirProblem(`${places.tempRoot}\\..user-data`, places)).toBe(
      "inside the run's temporary root",
    );
    expect(profileDirProblem(`${places.tempRoot}\\user-data`, places)).toBe(
      "inside the run's temporary root",
    );
  });

  // WIN5C-010, the smoke track's VM probe: Win32 strips a trailing dot or space from a name and
  // opens a device for a device name, while Node keeps the name as written. These spellings passed
  // before; VS Code then wrote into the stripped folder and `rd /s /q` removed it.
  it('refuses a name that Win32 reads differently from Node', () => {
    const dot =
      'a name on the path ends in a dot or a space, which Windows strips, so another folder would be used';
    const colon = 'a name on the path holds a colon (a stream or another drive)';
    const device =
      'a name on the path is a Windows device name (CON, PRN, AUX, NUL, COM0-9, LPT0-9)';
    const cases: [string, string][] = [
      ['C:\\Users\\USER\\AppData\\Roaming.\\Code', dot],
      ['C:\\mp work\\c5advw\\other\\prof.', dot],
      ['C:\\mp work\\c5advw\\other\\prof.\\', dot],
      ['C:\\mp work\\c5advw\\other\\prof ', dot],
      ['C:\\mp work\\c5advw\\other \\x', dot],
      ['C:\\mp profile\\a. \\b', dot],
      ['C:\\mp profile\\...\\b', dot],
      ['C:/mp profile/prof./', dot],
      ['C:\\mp profile\\x:y', colon],
      ['C:\\mp profile\\prof:$DATA', colon],
      ['C:\\mp profile\\NUL', device],
      ['C:\\mp profile\\nul\\x', device],
      ['C:\\mp profile\\com1.txt', device],
      ['C:\\mp profile\\NUL .txt', device],
      ['C:\\mp profile\\lpt9', device],
      ['C:\\mp profile\\Con.profile', device],
      ['C:\\mp profile\\CONOUT$', device],
      [
        'C:\\mp profile\\a?b',
        'a name on the path holds a character Windows does not allow in a name',
      ],
    ];
    for (const [dir, problem] of cases) expect(profileDirProblem(dir, places), dir).toBe(problem);
    // Before the repository rule: a stripped name could reach anywhere.
    expect(profileDirProblem('C:\\mp work\\c5smk.\\p', places)).toBe(dot);
    // Names that only look alike are fine.
    for (const dir of [
      'C:\\mp profile\\.hidden',
      'C:\\mp profile\\a.b',
      'C:\\mp profile\\console',
      'C:\\mp profile\\COM10',
      'C:\\mp profile\\nullish',
      'C:\\mp profile\\a b',
      'C:\\mp profile\\x\\.\\y',
    ]) {
      expect(profileDirProblem(dir, places), dir).toBeUndefined();
    }
  });
});

describe('the tool names of the reused profile (A18, guarantee 8)', () => {
  it('passes the same set in any order, fails a different set or a missing first launch', () => {
    expect(
      toolNamesProblem(['read_file', 'run_in_terminal'], ['run_in_terminal', 'read_file']),
    ).toBe(undefined);
    expect(toolNamesProblem(['read_file', 'memory'], ['read_file', 'fetch'])).toBe(
      'the tool names differ from the first, fresh launch (missing: memory; added: fetch), so --profile-dir is void',
    );
    expect(toolNamesProblem(undefined, ['read_file'])).toBe(
      'no tool names of a first, fresh --profile-dir launch to compare with',
    );
    expect(toolNamesProblem([], ['read_file'])).toBe(
      'no tool names of a first, fresh --profile-dir launch to compare with',
    );
  });

  it('the first launch records its path, that it created the folder, and its owner nonce', () => {
    expect(
      profileBaseline('C:\\mp profile\\vscode', 'nonce-1', ['read_file', 'run_in_terminal']),
    ).toEqual({
      profileDir: 'C:\\mp profile\\vscode',
      createdByFirstLaunch: true,
      owner: 'nonce-1',
      toolNames: ['read_file', 'run_in_terminal'],
    });
  });

  it('compares only with the first launch of the same folder', () => {
    const profile = 'C:\\mp profile\\vscode';
    const baseline = profileBaseline(profile, 'nonce-1', ['read_file', 'run_in_terminal']);
    expect(profileBaselineProblem(baseline, profile, ['run_in_terminal', 'read_file'])).toBe(
      undefined,
    );
    // Any letter case and a trailing separator name the same folder.
    expect(
      profileBaselineProblem(baseline, 'c:\\MP PROFILE\\vscode\\', [
        'read_file',
        'run_in_terminal',
      ]),
    ).toBe(undefined);
    expect(profileBaselineProblem(baseline, profile, ['read_file'])).toBe(
      'the tool names differ from the first, fresh launch (missing: run_in_terminal; added: none), so --profile-dir is void',
    );
    // A baseline left by a launch into another folder never counts.
    expect(
      profileBaselineProblem(baseline, 'C:\\mp profile\\other', ['read_file', 'run_in_terminal']),
    ).toBe(
      'the recorded first launch was for another --profile-dir folder, so there is no first launch of this one to compare with',
    );
    // The old shapes, without a path, the marker or the owner nonce, never count either.
    const unowned =
      'the recorded first launch names no folder that it created and owns, so there is no first launch of this one to compare with';
    expect(profileBaselineProblem({ toolNames: ['read_file'] }, profile, ['read_file'])).toBe(
      unowned,
    );
    expect(
      profileBaselineProblem({ ...baseline, createdByFirstLaunch: false }, profile, ['read_file']),
    ).toBe(unowned);
    const { owner: _owner, ...noOwner } = baseline;
    expect(profileBaselineProblem(noOwner, profile, ['read_file'])).toBe(unowned);
    expect(profileBaselineProblem({ ...baseline, owner: '' }, profile)).toBe(unowned);
    expect(profileBaselineProblem(undefined, profile, ['read_file'])).toBe(
      'no first, fresh --profile-dir launch is recorded',
    );
    // Before a full run is launched: only whether the folder's first launch is recorded.
    expect(profileBaselineProblem(baseline, profile)).toBeUndefined();
    expect(profileBaselineProblem(undefined, profile)).toBe(
      'no first, fresh --profile-dir launch is recorded',
    );
    expect(profileBaselineProblem(baseline, 'C:\\mp profile\\other')).toBe(
      'the recorded first launch was for another --profile-dir folder, so there is no first launch of this one to compare with',
    );
    expect(profileBaselineProblem(profileBaseline(profile, 'nonce-1', []), profile)).toBe(
      'no tool names of a first, fresh --profile-dir launch to compare with',
    );
  });

  it('reads the tool names of the echo requests from the probe log', () => {
    const log = [
      JSON.stringify({ phase: 'start', toolNames: ['read_file', 'memory'] }),
      JSON.stringify({ phase: 'end', toolNames: ['ignored'] }),
      '',
      JSON.stringify({ phase: 'start', toolNames: [] }),
      JSON.stringify({ phase: 'start', toolNames: ['run_in_terminal', 'read_file'] }),
    ].join('\n');
    expect(probeToolNames(log)).toEqual({
      requests: 2,
      toolNames: ['read_file', 'memory', 'run_in_terminal'],
    });
    expect(probeToolNames('')).toEqual({ requests: 0, toolNames: [] });
  });
});

describe("Copilot's memory tool in a reused profile (A18, Codex round 6)", () => {
  it('excludes the memory tools and the session store by their ids; the model sees these names', () => {
    // Copilot Chat 0.74.0 (package.json languageModelTools; its prompt names).
    expect(MEMORY_TOOL_IDS).toEqual(['copilot_memory', 'copilot_resolveMemoryFileUri']);
    expect(MEMORY_TOOL_NAMES).toEqual(['memory', 'resolve_memory_file_uri']);
    expect(SESSION_STORE_TOOL_IDS).toEqual(['copilot_sessionStoreSql']);
    expect(SESSION_STORE_TOOL_NAMES).toEqual(['session_store_sql']);
    expect(PROFILE_EXCLUDED_TOOL_IDS).toEqual([
      'copilot_memory',
      'copilot_resolveMemoryFileUri',
      'copilot_sessionStoreSql',
      // VS Code 1.147.0 (built-in Copilot Chat 0.75.0) matches toolsExclude by reference name.
      'memory',
      'resolveMemoryFileUri',
      'sessionStoreSql',
    ]);
    expect(PROFILE_FORBIDDEN_TOOL_NAMES).toEqual([
      'memory',
      'resolve_memory_file_uri',
      'session_store_sql',
    ]);
  });

  it('fails when a tool that reads earlier runs was offered or called', () => {
    expect(priorRunToolProblem({ offered: ['read_file'], called: ['read_file'] })).toBeUndefined();
    expect(priorRunToolProblem({ offered: ['read_file', 'memory'], called: [] })).toBe(
      'Copilot offered a tool that reads earlier runs (memory), so notes or turns of an earlier run could reach this one',
    );
    expect(
      priorRunToolProblem({ offered: ['resolve_memory_file_uri'], called: ['session_store_sql'] }),
    ).toBe(
      'Copilot offered a tool that reads earlier runs (resolve_memory_file_uri); a request called one (session_store_sql), so notes or turns of an earlier run could reach this one',
    );
    expect(priorRunToolProblem({ offered: ['session_store_sql'], called: [] })).toBe(
      'Copilot offered a tool that reads earlier runs (session_store_sql), so notes or turns of an earlier run could reach this one',
    );
  });

  it('the gate in VS Code stops before any CLI call on a different set or a memory tool', () => {
    const gate = { expect: ['read_file', 'run_in_terminal'], forbid: PROFILE_FORBIDDEN_TOOL_NAMES };
    expect(toolGateProblem(gate, ['run_in_terminal', 'read_file'])).toBeUndefined();
    expect(toolGateProblem(gate, ['read_file', 'run_in_terminal', 'memory'])).toBe(
      'the readiness request offered a tool that reads earlier runs (memory)',
    );
    expect(toolGateProblem(gate, ['read_file', 'run_in_terminal', 'session_store_sql'])).toBe(
      'the readiness request offered a tool that reads earlier runs (session_store_sql)',
    );
    expect(toolGateProblem(gate, ['read_file'])).toBe(
      'the tool names differ from the first, fresh launch (missing: run_in_terminal; added: none), so --profile-dir is void',
    );
    // An --echo-only launch has no set to expect yet: only the memory tools are checked.
    expect(toolGateProblem({ forbid: PROFILE_FORBIDDEN_TOOL_NAMES }, ['read_file'])).toBe(
      undefined,
    );
    expect(toolGateProblem({ forbid: PROFILE_FORBIDDEN_TOOL_NAMES }, [])).toBe(
      'the readiness request offered no tools',
    );
  });
});

describe('smoke-agent.mjs never reads the profile folder (A18, guarantees 2 to 5)', () => {
  const script = read('scripts/smoke-agent.mjs');
  const code = script.split('\n').filter((line) => !line.trimStart().startsWith('//'));

  it('touches userDataDir and profileDir only to create User/, write settings.json and launch', () => {
    const reads =
      /rmSync|cpSync|readFileSync|readdirSync|existsSync|statSync|realpathSync|opendirSync|copyFileSync|linkSync/;
    for (const line of code.filter((l) => /userDataDir|profileDir\b/.test(l))) {
      expect(line, line).not.toMatch(reads);
    }
    const uses = code.filter((l) => /\buserDataDir\b/.test(l)).map((l) => l.trim());
    expect(uses).toEqual([
      "const userDataDir = profileDir ?? join(tempRoot, 'user-data');",
      "mkdirSync(join(userDataDir, 'User'), { recursive: true });",
      "join(userDataDir, 'User', 'settings.json'),",
      '`--user-data-dir=${userDataDir}`,',
      "const runLogs = profileDir !== undefined ? logsDir : join(userDataDir, 'logs');",
    ]);
    // With --profile-dir, prepare() writes nothing there: prepareProfileFolder does, after its
    // checks (WIN5C-010), with exactly these fs calls.
    expect(script).toContain(
      "  if (profileDir !== undefined) return;\n  mkdirSync(join(userDataDir, 'User'), { recursive: true });",
    );
    expect(script).toContain(
      'fs: { lstatSync, realpathSync: realpathSync.native, mkdirSync, writeFileSync, readFileSync },',
    );
    expect(code.filter((l) => /prepareProfileFolder\(/.test(l))).toHaveLength(1);
  });

  it('keeps the extensions folder fresh and sends the logs to the temporary root', () => {
    expect(script).toContain("`--extensions-dir=${join(tempRoot, 'extensions')}`,");
    expect(script).toContain("const logsDir = join(tempRoot, 'logs');");
    expect(script).toContain('...(profileDir !== undefined ? [`--logsPath=${logsDir}`] : []),');
  });

  it('sets the model and the agent mode per request, as in a fresh profile (guarantee 7)', () => {
    const test = read('test/smoke-agent/index.ts');
    expect(test).toMatch(
      /async function ask\(query: string, modelId: string\): Promise<void> \{\n(\s+\/\/[^\n]*\n)?\s+await vscode\.commands\.executeCommand\('workbench\.action\.chat\.open', \{\n\s+query,\n\s+mode: 'agent',\n\s+modelSelector: \{ vendor: vendorOf\(modelId\), id: modelId \},\n\s+\.\.\.\(TOOLS_EXCLUDE \? \{ toolsExclude: TOOLS_EXCLUDE \} : \{\}\),\n\s+\}\);/,
    );
  });

  it('wires the --profile-dir checks into every run, the full one included (guarantee 8)', () => {
    // The probe log, for the readiness request's tool names, in full --profile-dir runs too.
    expect(script).toContain(
      '...(echoOnly || profileDir !== undefined ? { MAGIPILOT_PROBE_LOG: probeLogPath } : {}),',
    );
    expect(script).toContain(
      'const echoTools = echoOnly || profileDir !== undefined ? echoToolNames() : undefined;',
    );
    // The folder's location, links and ownership (WIN5C-010) are decided before the workspace is
    // prepared and VS Code starts; a refusal returns before either, with exit 1.
    const main = script.indexOf('async function main() {');
    const setUp = script.indexOf('const folderProblem = setUpProfileFolder(firstLaunch);', main);
    const refused = script.indexOf('process.exitCode = 1;\n      return;', setUp);
    const prepared = script.indexOf('\n  prepare();\n', main);
    const launched = script.indexOf('await downloadAndUnzipVSCode(');
    expect(setUp).toBeGreaterThan(main);
    expect(refused).toBeGreaterThan(setUp);
    expect(refused).toBeLessThan(prepared);
    expect(prepared).toBeLessThan(launched);
    expect(script).toContain('    echoOnly,\n    record,\n');
    // The checks after the run apply to --echo-only and full runs alike: before the echo-only
    // branch, which returns.
    const echoBranch = script.indexOf('\n  if (echoOnly) {\n');
    for (const check of [
      'profileBaselineProblem(firstLaunch, profileDir, echoTools.toolNames)',
      'approvalSettingsProblem(inside?.approvals)',
      'const priorRun = priorRunToolProblem({',
      'sessionStoreSettingProblem(inside?.sessionStore)',
      'if (inside?.forbiddenToolRefusals !== 0) {',
      "if (typeof inside?.toolGate === 'string') {",
    ]) {
      const at = script.indexOf(check);
      expect(at, check).toBeGreaterThan(launched);
      expect(at, check).toBeLessThan(echoBranch);
    }
    // The first launch records its folder, the marker and its owner nonce.
    expect(script).toContain(
      'JSON.stringify(profileBaseline(profileDir, profileOwner, echoTools.toolNames)',
    );
  });

  it('excludes the tools that read earlier runs from every --profile-dir request, gated before any CLI call', () => {
    const test = read('test/smoke-agent/index.ts');
    expect(test).toContain(
      "const TOOLS_EXCLUDE = jsonEnv<string[]>('MAGIPILOT_SMOKE_AGENT_TOOLS_EXCLUDE');",
    );
    // The gate runs after the readiness step and before the first agent run.
    const gate = test.indexOf('results.toolGate =');
    expect(gate).toBeGreaterThan(test.indexOf('results.readyAfterMs = '));
    expect(gate).toBeLessThan(test.indexOf('const agentRun = '));
    expect(test).toContain(
      "if (!measured || ECHO_ONLY || typeof results.toolGate === 'string') return;",
    );
    expect(script).toContain(
      'MAGIPILOT_SMOKE_AGENT_TOOLS_EXCLUDE: JSON.stringify(PROFILE_EXCLUDED_TOOL_IDS),',
    );
    // WIN5C-009 (3): every CLI request, refused in the provider before the CLI is asked.
    expect(script).toContain(
      'MAGIPILOT_TEST_FORBID_TOOLS: JSON.stringify(PROFILE_FORBIDDEN_TOOL_NAMES),',
    );
    expect(test).toContain("else if (refusals() > 0) stopped = 'a forbidden tool was offered';");
    expect(test).toContain('results.forbiddenToolRefusals = refusals();');
    // The session store setting is read back and gated with the approvals.
    expect(test.indexOf('sessionStoreSettingProblem(results.sessionStore')).toBeGreaterThan(
      test.indexOf('approvalSettingsProblem(results.approvals'),
    );
    expect(test.indexOf('sessionStoreSettingProblem(results.sessionStore')).toBeLessThan(
      gate + 400,
    );
  });

  it('runs no inline chat with --profile-dir: inlineChat.start takes no tool exclusions (WIN5C-009)', () => {
    const test = read('test/smoke-agent/index.ts');
    expect(script).toContain("MAGIPILOT_SMOKE_AGENT_NO_INLINE: '1',");
    expect(test).toContain(
      "const NO_INLINE = process.env.MAGIPILOT_SMOKE_AGENT_NO_INLINE === '1';",
    );
    // Both inline chats sit inside the one NO_INLINE branch.
    const branch = test.indexOf('  if (!NO_INLINE) {\n');
    const end = test.indexOf('\n  }\n', branch);
    expect(branch).toBeGreaterThan(-1);
    for (const call of ['await inlineChat(CLAUDE)', 'await inlineChat(CODEX)']) {
      const at = test.indexOf(call);
      expect(at, call).toBeGreaterThan(branch);
      expect(at, call).toBeLessThan(end);
      expect(test.indexOf(call, at + 1), call).toBe(-1);
    }
    // The script fails a --profile-dir run in which inline chat ran anyway.
    expect(script).toContain("failures.push('inline chat ran in a --profile-dir run');");
  });
});
