import * as vscode from 'vscode';
import {
  BackendRegistry,
  type BackendSettings,
  type OpenAiCompatMode,
} from './core/backends/registry';
import type { Backend, BackendId } from './core/backends/types';
import { CompletionCache } from './core/cache';
import type { Effort } from './core/process/cliArgs';
import type { FimFamily } from './core/prompt/fimTemplates';
import { cliFoldersLeftLog, cliLeakLog } from './core/process/leakLog';
import { cliNotStartedLog } from './core/process/notStartedLog';
import { ProcessRegistry, type StartedLeader, type TreeKillCounts } from './core/process/runner';
import {
  COMMIT_ROUTING_COMMAND,
  migrateUtilityModels,
  useForCommitMessages,
} from './features/chat/commitRouting';
import type { ExcludedContent } from './features/chat/contentGuard';
import { invalidatesIndex, patternsSet } from './features/chat/coverage';
import { ExcludedContentIndex } from './features/chat/excludedIndex';
import type { PathKind } from './features/chat/messages';
import {
  CHAT_OFF_MESSAGE,
  ChatProvider,
  type ChatRecord,
  type ChatSettings,
} from './features/chat/provider';
import type { ShapeRecord } from './features/chat/requestShape';
import {
  toolInputVerdicts,
  toolValueExcluded,
  type ReaderFault,
  type ToolInputRequest,
} from './features/chat/toolInput';
import { ModelDiscovery, type DiscoveredModel } from './features/chat/modelDiscovery';
import {
  probeClaudeModels,
  probeClaudeWindow,
  probeCodexModels,
} from './features/chat/modelProbes';
import { ClaudeWindows } from './features/chat/modelWindows';
import { assumedWindow, vendorOf } from './features/chat/models';
import { ACCEPT_COMMAND, InlineProvider } from './features/inline/provider';
import { platformExcludeOptions } from './core/context/exclude';
import { NODE_FOLDER_FS, NODE_ORACLE_FS } from './core/context/nodeLinkFs';
import { createPathOracle, resolveAttachmentNames } from './core/context/pathOracle';
import type { InlineSettings } from './features/inline/rules';
import { Metrics } from './metrics';
import { EchoChatProvider, type EchoRequestSize } from './spike/echoProvider';
import { ProbeLog } from './spike/probeLog';
import { DEFAULT_IMPORT_OPTIONS, ImportContext } from './core/context/importContext';
import { NodeImportFs } from './features/inline/importFs';
import { Log } from './ui/log';
import { StatsPanel } from './ui/statsPanel';
import { StatusBar, type InlineState } from './ui/statusBar';

/** Per-request limit for CLI inline completions. */
const CLI_TIMEOUT_MS = 30_000;
const TOGGLE_COMMAND = 'magipilot.toggleInline';
/** The chat models' switch (phase-6-chat-switch.md D2). */
const CHAT_OFF_COMMAND = 'magipilot.turnChatModelsOff';
const CHAT_ON_COMMAND = 'magipilot.turnChatModelsOn';

/** Returned by activate() only when MAGIPILOT_TEST=1 (integration tests, docs/plans/phase-1.md §4.5). */
export interface TestApi {
  setBackendOverride(backend: Backend | undefined): void;
  provider: InlineProvider;
  metrics: Metrics;
  /** The host-death guard (D13); started with the first CLI process. */
  watchdogPid(): number | undefined;
  /** Every process group the CLI registry has started (smoke ownership, phase-5-linux D7). */
  startedGroups(): number[];
  /** win32: every leader the CLI registry has started, with its start-time window (L9, I6). */
  startedLeaders(): StartedLeader[];
  /** How many warnings Magipilot has shown (L9; -1 when they cannot be counted). */
  warningCount(): number;
  /**
   * D4a (docs/plans/phase-5-windows.md, step 7b): the CLI registry's tree kills requested after
   * this call take the synchronous path; one-way (the smokes' --d4a).
   */
  forceSyncTreeKill(): void;
  /** D4a: the CLI registry's path witness (the gate in force and the tree kills per path). */
  treeKills(): TreeKillCounts;
  statusState(): InlineState;
  /** Meta-only records of chat requests (no content). */
  chatRecords(): readonly ChatRecord[];
  /**
   * The shape of each chat request as Copilot sent it, echo models included (compat check D1):
   * classes, the scenario question, marker yes/no values and the tool pairing; no content.
   */
  requestShapes(): readonly ShapeRecord[];
  chatInFlight(): number;
  /** Parts the running chat request has streamed so far (a count, no content). */
  chatPartsInFlight(): number;
  /** Drops the content-net index so the next chat request rebuilds it (tests create files). */
  invalidateExcludedIndex(): void;
  /**
   * P16 (A20, A43): the meta of each `exclude index` line logged in this session, in order (counts
   * and flags only, never a path or a line; rule 7), `linkRefused` and `discoveryCut` included.
   */
  excludeIndexEvents(): readonly Record<string, unknown>[];
  /**
   * WIN-INDEX-CONTROL-RACE-1 (round 22): each drop or invalidation of the content-net index in this
   * session, in order: its source (fixed words), the epoch it starts and the index clock's reading
   * (meta only, never a path; rule 7). Each `excludeIndexEvents()` entry names its build's epoch.
   */
  excludeIndexInvalidations(): readonly Record<string, unknown>[];
  /**
   * Round 22: names the barrier file whose watcher events `excludeIndexInvalidations()` marks with
   * `probe: true` (matched by file name, letter case ignored; the path is never recorded), or none.
   */
  setExcludeIndexWatchProbe(name: string | undefined): void;
  /**
   * P16, "Content coverage under Y" (round 14): the meta of each `chat refused` line logged in this
   * session, in order (the fixed reason words only; rule 7).
   */
  chatRefusedEvents(): readonly { reasons: readonly string[] }[];
  /**
   * P16 (A43): whether the tool-input checker of a chat request over the current content-net index
   * counts `value` (not a command line) as excluded. The A20 case asks the checker directly whether
   * a wildcard path fails closed.
   */
  toolInputExcluded(value: string): Promise<boolean>;
  /** Keys of the hidden-model notices shown in this session (phase-3-errors AC5). */
  chatHiddenNotices(): readonly string[];
  /** HTML of the open `Show Stats` panel, or undefined while it is closed. */
  statsHtml(): string | undefined;
  /** The chat models as the provider declares them (capabilities included; phase-4-tools AC1). */
  chatModelInfo(): Promise<vscode.LanguageModelChatInformation[]>;
  /** Sizes of the requests the echo models received (phase-4-tools T10a; meta only). */
  echoRequestSizes(): readonly EchoRequestSize[];
  /** CLI calls the chat provider started (phase-4-tools inspection P4T-I003). */
  chatCliCallsStarted(): number;
  /** CLI requests refused for a tool the test forbids (smoke:agent --profile-dir, WIN5C-009). */
  chatForbiddenToolRefusals(): number;
  /**
   * Phase-5c Z14: the reader fault of the next chat requests' tool-input composition (Windows
   * only; undefined clears it), and every OutputChannel line written in this session.
   */
  setReaderFault(fault: ReaderFault | undefined): void;
  logLines(): readonly string[];
  /** Phase-5c Z15: the CLI registry's leak audit (`ProcessRegistry.auditLeaks`). */
  auditLeaks(): Promise<number[]>;
  /**
   * Import signatures' timing (phase-3-context P5): each file-system operation waits `delayMs`;
   * the deadlines default to the production values.
   */
  setImportTiming(timing: {
    delayMs: number;
    deadlineMs?: number;
    dependencyCheckMs?: number;
  }): void;
  /**
   * Exclusion faults for the next chat requests (phase-4-hardening.md AC5): the content-net index
   * fails, or the exclusion settings change on every read. `holdMs` delays the index read, so a
   * test can change settings while a request is prepared; `refreshAfterIndex` changes them right
   * after it (inspection P4CTX-I002); `holdModelsMs` delays model discovery, which a request may
   * wait for (re-inspection P4CTX-I003).
   */
  setExclusionFaults(faults: {
    indexFails?: boolean;
    unstable?: boolean;
    holdMs?: number;
    refreshAfterIndex?: boolean;
    holdModelsMs?: number;
  }): void;
  /** Forgets the provider's latest model list without a change event (P4CTX-I003 test). */
  forgetChatModels(): void;
  /**
   * Reports changed model information, as discovery or a window read does (P4PICK-I003 test);
   * `mayShrink` false as for a change in descriptions only (phase-6-model-card.md C5).
   */
  notifyModelsChanged(mayShrink?: boolean): void;
  /** Forgets the discovered model lists, stored ones too (phase-4-models.md tests). */
  clearDiscoveredModels(): Promise<void>;
  /** The latest model-discovery events: CLI, count or failure kind, duration (meta only). */
  discoveryEvents(): readonly object[];
  /** The notices remembered as shown once per installation (P4M-I004). */
  discoveryNotices(): readonly string[];
  /**
   * Forgets Claude's context windows, stored ones too, after the running reads end
   * (phase-4-context.md tests).
   */
  clearWindows(): Promise<void>;
  /** The latest window-read batches: models asked, windows, failures, duration (meta only). */
  windowEvents(): readonly object[];
  /** Runs the utility-setting migration of phase-4-context.md G2 again (tests). */
  migrateUtilityModels(): Promise<{ rewritten: string[]; reported: string[] }>;
  /**
   * Sends one request to a Magipilot model with a picker configuration, as VS Code does after a
   * "Thinking effort" choice (phase-4-effort.md E2, inspection P4E-I001); returns the text parts.
   */
  chatRequestWithConfiguration(
    modelId: string,
    configuration: Record<string, unknown>,
    text: string,
    tools?: readonly vscode.LanguageModelChatTool[],
    /** Replaces fields of the model information, as a stale copy in VS Code would (P4CTX-I002). */
    info?: { maxInputTokens?: number },
  ): Promise<string[]>;
  /**
   * Sends a whole conversation to a Magipilot model with a picker configuration, as Copilot Chat
   * does (phase-4-sizes.md P3); returns the text parts.
   */
  chatConversation(
    modelId: string,
    configuration: Record<string, unknown> | undefined,
    turns: readonly ConversationTurn[],
    tools?: readonly vscode.LanguageModelChatTool[],
  ): Promise<string[]>;
  /** The last notice about messages left out for a chosen context size (phase-4-sizes.md S9). */
  lastChatNotice(): string | undefined;
  /**
   * Sends one user turn to a model as VS Code listed it earlier, also after the list changed
   * (phase-6-chat-switch.md D4); the error message, or undefined when it was answered.
   */
  chatRequestAs(
    model: vscode.LanguageModelChatInformation,
    text: string,
  ): Promise<string | undefined>;
  /** The messages the chat switch and the commit-message command showed while off (D2, D6). */
  chatSwitchNotices(): readonly string[];
}

/** A turn for `TestApi.chatConversation`: text, or a tool call or its result (tests only). */
export type ConversationTurn =
  | { role: 'user' | 'assistant'; text: string }
  | { role: 'assistant'; toolCall: { callId: string; name: string; input: object } }
  | { role: 'user'; toolResult: { callId: string; text: string } };

/** The VS Code message for a test turn. */
function conversationMessage(turn: ConversationTurn): vscode.LanguageModelChatMessage {
  if ('toolCall' in turn) {
    const { callId, name, input } = turn.toolCall;
    return vscode.LanguageModelChatMessage.Assistant([
      new vscode.LanguageModelToolCallPart(callId, name, input),
    ]);
  }
  if ('toolResult' in turn) {
    return vscode.LanguageModelChatMessage.User([
      new vscode.LanguageModelToolResultPart(turn.toolResult.callId, [
        new vscode.LanguageModelTextPart(turn.toolResult.text),
      ]),
    ]);
  }
  return turn.role === 'user'
    ? vscode.LanguageModelChatMessage.User(turn.text)
    : vscode.LanguageModelChatMessage.Assistant(turn.text);
}

let processes: ProcessRegistry | undefined;
let backends: BackendRegistry | undefined;
let chat: ChatProvider | undefined;
// Set only through the test API (setReaderFault, Z14).
let readerFault: ReaderFault | undefined;

function config(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('magipilot');
}

function inlineSettings(): InlineSettings {
  const c = config();
  return {
    enabled: c.get('inline.enabled', true),
    mode: c.get<'auto' | 'manual'>('inline.mode', 'auto'),
    debounceMs: c.get<number | null>('inline.debounceMs', null),
    maxPrefixChars: c.get('inline.maxPrefixChars', 3000),
    maxSuffixChars: c.get('inline.maxSuffixChars', 1000),
    maxLines: c.get('inline.maxLines', 8),
    maxFileSizeKb: c.get('inline.maxFileSizeKb', 1024),
    importSignatures: c.get('inline.importSignatures', true),
    exclude: excludePatterns(),
    disabledLanguages: c.get<string[]>('disabledLanguages', ['plaintext', 'markdown']),
  };
}

function backendSettings(): BackendSettings {
  const c = config();
  return {
    inlineBackend: c.get<BackendId>('inline.backend', 'ollama'),
    fallbackBackend: c.get<BackendId | 'none'>('inline.fallbackBackend', 'none'),
    claude: {
      path: c.get('claude.path', 'claude') || 'claude',
      inlineModel: c.get('claude.inlineModel', 'haiku'),
      effort: c.get<Effort>('claude.effort', 'low'),
      warmPoolSize: Math.max(0, c.get('claude.warmPoolSize', 1)),
      disableNonessentialTraffic: c.get('claude.disableNonessentialTraffic', true),
    },
    codex: {
      path: c.get('codex.path', 'codex') || 'codex',
      inlineModel: c.get('codex.inlineModel', 'gpt-6-luna'),
      effort: c.get<Effort>('codex.effort', 'low'),
    },
    cliTimeoutMs: CLI_TIMEOUT_MS,
    ollama: {
      url: c.get('ollama.url', 'http://localhost:11434'),
      model: c.get('ollama.model', 'qwen2.5-coder:1.5b'),
      fim: c.get<'suffix' | 'raw'>('ollama.fim', 'suffix'),
      template: c.get<FimFamily>('ollama.template', 'qwen'),
    },
    openaiCompat: {
      url: c.get('openaiCompat.url', 'http://localhost:8080'),
      model: c.get('openaiCompat.model', ''),
      fimTemplate: c.get<OpenAiCompatMode>('openaiCompat.fimTemplate', 'server'),
    },
    custom: {
      template: c.get('openaiCompat.customTemplate', ''),
      stop: c.get<string[]>('openaiCompat.customStop', []),
    },
  };
}

interface GitApi {
  repositories: readonly { rootUri: vscode.Uri }[];
}

/** Roots of the Git repositories VS Code's Git extension knows (none when it is not active). */
function gitRepositoryRoots(): vscode.Uri[] {
  const git = vscode.extensions.getExtension<{ getAPI(version: 1): GitApi }>('vscode.git');
  if (!git?.isActive) return [];
  try {
    return git.exports.getAPI(1).repositories.map((repository) => repository.rootUri);
  } catch {
    return [];
  }
}

function excludePatterns(): string[] {
  return config().get<string[]>('exclude', ['.env*', '*.pem', 'secrets/**']);
}

/**
 * The file-system side of the chat filters (docs/plans/phase-5-windows.md P2): Node's file system
 * and the open workspace.
 */
const pathOracle = createPathOracle({
  fs: NODE_ORACLE_FS,
  patterns: excludePatterns,
  options: () => platformExcludeOptions(),
  folders: () => (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
  asRelativePath: (path) => vscode.workspace.asRelativePath(vscode.Uri.file(path), false),
  gitRoots: () => gitRepositoryRoots().map((root) => root.fsPath),
});

/** A chat path against `magipilot.exclude` (phase-2.md D4, phase-2-hardening.md H8). */
function isExcludedPath(path: string, kind: PathKind): boolean {
  return pathOracle.isExcludedPath(path, kind);
}

/** The id-only attachment names to remove (HARD-I013), over the workspace folders. */
function attachmentNames(names: readonly string[], log: Log): Promise<ReadonlySet<string>> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  return resolveAttachmentNames(names, {
    folders: folders.map((folder) => ({
      fsPath: folder.uri.fsPath,
      // The raw value: `resolveAttachmentNames` classifies it (LINKOUT-6, round 19; booleans only).
      followsSymlinks: vscode.workspace
        .getConfiguration('search', folder.uri)
        .get<unknown>('followSymlinks'),
    })),
    // `null`: files.exclude must not hide a file from the lookup (HARD-R002).
    findFiles: (folder, glob, max) =>
      vscode.workspace.findFiles(new vscode.RelativePattern(folders[folder]!, glob), null, max),
    isExcludedPath: (path) => isExcludedPath(path, 'attachment'),
    options: platformExcludeOptions(),
    warn: (event, meta) => log.warn(event, meta),
    // A folder opened through a mapped drive, or at or below a link to a share, is on a share too
    // (asked on Windows only; the link walk comes first, WIN-005). On Windows the same calls make
    // P16's scan of each folder before the search; without them the lookup searches no folder.
    fs: NODE_FOLDER_FS,
  });
}

/**
 * What the checker of one chat request for the string values of tool call inputs against
 * `magipilot.exclude` reads (phase-4-tools.md T8): the oracle's lookups over the workspace folders,
 * with the chat matcher, and the excluded files the content net found. The composition itself is
 * `toolInputVerdicts` in `toolInput.ts` (docs/plans/phase-5c-windows-tools.md D-l).
 */
function toolInputRequestFor(guard: ExcludedContent, log: Log): ToolInputRequest {
  return {
    // The oracle's lookups: none reaches a network path (docs/plans/phase-5-windows.md P3, P6). On
    // Windows a command line is read by the Windows readings too (phase 5c, P8 removed).
    toolDeps: () =>
      pathOracle.toolDeps(
        (vscode.workspace.workspaceFolders ?? [])
          .filter((folder) => folder.uri.scheme === 'file')
          .map((folder) => folder.uri.fsPath),
      ),
    // A cut discovery: wildcards, directories and every command line fail closed.
    excludedPaths: guard.paths,
    excludedPathsComplete: guard.pathsComplete === true,
    // Tier A's input (phase-5c §3.3): Y's own "a pattern is set" test, through its helper.
    patternSet: patternsSet(excludePatterns()),
    // Windows (W15): the fixed word and its meta only.
    log: (event, meta) => log.warn(event, meta),
    ...(readerFault !== undefined ? { fault: readerFault } : {}),
  };
}

/**
 * Writes a boolean setting where its effective value comes from: a workspace value overrides the
 * user value, so writing Global would change nothing (inspection P1-I011; phase-6-chat-switch D2).
 */
async function writeSwitch(key: string, value: boolean): Promise<void> {
  const fromWorkspace = config().inspect<boolean>(key)?.workspaceValue;
  await config().update(
    key,
    value,
    fromWorkspace !== undefined
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global,
  );
}

function chatSettings(): ChatSettings {
  const c = config();
  return {
    enabled: c.get('chat.enabled', true),
    claudeModels: c.get<string[]>('chat.claude.models', []),
    codexModels: c.get<string[]>('chat.codex.models', []),
    claudePath: c.get('claude.path', 'claude') || 'claude',
    codexPath: c.get('codex.path', 'codex') || 'codex',
    codexEffort: c.get<Effort>('codex.effort', 'low'),
    disableNonessentialTraffic: c.get('claude.disableNonessentialTraffic', true),
    toolCalling: c.get('chat.toolCalling', false),
    discoverModels: c.get('chat.discoverModels', true),
    contextWindowLimit: c.get<number | null>('chat.contextWindowLimit', null),
    codexMaxContextWindow: c.get('chat.codex.maxContextWindow', false),
    isExcluded: isExcludedPath,
  };
}

/** globalState key of the last good model list per CLI and path (phase-4-models.md M4). */
const DISCOVERED_MODELS_KEY = 'magipilot.discoveredModels';
/** globalState key of the hidden-model notices shown once per installation (P4M-I004). */
const DISCOVERY_NOTICES_KEY = 'magipilot.discoveryNotices';
/** globalState key of Claude's context windows per path and model (phase-4-context.md W2). */
const CLAUDE_WINDOWS_KEY = 'magipilot.chat.claudeWindows';

export function activate(context: vscode.ExtensionContext): TestApi | undefined {
  const testMode = process.env.MAGIPILOT_TEST === '1';
  // L9: the test API counts every warning Magipilot shows, whichever module shows it.
  const warnings = testMode ? countWarnings() : () => -1;

  // Faz 0 echo models: only for the probe and the integration tests (D7).
  const probeLog = new ProbeLog(process.env.MAGIPILOT_PROBE_LOG);
  const echo = new EchoChatProvider(probeLog, testMode || !!process.env.MAGIPILOT_PROBE_LOG);

  // Every line written, for the test API only (logLines, Z14).
  const logLines: string[] = [];
  const log = new Log(
    () => config().get('log.debugContent', false),
    testMode ? (line) => void logLines.push(line) : undefined,
  );
  // R6: why a CLI was not started, as fixed words (the reason and claude, codex or other); never
  // the path or the setting value (rule 7). L9: a CLI tree not shown clean, as pid and reason. L7
  // (round 22): the folders dispose could not remove within its bound, as numbers.
  processes = new ProcessRegistry({
    onNotStarted: cliNotStartedLog(log),
    onLeak: cliLeakLog(log),
    onFoldersLeft: cliFoldersLeftLog(log),
  });
  backends = new BackendRegistry({
    platform: process.platform,
    isTrusted: () => vscode.workspace.isTrusted,
    processes,
  });
  backends.configure(backendSettings());
  const registry = backends;
  const cache = new CompletionCache();
  const metrics = new Metrics();
  const status = new StatusBar(TOGGLE_COMMAND);
  const importFs = new NodeImportFs();
  // A copy the test API may change (setImportTiming); production keeps the defaults.
  const importOptions = { ...DEFAULT_IMPORT_OPTIONS };
  const provider = new InlineProvider({
    registry,
    cache,
    metrics,
    log,
    status,
    imports: new ImportContext(importFs, importOptions),
    settings: inlineSettings,
    // On Windows a document's native real path is matched too (P10); undefined elsewhere. One
    // listing memo per synchronous stretch of the provider (WIN-PERF-1, round 19).
    realPaths: () => pathOracle.inlineRealPaths(),
  });
  // Creating or deleting a source file may change what an import resolves to: completions made
  // with signatures are dropped (phase-3-context C10). Edits are checked on each cache hit.
  const sourceFiles = vscode.workspace.createFileSystemWatcher(
    '**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,py}',
    false,
    true,
    false,
  );

  const refreshStatus = (): void => {
    status.set(
      inlineSettings().enabled
        ? { kind: 'enabled', backend: backendSettings().inlineBackend }
        : { kind: 'disabled' },
    );
  };
  refreshStatus();

  // Content net: lines of excluded workspace files (phase-2-hardening.md §3). When a cap leaves
  // files out, the user is told once per pattern list (inspection HARD-I003).
  const warnedPatterns = new Set<string>();
  // Bumped with every change of the exclusion settings or the workspace folders: a chat request
  // reads the index and resolves names under one generation (FOLLOWUP-I003).
  let exclusionGeneration = 0;
  // Set only through the test API (setExclusionFaults).
  let faults: {
    indexFails?: boolean;
    unstable?: boolean;
    holdMs?: number;
    refreshAfterIndex?: boolean;
    holdModelsMs?: number;
  } = {};
  /** The meta of each `exclude index` line (test API only; meta, no path). */
  const indexLines: Record<string, unknown>[] = [];
  /** Each drop or invalidation of the index (test API only; fixed words and numbers, round 22). */
  const indexInvalidations: Record<string, unknown>[] = [];
  /** The barrier file's name, lower case (test API only, round 22). */
  let indexWatchProbe: string | undefined;
  /** The reason words of each refused chat request (test API only; fixed words). */
  const refusedLines: { reasons: readonly string[] }[] = [];
  const excludedIndex = new ExcludedContentIndex({
    patterns: excludePatterns,
    options: () => platformExcludeOptions(),
    log,
    ...(testMode
      ? {
          onIndexLine: (meta) => void indexLines.push({ ...meta }),
          onInvalidation: (meta) => void indexInvalidations.push({ ...meta }),
          isWatchProbe: (uri) =>
            indexWatchProbe !== undefined &&
            uri.path.slice(uri.path.lastIndexOf('/') + 1).toLowerCase() === indexWatchProbe,
        }
      : {}),
    onTruncated: () => {
      const key = JSON.stringify(excludePatterns());
      if (warnedPatterns.has(key)) return;
      warnedPatterns.add(key);
      void vscode.window.showWarningMessage(
        'Magipilot: magipilot.exclude matches more files than the chat filter can read, so lines ' +
          'of some excluded files may reach chat prompts when they are pasted or quoted. ' +
          'Narrow the patterns to be fully covered.',
      );
    },
  });
  // Chat models from the CLIs themselves (phase-4-models.md M1, M4): no model call. The last
  // good list per CLI and path is kept in globalState: the sanitized fields only (M2).
  const registryForProbes = processes;
  /** The latest discovery events, meta only (test API). */
  const discoveryEvents: object[] = [];
  const storedModels = (): Record<string, unknown> =>
    context.globalState.get<Record<string, unknown>>(DISCOVERED_MODELS_KEY) ?? {};
  const discovery = new ModelDiscovery({
    probe: (cli, path) =>
      cli === 'claude'
        ? probeClaudeModels(registryForProbes, path, {
            disableNonessentialTraffic: chatSettings().disableNonessentialTraffic,
          })
        : probeCodexModels(registryForProbes, path),
    store: {
      get: (key) => storedModels()[key],
      set: (key, models: DiscoveredModel[]) => {
        // The sanitized fields, effort levels, windows and the description included
        // (phase-4-effort.md E4, phase-4-context.md W6, phase-6-model-card.md C5).
        const kept = models.map(
          ({
            id,
            displayName,
            description,
            efforts,
            defaultEffort,
            contextWindow,
            maxContextWindow,
          }) => ({
            id,
            displayName,
            ...(description ? { description } : {}),
            ...(efforts ? { efforts } : {}),
            ...(defaultEffort ? { defaultEffort } : {}),
            ...(contextWindow ? { contextWindow } : {}),
            ...(maxContextWindow ? { maxContextWindow } : {}),
          }),
        );
        void context.globalState.update(DISCOVERED_MODELS_KEY, { ...storedModels(), [key]: kept });
      },
    },
    // A change in descriptions only refreshes the cards; it cannot shrink a budget, so a request
    // being prepared goes on (phase-6-model-card.md C5, plan review P6-R001).
    onChange: (relevant) => chat?.modelsChanged(relevant),
    // Claude's privacy setting changes its answer for real (3 models instead of 12): a shorter
    // list under another value is taken at once (P4DF-006).
    environment: (cli) =>
      cli === 'claude' && chatSettings().disableNonessentialTraffic ? 'private' : '',
    // No probe while the chat models are off, also for a retry queued before (D3a).
    enabled: () => chatSettings().enabled !== false,
    log: (event) => {
      discoveryEvents.push(event);
      if (discoveryEvents.length > 50) discoveryEvents.shift();
      if (event.failure) log.warn('model discovery', event);
      else log.info('model discovery', event);
    },
  });
  const shownNotices = (): string[] =>
    context.globalState.get<string[]>(DISCOVERY_NOTICES_KEY) ?? [];
  // Claude's window per model (phase-4-context.md W1, W2): read in the background with `--model`
  // and `get_context_usage`, no model call; kept per path and model for a day.
  const windowEvents: object[] = [];
  const windows = new ClaudeWindows({
    read: (path, model) =>
      probeClaudeWindow(registryForProbes, path, model, {
        disableNonessentialTraffic: chatSettings().disableNonessentialTraffic,
      }),
    store: {
      get: () => context.globalState.get(CLAUDE_WINDOWS_KEY),
      set: (stored) => void context.globalState.update(CLAUDE_WINDOWS_KEY, stored),
    },
    onChange: (shrunk) => chat?.modelsChanged(shrunk),
    assumed: assumedWindow('claude-cli'),
    log: (event) => {
      windowEvents.push(event);
      if (windowEvents.length > 50) windowEvents.shift();
      if (event.failures > 0) log.warn('model windows', event);
      else log.info('model windows', event);
    },
  });
  // The last notice shown for a chosen context size (phase-4-sizes.md S9; tests read it).
  let lastChatNotice: string | undefined;
  // What the chat switch and the commit-message command showed (tests read them).
  const switchNotices: string[] = [];
  const switchNotice = (text: string, warning = false): void => {
    switchNotices.push(text);
    if (switchNotices.length > 20) switchNotices.shift();
    void (warning
      ? vscode.window.showWarningMessage(text)
      : vscode.window.showInformationMessage(text));
  };
  chat = new ChatProvider({
    notify: (text) => {
      lastChatNotice = text;
      vscode.window.setStatusBarMessage(text, 8000);
    },
    // `holdModelsMs` is a test fault (setExclusionFaults); production never sets it.
    discovery: {
      models: async (cli, path) => {
        if (faults.holdModelsMs) {
          await new Promise<void>((resolve) => setTimeout(resolve, faults.holdModelsMs));
        }
        return discovery.models(cli, path);
      },
      invalidate: () => discovery.invalidate(),
    },
    windows,
    noticeMemory: {
      has: (key) => shownNotices().includes(key),
      add: (key) =>
        void context.globalState.update(DISCOVERY_NOTICES_KEY, [...shownNotices(), key]),
    },
    processes,
    log,
    settings: chatSettings,
    isTrusted: () => vscode.workspace.isTrusted,
    guard: async () => {
      if (faults.indexFails) throw new Error('index failed (test)');
      if (faults.holdMs) await new Promise<void>((resolve) => setTimeout(resolve, faults.holdMs));
      const index = await excludedIndex.get();
      // A settings change right after the index read, before VS Code can read the models again.
      if (faults.refreshAfterIndex) chat?.refresh();
      return index;
    },
    resolveNames: (names) => attachmentNames(names, log),
    exclusionGeneration: () => (faults.unstable ? ++exclusionGeneration : exclusionGeneration),
    // Policy Y on win32 only in this phase (P16, "Content coverage under Y"; §9, "Content
    // coverage off win32"): the provider itself holds no platform condition (A3).
    coverageEnforced: () => process.platform === 'win32',
    excludePatterns: excludePatterns,
    indexClock: () => excludedIndex.now(),
    ...(testMode
      ? { onRefused: (reasons) => void refusedLines.push({ reasons: [...reasons] }) }
      : {}),
    toolInputVerdicts: (guard, calls) => toolInputVerdicts(toolInputRequestFor(guard, log), calls),
    echo,
  });
  const chatProvider = chat;
  const statsPanel = new StatsPanel({
    inline: () => metrics.snapshot(),
    chat: () => chatProvider.stats.snapshot(),
  });

  context.subscriptions.push(
    log,
    status,
    provider,
    sourceFiles,
    sourceFiles.onDidCreate(() => provider.sourceFilesChanged()),
    sourceFiles.onDidDelete(() => provider.sourceFilesChanged()),
    probeLog,
    excludedIndex,
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      exclusionGeneration++;
      excludedIndex.invalidate('folders');
      chatProvider.exclusionsChanged();
    }),
    // One vendor per CLI: one tab each in the model picker (phase-4-context.md G1).
    vscode.lm.registerLanguageModelChatProvider(
      vendorOf('claude-cli'),
      chatProvider.forVendor('claude-cli'),
    ),
    vscode.lm.registerLanguageModelChatProvider(
      vendorOf('codex-cli'),
      chatProvider.forVendor('codex-cli'),
    ),
    { dispose: () => windows.dispose() },
    vscode.commands.registerCommand(COMMIT_ROUTING_COMMAND, async (modelId?: string) => {
      // Off: no model to route to; say so instead of "add model ids" (D6).
      if (chatSettings().enabled === false) {
        switchNotice(CHAT_OFF_MESSAGE, true);
        return undefined;
      }
      return useForCommitMessages(await chatProvider.currentModels(), modelId);
    }),
    vscode.commands.registerCommand(CHAT_OFF_COMMAND, async () => {
      await writeSwitch('chat.enabled', false);
      switchNotice(
        'Magipilot: chat models turned off. Run "Magipilot: Turn Chat Models On" to bring them back.',
      );
    }),
    vscode.commands.registerCommand(CHAT_ON_COMMAND, async () => {
      await writeSwitch('chat.enabled', true);
      switchNotice('Magipilot: chat models turned on.');
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => chatProvider.refresh()),
    vscode.commands.registerCommand('magipilot.spike.showProbeLog', () => probeLog.show()),
    // Internal: lets the probe drain in-flight requests between steps.
    vscode.commands.registerCommand('_magipilot.spike.inFlight', () => echo.inFlight),
    vscode.languages.registerInlineCompletionItemProvider(
      [{ scheme: 'file' }, { scheme: 'untitled' }],
      provider,
    ),
    vscode.commands.registerCommand(TOGGLE_COMMAND, () =>
      writeSwitch('inline.enabled', !inlineSettings().enabled),
    ),
    vscode.commands.registerCommand('magipilot.triggerInline', () =>
      vscode.commands.executeCommand('editor.action.inlineSuggest.trigger'),
    ),
    vscode.commands.registerCommand(ACCEPT_COMMAND, (backend: string) => {
      metrics.recordAccepted(backend);
    }),
    vscode.commands.registerCommand('magipilot.showLog', () => log.show()),
    statsPanel,
    vscode.commands.registerCommand('magipilot.showStats', () => statsPanel.show()),
    vscode.commands.registerCommand('magipilot.resetStats', () => {
      metrics.reset();
      chatProvider.stats.reset();
      statsPanel.refresh();
      log.info('stats reset', {});
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      const affects = (section: string): boolean => event.affectsConfiguration(section);
      // Before the early return below (P16, "The followSymlinks-off gap"): a change of
      // `search.followSymlinks` (any scope, a repository's own .vscode/settings.json included)
      // changes what the index's search finds (and, on win32, which folders are searched and how
      // each is scanned), so the next request builds again; `magipilot.exclude` does too, as
      // before. On every platform (step 7b close-out, security review of commit 2b): an index
      // built under the old setting fails open, and a rebuild is cheap.
      if (invalidatesIndex(affects)) {
        exclusionGeneration++;
        excludedIndex.invalidate('settings');
      }
      if (!affects('magipilot')) return;
      if (affects('magipilot.exclude')) chatProvider.exclusionsChanged();
      if (
        event.affectsConfiguration('magipilot.chat') ||
        event.affectsConfiguration('magipilot.claude') ||
        event.affectsConfiguration('magipilot.codex')
      ) {
        chatProvider.refresh();
      }
      provider.invalidate();
      // Backend settings bump the generation (and rebuild backends); any other change may alter
      // what a completion would be, so cached completions are dropped as well.
      registry.configure(backendSettings());
      cache.clear();
      refreshStatus();
    }),
  );

  log.info('activated', {
    backend: backendSettings().inlineBackend,
    trusted: vscode.workspace.isTrusted,
  });
  // Utility settings that name a Codex model by its id from before the vendor split (G2).
  void migrateUtilityModels(log).catch(() => undefined);

  if (!testMode) return undefined;
  return {
    setBackendOverride: (backend) => {
      provider.invalidate();
      registry.setOverride(backend);
      cache.clear();
    },
    provider,
    metrics,
    watchdogPid: () => processes?.watchdogPid,
    startedGroups: () => processes?.startedGroups() ?? [],
    startedLeaders: () => processes?.startedLeaders() ?? [],
    warningCount: () => warnings(),
    forceSyncTreeKill: () => processes?.forceSyncTreeKill(),
    treeKills: () => processes?.treeKills() ?? { mode: 'sync', sync: 0, async: 0 },
    statusState: () => status.state,
    chatRecords: () => chatProvider.records,
    requestShapes: () => chatProvider.requestShapes,
    chatInFlight: () => chatProvider.inFlight,
    chatPartsInFlight: () => chatProvider.partsInFlight,
    invalidateExcludedIndex: () => excludedIndex.invalidate('api'),
    excludeIndexEvents: () => indexLines,
    excludeIndexInvalidations: () => indexInvalidations,
    setExcludeIndexWatchProbe: (name) => {
      indexWatchProbe = name?.toLowerCase();
    },
    chatRefusedEvents: () => refusedLines,
    toolInputExcluded: async (value) =>
      toolValueExcluded(toolInputRequestFor(await excludedIndex.get(), log), value),
    chatHiddenNotices: () => chatProvider.hiddenModelNotices,
    statsHtml: () => statsPanel.html,
    echoRequestSizes: () => echo.sizes,
    chatCliCallsStarted: () => chatProvider.cliCallsStarted,
    chatForbiddenToolRefusals: () => chatProvider.forbiddenToolRefusals,
    setReaderFault: (fault) => {
      readerFault = fault;
    },
    logLines: () => logLines,
    auditLeaks: () => processes?.auditLeaks() ?? Promise.resolve([]),
    chatModelInfo: () =>
      Promise.resolve(
        chatProvider.provideLanguageModelChatInformation(
          { silent: true },
          new vscode.CancellationTokenSource().token,
        ),
      ),
    setImportTiming: ({ delayMs, deadlineMs, dependencyCheckMs }) => {
      importFs.delayMs = delayMs;
      importOptions.deadlineMs = deadlineMs ?? DEFAULT_IMPORT_OPTIONS.deadlineMs;
      importOptions.dependencyCheckMs =
        dependencyCheckMs ?? DEFAULT_IMPORT_OPTIONS.dependencyCheckMs;
    },
    setExclusionFaults: (next) => {
      faults = { ...next };
    },
    discoveryEvents: () => [...discoveryEvents],
    discoveryNotices: () => shownNotices(),
    clearWindows: async () => {
      // No queued read starts, and the running ones end first (their fake CLI writes test logs).
      windows.invalidate();
      await windows.settle();
      await context.globalState.update(CLAUDE_WINDOWS_KEY, undefined);
      windows.clear();
      chatProvider.refresh();
    },
    windowEvents: () => [...windowEvents],
    forgetChatModels: () => chatProvider.forgetOfferedModels(),
    notifyModelsChanged: (mayShrink) => chatProvider.modelsChanged(mayShrink),
    migrateUtilityModels: () => migrateUtilityModels(log),
    lastChatNotice: () => lastChatNotice,
    chatRequestAs: async (model, text) => {
      try {
        await chatProvider.provideLanguageModelChatResponse(
          model,
          [conversationMessage({ role: 'user', text })],
          { tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
          { report: () => undefined },
          new vscode.CancellationTokenSource().token,
        );
        return undefined;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    },
    chatSwitchNotices: () => [...switchNotices],
    chatConversation: async (modelId, configuration, turns, tools) => {
      const token = new vscode.CancellationTokenSource().token;
      const found = (
        await chatProvider.provideLanguageModelChatInformation({ silent: true }, token)
      ).find((model) => model.id === modelId);
      if (!found) throw new Error(`model ${modelId} not found`);
      const parts: string[] = [];
      await chatProvider.provideLanguageModelChatResponse(
        found,
        turns.map(conversationMessage),
        {
          ...(configuration ? { modelConfiguration: configuration } : {}),
          tools: tools ?? [],
          toolMode: vscode.LanguageModelChatToolMode.Auto,
        },
        {
          report: (part) => {
            if (part instanceof vscode.LanguageModelTextPart) parts.push(part.value);
          },
        },
        token,
      );
      return parts;
    },
    chatRequestWithConfiguration: async (modelId, configuration, text, tools, replaced) => {
      const token = new vscode.CancellationTokenSource().token;
      const found = (
        await chatProvider.provideLanguageModelChatInformation({ silent: true }, token)
      ).find((model) => model.id === modelId);
      if (!found) throw new Error(`model ${modelId} not found`);
      const info = { ...found, ...replaced };
      const parts: string[] = [];
      await chatProvider.provideLanguageModelChatResponse(
        info,
        [vscode.LanguageModelChatMessage.User(text)],
        {
          modelConfiguration: configuration,
          tools: tools ?? [],
          toolMode: vscode.LanguageModelChatToolMode.Auto,
        } as unknown as vscode.ProvideLanguageModelChatResponseOptions,
        {
          report: (part) => {
            if (part instanceof vscode.LanguageModelTextPart) parts.push(part.value);
          },
        },
        token,
      );
      return parts;
    },
    clearDiscoveredModels: async () => {
      await context.globalState.update(DISCOVERED_MODELS_KEY, undefined);
      await context.globalState.update(DISCOVERY_NOTICES_KEY, undefined);
      discovery.clear();
      chatProvider.refresh();
    },
  };
}

/**
 * Test mode only (L9): wraps `vscode.window.showWarningMessage` so the test API can count the
 * warnings every module shows. Returns the counter, or a counter of -1 when the API object does
 * not take the wrapper.
 */
function countWarnings(): () => number {
  let shown = 0;
  const window = vscode.window as { showWarningMessage: (...args: unknown[]) => unknown };
  const original = window.showWarningMessage;
  const wrapped = (...args: unknown[]): unknown => {
    shown += 1;
    return original.apply(vscode.window, args);
  };
  try {
    window.showWarningMessage = wrapped;
  } catch {
    return () => -1;
  }
  return window.showWarningMessage === wrapped ? () => shown : () => -1;
}

/** Kills every CLI process (pools included) and closes the watchdog (AGENTS rule 8). */
export function deactivate(): void {
  chat?.dispose();
  chat = undefined;
  backends?.dispose();
  backends = undefined;
  processes?.dispose();
  processes = undefined;
}
