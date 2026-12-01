// Types for shortName.mjs, which the Windows cases of the integration tests use (T11).
export const REASON_NO_SHORT_NAMES: string;

export function shortNameOf(path: string): string | undefined;

export function skipWithoutShortNames(
  context: { skip(): void; test?: { fullTitle(): string } },
  log?: (line: string) => void,
): void;
