// The names of the variables a sandbox reads: those the sandbox sets itself
// (site-sandbox.ts), and those a service may not replace (config.ts). It
// imports nothing, so config.ts reads it without loading Sandcastle.

/** Where Playwright finds its browsers. */
export const BROWSERS_VARIABLE = 'PLAYWRIGHT_BROWSERS_PATH';

/**
 * Set to "1" in every sandbox, so a project's checks can leave out the tests
 * that need the host, such as those that call ps, which seatbelt() refuses.
 * The pull request checks still run every test before a merge.
 */
export const SANDBOX_VARIABLE = 'CONDUCTOR_SANDBOX';

/** The variable pnpm reads its store's folder from. */
export const STORE_VARIABLE = 'PNPM_CONFIG_STORE_DIR';

/** The variable pnpm 12 puts its lock folder under, in place of /tmp. */
export const LOCKS_VARIABLE = 'XDG_RUNTIME_DIR';

/** Every variable the sandbox sets of its own, beside the URLs of the run's services. */
export const SANDBOX_OWN_VARIABLES: readonly string[] = [
  BROWSERS_VARIABLE,
  SANDBOX_VARIABLE,
  STORE_VARIABLE,
  LOCKS_VARIABLE,
];

/** Variables the agent, Node, git or the loader already read. */
const READ_VARIABLES: readonly string[] = [
  'HOME',
  'PATH',
  'TMPDIR',
  'USER',
  'LOGNAME',
  'SHELL',
  'NODE_OPTIONS',
];

const READ_PREFIXES: readonly string[] = ['CLAUDE_', 'ANTHROPIC_', 'GIT_', 'DYLD_', 'LD_'];

/**
 * Variables the sandbox, the agent, Node, git or the loader already read, which
 * a service may not replace.
 */
export const isReservedVariable = (name: string): boolean =>
  READ_VARIABLES.includes(name) ||
  SANDBOX_OWN_VARIABLES.includes(name) ||
  READ_PREFIXES.some((prefix) => name.startsWith(prefix));
