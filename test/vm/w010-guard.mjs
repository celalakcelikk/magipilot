// A45 under VS Code's runtime (docs/plans/phase-5-windows.md, row A45): the contact driver
// (`test/vm/w010-contact.ps1`) starts `Code.exe` with ELECTRON_RUN_AS_NODE=1 on this script, which
// runs vitest in that process. It first asserts, as the round 9 probe did, that `Code.exe` runs as
// Node: `process.type` is undefined (no Electron browser or renderer process, so no window) and
// ELECTRON_RUN_AS_NODE is "1". Otherwise it prints why and exits with 3, before anything else runs.
// Usage: Code.exe test/vm/w010-guard.mjs <path to vitest.mjs> <vitest arguments>
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

if (process.type !== undefined || process.env.ELECTRON_RUN_AS_NODE !== '1') {
  console.log(
    `w010-guard: ABORT, not running as Node (type ${String(process.type)}, ELECTRON_RUN_AS_NODE ${String(process.env.ELECTRON_RUN_AS_NODE)})`,
  );
  process.exit(3);
}
console.log(
  JSON.stringify({
    marker: 'w010-guard',
    node: process.versions.node,
    uv: process.versions.uv,
    electron: process.versions.electron ?? null,
    type: '(undefined)',
    runAsNode: process.env.ELECTRON_RUN_AS_NODE,
    execPath: process.execPath,
  }),
);
const [, , vitest, ...args] = process.argv;
if (vitest === undefined) {
  console.log('w010-guard: ABORT, no vitest entry given');
  process.exit(2);
}
process.argv = [process.argv[0], resolve(vitest), ...args];
await import(pathToFileURL(resolve(vitest)).href);
