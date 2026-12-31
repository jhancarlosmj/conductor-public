import { defineConfig } from 'vitest/config';
import { RUN_TEMP_SETUP } from './vitest.temp-dir.ts';

// The fast suite. The GitHub adapter, the services on real Docker and the real
// seatbelt() runs have their own configs: `pnpm run test:github`,
// `pnpm run test:docker` and `pnpm run test:seatbelt`.
export default defineConfig({
  // Every file is transformed with the root tsconfig, the panel's modules
  // included: orca-plugin/tsconfig.json extends what only `orca plugin types`
  // writes, so a clone with no Orca CLI could not load them
  // (jhancarlosmj/conductor#75).
  tsconfig: 'tsconfig.json',
  test: {
    // The run's own temporary folder, removed once it ends (vitest.temp-dir.ts).
    globalSetup: [RUN_TEMP_SETUP],
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    exclude: ['**/*.github.test.ts', '**/*.docker.test.ts', '**/*.seatbelt.test.ts'],
  },
});
