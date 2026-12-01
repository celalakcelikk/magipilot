// Types for skip5c.mjs, which the integration tests and test/unit/skip5c.test.ts use.
export const REASON_WIN32_ONLY: string;
export const REASON_OFF_WIN32: string;

interface SkipContext {
  skip(): void;
  test?: { fullTitle(): string };
}

export function skipUnlessWin32(
  context: SkipContext,
  platform?: string,
  log?: (line: string) => void,
): boolean;

export function skipOnWin32(
  context: SkipContext,
  platform?: string,
  log?: (line: string) => void,
): boolean;
