import { defineConfig } from 'vitest/config';

// The services against the host's real Docker. Run by hand, with Docker up.
export default defineConfig({
  test: {
    include: ['src/**/*.docker.test.ts'],
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
