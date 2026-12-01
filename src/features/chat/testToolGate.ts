// Test only: the offered-tool gate of `smoke:agent --profile-dir` (docs/plans/phase-5c-windows-tools.md
// O-3, A18, WIN5C-009). In a reused VS Code profile some of Copilot's tools read earlier runs (its
// memory notes, its session store). The smoke leaves them out of every request, and this gate makes
// sure: a CLI request whose offered tools name one of them is refused before any CLI call, every
// request, not only the readiness one. Active only with `MAGIPILOT_TEST=1` and
// `MAGIPILOT_TEST_FORBID_TOOLS` (a JSON array of tool names), as `MAGIPILOT_TEST_MAX_CLI_CALLS`.

/** Read per request; the smoke sets it at launch. */
const FORBID = 'MAGIPILOT_TEST_FORBID_TOOLS';

/**
 * The reasons to refuse a CLI request that was offered `offered`, or an empty list. An unreadable
 * list refuses every request (fails closed), so a mistyped launch never runs unguarded.
 */
export function forbiddenOfferedTools(
  offered: readonly string[],
  env: Record<string, string | undefined> = process.env,
): string[] {
  if (env.MAGIPILOT_TEST !== '1') return [];
  const raw = env[FORBID];
  if (raw === undefined || raw === '') return [];
  let forbid: unknown;
  try {
    forbid = JSON.parse(raw);
  } catch {
    forbid = undefined;
  }
  if (!Array.isArray(forbid) || !forbid.every((name) => typeof name === 'string')) {
    return [`${FORBID} is not a list of names`];
  }
  return [...new Set(offered.filter((name) => forbid.includes(name)))];
}
