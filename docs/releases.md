# Releases

## The package

`@jhancarlosmj/conductor` on npm (ADR 0021) holds `dist/`, `LICENSE`,
`README.md` and `package.json`, and nothing else: no `projects/` and no `.ts`
file, since Node strips types only outside `node_modules`. `pnpm run build`
compiles `src/`, but its tests, to `dist/src/` with `tsconfig.build.json`, and
copies `bin/git` to `dist/bin/`, so the host's git commands find it beside the
code as in the checkout (ADR 0005). The package also carries, in
`node_modules/`, the patched Sandcastle and its dependencies
(`bundleDependencies`), since npm does not apply pnpm's patches (ADR 0021).
Make the tarball with `pnpm pack`, and publish with `pnpm publish`: both run the
build first, then `scripts/stage-package.ts`, which copies what the package
holds to `.package/`, with the bundle laid out as npm expects, and pack that
folder (`publishConfig.directory`). The copy leaves out every source map, and
the checkout's `node_modules/` stays as pnpm installed it. `npm pack` and
`npm publish` refuse to run. `src/package.test.ts` packs the checkout, installs
the tarball offline with an empty npm cache in a folder of its own, checks that
the Sandcastle there is the patched one and that no source map came with it,
and runs `conductor init|doctor|tick --help` there. Publishing is a person's
step.

## The public repository

The Conductor is developed in a private repository, with its issues, and each
version goes to a public repository as one commit, with no history (ADR 0023).
Both scripts below run from a checkout of the private repository, with `gh`
logged in. `PUBLIC_REPO` names the public repository
(`jhancarlosmj/conductor-public` by default) and `PRIVATE_REPO` the private one
(`jhancarlosmj/conductor`).

### Making a release

1. Write `.private-names` at the root, if this machine has none: one name per
   line that nothing published may carry. Git ignores it, and
   `pnpm run check:agent` then checks every versioned file against it.
2. Raise `version` in `package.json` on `main`.
3. Run `node scripts/public-release.ts`. It exports `main` with `git archive`,
   leaves out `.private-names`, `.claude/`, `.conductor/`, `docs/agents/`,
   `CLAUDE.md` and `test/own-config.test.ts`, points `repository`, `homepage`
   and `bugs` of the exported `package.json` at the public repository, and
   fails, naming file and line, when the tree holds a private name. Then, in a
   clone in a temporary folder, it commits the tree as `release: vX.Y.Z` on
   top of the last release, with the noreply address as author and committer,
   tags it `vX.Y.Z`, and prints the push it would run.
4. Look at the clone it names, then run it again with `--push` to push the
   branch and the tag, or `--push --npm` to also publish the package to npm
   from a checkout of the public commit.

The script never creates the public repository. When `gh` cannot see it, it
prints the `gh repo create` command to run.

### Importing a pull request or an issue

- `node scripts/public-import.ts pr <n>` applies the commits of public pull
  request `<n>`, with their authors, on a new branch `public/pr-<n>` from
  `main`, by a three-way `git am`. When they do not apply cleanly it names the
  files that clash and leaves no branch. Review the branch and merge it like
  any other; the change reaches the public repository with the next release.
- `node scripts/public-import.ts issue <n>` opens a private issue with the
  public issue's title, its body and a link to it. When a private issue
  already holds that link, it opens none and names it.

Neither writes on the public repository unless given `--close`: then it
comments on the pull request that the change ships in the next release, or
on the issue a link to the private issue, and closes it.

## Patched dependencies

The Conductor pins Sandcastle 0.20.0 and patches it locally (ADR 0007).
0.20.0 fixes mattpocock/sandcastle#1915 itself: it moves each folder a sandbox
can write where no sandbox writes before it removes it, so a process the agent
left behind can no longer swap one for a link and have a folder of the host
emptied. The patch, `patches/@ai-hero__sandcastle@0.20.0.patch`, keeps two
things 0.20.0 does not do.

- `dist/unpin-tree.js` clears the flags, access lists and modes such a process
  can put on files and folders inside, once the folder is out of reach, so the
  removal takes all of it. Without it, a run whose agent flagged one file
  immutable leaves its private folder in the host's temp dir for good. It runs
  before the removal of `seatbelt()`'s and `bwrap()`'s private folders, as the
  sandbox closes and on shutdown, and of each worktree and record that
  `remove()` and `pruneStale` move aside.
- `dist/read-env-file.js` changes how Sandcastle reads `<repo>/.sandcastle/.env`
  on the host, where it takes each sandbox's environment from (ADR 0008). It
  reads it only as a plain file of its own, with one link count and no more
  than 1 MiB, in a plain folder, with no link on the way, and `resolveEnv`
  takes `CLAUDE_CODE_OAUTH_TOKEN` alone from it, with no value taken from the
  host's environment when the key has none. Any other key could widen a
  sandbox: `DEVELOPER_DIR` adds a folder to what `seatbelt()` lets it read.
  Without the patch, `SSH_AUTH_SOCK=` gave a sandbox the user's ssh-agent, and
  a link there could bring any file of the host, the project's token included.

pnpm applies the patch on every install, from `patchedDependencies` in
`pnpm-workspace.yaml`. `src/sandcastle-patch.test.ts` fails in `pnpm run check`
if the installed Sandcastle is not the version `package.json` pins, if a
folder a sandbox writes is removed in place or not all of it goes, or if the
read of `.sandcastle/.env` changes. `docs/upstream/sandcastle-issue.md` holds
the text of an upstream issue for both parts, not yet sent.

### Updating Sandcastle

1. Read the release notes of every version in between against
   `src/run-site.ts`, `src/site-sandbox.ts`, `src/sandcastle-runner.ts`,
   `src/pnpm-store.ts` and `src/walk-sites.ts`,
   and write down in ADR 0007 what changes for the Conductor.
2. Set the new version in `package.json`, and in `patchedDependencies`, then
   make the patch again for it with
   `pnpm patch @ai-hero/sandcastle@<version>`, following the changes in the old
   patch file, and `pnpm patch-commit`. Remove the old file from `patches/`.
   Drop a part of the patch only once the release does the same:
   `src/sandcastle-patch.test.ts` must pass without that part.
3. Set the version in `src/sandcastle-patch.test.ts`, then run
   `pnpm run check` and the whole `pnpm run test:seatbelt`. The probes that
   swap the private folders and a worktree's folders for links,
   `pnpm run test:seatbelt test/probes -t "1915"`, and the probe of a process
   that rewrites `.sandcastle/.env`,
   `pnpm run test:seatbelt test/probes -t "second adversarial review of #8"`,
   must pass.
4. pnpm 12 refuses a version younger than its minimum release age. Name the
   exact version in `minimumReleaseAgeExclude` in `pnpm-workspace.yaml` only
   when the update cannot wait, and remove the entry once the version is old
   enough.
