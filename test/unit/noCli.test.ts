// docs/plans/phase-5-windows.md T14: the helpers of `smoke-processes.mjs --no-cli`. The smoke itself
// starts VS Code (A26); here the stub's answers and log, the bind failure, the environment and the
// "no CLI reachable" check are pinned on every OS.
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cliFilesIn,
  cliFreeEnvironment,
  noCliEnvironment,
  OLLAMA_STUB_PORT,
  prepareCliFreeEnvironment,
  prepareNoCliFolders,
  startOllamaStub,
  STUB_COMPLETION,
  stubSummary,
} from '../../scripts/lib/noCli.mjs';
import { OllamaBackend } from '../../src/core/backends/ollama';

const MODEL = 'qwen2.5-coder:1.5b';
const closers: (() => Promise<void>)[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function stub(port = 0): ReturnType<typeof startOllamaStub> {
  const started = await startOllamaStub({ model: MODEL, marker: 'ENV-TEXT-42', port });
  closers.push(() => started.close());
  return started;
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mp-nocli-'));
  dirs.push(dir);
  return dir;
}

describe('T14: the no-CLI smoke helpers', () => {
  it('listens on Ollama port 11434 by default', () => {
    expect(OLLAMA_STUB_PORT).toBe(11434);
  });

  it("answers the Ollama backend's availability check and generate call, and logs meta only", async () => {
    const { port, log } = await stub();
    const backend = new OllamaBackend({ baseUrl: `http://127.0.0.1:${port}`, model: MODEL });
    try {
      expect(await backend.isAvailable()).toBe(true);
      const text = await backend.complete({
        prefix: 'export function add(a: number, b: number): number {\n  return ',
        suffix: '\n}\n',
        languageId: 'typescript',
        filePath: 'src/a.ts',
        snippets: [],
        maxTokens: 16,
        signal: new AbortController().signal,
      });
      expect(text).toBe(STUB_COMPLETION);
    } finally {
      backend.dispose();
    }
    const other = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: 'POST',
      body: 'API_KEY=ENV-TEXT-42',
    });
    expect(other.status).toBe(404);
    expect(log.map(({ method, path, status }) => ({ method, path, status }))).toEqual([
      { method: 'GET', path: '/api/tags', status: 200 },
      { method: 'POST', path: '/api/generate', status: 200 },
      { method: 'POST', path: '/api/chat', status: 404 },
    ]);
    expect(log.map((e) => e.markerSeen)).toEqual([false, false, true]);
    expect(Object.keys(log[0]!).sort()).toEqual(['markerSeen', 'method', 'path', 'status']);
    expect(stubSummary(log)).toEqual({
      requests: 3,
      tags: 1,
      generate: 1,
      other: 1,
      markerSeen: true,
    });
    // Only a POST is a generate call; another method on that path is a 404 (verifier, 4623a03).
    expect(
      stubSummary([{ method: 'GET', path: '/api/generate', status: 404, markerSeen: false }]),
    ).toMatchObject({ generate: 0, other: 1 });
  });

  it('rejects when the port is taken, so a real Ollama is never used instead', async () => {
    const { port, address } = await stub();
    // Loopback only: the stub is never reachable from the network (verifier, d3f460f).
    expect(address).toBe('127.0.0.1');
    await expect(stub(port)).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });

  it('keeps the spelling of the Path key on win32 and points the profile variables at the folder', () => {
    const { env, folders } = noCliEnvironment({
      platform: 'win32',
      env: { Path: 'C:\\Users\\USER\\AppData\\Roaming\\npm', SystemRoot: 'C:\\Windows' },
      bin: 'C:\\t\\bin',
      home: 'C:\\t\\home',
    });
    expect(folders).toEqual(['C:\\t\\bin', 'C:\\Windows\\System32', 'C:\\Windows']);
    expect(env).toEqual({
      Path: 'C:\\t\\bin;C:\\Windows\\System32;C:\\Windows',
      USERPROFILE: 'C:\\t\\home',
      HOME: 'C:\\t\\home',
      APPDATA: 'C:\\t\\home\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\t\\home\\AppData\\Local',
    });
    expect(Object.keys(env)).not.toContain('PATH');
    const posix = noCliEnvironment({ platform: 'darwin', env: {}, bin: '/t/bin', home: '/t/home' });
    expect(posix.env).toEqual({ PATH: '/t/bin:/usr/bin:/bin:/usr/sbin:/sbin' });
  });

  it('keeps a real CLI out: VS Code keeps the given PATH, and the models are asked only on it', () => {
    // These two lines are what stop a repeat of step 6's real-CLI start on the Mac (review log,
    // Step 6, T14); they run inside VS Code, so they are pinned as text (verifier, d3f460f).
    const script = readFileSync(
      new URL('../../scripts/smoke-processes.mjs', import.meta.url),
      'utf8',
    );
    expect(script).toContain("...(noCli ? ['--force-disable-user-env'] : []),");
    // The whole line, so the verdict runs exactly in --no-cli (verifier findings at 4623a03).
    expect(script).toContain(
      '    if (noCli) failures.push(...noCliFailures(inside, stub, leftovers));\n',
    );
    expect([...script.matchAll(/noCliFailures\(/g)]).toHaveLength(1);
    // The run refuses to start when a CLI is reachable on the new Path or in the profile folders.
    expect(script).toContain(
      "  if (found.length > 0) throw new Error(`--no-cli: a CLI is reachable (${found.join(', ')})`);\n",
    );
    // A26's ".env text not seen" holds only if the stub looks for the text the workspace's .env
    // holds: the write and the stub's marker are the same constant (verifier findings at 5317b77).
    expect(script).toContain("const ENV_TEXT = 'not-a-real-secret';\n");
    expect(script).toContain(
      "  writeFileSync(join(workspace, '.env'), `API_KEY=${ENV_TEXT}\\n`);\n",
    );
    expect(script).toContain(
      '        stub = await startOllamaStub({ model: defaultOllamaModel(), marker: ENV_TEXT });\n',
    );
    const step = readFileSync(new URL('../smoke/index.ts', import.meta.url), 'utf8');
    expect(step).toContain(
      'const noCliPath = noCli && process.env.PATH === process.env.MAGIPILOT_SMOKE_NO_CLI_PATH;',
    );
    expect(step).toMatch(/const chatModels = noCliPath\s*\n\s*\? \(await api\.chatModelInfo\(\)\)/);
    expect([...step.matchAll(/api\.chatModelInfo\(\)/g)]).toHaveLength(1);
    // Both CLIs' models are counted (the echo models of test mode are not).
    expect(step).toContain(
      '? (await api.chatModelInfo()).filter((model) => /^(claude|codex)-cli\\./.test(model.id)).length\n',
    );
  });

  it('finds a CLI on the Path folders and anything in the profile folder', () => {
    const dir = scratch();
    const bin = join(dir, 'bin');
    const home = join(dir, 'home');
    prepareNoCliFolders({ platform: 'win32', bin, home });
    // T14: on win32 the profile variables point at folders that exist and are empty (verifier
    // findings at c66d457); elsewhere no AppData folder is made.
    expect(readdirSync(bin)).toEqual([]);
    expect(readdirSync(home)).toEqual(['AppData']);
    expect(readdirSync(join(home, 'AppData')).sort()).toEqual(['Local', 'Roaming']);
    expect(readdirSync(join(home, 'AppData', 'Roaming'))).toEqual([]);
    expect(readdirSync(join(home, 'AppData', 'Local'))).toEqual([]);
    const posixBin = join(dir, 'posix-bin');
    const posixHome = join(dir, 'posix-home');
    prepareNoCliFolders({ platform: 'linux', bin: posixBin, home: posixHome });
    expect(readdirSync(posixBin)).toEqual([]);
    expect(readdirSync(posixHome)).toEqual([]);
    expect(cliFilesIn({ platform: 'win32', folders: [bin], home })).toEqual([]);
    writeFileSync(join(bin, 'codex.cmd'), '@echo off\r\n');
    expect(cliFilesIn({ platform: 'win32', folders: [bin], home })).toEqual([
      join(bin, 'codex.cmd'),
    ]);
    // Every extension the guard claims on win32, a native .exe first among them (verifier findings
    // at 5317b77): a separate folder, since a file without an extension is a CLI on Linux too.
    const winBin = join(dir, 'winbin');
    mkdirSync(winBin);
    for (const name of ['claude', 'claude.exe', 'claude.bat', 'codex.exe', 'codex.ps1']) {
      writeFileSync(join(winBin, name), '');
    }
    expect(cliFilesIn({ platform: 'win32', folders: [winBin, bin], home })).toEqual([
      join(winBin, 'claude'),
      join(winBin, 'claude.exe'),
      join(winBin, 'claude.bat'),
      join(winBin, 'codex.exe'),
      join(winBin, 'codex.ps1'),
      join(bin, 'codex.cmd'),
    ]);
    expect(cliFilesIn({ platform: 'linux', folders: [bin], home })).toEqual([]);
    writeFileSync(join(bin, 'claude'), '');
    expect(cliFilesIn({ platform: 'linux', folders: [bin], home })).toEqual([join(bin, 'claude')]);
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    writeFileSync(join(home, '.local', 'bin', 'claude.exe'), 'MZ');
    expect(cliFilesIn({ platform: 'linux', folders: [], home })).toEqual([
      join(home, '.local', 'bin', 'claude.exe'),
    ]);
  });
});

// docs/plans/phase-5-windows.md step 7: once the gates open, a VS Code started by the tests with a
// setting at its default name would find a real, signed-in CLI on the machine (Path or the
// installers' folders, R1), and its start-up probes would run it. Every launcher that uses the fake
// CLI starts VS Code with no CLI reachable.
describe('step 7: no real CLI is reachable from the fake-CLI launchers', () => {
  it('win32: drops every Path folder that holds a CLI, keeps the rest in order, empties the profile', () => {
    const dir = scratch();
    const npm = join(dir, 'npm');
    const git = join(dir, 'git');
    const sys = join(dir, 'sys');
    for (const folder of [npm, git, sys]) mkdirSync(folder);
    writeFileSync(join(npm, 'codex.cmd'), '@echo off\r\n');
    writeFileSync(join(git, 'git.exe'), 'MZ');
    const { env, folders, dropped } = cliFreeEnvironment({
      platform: 'win32',
      env: { Path: [sys, npm, git, ''].join(';'), USERPROFILE: 'C:\\Users\\USER' },
      bin: 'C:\\t\\bin',
      home: 'C:\\t\\home',
    });
    expect(folders).toEqual([sys, git]);
    expect(dropped).toEqual([npm]);
    expect(env).toEqual({
      Path: [sys, git].join(';'),
      USERPROFILE: 'C:\\t\\home',
      HOME: 'C:\\t\\home',
      APPDATA: 'C:\\t\\home\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\t\\home\\AppData\\Local',
    });
    // The key keeps its spelling (R9): a second key PATH would make Node pick one of the two.
    expect(Object.keys(env)).not.toContain('PATH');
    // Every extension the resolver or a shell would take is a CLI file (cliFilesOnPath).
    for (const name of ['claude', 'claude.exe', 'codex.bat', 'codex.ps1']) {
      const folder = join(dir, `w-${name}`);
      mkdirSync(folder);
      writeFileSync(join(folder, name), '');
      expect(
        cliFreeEnvironment({ platform: 'win32', env: { Path: folder }, bin: 'b', home: 'h' })
          .dropped,
      ).toEqual([folder]);
    }
  });

  // POSIX only: a Windows folder holds a drive colon, which is PATH's separator there.
  it.skipIf(process.platform === 'win32')(
    'posix: drops the folders that hold a CLI, puts bin first, and changes only PATH',
    () => {
      const dir = scratch();
      const brew = join(dir, 'brew');
      const usr = join(dir, 'usr');
      mkdirSync(brew);
      mkdirSync(usr);
      writeFileSync(join(brew, 'claude'), '');
      writeFileSync(join(usr, 'git'), '');
      const bin = join(dir, 'bin');
      const { env, folders, dropped } = cliFreeEnvironment({
        platform: 'darwin',
        env: { PATH: `${brew}:${usr}`, HOME: '/Users/USER' },
        bin,
        home: join(dir, 'home'),
      });
      expect(folders).toEqual([bin, usr]);
      expect(dropped).toEqual([brew]);
      expect(env).toEqual({ PATH: `${bin}:${usr}` });
      // A .exe or .cmd is no CLI off Windows: the folder stays.
      writeFileSync(join(usr, 'codex.cmd'), '');
      expect(
        cliFreeEnvironment({ platform: 'linux', env: { PATH: usr }, bin, home: 'h' }).dropped,
      ).toEqual([]);
      // POSIX keys are case-sensitive: an exported lowercase `path` before PATH must not take the
      // override, or PATH would reach VS Code unchanged (verifier findings at fe0b440).
      const both = cliFreeEnvironment({
        platform: 'darwin',
        env: { path: '/nonexistent', PATH: `${brew}:${usr}` },
        bin,
        home: join(dir, 'home'),
      });
      expect(both.dropped).toEqual([brew]);
      expect(both.env).toEqual({ PATH: `${bin}:${usr}` });
      expect({ path: '/nonexistent', PATH: `${brew}:${usr}`, ...both.env }.PATH).toBe(
        `${bin}:${usr}`,
      );
    },
  );

  it('prepares the folders, links node on POSIX, and refuses when a CLI stays reachable', () => {
    const dir = scratch();
    const cli = join(dir, 'cli');
    mkdirSync(cli);
    writeFileSync(join(cli, 'codex'), '');
    const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
    const root = join(dir, 'root');
    const free = prepareCliFreeEnvironment({
      platform: process.platform,
      env: { [pathKey]: cli },
      root,
      execPath: process.execPath,
    });
    expect(free.dropped).toEqual([cli]);
    if (process.platform === 'win32') {
      expect(readdirSync(join(root, 'bin'))).toEqual([]);
      expect(free.env.USERPROFILE).toBe(join(root, 'home'));
      expect(readdirSync(join(root, 'home', 'AppData')).sort()).toEqual(['Local', 'Roaming']);
    } else {
      expect(readdirSync(join(root, 'bin'))).toEqual(['node']);
      expect(readlinkSync(join(root, 'bin', 'node'))).toBe(process.execPath);
      expect(free.env).toEqual({ PATH: join(root, 'bin') });
    }
    // Anything in the profile folder: the launcher must not start VS Code.
    const reused = join(dir, 'reused');
    mkdirSync(join(reused, 'home'), { recursive: true });
    writeFileSync(join(reused, 'home', 'claude.exe'), 'MZ');
    expect(() =>
      prepareCliFreeEnvironment({
        platform: process.platform,
        env: { [pathKey]: '' },
        root: reused,
        execPath: process.execPath,
      }),
    ).toThrow(/^a CLI is reachable \(/);
  });

  it('every launcher that uses the fake CLI passes the environment and keeps its Path', () => {
    // These lines run before or inside VS Code, so they are pinned as text, as in T14.
    const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
    // Each launcher's one call, pinned through its end: only `.env` of the result carries the
    // CLI-free Path and profile folders. Without it (the whole result, or `.folders`), VS Code
    // would get the launcher's own Path and profile, and the launcher's refusal, which checks
    // only the folders it computed, could not see that (verifier findings at c9d7e1c).
    const wholeCall = (source: string, indent: string, root: string, end: string): void => {
      const inner = `${indent}  `;
      expect(source.split('prepareCliFreeEnvironment({').length - 1).toBe(1);
      expect(source).toContain(
        `prepareCliFreeEnvironment({\n${inner}platform: process.platform,\n${inner}env: process.env,\n` +
          `${inner}root: ${root},\n${inner}execPath: process.execPath,\n${indent}}).env${end}\n`,
      );
    };
    const config = read('../../.vscode-test.mjs');
    expect(config).toContain(
      "  launchArgs: [\n    '--disable-workspace-trust',\n    '--force-disable-user-env',\n",
    );
    expect(config).toContain(
      "  env: {\n    ...cliFreeEnv(),\n    MAGIPILOT_TEST: '1',\n    MAGIPILOT_TEST_SYMLINKS: links ? '1' : '0',\n",
    );
    expect(config).toMatch(/return prepareCliFreeEnvironment\(\{\n\s+platform: process\.platform,/);
    wholeCall(config, '  ', 'dir', ';');
    const smoke = read('../../scripts/smoke-processes.mjs');
    expect(smoke).toContain('const cliFree = !realCli && !noCli;\n');
    expect(smoke).toContain("        ...(cliFree ? ['--force-disable-user-env'] : []),\n");
    expect(smoke).toContain('        ...(cliFree ? cliFreeOverrides() : {}),\n');
    expect(smoke).toMatch(/return prepareCliFreeEnvironment\(\{\n\s+platform: process\.platform,/);
    wholeCall(smoke, '  ', 'cliFreeRoot', ';');
    // --leak-control --by-leader stops the watchdog, as --crash-no-watchdog does: with the
    // watchdog alive its sweep removed every grandchild before the check (step 7, first VM run).
    expect(smoke).toContain(
      "        ...(crashNoWatchdog || byLeader ? { MAGIPILOT_SMOKE_STOP_WATCHDOG: '1' } : {}),\n",
    );
    // Whatever its verdict, and when the check throws, --by-leader stops every unmarked
    // grandchild still running, in runVsCode's finally before the temp folder goes (rule 8,
    // verifier findings at fe0b440 and bb056af). It is the only call, and it reads the log
    // tolerantly (loggedGrandchildren, leftovers.test.ts).
    // WIN-CRASH-CLEANUP-1 and plan (f) (Codex round 21): --crash-no-watchdog stops its planted
    // processes again (stopPlantedProcesses), and every folder goes only once nothing planted runs,
    // through the canonical-path guard (removeResidue, removeHostTemp, removeRunRoot).
    expect(smoke).toContain(
      '    stopDecoys(decoys);\n' +
        "    // Whether the run's folders may go: only once no planted process may still run in them.\n" +
        '    let foldersFree = true;\n' +
        "    // --by-leader: this run's unmarked sleepers are stopped whatever happened above, before the\n" +
        '    // folder that holds their executable is removed (rule 8; verifier findings at bb056af).\n' +
        '    if (byLeader) {\n' +
        '      foldersFree = await stopOwnSleepers(\n' +
        "        existsSync(fakeLog) ? loggedGrandchildren(readFileSync(fakeLog, 'utf8')) : [],\n" +
        '      );\n' +
        '    }\n' +
        '    // WIN-CRASH-CLEANUP-1 (round 21): the planted processes again, also after a check that threw\n' +
        '    // before its kill, and waited for.\n' +
        '    if (crashNoWatchdog) {\n' +
        '      foldersFree = (await stopPlantedProcesses(checkCompleted)) && foldersFree;\n' +
        '    }\n' +
        '    if (foldersFree) {\n' +
        "      // A21 (round 19): the negative-control runs' left folders, by literal path, now that the\n" +
        '      // planted processes have stopped; the folder is listed after. Plan (f): through the guard.\n' +
        '      if ((byLeader || crashNoWatchdog) && negativeResidue) {\n' +
        '        const failures = removeResidue(hostTemp, negativeResidue.names);\n' +
        '        for (const failure of failures) console.log(`FAIL ${failure}`);\n' +
        '        if (failures.length > 0) process.exitCode = 5;\n' +
        '      }\n' +
        "      // Round 20 (WIN-RESIDUE-1): then the host's own temp folder; nothing escapes it.\n" +
        '      if (hostTemp?.own) {\n' +
        '        const failures = removeHostTemp(hostTemp);\n' +
        '        for (const failure of failures) console.log(`FAIL ${failure}`);\n' +
        '        if (failures.length > 0) process.exitCode = 5;\n' +
        '      }\n' +
        '      removeRunRoot();\n' +
        '    } else {\n' +
        '      console.log(\n' +
        "        `smoke:processes: the run's folders are kept (${[tempRoot, hostTemp?.dir]\n" +
        '          .filter(Boolean)\n' +
        '          .map((dir) => basename(dir))\n' +
        "          .join(' ')})`,\n" +
        '      );\n' +
        '    }\n' +
        '  }\n' +
        '}\n',
    );
    expect(smoke.match(/\bstopOwnSleepers\(/g)).toHaveLength(2); // the definition and that call
    // A by-leader check that throws exits 4 whatever the finally set before (review of 69e5fb1);
    // since round 21 (WIN-CRASH-CLEANUP-1) a --crash-no-watchdog check too.
    expect(smoke).toContain(
      '  if (byLeader || crashNoWatchdog) {\n' +
        '    // A crash must not exit 1, the code of the expected result: it exits 4.\n' +
        '    try {\n' +
        '      await runVsCode();\n' +
        '    } catch (err) {\n' +
        '      console.log(\n' +
        "        `smoke:processes ${byLeader ? 'leak-control --by-leader' : '--crash-no-watchdog'}: the check did not run (${err instanceof Error ? err.message : String(err)})`,\n" +
        '      );\n' +
        '      process.exitCode = 4;\n' +
        '    }\n' +
        '    return;\n' +
        '  }\n' +
        '  await runVsCode();\n' +
        '}\n',
    );
    const vsix = read('../../scripts/smoke-vsix.mjs');
    expect(vsix).toContain("      '--force-disable-user-env',\n");
    expect(vsix).toMatch(/\.\.\.prepareCliFreeEnvironment\(\{\n\s+platform: process\.platform,/);
    wholeCall(vsix, '      ', "join(tempRoot, 'cli-free')", ',');
    // The spread is the first entry of extensionTestsEnv (after its comment lines).
    expect(vsix).toMatch(
      /\n {4}extensionTestsEnv: \{\n(?: {6}\/\/[^\n]*\n)* {6}\.\.\.prepareCliFreeEnvironment\(\{\n/,
    );
    // A later entry overrides the spread (test-electron merges process.env, then this object), so
    // everything after it is pinned through the closing brace: only the MAGIPILOT_* keys follow
    // (verifier findings at 32ac28a: a later `...process.env` survived every suite).
    expect(vsix).toContain(
      "        root: join(tempRoot, 'cli-free'),\n        execPath: process.execPath,\n" +
        '      }).env,\n      MAGIPILOT_VSIX_ID: id,\n      MAGIPILOT_VSIX_VERSION: pkg.version,\n' +
        '      MAGIPILOT_VSIX_EXTENSIONS_DIR: extensionsDir,\n' +
        '      MAGIPILOT_VSIX_RESULTS: resultsPath,\n    },\n  }).catch(',
    );
    // probe:chat keeps magipilot's defaults (bare names, discovery on), so it gets the same
    // isolation (verifier findings at fe0b440).
    const probe = read('../../scripts/probe-chat.mjs');
    expect(probe).toContain("        '--force-disable-user-env',\n");
    expect(probe).toMatch(/\.\.\.prepareCliFreeEnvironment\(\{\n\s+platform: process\.platform,/);
    wholeCall(probe, '        ', "join(tempRoot, 'cli-free')", ',');
    expect(probe).toContain('      extensionTestsEnv: {\n        ...prepareCliFreeEnvironment({\n');
    // Everything after the spread, through the closing brace (verifier findings at 32ac28a).
    expect(probe).toContain(
      "          root: join(tempRoot, 'cli-free'),\n          execPath: process.execPath,\n" +
        '        }).env,\n        MAGIPILOT_PROBE_LOG: logPath,\n' +
        '        MAGIPILOT_PROBE_RESULTS: resultsPath,\n      },\n    });\n',
    );
    // smoke-processes: the overrides come last but for the two LM model names, so the tail from
    // the --no-cli overrides through the closing brace is pinned whole (verifier findings at
    // 32ac28a: a Path entry after the CLI-free overrides survived every suite).
    expect(smoke).toContain(
      '        ...(noCli ? noCliOverrides() : {}),\n' +
        '        ...(cliFree ? cliFreeOverrides() : {}),\n' +
        '        ...(process.env.MAGIPILOT_SMOKE_LM_CLAUDE\n' +
        '          ? { MAGIPILOT_SMOKE_LM_CLAUDE: process.env.MAGIPILOT_SMOKE_LM_CLAUDE }\n' +
        '          : {}),\n' +
        '        ...(process.env.MAGIPILOT_SMOKE_LM_CODEX\n' +
        '          ? { MAGIPILOT_SMOKE_LM_CODEX: process.env.MAGIPILOT_SMOKE_LM_CODEX }\n' +
        '          : {}),\n' +
        '      },\n    });\n',
    );
    expect(smoke.split('...(cliFree ? cliFreeOverrides() : {}),').length - 1).toBe(1);
  });

  // T11's UNC case (verifier findings at fe0b440): VS Code's main process reads
  // security.allowedUNCHosts from the profile at start-up and hands it to the extension host, so
  // the integration profile allows `localhost`; then only O4 keeps a share's file out.
  it("the integration profile allows the UNC host localhost, so T11's UNC case tests O4", () => {
    const config = readFileSync(new URL('../../.vscode-test.mjs', import.meta.url), 'utf8');
    expect(config).toContain("const SETTINGS = { 'security.allowedUNCHosts': ['localhost'] };\n");
    expect(config).toContain(
      "  launchArgs: [\n    '--disable-workspace-trust',\n    '--force-disable-user-env',\n    `--user-data-dir=${userDataDir()}`,\n  ],\n",
    );
    expect(config).toMatch(
      /writeFileSync\(join\(user, 'settings\.json'\), `\$\{JSON\.stringify\(SETTINGS, null, 2\)\}\\n`\);/,
    );
  });
});
