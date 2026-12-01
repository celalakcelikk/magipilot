# Contributing to Magipilot

Thank you for helping. Bug reports, ideas and pull requests are all welcome. For a larger change, please open an issue first so we can agree on the approach.

## Setup

- **Node** `^22.13.0 || ^24.0.0 || >=26.0.0`. This is the range every dev tool supports: ESLint 10 needs 22.13 or later, vitest 5 excludes 23 and 25, and the VS Code test tools need 22 or later.
- **VS Code 1.140 or newer.**
- **Optional,** for the backends you work on: [Ollama](https://ollama.com), the Claude Code CLI, the Codex CLI.
- **On Linux:** without a display, run `test:integration` and `smoke:*` under Xvfb (`xvfb-run -a npm run test:integration`), as CI does.
- **On Windows:** [Git for Windows](https://gitforwindows.org), and Developer Mode (Settings › System › For developers) so that the tests can create symbolic links. Without it, the tests that need a link are skipped by name; with `MAGIPILOT_REQUIRE_SYMLINKS=1` they fail instead. The benchmark scripts, `smoke:chat`, `smoke:agent` and `smoke:skills` do not run on Windows: each prints one line and exits 1.

```
npm install
npm run build
code --extensionDevelopmentPath="$PWD"   # starts VS Code with the extension loaded
```

## Commands

| Command                    | What it does                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------------- |
| `npm run build` / `watch`  | Bundles `src/` into `dist/extension.js` with esbuild                                           |
| `npm run typecheck`        | `tsc --noEmit`                                                                                 |
| `npm test`                 | Unit tests (vitest, `test/unit/`)                                                              |
| `npm run test:win32paths`  | The pure path tests again with Windows path rules, so that they can fail on macOS and Linux    |
| `npm run test:integration` | Integration tests inside VS Code (`@vscode/test-cli`, `test/integration/`), with a fake CLI    |
| `npm run lint` / `format`  | ESLint and Prettier                                                                            |
| `npm run package`          | Builds the `.vsix`                                                                             |
| `npm run package:check`    | Checks the `.vsix`: only the allowed files, at most 1 MiB, the production bundle, a valid icon |
| `npm run smoke:vsix`       | Installs the `.vsix` into a test VS Code and checks that it activates (no CLI call)            |
| `npm run smoke:processes`  | Opens and closes VS Code with a fake `claude`, and checks that no process is left behind       |

**These commands call the real CLIs and use your quota:**

| Command                                                   | What it does                                                                                                                        |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `npm run cli:verify`                                      | Checks the installed Claude Code and Codex CLI flags against their `--help` and real calls                                          |
| `npm run bench`                                           | Measures backend latency (`-- --only <rows> --samples N --out <file>`)                                                              |
| `npm run smoke:chat`                                      | Runs Copilot Chat with the real CLIs in an isolated VS Code profile                                                                 |
| `node scripts/smoke-processes.mjs --real`, `--real-codex` | Inline completions from the real Claude or Codex CLI (about 5 calls), then no process may outlive VS Code                           |
| `node scripts/smoke-processes.mjs --lm`                   | One chat request each to a Claude and a Codex model through VS Code's language model API (2 calls), with the models discovery finds |

Run `node esbuild.mjs --tests` before the `smoke-processes.mjs` commands.

### Copilot Chat on new VS Code versions

`npm run compat:copilot` checks what Copilot Chat sends to Magipilot. It calls no CLI and uses no quota, but **Copilot Chat needs a GitHub session**, so it runs on a machine where you are signed in to GitHub in VS Code.

- It downloads a VS Code build through `@vscode/test-electron` (from Microsoft's update server; Copilot Chat ships inside that download) and opens it with an isolated profile and a fake `claude`.
- Through Copilot Chat's own interface it asks five questions: about an open file, an attached file, an open `.env`, an attached file under `secrets/`, and one in agent mode, where the fake CLI asks Copilot Chat's read-file tool for a file that no question names and no editor shows.
- It passes when the open and the attached files reach the CLI, the excluded files do not, the file read in agent mode comes back with its content and that content reaches the CLI, and the shape of each request matches `test/fixtures/copilot-shape/accepted.json`. The shape holds classes only (part kinds, attachment id kinds, option keys), never text. The results go to `.bench/compat-copilot.json`.
- It prints `compat:copilot PASS` (exit 0), `FAIL` (exit 1) with the reasons, or `INCONCLUSIVE` (exit 2) when Copilot Chat logs that it has no session. `INCONCLUSIVE` is never a pass: restart VS Code, sign in to GitHub inside the test window if it asks, and run it again. A run in which Copilot Chat starts with anonymous access fails: the check runs with your session or not at all.
- When Copilot Chat starts slowly, the first question can take up to 15 minutes to arrive.
- `-- --vscode <stable|insiders|x.y.z|commit>` checks another build (default `stable`). A `PASS` on `stable` records the checked VS Code, Copilot Chat and source fingerprint in `accepted.json`, when they changed and the source is committed.
- A changed shape fails the run, and so does a run before any shape is accepted (`no accepted shape`). After you have read the change: run the check twice, then `npm run compat:copilot -- --accept`, which takes the shapes when the two runs agree and ran the same stable build. Commit `accepted.json` with a note on why.
- `node scripts/compat-version.mjs` prints the VS Code and Copilot Chat versions of a build (`--json` for all values). `node scripts/compat-version.mjs --check-pending` tells whether the stable VS Code, its Copilot Chat or Magipilot's source changed since the last recorded `PASS`; run it before you publish a change to `src/`.
- A daily workflow, `.github/workflows/compat.yml`, resolves the newest stable and Insiders builds once, names their VS Code and Copilot Chat versions, and runs the integration tests and this check on that exact build. A runner has no GitHub session, so the check ends `INCONCLUSIVE` there. The stable job then fails with `live check pending …` while a new VS Code minor version, Copilot Chat or source change has no recorded `PASS`; run the check where you are signed in and publish the updated `accepted.json` to clear it. A failure on Insiders only warns.
- Every action in `.github/workflows/` is pinned to a full commit SHA, with its release in a comment (`uses: actions/checkout@<sha> # v7.0.1`). To update one, pin the commit that the major tag in use points to (`v7`, or `v8` for `download-artifact`: `gh api repos/<owner>/<repo>/git/ref/tags/<major>`; for an annotated tag, follow it through `git/tags/<sha>`). In the comment, put the newest `vX.Y.Z` release tag of the same major whose commit equals that SHA. Change the SHA and the comment together.

`smoke:*` and `probe:chat` start VS Code themselves and do not work while `ELECTRON_RUN_AS_NODE` is set: VS Code would take the workspace path for a script. Inside a VS Code terminal, run them as `env -u ELECTRON_RUN_AS_NODE npm run …`.

## Layout

```
src/
  extension.ts          activation, registration
  core/backends/        the Backend interface and the Ollama, OpenAI-compatible, Claude and Codex backends
  core/process/         spawning, timeouts, cancellation, the warm pool
  core/context/         prefix and suffix, snippets, the exclude list
  core/prompt/          FIM templates and completion prompts
  features/inline/      the inline completion provider
  features/chat/        the Copilot Chat model provider and message conversion
  ui/                   status bar and log
test/
  unit/                 vitest
  integration/          tests inside VS Code
  fixtures/             real CLI output, used by the parsers' tests
```

## Security rules

Every change must keep these. A pull request that breaks one will not be merged.

1. **CLIs run without tools, in an empty temporary folder.** Use `claude --tools ""`. For Codex, use the tool-free catalog and its check, and pass `-s read-only` as well; on Windows that flag is not a protection. Never use the user's workspace as the working directory.
2. **Model output is never executed** (no `eval`, shell or task). It is only inserted as text.
3. **The extension never writes files itself.** File changes go through Copilot Chat's own mechanism.
4. **The CLIs' auth and token files are never read, copied or logged.**
5. **Network access goes only to endpoints the user configured.** No telemetry.
6. **Files matched by `magipilot.exclude` never enter a prompt**, including while snippets are collected.
7. **Logs contain no prompt content.** Only metadata is logged (backend, duration, token or character counts). Content may be logged only while the debug setting is on.
8. **Every spawned process can be killed** by cancellation and by timeout. No process may be left behind after `deactivate`.

## Code rules

- **TypeScript in strict mode.** Code, comments, commit messages and pull request descriptions are in English.
- **Features talk to backends only through the `Backend` interface** (`src/core/backends/types.ts`). No backend-specific `if` in feature code. Explain a change to the interface in the pull request before making it.
- **Pure logic stays independent of the `vscode` module** (post-processing, context, templates, parsers), so that vitest can test it.
- **Errors:** show the user a clear notification, and write the details to the output channel.
- **CLI flags come from the installed version's `--help`,** not from memory.
- **Parsers are tested with real CLI output** in `test/fixtures/`. Update the fixture when a CLI version changes its output.
- **Codex's stdin is always written and closed;** otherwise the process waits forever.
- **Runtime dependencies stay minimal.** Explain a new one in the pull request.

## Pull requests

- `npm run lint`, `npm run typecheck` and `npm test` pass, and new logic has unit tests.
- Add an entry under "Unreleased" in [CHANGELOG.md](CHANGELOG.md) for a user-visible change.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, …).
- For a change that affects speed, include `npm run bench` results from before and after.

## Reporting bugs

Please use the bug report form and include:

- the versions;
- the steps to reproduce;
- the output of **Magipilot: Show Log**. It contains no prompt content unless `magipilot.log.debugContent` is on.

For security issues, see [SECURITY.md](SECURITY.md).
