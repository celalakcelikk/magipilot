// Every file of `npm run test:win32paths` fails unless `node:path` is `path.win32`, also when a
// `-t` filter leaves out the sentinel test (docs/plans/phase-5-windows.md T8).
import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';

if (sep !== '\\' || fileURLToPath('file:///C:/x') !== 'C:\\x') {
  throw new Error('test:win32paths: node:path and node:url are not mapped to Windows rules');
}
