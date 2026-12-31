import { defineConfig } from 'vitest/config';
import { RUN_TEMP_SETUP } from './vitest.temp-dir.ts';

// The GitHub adapter against a real test repository (CONDUCTOR_TEST_REPO).
export default defineConfig({
  test: {
    globalSetup: [RUN_TEMP_SETUP],
    include: ['src/**/*.github.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
