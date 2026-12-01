// Row A14 of docs/plans/phase-5-windows.md: the suites that need the real CLIs of the Windows test
// VM. Never part of `npm test` (test/unit/**), so the unit suite has no machine-dependent skip.
// Run on the VM: `npx vitest run --config vitest.machine.config.mts -t "this machine"`.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/machine/**/*.test.ts'],
    environment: 'node',
  },
});
