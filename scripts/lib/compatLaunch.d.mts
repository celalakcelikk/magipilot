// Types for compatLaunch.mjs, which plain Node runs from scripts/compat-*.mjs.
export type Channel = 'stable' | 'insiders';

export interface BuildIdentity {
  appRoot: string;
  version: string;
  commit: string;
  quality: string;
  copilotChat: string | null;
  copilotChatPath: string | null;
}

export interface LaunchIdentity {
  channel: Channel;
  requested: string;
  exe: string;
  commit: string;
  version: string;
  quality: string;
  copilotChat: string | null;
  copilotChatPath: string | null;
}

export function channelOf(requested: string): Channel;
export function qualityOf(channel: Channel): 'stable' | 'insider';
export function appRootOf(exe: string): string | undefined;
export function identityOf(exe: string): BuildIdentity;
export function checkChannel(identity: { quality: string }, channel: Channel): void;
export function resolveLaunch(options: {
  vscode?: string;
  cachePath: string;
  platform?: string;
}): Promise<LaunchIdentity>;
