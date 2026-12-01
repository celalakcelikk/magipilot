// WIN5C-010 (docs/plans/phase-5c-windows-tools.md O-3, A18): the --profile-dir folder of
// smoke:agent. The first launch needs a folder that it creates new and marks as its own; every
// later launch needs that recorded ownership; normal VS Code data locations and linked paths are
// refused; and a refusal writes nothing, shown by a hash of the folders before and after. Synthetic
// folders only (a temporary root per test), with the host's path rules; the win32 location rules
// are pinned lexically.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  OWNER_FILE,
  OWNER_FOLDER,
  prepareProfileFolder,
  profileBaseline,
  vscodeDataProblem,
  type ProfileFs,
  type ProfileHomes,
} from '../../scripts/lib/smokeProfile.mjs';

const links = process.platform !== 'win32';
const SETTINGS = '{\n  "synthetic": true\n}\n';

/** Names, kinds, link targets and content hashes of everything under `root`, links not followed. */
function treeHash(root: string): string {
  const lines: string[] = [];
  const walk = (dir: string): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const rel = path.relative(root, file);
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink()) lines.push(`L ${rel} -> ${fs.readlinkSync(file)}`);
      else if (st.isDirectory()) {
        lines.push(`D ${rel}`);
        walk(file);
      } else {
        const sum = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        lines.push(`F ${rel} ${st.nlink} ${sum}`);
      }
    }
  };
  walk(root);
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** node:fs with a log of every call and its path. */
function recorder(): { fs: ProfileFs; calls: string[] } {
  const calls: string[] = [];
  const log =
    <A extends unknown[], R>(name: string, fn: (...args: A) => R) =>
    (...args: A): R => {
      calls.push(`${name} ${String(args[0])}`);
      return fn(...args);
    };
  return {
    calls,
    fs: {
      lstatSync: log('lstat', (file: string) => fs.lstatSync(file)),
      realpathSync: log('realpath', (file: string) => fs.realpathSync.native(file)),
      mkdirSync: log('mkdir', (file: string, options?: { recursive?: boolean }) =>
        fs.mkdirSync(file, options),
      ),
      writeFileSync: log('write', (file: string, text: string, options?: { flag?: string }) =>
        fs.writeFileSync(file, text, options),
      ),
      readFileSync: log('read', (file: string, encoding: 'utf8') =>
        fs.readFileSync(file, encoding),
      ),
    },
  };
}

describe('the --profile-dir folder: ownership, location and links (WIN5C-010)', () => {
  let root: string;
  let homes: ProfileHomes;
  let nonce: number;
  const newOwner = (): string => `nonce-${++nonce}`;

  beforeEach(() => {
    // The real path: on the Mac os.tmpdir() lies under /var, itself a link to /private/var.
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), 'mp-profile-unit-')));
    homes = {
      appData: path.join(root, 'home', 'AppData', 'Roaming'),
      userProfile: path.join(root, 'home'),
      home: path.join(root, 'home'),
      tmp: path.join(root, 'systmp'),
      testBuild: [path.join(root, 'repo', '.vscode-test')],
    };
    nonce = 0;
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const prepare = (
    dir: string,
    options: { echoOnly?: boolean; record?: unknown; fs?: ProfileFs } = {},
  ): ReturnType<typeof prepareProfileFolder> =>
    prepareProfileFolder({
      dir,
      echoOnly: options.echoOnly ?? true,
      record: options.record,
      settingsText: SETTINGS,
      homes,
      fs: options.fs ?? recorder().fs,
      path,
      newOwner,
    });

  /** A folder that already holds synthetic VS Code data, as a normal profile would. */
  const existingProfile = (dir: string): void => {
    fs.mkdirSync(path.join(dir, 'User', 'globalStorage'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'User', 'settings.json'), '{"owner":"someone else"}\n');
    fs.writeFileSync(path.join(dir, 'User', 'globalStorage', 'state.txt'), 'synthetic state\n');
  };

  /** Runs `act` and expects a refusal that leaves `watched` exactly as it was. */
  const refusedUnchanged = (
    watched: string,
    act: () => ReturnType<typeof prepareProfileFolder>,
  ): string => {
    const before = treeHash(watched);
    const result = act();
    expect(result).toHaveProperty('problem');
    expect(treeHash(watched)).toBe(before);
    return (result as { problem: string }).problem;
  };

  it('the first --echo-only launch creates the folder new, writes its marker, then the settings', () => {
    const dir = path.join(root, 'profiles', 'owner');
    const { fs: rec, calls } = recorder();
    expect(prepare(dir, { fs: rec })).toEqual({ fresh: true, owner: 'nonce-1' });
    expect(JSON.parse(fs.readFileSync(path.join(dir, OWNER_FOLDER, OWNER_FILE), 'utf8'))).toEqual({
      owner: 'nonce-1',
    });
    expect(fs.readFileSync(path.join(dir, 'User', 'settings.json'), 'utf8')).toBe(SETTINGS);
    expect(fs.readdirSync(dir).sort()).toEqual(['User', OWNER_FOLDER].sort());
    // Nothing is read on a first launch; the folder itself is made without `recursive`, the
    // marker before the settings.
    expect(calls.filter((c) => c.startsWith('read '))).toEqual([]);
    const writes = calls.filter((c) => c.startsWith('mkdir ') || c.startsWith('write '));
    expect(writes).toEqual([
      `mkdir ${path.join(root, 'profiles')}`,
      `mkdir ${dir}`,
      `mkdir ${path.join(dir, OWNER_FOLDER)}`,
      `write ${path.join(dir, OWNER_FOLDER, OWNER_FILE)}`,
      `mkdir ${path.join(dir, 'User')}`,
      `write ${path.join(dir, 'User', 'settings.json')}`,
    ]);
  });

  it('a later launch needs the recorded ownership, reads only the marker, and writes only the settings', () => {
    const dir = path.join(root, 'owner');
    expect(prepare(dir)).toEqual({ fresh: true, owner: 'nonce-1' });
    const record = profileBaseline(dir, 'nonce-1', ['read_file']);
    fs.writeFileSync(path.join(dir, 'User', 'settings.json'), '{"changed": "by VS Code"}\n');
    const { fs: rec, calls } = recorder();
    for (const echoOnly of [true, false]) {
      expect(prepare(dir, { echoOnly, record, fs: rec })).toEqual({
        fresh: false,
        owner: 'nonce-1',
      });
      expect(fs.readFileSync(path.join(dir, 'User', 'settings.json'), 'utf8')).toBe(SETTINGS);
    }
    expect([...new Set(calls.filter((c) => c.startsWith('read ')))]).toEqual([
      `read ${path.join(dir, OWNER_FOLDER, OWNER_FILE)}`,
    ]);
    expect([
      ...new Set(calls.filter((c) => c.startsWith('write ') || c.startsWith('mkdir '))),
    ]).toEqual([
      `mkdir ${path.join(dir, 'User')}`,
      `write ${path.join(dir, 'User', 'settings.json')}`,
    ]);
  });

  it('refuses an existing folder it did not create, and writes nothing (an ordinary profile)', () => {
    const dir = path.join(root, 'ordinary');
    existingProfile(dir);
    for (const echoOnly of [true, false]) {
      expect(refusedUnchanged(root, () => prepare(dir, { echoOnly }))).toBe(
        'the folder exists but no recorded first launch of the smoke owns it: no first, fresh --profile-dir launch is recorded',
      );
    }
    // An empty folder made by hand is not new either.
    const empty = path.join(root, 'empty');
    fs.mkdirSync(empty);
    expect(refusedUnchanged(root, () => prepare(empty))).toMatch(/no recorded first launch/);
    // A record of another folder never counts.
    const other = profileBaseline(path.join(root, 'other'), 'nonce-9', ['read_file']);
    expect(refusedUnchanged(root, () => prepare(dir, { record: other }))).toMatch(
      /was for another --profile-dir folder/,
    );
  });

  it('refuses a folder whose marker is missing, another, or not its own file, and writes nothing', () => {
    const dir = path.join(root, 'owner');
    expect(prepare(dir)).toEqual({ fresh: true, owner: 'nonce-1' });
    const record = profileBaseline(dir, 'nonce-1', ['read_file']);
    const marker = path.join(dir, OWNER_FOLDER, OWNER_FILE);
    // Re-created at the same path (removed, then made by hand with VS Code data): no marker.
    fs.rmSync(dir, { recursive: true });
    existingProfile(dir);
    expect(refusedUnchanged(root, () => prepare(dir, { record }))).toBe(
      'the folder holds no ownership marker of the smoke (the ownership folder is missing)',
    );
    fs.mkdirSync(path.join(dir, OWNER_FOLDER));
    expect(refusedUnchanged(root, () => prepare(dir, { record }))).toBe(
      'the folder holds no ownership marker of the smoke (the ownership marker is missing)',
    );
    fs.writeFileSync(marker, '{"owner":"nonce-7"}\n');
    expect(refusedUnchanged(root, () => prepare(dir, { record }))).toBe(
      "the folder's ownership marker is not the recorded one",
    );
    fs.writeFileSync(marker, 'not json');
    expect(refusedUnchanged(root, () => prepare(dir, { record }))).toBe(
      "the folder's ownership marker is not the recorded one",
    );
    // A hard link of the marker reads another file: refused.
    const elsewhere = path.join(root, 'elsewhere.json');
    fs.writeFileSync(elsewhere, '{"owner":"nonce-1"}\n');
    fs.rmSync(marker);
    fs.linkSync(elsewhere, marker);
    expect(refusedUnchanged(root, () => prepare(dir, { record }))).toBe(
      'the ownership marker is a hard link',
    );
  });

  it.skipIf(!links)('refuses linked paths that escape the folder, and writes nothing', () => {
    const outside = path.join(root, 'outside');
    existingProfile(outside);
    // The folder itself is a link to an ordinary profile.
    const linkDir = path.join(root, 'link-profile');
    fs.symlinkSync(outside, linkDir);
    expect(refusedUnchanged(root, () => prepare(linkDir))).toBe(
      'a linked path (a symbolic link or junction on the way)',
    );
    // A folder above it is a link: a new folder would be made inside the link's target.
    const real = path.join(root, 'real');
    fs.mkdirSync(real);
    fs.symlinkSync(real, path.join(root, 'via'));
    expect(refusedUnchanged(root, () => prepare(path.join(root, 'via', 'p')))).toBe(
      'a linked path (a symbolic link or junction on the way)',
    );
    // An owned folder whose User or settings.json was replaced by a link to elsewhere.
    const dir = path.join(root, 'owner');
    expect(prepare(dir)).toEqual({ fresh: true, owner: 'nonce-1' });
    const record = profileBaseline(dir, 'nonce-1', ['read_file']);
    const settings = path.join(dir, 'User', 'settings.json');
    fs.rmSync(settings);
    fs.symlinkSync(path.join(outside, 'User', 'settings.json'), settings);
    expect(refusedUnchanged(root, () => prepare(dir, { record }))).toBe(
      'User/settings.json is a link, so the settings would be written elsewhere',
    );
    fs.rmSync(settings);
    fs.linkSync(path.join(outside, 'User', 'settings.json'), settings);
    expect(refusedUnchanged(root, () => prepare(dir, { record }))).toBe(
      'User/settings.json is a hard link, so the settings would be written elsewhere',
    );
    fs.rmSync(path.join(dir, 'User'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'User'), path.join(dir, 'User'));
    expect(refusedUnchanged(root, () => prepare(dir, { record }))).toBe(
      'User is a link, so the settings would be written elsewhere',
    );
    // The ownership folder replaced by a link.
    fs.rmSync(path.join(dir, 'User'));
    fs.renameSync(path.join(dir, OWNER_FOLDER), path.join(root, 'moved-owner'));
    fs.symlinkSync(path.join(root, 'moved-owner'), path.join(dir, OWNER_FOLDER));
    expect(refusedUnchanged(root, () => prepare(dir, { record }))).toBe(
      'the ownership folder is a link',
    );
  });

  it('refuses normal VS Code data locations, new or existing, and writes nothing', () => {
    const appDataCode = path.join(homes.appData!, 'Code');
    existingProfile(appDataCode);
    const cases = [
      appDataCode,
      path.join(homes.appData!, 'Code - Insiders', 'User'),
      path.join(homes.appData!, 'code', 'x'),
      path.join(homes.home!, '.vscode'),
      path.join(homes.home!, '.vscode-insiders', 'p'),
      path.join(homes.home!, 'Library', 'Application Support', 'Code'),
      path.join(homes.home!, '.config', 'Code - OSS', 'p'),
      path.join(root, 'repo', '.vscode-test', 'user-data'),
      path.join(homes.tmp!, 'magipilot-smoke-agent-ab12', 'user-data'),
      // A folder that holds one.
      homes.home!,
      path.join(homes.home!, 'AppData'),
    ];
    for (const dir of cases) {
      const problem = refusedUnchanged(root, () => prepare(dir, { record: undefined }));
      expect(problem, dir).toMatch(/^a normal VS Code data location or a folder that holds one \(/);
      // Even with a record that names the folder: the location rule comes first.
      const record = profileBaseline(dir, 'nonce-1', ['read_file']);
      expect(
        refusedUnchanged(root, () => prepare(dir, { record })),
        dir,
      ).toBe(problem);
    }
    // Siblings that only share a word are fine.
    expect(prepare(path.join(homes.home!, 'vscode-profile'))).toEqual({
      fresh: true,
      owner: 'nonce-1',
    });
    expect(prepare(path.join(homes.appData!, 'NotCode'))).toEqual({
      fresh: true,
      owner: 'nonce-2',
    });
  });

  // The smoke track's VM probe (NTFS): Node kept `<existing>.` as a new literal folder while Win32
  // stripped the dot, so VS Code wrote into `<existing>` and `rd /s /q <existing>.` removed it.
  // Refused before any fs call, on every host; on Windows these are the NTFS pins.
  it('refuses a name ending in a dot or a space before any fs call, and the foreign folder stays as it was', () => {
    const foreign = path.join(root, 'other', 'prof');
    existingProfile(foreign);
    const parent = path.join(root, 'other');
    const spellings = [
      path.join(`${parent}.`, 'x'),
      path.join(`${parent} `, 'x'),
      `${foreign}.`,
      `${foreign} `,
      path.join(`${parent}.`, 'prof'),
    ];
    for (const dir of spellings) {
      for (const echoOnly of [true, false]) {
        for (const record of [undefined, profileBaseline(dir, 'nonce-1', ['read_file'])]) {
          const { fs: rec, calls } = recorder();
          const before = treeHash(foreign);
          expect(
            refusedUnchanged(root, () => prepare(dir, { echoOnly, record, fs: rec })),
            JSON.stringify(dir),
          ).toBe(
            'a name on the path ends in a dot or a space, which Windows strips, so another folder would be used',
          );
          expect(calls, JSON.stringify(dir)).toEqual([]);
          expect(treeHash(foreign)).toBe(before);
        }
      }
    }
    expect(fs.readdirSync(path.join(root, 'other'))).toEqual(['prof']);
    expect(fs.readdirSync(root).sort()).toEqual(['other']);
  });

  it('refuses the Win32 spellings of the VM probe with path.win32 before any fs call', () => {
    const w = path.win32;
    const winHomes: ProfileHomes = {
      appData: 'C:\\Users\\USER\\AppData\\Roaming',
      userProfile: 'C:\\Users\\USER',
      home: 'C:\\Users\\USER',
      tmp: 'C:\\Users\\USER\\AppData\\Local\\Temp',
      testBuild: ['C:\\mp work\\c5smk\\.vscode-test'],
    };
    for (const [dir, problem] of [
      ['C:\\Users\\USER\\AppData\\Roaming.\\Code', /ends in a dot or a space/],
      ['C:\\Users\\USER\\AppData\\Roaming \\Code', /ends in a dot or a space/],
      ['C:\\mp work\\c5advw\\other\\prof.', /ends in a dot or a space/],
      ['C:\\mp work\\c5advw\\other\\prof ', /ends in a dot or a space/],
      ['C:\\mp work\\c5advw\\other\\prof:s', /holds a colon/],
      ['C:\\mp work\\c5advw\\NUL\\prof', /device name/],
      ['C:\\mp work\\c5advw\\com1.txt', /device name/],
    ] as const) {
      const { fs: rec, calls } = recorder();
      const result = prepareProfileFolder({
        dir,
        echoOnly: true,
        record: profileBaseline(dir, 'nonce-1', ['read_file']),
        settingsText: SETTINGS,
        homes: winHomes,
        fs: rec,
        path: w,
        newOwner,
      });
      expect(result, dir).toHaveProperty('problem');
      expect((result as { problem: string }).problem, dir).toMatch(problem);
      expect(calls, dir).toEqual([]);
    }
  });

  it('a full run never creates the folder; nothing is made above it either', () => {
    const dir = path.join(root, 'new', 'nested', 'profile');
    const problem = refusedUnchanged(root, () => prepare(dir, { echoOnly: false }));
    expect(problem).toBe(
      'the folder does not exist; only a first --echo-only launch creates it, and nothing was created',
    );
    expect(fs.existsSync(path.join(root, 'new'))).toBe(false);
  });

  it('refuses a path through a file, and a folder made meanwhile', () => {
    fs.writeFileSync(path.join(root, 'file'), 'x');
    expect(refusedUnchanged(root, () => prepare(path.join(root, 'file', 'p')))).toBe(
      'not a folder (a file on the way)',
    );
    // The folder appears between the check and the mkdir: mkdir without `recursive` refuses it.
    const dir = path.join(root, 'race');
    const { fs: rec } = recorder();
    const racing: ProfileFs = {
      ...rec,
      mkdirSync: (file, options) => {
        if (file === dir) fs.mkdirSync(dir);
        return rec.mkdirSync(file, options);
      },
    };
    expect(prepare(dir, { fs: racing })).toEqual({
      problem: 'the folder could not be created as a new folder (EEXIST)',
    });
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('normal VS Code data locations on Windows (WIN5C-010, lexical)', () => {
  const homes: ProfileHomes = {
    appData: 'C:\\Users\\USER\\AppData\\Roaming',
    userProfile: 'C:\\Users\\USER',
    home: 'C:\\Users\\USER',
    tmp: 'C:\\Users\\USER\\AppData\\Local\\Temp',
    testBuild: ['C:\\mp work\\c5smk\\.vscode-test'],
  };
  const w = path.win32;

  it('refuses %APPDATA%\\Code*, %USERPROFILE%\\.vscode*, the test build and the smokes’ temporary roots', () => {
    for (const dir of [
      'C:\\Users\\USER\\AppData\\Roaming\\Code',
      'c:\\users\\USER\\appdata\\roaming\\CODE\\User',
      'C:\\Users\\USER\\AppData\\Roaming\\Code - Insiders',
      'C:\\Users\\USER\\.vscode',
      'C:\\Users\\USER\\.vscode-insiders\\extensions',
      'C:\\mp work\\c5smk\\.vscode-test\\user-data',
      'C:\\Users\\USER\\AppData\\Local\\Temp\\magipilot-smoke-agent-x1\\user-data',
      'C:\\Users\\USER',
      'C:\\Users',
      'C:\\Users\\USER\\AppData\\Roaming',
    ]) {
      expect(vscodeDataProblem(dir, homes, w), dir).toMatch(
        /^a normal VS Code data location or a folder that holds one \(/,
      );
    }
    expect(vscodeDataProblem('C:\\Users\\USER\\AppData\\Roaming\\Code', homes, w)).toBe(
      'a normal VS Code data location or a folder that holds one (%APPDATA%\\Code*)',
    );
    expect(vscodeDataProblem('C:\\Users\\USER\\.vscode', homes, w)).toBe(
      'a normal VS Code data location or a folder that holds one (%USERPROFILE%\\.vscode*)',
    );
  });

  it('accepts a dedicated folder elsewhere', () => {
    for (const dir of [
      'C:\\mp profile\\vscode',
      'C:\\Users\\USER\\mp-smoke-profile',
      'C:\\Users\\USER\\AppData\\Roaming\\NotCode',
      'C:\\Users\\USER\\AppData\\Local\\Temp\\other',
      'D:\\profiles\\owner',
    ]) {
      expect(vscodeDataProblem(dir, homes, w), dir).toBeUndefined();
    }
  });
});
