// Node's file system as the path oracle and the folder checks call it in production
// (docs/plans/phase-5-windows.md P2, P13, P15): one vscode-free place for the adapters that
// `extension.ts`, the content index and the inline import walk pass on, so that the real-disk tests
// run these very objects (review round 5). The walk's two calls are `entries`, the typed listing of
// a folder (`readdir` with `withFileTypes`), which never opens an entry and marks every reparse
// point as a link, and `readlink`, which gives the target as written and never follows the last
// component. There is no call that asks for an entry's type by its own path (WIN-010, round 9):
// libuv's Windows `lstat` follows a reparse point that its `readlink` cannot read and would open
// SMB before the walk could stop it.
import { existsSync, promises, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { resolveOnCurrentDrive, type ScanFs } from './networkLinks';
import type { FolderFs, PathOracleFs } from './pathOracle';

/** The synchronous calls of the chat path oracle (`createPathOracle` in `extension.ts`). */
export const NODE_ORACLE_FS: PathOracleFs = {
  exists: existsSync,
  realpath: (path) => realpathSync(path),
  realpathNative: (path) => realpathSync.native(path),
  stat: (path) => statSync(path),
  readdir: (path) => readdirSync(path),
  entries: (path) => readdirSync(path, { withFileTypes: true }),
  readlink: (path) => readlinkSync(path),
  resolveRootRelative: resolveOnCurrentDrive,
};

/**
 * The link walk and the folder real path of `folderOnShare` and `withoutNetworkLinks`: the
 * attachment-name lookup (`extension.ts`) and the content index (`excludedIndex.ts`); and the walk
 * of the inline import context (`NodeImportFs` delegates its `entries` and `readlink` here). Asked
 * only under the win32 options. `entries` is also P16's listing for `scanFolderLinks`.
 */
export const NODE_FOLDER_FS: FolderFs & ScanFs = {
  realpathNative: (path) => promises.realpath(path),
  readlink: (path) => promises.readlink(path),
  entries: (path) => promises.readdir(path, { withFileTypes: true }),
  resolveRootRelative: resolveOnCurrentDrive,
};
