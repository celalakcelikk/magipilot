// Types for compatOutput.mjs, which plain Node runs from scripts/compat-copilot.mjs.
export interface OutputFilterOptions {
  /** The run's temporary root; its exact forms are redacted on top of the generic shape. */
  tempRoot?: string;
}

export interface OutputFilter {
  /** Takes the next piece of text; returns the complete lines it can release, filtered. */
  write(text: string): string;
  /** Releases the last, unterminated line, filtered. */
  flush(): string;
}

export const TEMP_PREFIX: string;

export function createOutputFilter(options?: OutputFilterOptions): OutputFilter;

export function filterOutput(text: string, options?: OutputFilterOptions): string;

export interface FilteredSink {
  write(chunk: string | Uint8Array): boolean;
  flush(): void;
}

export function filteredSink(
  target: { write(text: string): unknown },
  options?: OutputFilterOptions,
): FilteredSink;
