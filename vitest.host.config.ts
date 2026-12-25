import { defineConfig } from 'vitest/config';
import { HOST_TESTS } from './vitest.host-tests.ts';
import fast from './vitest.config.ts';

// The host tests alone (vitest.host-tests.ts): the part of the fast suite no
// sandbox can run, which a person runs on the host with `pnpm run test:host`.
export default defineConfig({
  ...fast,
  test: { ...fast.test, include: HOST_TESTS },
});
