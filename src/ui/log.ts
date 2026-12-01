// OutputChannel log (AGENTS.md rule 7): meta information only — backend, duration, character
// counts, outcome. Prompt or completion content is written only when `magipilot.log.debugContent`
// is on, through `content()`.
import * as vscode from 'vscode';
import { formatLogLine as format, type Meta } from './logFormat';

export type { Meta };

export class Log implements vscode.Disposable {
  private readonly channel = vscode.window.createOutputChannel('Magipilot', { log: true });

  /** `sink` gets every line written (the TestApi's `logLines()`, test mode only; Z14). */
  constructor(
    private readonly debugContent: () => boolean,
    private readonly sink?: (line: string) => void,
  ) {}

  info(event: string, meta: Meta = {}): void {
    this.write('info', format(event, meta));
  }

  warn(event: string, meta: Meta = {}): void {
    this.write('warn', format(event, meta));
  }

  /** `detail` is an error message from a backend or the runtime, never prompt content. */
  error(event: string, detail: string, meta: Meta = {}): void {
    this.write('error', `${format(event, meta)} — ${detail}`);
  }

  content(label: string, text: string): void {
    if (this.debugContent()) this.write('debug', `${label}:\n${text}`);
  }

  private write(level: 'info' | 'warn' | 'error' | 'debug', line: string): void {
    this.channel[level](line);
    this.sink?.(line);
  }

  show(): void {
    this.channel.show(true);
  }

  dispose(): void {
    this.channel.dispose();
  }
}
