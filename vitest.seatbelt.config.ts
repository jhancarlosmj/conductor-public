import { defineConfig } from 'vitest/config';

// A real ticket through a real seatbelt() agent, and the sandbox probes. Run by
// hand on macOS, outside any other Seatbelt sandbox. Needs CONDUCTOR_TEST_REPO
// and CONDUCTOR_TEST_CLONE. The files run in parallel, but the suites that run
// a tick on CONDUCTOR_TEST_REPO take it in turns, with those of any other
// vitest run on this host too (test/test-repo-lock.ts).
export default defineConfig({
  test: {
    include: ['test/**/*.seatbelt.test.ts'],
    testTimeout: 30 * 60_000,
    hookTimeout: 120_000,
  },
});
