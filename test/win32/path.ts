// `node:path` as `path.win32`, for `npm run test:win32paths` (docs/plans/phase-5-windows.md T8):
// the pure suites then follow Windows path rules on macOS and Linux. `posix` and `win32` stay
// themselves. Imported through the bare `path`, which the alias does not touch.
import nodePath from 'path';

const { win32, posix } = nodePath;

// Node's path functions do not use `this`; they are exported unbound as `node:path` does.
/* eslint-disable @typescript-eslint/unbound-method */
export const {
  basename,
  delimiter,
  dirname,
  extname,
  format,
  isAbsolute,
  join,
  matchesGlob,
  normalize,
  parse,
  relative,
  resolve,
  sep,
  toNamespacedPath,
} = win32;
/* eslint-enable @typescript-eslint/unbound-method */
export { posix, win32 };
export default { ...win32, posix, win32 };
