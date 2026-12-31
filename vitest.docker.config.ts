import { defineConfig } from 'vitest/config';
import { RUN_TEMP_SETUP } from './vitest.temp-dir.ts';

// The services against the host's real Docker. Run by hand, with Docker up.
export default defineConfig({
  test: {
    globalSetup: [RUN_TEMP_SETUP],
    include: ['src/**/*.docker.test.ts'],
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
