// T9 (docs/plans/phase-5-windows.md): on Windows a file mode says nothing (§3.2); a private file's
// privacy comes from its folder's ACL. These helpers read the account names of the three broad
// groups from `whoami /groups` (by SID, so no translated name is assumed) and check that an icacls
// listing grants none of them.
import { execFileSync } from 'node:child_process';

/** Everyone, Authenticated Users, BUILTIN\Users. */
export const BROAD_SIDS = ['S-1-1-0', 'S-1-5-11', 'S-1-5-32-545'] as const;

/** The names of the broad groups in this session's token, keyed by SID (win32 only). */
export function broadGroupNames(): Map<string, string> {
  const whoami = `${process.env.SystemRoot}\\System32\\whoami.exe`;
  const csv = execFileSync(whoami, ['/groups', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const names = new Map<string, string>();
  for (const line of csv.split(/\r?\n/)) {
    const fields = [...line.matchAll(/"([^"]*)"/g)].map((match) => match[1]!);
    const [name, , sid] = fields;
    if (name && sid && (BROAD_SIDS as readonly string[]).includes(sid)) names.set(sid, name);
  }
  return names;
}

/** The entries of an icacls listing that grant one of the broad groups (by name or by SID). */
export function broadEntries(listing: string, names: Map<string, string>): string[] {
  const needles = [
    ...[...names.values()].map((name) => `${name.toLowerCase()}:(`),
    ...BROAD_SIDS.map((sid) => `*${sid.toLowerCase()}:(`),
  ];
  return listing
    .split(/\r?\n/)
    .filter((line) => needles.some((needle) => line.toLowerCase().includes(needle)));
}
