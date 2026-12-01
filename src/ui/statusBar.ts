// Status bar item: shows whether inline completion is on, busy or failing; a click toggles it.
import * as vscode from 'vscode';
import { statusText, type InlineState } from './statusText';

export type { InlineState } from './statusText';

export class StatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  private current: InlineState = { kind: 'disabled' };

  constructor(toggleCommand: string) {
    this.item.name = 'Magipilot';
    this.item.command = toggleCommand;
    this.render();
    this.item.show();
  }

  get state(): InlineState {
    return this.current;
  }

  set(state: InlineState): void {
    this.current = state;
    this.render();
  }

  private render(): void {
    const state = this.current;
    const { text, tooltip } = statusText(state);
    this.item.text = text;
    this.item.tooltip = tooltip;
    this.item.backgroundColor =
      state.kind === 'error' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  }

  dispose(): void {
    this.item.dispose();
  }
}
