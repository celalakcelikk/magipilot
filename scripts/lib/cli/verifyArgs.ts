// Arguments of `npm run cli:verify` (docs/plans/phase-3-errors.md, inspection P3E-I003). The full
// run logs in and spends quota, so it runs only without a selector; anything else must be a known
// selector or option, or the script stops before a CLI starts. `--out` and
// `--allow-uncontained-control` come from docs/plans/phase-5-windows.md I7 and E-i, E-k.
import { posix, win32 } from 'node:path';

export interface VerifyArgs {
  /**
   * `auth`: only check A1 (credential-isolated, no quota). `structured`: only check S1, the
   * structured output of tool calling (docs/plans/phase-4-tools.md AC8; 2 real calls). `models`:
   * only check M1, the model lists of both CLIs (docs/plans/phase-4-models.md M6; no model call).
   * `isolation`: only check that Codex has no tool of its own
   * (docs/plans/phase-6-codex-isolation.md C6; 4 real calls).
   */
  only?: 'auth' | 'structured' | 'models' | 'isolation';
  /**
   * `--out <folder>`: the help files, fixtures and summary go there instead of docs/cli-help/,
   * test/fixtures/ and .bench/. Required on Windows (E-i: nothing a VM run writes is committed).
   */
  out?: string;
  /**
   * `--allow-uncontained-control`: on Windows the isolation control (Codex with its own tools on)
   * has no sandbox around it; it runs only with this flag, on the test VM (E-k). No effect
   * elsewhere, where the control runs inside Codex's read-only sandbox.
   */
  allowUncontainedControl?: true;
}

const ONLY_VALUES = new Set(['auth', 'structured', 'models', 'isolation']);
const SUPPORTED =
  '--only auth|structured|models|isolation, --out <folder>, --allow-uncontained-control';

/** Parses the arguments after the script name; throws on anything it does not know. */
export function parseVerifyArgs(args: readonly string[]): VerifyArgs {
  const result: VerifyArgs = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--allow-uncontained-control') {
      result.allowUncontainedControl = true;
      continue;
    }
    if (arg === '--out' || arg.startsWith('--out=')) {
      const value = arg === '--out' ? args[++i] : arg.slice('--out='.length);
      if (value === undefined || value === '' || value.startsWith('--')) {
        throw new Error('--out needs a folder');
      }
      result.out = value;
      continue;
    }
    let value: string | undefined;
    if (arg === '--only') value = args[++i];
    else if (arg.startsWith('--only=')) value = arg.slice('--only='.length);
    else throw new Error(`unknown argument "${arg}" (supported: ${SUPPORTED})`);
    if (value === undefined || !ONLY_VALUES.has(value)) {
      throw new Error(
        `unknown --only value "${value ?? ''}" (supported: auth, structured, models, isolation)`,
      );
    }
    result.only = value as VerifyArgs['only'];
  }
  return result;
}

/** The fixed line when a Windows run has no --out. */
export const WINDOWS_NEEDS_OUT =
  'cli-verify: on Windows --out <folder> is required, so that nothing a run writes lands in the repository.';
/** The fixed line when a Windows run's --out is inside the repository. */
export const WINDOWS_OUT_IN_REPO =
  'cli-verify: on Windows --out must be a folder outside the repository.';
/** The fixed line when a Windows run would start the isolation control without the flag (E-k). */
export const WINDOWS_NEEDS_CONTROL_FLAG =
  'cli-verify: on Windows the isolation control runs Codex with its own tools on and no sandbox; it runs only on the test VM, with --allow-uncontained-control.';

/**
 * Why this run must stop before any CLI starts, as one fixed line, or undefined. Only Windows has
 * such rules: --out is required and must lie outside the repository, and the isolation control
 * (part of `--only isolation` and of the full run) needs --allow-uncontained-control.
 */
export function verifyPreflight(
  args: VerifyArgs,
  platform: NodeJS.Platform,
  repositoryRoot: string,
): string | undefined {
  if (platform !== 'win32') return undefined;
  if (args.out === undefined) return WINDOWS_NEEDS_OUT;
  const root = win32.resolve(repositoryRoot).toLowerCase();
  const out = win32.resolve(repositoryRoot, args.out).toLowerCase();
  const relative = win32.relative(root, out);
  // Outside means a step up (`..` or `..\…`) or another drive; a folder named `..scratch` is
  // inside.
  const outside =
    relative === '..' || relative.startsWith(`..${win32.sep}`) || win32.isAbsolute(relative);
  if (!outside) return WINDOWS_OUT_IN_REPO;
  const runsControl = args.only === undefined || args.only === 'isolation';
  if (runsControl && !args.allowUncontainedControl) return WINDOWS_NEEDS_CONTROL_FLAG;
  return undefined;
}

/** Where a run writes: the repository's own folders, or the --out folder. */
export function verifyOutputDirs(
  args: VerifyArgs,
  repositoryRoot: string,
  platform: NodeJS.Platform = process.platform,
): { help: string; fixtures: string; summary: string } {
  const path = platform === 'win32' ? win32 : posix;
  if (args.out === undefined) {
    return {
      help: path.join(repositoryRoot, 'docs', 'cli-help'),
      fixtures: path.join(repositoryRoot, 'test', 'fixtures'),
      summary: path.join(repositoryRoot, '.bench'),
    };
  }
  const out = path.resolve(repositoryRoot, args.out);
  return {
    help: path.join(out, 'cli-help'),
    fixtures: path.join(out, 'fixtures'),
    summary: out,
  };
}
