# Changelog

All notable changes to Magipilot are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.0.1] - search terms

- More Marketplace search terms: copilot chat, claude, gpt, agent mode, commit message, local llm and byok.

## [1.0.0] - Windows support

- **Out of preview.** The Marketplace no longer marks Magipilot as a preview. The README names the platforms it was tested on.

### Windows

- **The Claude Code and Codex CLI backends now run on Windows:** inline completions and the chat models. Tested on Windows 11 on ARM64 with Claude Code 2.1.322, Codex CLI 0.167.2 and VS Code 1.146: inline completions from both CLIs, both CLIs' chat models through VS Code's language model API (not in the Copilot Chat window), and that no CLI process outlives VS Code when it closes. That no process outlives a crash of VS Code's extension host was tested with a stand-in CLI, not with the real CLIs. Windows on x64 is not tested.
- **Tool calling on Windows.** With `magipilot.chat.toolCalling` on, the Claude (CLI) and Codex (CLI) models now work in agent mode and inline chat on Windows too. Magipilot reads each terminal command three ways, as PowerShell, as cmd and as a POSIX shell, and replaces the result when any reading names an excluded file. So more terminal results are replaced than on macOS and Linux; the README lists the cases. While `magipilot.exclude` holds a pattern, the results of Copilot Chat's tools that return terminal output without a command line are always replaced. In a very long agent session, a limit on file lookups can run out; every tool result of the request is then replaced, and a new chat helps. Tool calling on Windows was tested on Windows 11 on ARM64 with Claude Code 2.1.332 and Codex CLI 0.170.0 in the Copilot Chat window. When each CLI ran a terminal command that printed an excluded file, the model got an empty result.
- **Finding the CLIs.** `magipilot.claude.path` and `magipilot.codex.path` take `claude` or `codex`, the full path of `claude.exe` or `codex.exe`, or the full path of the `.cmd` that npm installs. No script is ever run, and a path on a network share is refused. Without a setting, Magipilot looks on `Path` and in `%USERPROFILE%\.local\bin`, where Claude Code's installer puts `claude.exe`.
- **Codex's sandbox.** On Windows Magipilot does not rely on Codex's sandbox. Whether Codex applies one there was not tested. The tool check is the protection.
- **Upgrading on Windows.** Before, Magipilot used only local backends on Windows. Now it checks for the two CLIs at start-up, and shows up to two warnings: a "was not found" warning for each CLI that is not installed.
- **Chat is refused when the exclude filter cannot be complete.** While `magipilot.exclude` holds a pattern, a chat request is not sent when the chat filter cannot know every line of the excluded files; the chat shows the cause and what to do. The default patterns count, so this reaches every Windows user who has not emptied `magipilot.exclude`. Commit-message requests to these models are refused in the same cases. The causes include a workspace folder that holds a link leading out of it, a link to a folder inside it (a junction, an `npm link`, pnpm's folder links), links in a loop or a link Magipilot cannot judge; any link, while `search.followSymlinks` is off for that folder; a workspace on a network share or a WSL folder; a folder with more than 36 000 folders or 320 000 entries below it; and an excluded file Magipilot cannot read. Turning `search.followSymlinks` off does not avoid it. The refusal is an error in the chat, not a third warning.
- **Magipilot no longer searches a folder that holds a link out of itself while `search.followSymlinks` is `true` for it**, so that VS Code's search does not follow the link to another machine on Magipilot's behalf. That folder gets no content index and is not watched. While any folder is left out this way, a binary attachment that Copilot Chat names only by its file name is removed, in every folder of the workspace. While `search.followSymlinks` is `false` for a folder, Magipilot still searches and watches it, since VS Code's search then follows no link; any link in it still refuses chat (above), and such binary attachments are removed as before. Still open: a workspace folder, a document or a path on a mapped drive letter is reached before Magipilot can see it is a share, and VS Code's own Quick Open and text search, and other extensions, still follow such links.
- **Workspaces on a network share or a WSL folder** get no chat (above) and no import context for inline completion. Inline completion is off for a document whose real path is on a share.
- **Not checked:** folders synced by OneDrive or another cloud client, remote windows (WSL, SSH, Dev Containers) and managed machines.
- **Exclude patterns:** on Windows, `\` is a folder separator like `/`, in patterns and in paths.

### A check of Copilot Chat on new VS Code versions

- `npm run compat:copilot` checks what Copilot Chat sends to Magipilot on a VS Code build: an open file, an attached file, an open and an attached excluded file, and, in agent mode, a file read through Copilot Chat's own read-file tool, through Copilot Chat's own interface in an isolated profile. A fake CLI stands in for Claude Code, so no quota is spent; Copilot Chat itself needs a GitHub session. It fails when a file that should reach the CLI is dropped, when an excluded file reaches it, when the file read in agent mode does not come back with its content or its content does not reach the CLI, or when the shape of Copilot Chat's request changes; it ends `INCONCLUSIVE` when Copilot Chat has no session. The results hold classes and yes/no values, never text.
- A daily workflow downloads the newest stable and Insiders builds, names the VS Code and Copilot Chat versions, runs the integration tests on that exact build and tries the check. It fails, as a reminder, when a new VS Code minor version, a new Copilot Chat or a change to Magipilot's source has not been checked with a session yet.
- Every GitHub Action in the repository's workflows is now pinned to a full commit, with its release in a comment, so a moved tag cannot change what a workflow runs.
- The integration tests now include a contract test of the language model API on the version they run, and can run on a chosen VS Code version or executable.
- **Recorded late: the active file in Ask requests.** Copilot Chat can name the active editor's file `file:<name>`, a label rather than a file URI. Read as a URI, that id named no existing file, so Magipilot's exclusion check removed the active file from every Ask request; this was seen on VS Code 1.144. A label id is now read as a file name. The fix shipped earlier without an entry here.

### Codex without its own tools

- **Fixed: Codex kept tools of its own.** Magipilot said the CLIs run without tools. For Codex that was not true, in 0.2.0 and earlier: Codex's model list turns on built-in tools that Magipilot's flags did not remove. One of them could reach the internet; under Magipilot's own arguments it opened `https://example.com`. Codex refused a file write in our tests, and there was no shell tool. Nothing shows this tool was used in a real chat, but Magipilot kept no record that would show it.
- Each Codex request now gets a private copy of the model list, for the one model, with the tools taken out. Before the request, Magipilot asks Codex which tools the model would get. If the answer is not "none", or Codex cannot answer, the request stops with an error. This adds about 0.25 s to a request. The check cannot see a tool that appears only after sign-in. So a run whose output shows one of Codex's own tools at work (web search, a sub-agent, an MCP tool, a shell command or a file change) is also stopped, and its answer is not used.
- **A Codex update can now stop Codex in Magipilot** until Magipilot is updated, with a clear message. This is on purpose: a request that cannot be shown to run without tools does not run.
- **Agent steps cost less.** Without those tools, the model no longer spends a model turn on them first. Measured with `gpt-6-luna` at its default effort: the first step fell from 45 818 to 18 954 input tokens, later steps by 17 %, and Ask by 32 %.
- `npm run cli:verify -- --only isolation` checks all of this on a new Codex version. The `chat` log line now shows the effort of a request, and `bench:tools` runs Codex at the model's default effort.

### Cheaper agent steps with Claude (CLI)

- In tool mode, Copilot Chat's instructions and tool list now go to Claude in a private temporary file, so that they are read from the prompt cache from the second step on. In a real run, 93 % of a second step's input came from the cache, where every step used to write about 25 000 tokens again. The file is deleted when the call ends.
- Claude no longer loses an API call on a first step. It used to try a listed tool natively, and it sometimes gave up there. On a 208 000-character prompt, a first step fell from 124 000 to 62 000 input tokens and from 4.8 s to 3.1 s.
- The `chat` line of the Magipilot output now shows a tool-mode call's input and cached tokens.

### Codex in agent mode

- With `magipilot.chat.toolCalling`, the Codex (CLI) models now work in Copilot Chat's agent mode and inline chat. Before, Codex answered that it had no tools. Magipilot now ends its tool-mode prompt with one fixed sentence that repeats how to ask for a tool.
- Measured with `gpt-6-luna`: Copilot Chat's read tool was called in 15 of 16 agent-mode runs, at prompts of 72 000 and 207 000 characters. Other Codex models and long agent work are not measured.

### A switch for the chat models

- `magipilot.chat.enabled` and the commands **Magipilot: Turn Chat Models Off** and **Magipilot: Turn Chat Models On**. While off, no Claude (CLI) or Codex (CLI) model is listed in Copilot Chat and Magipilot starts no CLI for chat; a running request ends.
- The status bar item's tooltip says that it switches inline completion only.

### The model card

- A model's card shows the CLI's own one-line description of the model (Claude Code's and Codex's), in place of a long technical text.
- A line on the card says that requests are billed to your Claude Code or Codex sign-in, not to Copilot. Magipilot shows no prices: VS Code's price rows are in Copilot credits.
- The description of the full context size names each part of the window that is kept: for Claude Code's instructions, for Magipilot's conversion of the chat and, for Codex, the 5 % Codex leaves free.
- A model list that only gains descriptions no longer refuses a message that is being prepared.

### A dead Codex sign-in

- When Codex can no longer refresh its ChatGPT sign-in, Magipilot now says that the Codex CLI is not logged in and that `codex login` fixes it. Before, it said only "The Codex CLI failed." As with a missing sign-in, inline completion pauses Codex for 60 seconds.

### Documentation

- A README section on skills and agents: Copilot Chat's agent mode uses Claude-format skills and agents with the Claude (CLI) models when tool calling is on; where they are read from, how to add Codex's skills folder, and what each listed skill costs per agent step.
- A README section that compares the ways to use Claude Code and Codex in VS Code, and what each one bills.

## [0.2.0] - Linux support

### Linux

- Magipilot is tested on Linux (Ubuntu 24.04). The tests covered:
  - inline completions from Ollama and the Claude Code CLI;
  - the Claude (CLI) chat models, through VS Code's language model API;
  - process clean-up when VS Code closes or crashes.
- The Codex CLI backend is not tested on Linux yet.
- CI runs the integration tests and the process clean-up check on Linux too.
- `npm run package:check` says when `unzip` is missing.

## [0.1.2] - author links

### Documentation

- The README's Author section links to the author's LinkedIn profile.

## [0.1.1] - on the Visual Studio Marketplace

### Documentation

- Magipilot is on the Visual Studio Marketplace: search for **Magipilot** in the Extensions view.
- A note in the README that your Claude or ChatGPT plan's terms apply when you use the CLI backends, with links to Anthropic's and OpenAI's guidance.
- The author's name is spelled Celal Akcelik.

## [0.1.0] - first public release

### Inline completions

- Ghost-text suggestions while you type, from Ollama (default), OpenAI-compatible servers (llama.cpp, LM Studio), the Claude Code CLI or the Codex CLI, with a fallback backend.
- Fill-in-the-middle templates for Qwen, DeepSeek Coder, Codestral and StarCoder, and a custom template.
- Signatures of locally imported TypeScript, JavaScript and Python files in the prompt (`magipilot.inline.importSignatures`).
- A completion cache, `Alt+\` to ask for a suggestion, and a status bar switch.

### Chat models in Copilot Chat

- **Claude (CLI)** and **Codex (CLI)** in Copilot Chat's model picker, discovered from the installed CLIs without a model call (`magipilot.chat.discoverModels`).
- An **Effort Level** for every model that reports one (Claude: Auto, Low … Max; Codex: Low … Max, Ultra).
- An honest **Context Size** per model: the part of the CLI's window Magipilot can use. You can choose a smaller size (128K or 200K); older exchanges are then left out, and the status bar says how many.
- `magipilot.chat.contextWindowLimit` caps every model's window; `magipilot.chat.codex.maxContextWindow` gives Codex models their largest window.
- Commit messages through a Magipilot model: **Magipilot: Use for Commit Messages**.

### Agent mode and inline chat (opt-in)

- With `magipilot.chat.toolCalling`, the Claude (CLI) models work in agent mode and inline chat (`Ctrl+I`/`Cmd+I`).
- Copilot Chat runs the tools, with its own confirmations. The CLIs still have no tools of their own.

### Privacy and security

- **The CLIs run isolated:** without tools, in an empty temporary folder, and without your own CLI configuration.
- **`magipilot.exclude` keeps files out of every prompt:** inline completions, chat attachments, tool calls and results, and commit-message diffs.
- **No telemetry.** The logs contain no prompt content unless `magipilot.log.debugContent` is on.
- **In untrusted workspaces and on Windows,** only local backends are used.

### Other

- Clear notifications when a CLI is missing, not logged in, at its usage limit, or past its context window.
- **Magipilot: Show Stats** and **Magipilot: Reset Stats**: local statistics, kept in memory only.

[Unreleased]: https://github.com/celalakcelikk/magipilot/compare/v1.0.1...HEAD
[1.0.1]: https://github.com/celalakcelikk/magipilot/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/celalakcelikk/magipilot/compare/v0.2.0...v1.0.0
[0.2.0]: https://github.com/celalakcelikk/magipilot/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/celalakcelikk/magipilot/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/celalakcelikk/magipilot/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/celalakcelikk/magipilot/releases/tag/v0.1.0
