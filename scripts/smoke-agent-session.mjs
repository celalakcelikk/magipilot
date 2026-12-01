// npm run smoke:agent-session (P7, docs/plans/phase-6-model-card.md): does a Context Size chosen in
// the chat panel reach a request from an agent session ("Copilot · Interactive")? VS Code stable
// with an isolated profile and the fake CLI as `claude`; no real CLI call and no quota. The choice
// is written into the profile's User/chatLanguageModels.json before VS Code starts, in the format
// the chat panel writes (plan §3.1). Runs test/smoke-agent-session/index.ts; results in
// .bench/smoke-agent-session.json, VS Code's logs in .bench/smoke-agent-session-logs/.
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
import { fakeCliCommand } from './lib/fakeCli.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// Short: VS Code's IPC socket lives in the user-data folder, and macOS caps its path at 103 bytes.
const tempRoot = mkdtempSync(join(tmpdir(), 'magipilot-p7-'));
const workspace = join(tempRoot, 'workspace');
const userDataDir = join(tempRoot, 'user-data');
const resultsPath = join(tempRoot, 'results.json');
const fakeLog = join(tempRoot, 'fake.jsonl');
// The .mjs on POSIX, out/test/fake-cli/fake-cli.exe on win32 (docs/plans/phase-5-windows.md T2).
const fakeCli = fakeCliCommand(root);
const benchResults = join(root, '.bench', 'smoke-agent-session.json');
const benchLogs = join(root, '.bench', 'smoke-agent-session-logs');
const TIER = 128_000;

function prepare() {
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'notes.txt'), 'synthetic\n');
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
        // The host's own instructions, skills and hooks stay out of the test profile.
        'chat.useClaudeMdFile': false,
        'chat.useAgentsMdFile': false,
        'chat.useAgentSkills': false,
        'chat.useClaudeSkills': false,
        'chat.useHooks': false,
        'chat.useClaudeHooks': false,
        'chat.includeReferencedInstructions': false,
        'chat.includeApplyingInstructions': false,
        'magipilot.claude.path': fakeCli,
        'magipilot.codex.path': fakeCli,
        'magipilot.chat.claude.models': ['haiku'],
        'magipilot.chat.codex.models': [],
        'magipilot.chat.discoverModels': true,
        // Agent sessions list only the models that call tools.
        'magipilot.chat.toolCalling': true,
      },
      null,
      2,
    )}\n`,
  );
  // The chat panel's stored choice for Haiku (plan §3.1).
  writeFileSync(
    join(userDataDir, 'User', 'chatLanguageModels.json'),
    `${JSON.stringify(
      [
        {
          name: 'Magipilot',
          vendor: 'magipilot',
          settings: { 'claude-cli.haiku': { contextTier: TIER } },
        },
      ],
      null,
      2,
    )}\n`,
  );
}

async function main() {
  rmSync(benchResults, { force: true });
  prepare();
  const vscodeExecutablePath = await downloadAndUnzipVSCode({
    version: 'stable',
    cachePath: join(root, '.vscode-test'),
  });
  let runError;
  try {
    await runTests({
      vscodeExecutablePath,
      extensionDevelopmentPath: root,
      extensionTestsPath: join(root, 'out', 'test', 'smoke-agent-session', 'index.js'),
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
        MAGIPILOT_SMOKE_AGENT_SESSION_RESULTS: resultsPath,
        MAGIPILOT_SMOKE_TIER: String(TIER),
        // The fake CLI: the real model lists and windows, a log of the calls (no text).
        FAKE_CLI_MODELS: '1',
        FAKE_CLI_LOG: fakeLog,
        FAKE_CLI_TEXT: 'ok',
      },
    });
  } catch (err) {
    runError = err;
  }
  const inside = existsSync(resultsPath)
    ? JSON.parse(readFileSync(resultsPath, 'utf8'))
    : undefined;
  // Both CLI paths are the fake, so no real CLI can have run.
  const fakeCalls = existsSync(fakeLog)
    ? readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean).length
    : 0;
  const summary = { inside, fakeCalls, runError: runError ? String(runError) : undefined };
  mkdirSync(dirname(benchResults), { recursive: true });
  writeFileSync(benchResults, `${JSON.stringify(summary, null, 2)}\n`);
  rmSync(benchLogs, { recursive: true, force: true });
  if (existsSync(join(userDataDir, 'logs'))) {
    cpSync(join(userDataDir, 'logs'), benchLogs, { recursive: true });
  }
  rmSync(tempRoot, { recursive: true, force: true });
  console.log(JSON.stringify(summary, null, 2));
  // A conclusive result needs the control and an agent-session request (plan P7).
  const verdict = inside?.verdict ?? 'no results from VS Code';
  console.log(`P7: ${verdict}`);
  if (runError) process.exitCode = 1;
}

await main();
