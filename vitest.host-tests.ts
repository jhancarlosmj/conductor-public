// The files of the fast suite that need what only the host gives, so they run
// in `pnpm run test:host` and not in `pnpm run check:agent`, which runs inside
// a seatbelt() sandbox (jhancarlosmj/conductor#75). Each one starts `ps`,
// which the sandbox refuses, opens a seatbelt() sandbox of its own, which
// cannot nest, listens on a Unix socket whose path the sandbox's long tmp
// makes too long, or reads a folder such as /var/empty that the sandbox hides.
export const HOST_TESTS = [
  'src/app-push.test.ts',
  'src/dry-run-matches-tick.test.ts',
  'src/dry-run.test.ts',
  'src/folder-copies-runs.test.ts',
  'src/host-git.test.ts',
  'src/host-slots.test.ts',
  'src/ignored-files.test.ts',
  'src/lock.test.ts',
  'src/package.test.ts',
  'src/panel-commands.test.ts',
  'src/pnpm-store.test.ts',
  'src/project-init.test.ts',
  'src/run-site.test.ts',
  'src/sandbox-runs.test.ts',
  'src/screen-walk.test.ts',
  'src/site-copies.test.ts',
  'src/stray-processes.test.ts',
  'src/toolchain-copies.test.ts',
  'src/walk-install.test.ts',
  'test/test-repo-lock.test.ts',
  'test/without-orca.test.ts',
];
