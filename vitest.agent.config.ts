import { defineConfig } from 'vitest/config';
import { HOST_TESTS } from './vitest.host-tests.ts';
import fast from './vitest.config.ts';

// The fast suite but the host tests, as `pnpm run check:agent` runs it inside
// a seatbelt() sandbox (jhancarlosmj/conductor#75). A sandbox runs git more
// slowly than the host, so each test gets longer than vitest's 5 seconds.
export default defineConfig({
  ...fast,
  test: {
    ...fast.test,
    exclude: [...(fast.test?.exclude ?? []), ...HOST_TESTS],
    testTimeout: 30_000,
  },
});
