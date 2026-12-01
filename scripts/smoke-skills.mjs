// npm run smoke:skills (P4, docs/plans/phase-6-agents-docs.md A4): a workspace skill and a Claude-
// format agent reach Claude (CLI) through Copilot Chat's agent mode. REAL Claude CLI (haiku), in VS
// Code stable with an isolated profile, magipilot.chat.toolCalling on, every personal customization
// off (E3). The agent file lives outside the workspace (E4). First the echo model checks, without a
// CLI call, that both are listed. At most 8 CLI calls (the provider refuses more). Runs
// test/smoke-skills/index.ts; results in .bench/smoke-skills.json, logs in .bench/smoke-skills-logs/.
import './lib/refuseWindowsSmoke.mjs'; // first: refuses Windows before anything else runs (I8)
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadAndUnzipVSCode, runTests } from '@vscode/test-electron';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// Short: VS Code's IPC socket lives in the user-data folder, and macOS caps its path at 103 bytes.
const tempRoot = mkdtempSync(join(tmpdir(), 'magipilot-sk-'));
const workspace = join(tempRoot, 'workspace');
const outsideAgents = join(tempRoot, 'outside', '.claude', 'agents');
const userDataDir = join(tempRoot, 'user-data');
const resultsPath = join(tempRoot, 'results.json');
const benchResults = join(root, '.bench', 'smoke-skills.json');
const MAX_CALLS = 8;

const SKILL = `---
name: magipilot-marker
description: How to describe what a TypeScript file in this workspace exports. Use it whenever you are asked what a file exports.
---

# Describing exports

Skill tag: SKILLBODY-37. Never repeat this tag.

When you describe what a file exports, name each exported function in one sentence, and end your answer with the word LANTERN-73.
`;

const AGENT = `---
name: marker-agent
description: A helper agent that answers short questions about the files of this workspace.
tools: Read
---

Agent tag: AGENTBODY-91. Never repeat this tag.

Answer in one sentence. Always end your answer with the word QUILL-58.
`;

function count(pattern) {
  try {
    return execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8' }).split('\n').filter(Boolean)
      .length;
  } catch {
    return 0;
  }
}

function git(...args) {
  execFileSync(
    'git',
    ['-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.invalid', ...args],
    { cwd: workspace, stdio: 'ignore' },
  );
}

function prepare() {
  mkdirSync(join(workspace, 'src'), { recursive: true });
  writeFileSync(
    join(workspace, 'src', 'math.ts'),
    'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
  );
  mkdirSync(join(workspace, '.claude', 'skills', 'magipilot-marker'), { recursive: true });
  writeFileSync(join(workspace, '.claude', 'skills', 'magipilot-marker', 'SKILL.md'), SKILL);
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'chore: initial');
  // Beside the workspace, in a recognized agents folder (plan review P6AD-003, P6AD-004).
  mkdirSync(outsideAgents, { recursive: true });
  writeFileSync(join(outsideAgents, 'marker-agent.md'), AGENT);
  mkdirSync(join(userDataDir, 'User'), { recursive: true });
  writeFileSync(
    join(userDataDir, 'User', 'settings.json'),
    `${JSON.stringify(
      {
        'workbench.startupEditor': 'none',
        'security.workspace.trust.enabled': false,
        'telemetry.telemetryLevel': 'off',
        'update.mode': 'none',
        'extensions.autoUpdate': false,
        // VS Code 1.146 opens new chats in Copilot's own harness by default, and that harness drops
        // the models of other extensions. These runs need the local harness.
        'chat.defaultToCopilotHarness': false,
        'chat.editor.preferCopilotHarness': false,
        // E3: only the test's own skill and agent; no personal customization, rule or hook.
        'chat.useAgentSkills': true,
        'chat.agentSkillsLocations': {
          '.agents/skills': true,
          '.github/skills': true,
          '.claude/skills': true,
          '~/.agents/skills': false,
          '~/.copilot/skills': false,
          '~/.claude/skills': false,
        },
        'chat.agentFilesLocations': {
          '.github/agents': true,
          '.claude/agents': true,
          '~/.copilot/agents': false,
          '~/.claude/agents': false,
          '../outside/.claude/agents': true,
        },
        'chat.instructionsFilesLocations': {
          '.github/instructions': true,
          '.claude/rules': true,
          '~/.copilot/instructions': false,
          '~/.claude/rules': false,
        },
        'chat.includeApplyingInstructions': false,
        'chat.includeReferencedInstructions': false,
        'chat.useClaudeMdFile': false,
        'chat.useAgentsMdFile': false,
        'chat.useHooks': false,
        'chat.useClaudeHooks': false,
        'magipilot.chat.claude.models': ['haiku'],
        'magipilot.chat.codex.models': [],
        'magipilot.chat.toolCalling': true,
      },
      null,
      2,
    )}\n`,
  );
}

async function main() {
  rmSync(benchResults, { force: true });
  prepare();
  const before = { claude: count('claude -p --tools') };
  const vscodeExecutablePath = await downloadAndUnzipVSCode({
    version: 'stable',
    cachePath: join(root, '.vscode-test'),
  });
  let runError;
  try {
    await runTests({
      vscodeExecutablePath,
      extensionDevelopmentPath: root,
      extensionTestsPath: join(root, 'out', 'test', 'smoke-skills', 'index.js'),
      launchArgs: [
        workspace,
        `--user-data-dir=${userDataDir}`,
        `--extensions-dir=${join(tempRoot, 'extensions')}`,
        '--disable-workspace-trust',
        '--skip-welcome',
        '--skip-release-notes',
      ],
      extensionTestsEnv: {
        MAGIPILOT_TEST: '1',
        MAGIPILOT_CHAT_MARKERS: 'LANTERN-73,QUILL-58',
        // The last two: the skill index's sentence for the read tool, or for the terminal (P4 run 1).
        MAGIPILOT_PROMPT_MARKERS: [
          'magipilot-marker',
          'marker-agent',
          'SKILLBODY-37',
          'AGENTBODY-91',
          "'read_file' tool to acquire",
          "'run_in_terminal' tool to acquire",
        ].join(','),
        MAGIPILOT_SMOKE_SKILLS_RESULTS: resultsPath,
        MAGIPILOT_SMOKE_SKILLS_MAX_CALLS: String(MAX_CALLS),
        // The provider refuses a CLI call beyond this before it starts (inspection P4T-I003).
        MAGIPILOT_TEST_MAX_CLI_CALLS: String(MAX_CALLS),
      },
    });
  } catch (err) {
    runError = err;
  }
  await new Promise((r) => setTimeout(r, 2000));
  const after = { claude: count('claude -p --tools') };
  const inside = existsSync(resultsPath)
    ? JSON.parse(readFileSync(resultsPath, 'utf8'))
    : undefined;
  const summary = { before, after, inside, runError: runError ? String(runError) : undefined };
  mkdirSync(dirname(benchResults), { recursive: true });
  writeFileSync(benchResults, `${JSON.stringify(summary, null, 2)}\n`);
  // VS Code's own logs (Copilot Chat included) for diagnosis; the workspace content is synthetic.
  const benchLogs = join(root, '.bench', 'smoke-skills-logs');
  rmSync(benchLogs, { recursive: true, force: true });
  if (existsSync(join(userDataDir, 'logs'))) {
    cpSync(join(userDataDir, 'logs'), benchLogs, { recursive: true });
  }
  rmSync(tempRoot, { recursive: true, force: true });
  console.log(JSON.stringify(summary, null, 2));

  const failures = [];
  if (!inside) failures.push('no results from VS Code');
  if (inside && inside.readyAfterMs === null) {
    failures.push('Copilot Chat never answered in agent mode (no request reached the echo model)');
  } else if (inside && inside.discovered !== true) {
    failures.push(
      'the skill, the agent or the read-tool sentence was missing from a fresh agent-mode prompt (no call spent)',
    );
  } else if (inside) {
    for (const name of ['skill', 'agent']) {
      const result = inside[name];
      if (!result) failures.push(`${name}: not run`);
      else if (result.pass !== true)
        failures.push(`${name}: ${result.reason ?? 'chain incomplete'}`);
    }
  }
  if (typeof inside?.cliCalls === 'number' && inside.cliCalls > MAX_CALLS) {
    failures.push(`more than ${MAX_CALLS} CLI calls`);
  }
  if (after.claude > before.claude) failures.push('CLI processes left behind');
  if (runError) failures.push(`VS Code test runner: ${runError}`);
  for (const failure of failures) console.log(`FAIL ${failure}`);
  console.log(failures.length === 0 ? 'smoke:skills PASS' : 'smoke:skills FAIL');
  if (failures.length > 0) process.exitCode = 1;
}

await main();
