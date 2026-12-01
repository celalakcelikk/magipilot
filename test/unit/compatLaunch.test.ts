// D12 (docs/plans/compat-copilot-chat.md): the launch identity's channel rules and the build
// layouts that compatLaunch.mjs reads from disk (darwin, Linux, a nested Windows folder).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appRootOf,
  channelOf,
  checkChannel,
  identityOf,
  qualityOf,
} from '../../scripts/lib/compatLaunch.mjs';

describe('channelOf', () => {
  it.each([
    ['stable', 'stable'],
    ['1.144.1', 'stable'],
    ['insiders', 'insiders'],
    ['1.147.0-insider', 'insiders'],
    ['a'.repeat(40), 'insiders'],
  ] as const)('%s -> %s', (requested, channel) => {
    expect(channelOf(requested)).toBe(channel);
  });

  it('refuses anything else', () => {
    expect(() => channelOf('latest')).toThrow(/unknown VS Code version/);
  });

  it('takes `-insider` only after an x.y.z number (it names a cache folder)', () => {
    for (const requested of ['latest-insider', '../x-insider', '1.147-insider', '-insider']) {
      expect(() => channelOf(requested)).toThrow(/unknown VS Code version/);
    }
  });
});

describe('checkChannel', () => {
  it('passes a matching quality and refuses another', () => {
    expect(qualityOf('insiders')).toBe('insider');
    expect(() => checkChannel({ quality: 'stable' }, 'stable')).not.toThrow();
    expect(() => checkChannel({ quality: 'insider' }, 'insiders')).not.toThrow();
    expect(() => checkChannel({ quality: 'stable' }, 'insiders')).toThrow(
      /launch identity mismatch/,
    );
  });
});

describe('identityOf: build layouts', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mp-launch-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const build = (appRoot: string, copilot = true): void => {
    mkdirSync(join(appRoot, 'extensions', 'copilot'), { recursive: true });
    writeFileSync(
      join(appRoot, 'product.json'),
      JSON.stringify({ version: '1.146.0', commit: 'c'.repeat(40), quality: 'stable' }),
    );
    if (copilot) {
      writeFileSync(
        join(appRoot, 'extensions', 'copilot', 'package.json'),
        JSON.stringify({ name: 'copilot-chat', version: '0.74.0' }),
      );
    }
  };

  it('darwin: <App>.app/Contents/MacOS/<exe>', () => {
    const app = join(root, 'Visual Studio Code.app', 'Contents');
    build(join(app, 'Resources', 'app'));
    mkdirSync(join(app, 'MacOS'), { recursive: true });
    const identity = identityOf(join(app, 'MacOS', 'Code'));
    expect(identity).toMatchObject({
      version: '1.146.0',
      commit: 'c'.repeat(40),
      quality: 'stable',
      copilotChat: '0.74.0',
    });
  });

  it('Linux: <dir>/code with resources/app, or a nested VSCode-linux-x64 folder', () => {
    build(join(root, 'flat', 'resources', 'app'));
    expect(appRootOf(join(root, 'flat', 'code'))).toBe(join(root, 'flat', 'resources', 'app'));
    build(join(root, 'nested', 'VSCode-linux-x64', 'resources', 'app'));
    expect(appRootOf(join(root, 'nested', 'code'))).toBe(
      join(root, 'nested', 'VSCode-linux-x64', 'resources', 'app'),
    );
  });

  it('a build without Copilot Chat reports null', () => {
    build(join(root, 'resources', 'app'), false);
    expect(identityOf(join(root, 'code')).copilotChat).toBeNull();
  });

  it('no product.json -> an error', () => {
    expect(() => identityOf(join(root, 'code'))).toThrow(/no product.json/);
  });
});
