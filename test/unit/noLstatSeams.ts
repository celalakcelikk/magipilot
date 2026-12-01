// WIN-010 (docs/plans/phase-5-windows.md P13 round 9, A7 round 9): `npm run typecheck` pins that no
// file-system seam and no production adapter has an `lstat` member. libuv's Windows `lstat` follows
// a reparse point that its `readlink` cannot read and opens what it leads to, so the walk, the
// folder checks, ImportContext and P16's scan read a component from its folder's listing and
// `readlink` only. A seam that still names `lstat` fails the type check here (`Pin` takes `true`
// only). Not a test file: vitest does not run it; `tsc --noEmit -p .` checks it.
import type { ImportFs } from '../../src/core/context/importContext';
import type {
  AsyncLinkFs,
  AsyncRealLinkFs,
  LinkFs,
  ScanFs,
} from '../../src/core/context/networkLinks';
import type { NODE_FOLDER_FS, NODE_ORACLE_FS } from '../../src/core/context/nodeLinkFs';
import type { FolderFs, PathOracleFs } from '../../src/core/context/pathOracle';
import type { NodeImportFs } from '../../src/features/inline/importFs';

/** `true` when `T` has no `lstat` member. */
type NoLstat<T> = 'lstat' extends keyof T ? false : true;
/** Accepts `true` only. */
type Pin<T extends true> = T;

export type NoLstatSeams = [
  Pin<NoLstat<LinkFs>>,
  Pin<NoLstat<AsyncLinkFs>>,
  Pin<NoLstat<AsyncRealLinkFs>>,
  Pin<NoLstat<FolderFs>>,
  Pin<NoLstat<ScanFs>>,
  Pin<NoLstat<PathOracleFs>>,
  Pin<NoLstat<ImportFs>>,
  Pin<NoLstat<typeof NODE_ORACLE_FS>>,
  Pin<NoLstat<typeof NODE_FOLDER_FS>>,
  Pin<NoLstat<NodeImportFs>>,
];
