import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.ts'],
    environment: 'node',
    // win32: builds the fake CLI's single executable first (docs/plans/phase-5-windows.md T2).
    globalSetup: ['test/support/fakeCliSetup.mjs'],
  },
});
