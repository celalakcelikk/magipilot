// `npm run test:win32paths` (docs/plans/phase-5-windows.md T8): the pure path suites again, with
// `node:path` mapped to `path.win32` and `node:url` to Windows file URLs, so that the Windows path
// rules can fail on macOS and on Linux CI. Suites that touch the real disk do not run here.
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^node:path$/, replacement: here('./test/win32/path.ts') },
      { find: /^node:url$/, replacement: here('./test/win32/url.ts') },
    ],
  },
  test: {
    include: [
      'test/win32/sentinel.test.ts',
      'test/unit/pathOracle.test.ts',
      'test/unit/importContext.test.ts',
      'test/unit/chatMessages.test.ts',
      'test/unit/excludeOptions.test.ts',
      'test/unit/discovery.test.ts',
      'test/unit/toolInputWindows.test.ts',
    ],
    setupFiles: ['test/win32/setup.ts'],
    environment: 'node',
  },
});
