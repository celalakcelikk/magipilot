// The status bar item's text and tooltip per inline-completion state, apart from `vscode` so unit
// tests can read them (phase-6-chat-switch.md C7).

export type InlineState =
  | { kind: 'enabled'; backend: string }
  | { kind: 'disabled' }
  | { kind: 'busy'; backend: string }
  | { kind: 'error'; backend: string; message: string };

/** The item switches inline completion only; the chat models have their own commands (C7). */
export const CHAT_SWITCH_LINE =
  'Chat models are switched separately ("Magipilot: Turn Chat Models Off" / "On").';

export function statusText(state: InlineState): { text: string; tooltip: string } {
  switch (state.kind) {
    case 'enabled':
      return {
        text: '$(wand) Magipilot',
        tooltip: `Inline completion on (${state.backend}). Click to turn off.\n${CHAT_SWITCH_LINE}`,
      };
    case 'disabled':
      return {
        text: '$(circle-slash) Magipilot',
        tooltip: `Inline completion off. Click to turn on.\n${CHAT_SWITCH_LINE}`,
      };
    case 'busy':
      return { text: '$(loading~spin) Magipilot', tooltip: `Waiting for ${state.backend}…` };
    case 'error':
      return {
        text: '$(warning) Magipilot',
        tooltip: `${state.backend}: ${state.message}. Details in the Magipilot output.`,
      };
  }
}
