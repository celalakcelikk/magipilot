// The launch identity of the Copilot Chat compat check (docs/plans/compat-copilot-chat.md D12):
// one download through @vscode/test-electron, then the executable path and the commit of that
// build, kept apart from the display version and from the requested channel. Every later step
// launches the path, so no step re-resolves `stable` or `insiders` to another build.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const COMMIT = /^[0-9a-f]{40}$/;
const STABLE_NUMBER = /^\d+\.\d+\.\d+$/;
const INSIDER_NUMBER = /^\d+\.\d+\.\d+-insider$/;

/**
 * The channel a request names: `stable` and `x.y.z` are stable; `insiders`, `x.y.z-insider` and a
 * 40-hex commit are Insiders (test-electron 3.1.0 routes a commit to Insiders only).
 * @param {string} requested
 * @returns {'stable' | 'insiders'}
 */
export function channelOf(requested) {
  if (requested === 'stable' || STABLE_NUMBER.test(requested)) return 'stable';
  if (requested === 'insiders' || INSIDER_NUMBER.test(requested) || COMMIT.test(requested)) {
    return 'insiders';
  }
  throw new Error(`unknown VS Code version ${requested}: use stable, insiders, x.y.z or a commit`);
}

/** The `product.json` quality a channel must have. */
export function qualityOf(channel) {
  return channel === 'stable' ? 'stable' : 'insider';
}

/**
 * The application folder (`…/resources/app`) of an executable, found by its `product.json`:
 * darwin `<App>.app/Contents/MacOS/<exe>` → `<App>.app/Contents/Resources/app`; Linux and Windows
 * `<dir>/<exe>` → `<dir>/resources/app`, or a nested folder (`VSCode-linux-x64`, a Windows
 * commit folder) when the archive has one.
 * @param {string} exe
 * @returns {string | undefined}
 */
export function appRootOf(exe) {
  const dir = dirname(resolve(exe));
  const candidates = [
    join(dir, '..', 'Resources', 'app'),
    join(dir, 'resources', 'app'),
    ...(existsSync(dir)
      ? readdirSync(dir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => join(dir, entry.name, 'resources', 'app'))
      : []),
  ];
  return candidates
    .map((path) => resolve(path))
    .find((path) => existsSync(join(path, 'product.json')));
}

/**
 * What the build at `exe` is, read from disk: `version`, `commit` and `quality` from
 * `product.json`, and the bundled Copilot Chat's version (null when the build has none).
 * @param {string} exe
 */
export function identityOf(exe) {
  const appRoot = appRootOf(exe);
  if (!appRoot) throw new Error(`no product.json next to ${exe}`);
  const product = JSON.parse(readFileSync(join(appRoot, 'product.json'), 'utf8'));
  const copilotPackage = join(appRoot, 'extensions', 'copilot', 'package.json');
  const copilot = existsSync(copilotPackage)
    ? JSON.parse(readFileSync(copilotPackage, 'utf8'))
    : undefined;
  return {
    appRoot,
    version: String(product.version),
    commit: String(product.commit),
    quality: String(product.quality),
    copilotChat: copilot?.version ? String(copilot.version) : null,
    copilotChatPath: copilot ? copilotPackage : null,
  };
}

/**
 * Checks that a build is on the requested channel (D12); throws `launch identity mismatch`.
 * @param {{ quality: string }} identity
 * @param {'stable' | 'insiders'} channel
 */
export function checkChannel(identity, channel) {
  if (identity.quality !== qualityOf(channel)) {
    throw new Error(
      `launch identity mismatch: ${channel} requested, product.json quality is ${identity.quality}`,
    );
  }
}

/**
 * Downloads `vscode` once (when it is not cached) and returns its launch identity.
 * @param {{ vscode?: string, cachePath: string, platform?: string }} options
 */
export async function resolveLaunch({ vscode = 'stable', cachePath, platform }) {
  const channel = channelOf(vscode);
  const { downloadAndUnzipVSCode } = await import('@vscode/test-electron');
  const exe = await downloadAndUnzipVSCode({
    version: vscode,
    cachePath,
    ...(platform ? { platform } : {}),
  });
  const identity = identityOf(exe);
  checkChannel(identity, channel);
  return {
    channel,
    requested: vscode,
    exe,
    commit: identity.commit,
    version: identity.version,
    quality: identity.quality,
    copilotChat: identity.copilotChat,
    copilotChatPath: identity.copilotChatPath,
  };
}
