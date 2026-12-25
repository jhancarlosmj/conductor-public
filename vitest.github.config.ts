import { defineConfig } from 'vitest/config';

// The GitHub adapter against a real test repository (CONDUCTOR_TEST_REPO).
export default defineConfig({
  test: {
    include: ['src/**/*.github.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
