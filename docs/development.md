# Development

## Tests and checks

- `pnpm run check`: `pnpm run check:agent`, which is types, lint and the fast
  suite (in-memory tracker, scripted sandbox) but the host tests, and needs no
  Orca CLI; then `pnpm run test:host`, the rest of the fast suite; then the
  Orca panel's types, tests, rendered scenarios and manifest, and the plugin
  as the package carries it, built in `dist/`
  (`pnpm run check:panel`, which needs the `orca` CLI). `pnpm run test` runs
  the whole fast suite at once.
- Every vitest run, whatever its config, makes a folder of its own in the
  host's temporary folder (`vt-*`), points `TMPDIR` at it and removes it once
  the run ends, passed or failed, following no link a test planted
  (`vitest.temp-dir.ts`, the `globalSetup` of every config). A test may leave
  what it makes in `tmpdir()`; a folder that will not go fails the run, with
  its path. `test/run-temp.test.ts` runs each config to check it. Output a
  person reads after a failure goes through `keepOutput`
  (`test/kept-output.ts`), which writes it outside that folder.
- `pnpm run test:github`: the GitHub adapter against a test repository. It
  opens issues and pull requests there and sets commit statuses on its own
  branches. Needs `CONDUCTOR_TEST_REPO=owner/name`.
- `pnpm run test:docker`: the services against the host's Docker: a
  PostgreSQL per ticket, unreachable from outside `127.0.0.1`, and no container
  or volume after the run. Run it by hand with Docker up.
- `pnpm run test:seatbelt`: a real ticket through a real agent in `seatbelt()`,
  two real tickets at once, each with its own clone and PostgreSQL, and a
  test inside `seatbelt()` that reaches its run's PostgreSQL. Both runs open
  issues in the test repository, and remove their clones from
  `CONDUCTOR_TEST_CLONE` in an `afterAll`, failed or not: every suite that
  opens tickets there calls `removeTestClones` (`test/github-repo.ts`), and
  `test/test-clones.test.ts` checks that each does. Needs
  Docker up, `CONDUCTOR_TEST_REPO` and `CONDUCTOR_TEST_CLONE` (a clone of it
  with `.sandcastle/.env`). Run it by hand on macOS, outside any other Seatbelt
  sandbox.
- `test/agent-check.seatbelt.test.ts`, part of `test:seatbelt` and alone as
  `pnpm run check:agent:seatbelt` (no Docker, no test repository): the commands
  the release reviewer's prompt gives, an install from a store copy and
  `pnpm run check:agent`, exit with 0 on this checkout's HEAD inside
  `seatbelt()`, with no `orca` on its PATH. Commit first: it checks HEAD, not
  the working tree. It is one of this repository's host checks.
- The walk's probes, part of `test:seatbelt`, in
  `test/screen-walk.seatbelt.test.ts` (no Docker, no test repository):
  the stack reads the harness and writes neither the harness nor the
  results, nor opens the FIFOs; the harness writes the results and opens
  the FIFOs, and reads neither the stack nor the trusted clone; the walk
  file's process writes nowhere, reaches no network and lists no `~/.ssh`;
  a process either leaves in a session of its own writes nothing after
  them. A whole walk of a stand-in project, whose walk file lies from an
  exit handler and a process that outlives it, still fails, and the test
  prints each step's time.
- A walk whose install writes a git hook, part of `test:seatbelt`, in
  `test/walk-install.seatbelt.test.ts` (no Docker, no test repository): with
  no hook in the project's clone, the install fails with EPERM and the walk
  names it; with the hook installed on the host by `hooksInstallCommand`,
  Playwright's headless shell in the harness's sandbox takes the screen's
  evidence at 390 and 1280 pixels wide. It needs Playwright's headless shell
  on the host: `playwright install chromium-headless-shell`.
- The sandbox probes, part of `test:seatbelt`: run them alone after changing
  the Sandcastle version or the sandbox's settings, with
  `pnpm run test:seatbelt test/probes test/hooks`. Inside the agent's sandbox,
  reading `~/.claude`, `~/.config/gh`, `~/.ssh` and the wiki
  (`CONDUCTOR_WIKI_PATH`, default `~/.wiki`) fails, as do `gh auth token`, the
  login keychain, `git credential-osxkeychain`, signing with any ssh-agent
  that `lsof -U` finds, Docker and writing outside the run's clone. Writing in
  the clone, `node`, the network, the host's `localhost` and headless Chromium
  work, and a hook of the repository refuses a real agent's command. An agent
  that plants replacements, a rewritten object, a link or entries of
  `.git/worktrees` in its clone, one of them over and over while another
  ticket's run starts, changes no other run's clone, neither the project's nor
  the trusted clone, and no repository of the host; the trusted clone refuses
  its commit, and a resume finds its uncommitted work and a rebase half done. With the
  `packageManager` pinned with its hash, `pnpm install --frozen-lockfile` works,
  its `prepare` hook installer ends without errors, a second ticket's install
  downloads nothing, and an agent that alters its installed package and every
  file of its store copy, or tries the project's store, leaves the second
  ticket's package unchanged. A process an agent leaves running that swaps
  the folders of its run's private home and tmp for links, as Sandcastle removes
  them, empties nothing of the host. The probe prints how long each install took. No probe
  prints a secret: only exit codes and byte counts. The keychain probe stores
  a credential of its own for a `.invalid` host and erases it after. The hook
  test needs `CONDUCTOR_TEST_CLONE`; Chromium needs Playwright's
  `chromium-headless-shell` installed on the host.

## The Conductor's own repository

This repository is a project of the Conductor too (ADR 0021), with a
configuration that is its own and not the starter policy [`init`](new-project.md) proposes:

- `.conductor/policy.json` protects every path (`**`), since an agent's change
  would otherwise become the code that ticks. A person merges each change.
- `.claude/reviewers/release-reviewer.md` checks each commit against
  `CONTEXT.md`, the ADRs and the rules in `CLAUDE.md`: a test with every fix,
  identifiers in English, and no attribution to a tool.
- The agent and the release reviewer run `pnpm run check:agent`: `typecheck`,
  `lint` and the fast suite but the host tests, which needs no Orca CLI and
  runs inside `seatbelt()`. The reviewer installs first from its copy of the
  project's store, since its checkout has no `node_modules`.
- The host tests (`pnpm run test:host`, the files `vitest.host-tests.ts`
  names) start `ps`, open sandboxes of their own or listen on Unix sockets,
  and `check:panel` needs Orca's CLI. So the person runs on the host, before
  the push, `pnpm run check`, which runs them after `check:agent`, and
  `pnpm run check:agent:seatbelt`, which runs the reviewer's install and
  `check:agent` inside a real `seatbelt()` sandbox. The policy's `hostChecks`
  puts both in the comment.
- It has no pull request checks, and its project file keeps
  `maxParallelTickets` at 1, the value `init` writes when
  `--max-parallel-tickets` is left out.
