// node scripts/compat-version.mjs (docs/plans/compat-copilot-chat.md D5 steps 2 and 5, D12).
//
// Report mode (default): --vscode <stable|insiders|x.y.z|commit> (default stable) and --platform
// <p> (default the host's) are resolved once; the build is downloaded when it is not cached. It
// prints `VS Code x.y.z (<channel>, <commit 10>) · Copilot Chat a.b.c`, or with --json one object
// with exe, commit, channel, version, copilotChat and srcHash. Under GitHub Actions it also writes
// those six values to $GITHUB_OUTPUT and the line to $GITHUB_STEP_SUMMARY. Exit 1 when the build
// has no bundled Copilot Chat, or a value holds a line break.
//
// --check-pending: compares VS Code, Copilot Chat and the source fingerprint with `lastChecked`
// in test/fixtures/copilot-shape/accepted.json (the step-5 rule). --requested <v> (default
// stable), --vscode-version, --copilot-chat and --src-hash; each value that is not given is
// computed here (the stable build, downloaded when needed, and the working tree's srcHash).
// Exit 1 when a live check is pending; 0 otherwise.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveLaunch } from './lib/compatLaunch.mjs';
import { pendingCheck } from './lib/compatVerdict.mjs';
import { srcHash } from './lib/srcFingerprint.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ACCEPTED = join(root, 'test', 'fixtures', 'copilot-shape', 'accepted.json');
const cachePath = join(root, '.vscode-test');

const REPORT_FLAGS = new Set(['--vscode', '--platform']);
const PENDING_FLAGS = new Set(['--requested', '--vscode-version', '--copilot-chat', '--src-hash']);

function usage(message) {
  console.error(`compat-version: ${message}`);
  console.error(
    'usage: node scripts/compat-version.mjs [--vscode <v>] [--platform <p>] [--json]\n' +
      '       node scripts/compat-version.mjs --check-pending [--requested <v>] [--vscode-version <x.y.z>] [--copilot-chat <a.b.c>] [--src-hash <hash>]',
  );
  process.exit(64);
}

function parse(argv) {
  const flags = {};
  const switches = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json' || arg === '--check-pending') switches.add(arg);
    else if (REPORT_FLAGS.has(arg) || PENDING_FLAGS.has(arg)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) usage(`${arg} needs a value`);
      flags[arg] = value;
    } else usage(`unknown argument ${arg}`);
  }
  const pending = switches.has('--check-pending');
  for (const flag of Object.keys(flags)) {
    if (pending ? REPORT_FLAGS.has(flag) : PENDING_FLAGS.has(flag)) {
      usage(`${flag} does not go with ${pending ? '--check-pending' : 'the report mode'}`);
    }
  }
  if (pending && switches.has('--json')) usage('--json does not go with --check-pending');
  return { flags, json: switches.has('--json'), pending };
}

function summary(launch) {
  return `VS Code ${launch.version} (${launch.channel}, ${launch.commit.slice(0, 10)}) · Copilot Chat ${launch.copilotChat ?? 'none'}`;
}

async function report(flags, json) {
  const launch = await resolveLaunch({
    vscode: flags['--vscode'] ?? 'stable',
    cachePath,
    platform: flags['--platform'],
  });
  const values = {
    exe: launch.exe,
    commit: launch.commit,
    channel: launch.channel,
    version: launch.version,
    copilotChat: launch.copilotChat ?? '',
    srcHash: srcHash(root),
  };
  // A step output is one `key=value` line: a value with a line break could add another output.
  for (const [key, value] of Object.entries(values)) {
    if (/[\r\n]/.test(String(value))) {
      console.error(`compat-version: ${key} holds a line break`);
      process.exit(1);
    }
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      Object.entries(values)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(''),
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary(launch)}\n`);
  }
  if (json) console.log(JSON.stringify(values));
  else console.log(summary(launch));
  // Plan §9: it fails clearly when the build ships no Copilot Chat (or the file moved).
  if (!launch.copilotChat) {
    console.error(`compat-version: no bundled Copilot Chat in ${launch.exe}`);
    process.exitCode = 1;
  }
}

async function checkPending(flags) {
  const requested = flags['--requested'] ?? 'stable';
  let vscode = flags['--vscode-version'];
  let copilotChat = flags['--copilot-chat'];
  if (requested === 'stable' && (vscode === undefined || copilotChat === undefined)) {
    const launch = await resolveLaunch({ vscode: 'stable', cachePath });
    vscode ??= launch.version;
    copilotChat ??= launch.copilotChat ?? '';
  }
  const hash = flags['--src-hash'] ?? srcHash(root);
  const accepted = existsSync(ACCEPTED) ? JSON.parse(readFileSync(ACCEPTED, 'utf8')) : {};
  const result = pendingCheck({
    requested,
    current: { vscode: vscode ?? '', copilotChat: copilotChat ?? '', srcHash: hash },
    stored: accepted.lastChecked,
  });
  const actions = Boolean(process.env.GITHUB_ACTIONS);
  if (result.status === 'pending' && actions) console.log(`::error::${result.line}`);
  else if (result.status === 'patch' && actions) console.log(`::warning::${result.line}`);
  else console.log(result.line);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${result.line}\n`);
  }
  process.exitCode = result.exitCode;
}

const { flags, json, pending } = parse(process.argv.slice(2));
if (pending) await checkPending(flags);
else await report(flags, json);
