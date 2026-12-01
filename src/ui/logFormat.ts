// The text of one OutputChannel line (AGENTS.md rule 7: meta only), kept free of `vscode` so that
// unit tests can check a production line exactly.

export type Meta = Record<string, string | number | boolean | undefined>;

/** `event key=value …`; undefined fields are left out. */
export function formatLogLine(event: string, meta: Meta): string {
  const fields = Object.entries(meta)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${String(value)}`);
  return [event, ...fields].join(' ');
}
