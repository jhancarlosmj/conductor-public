# Configuration

A project is set up in two files: a JSON on the host, which holds what is of that
machine, and the policy in the reviewed repository.

## The project file

One JSON file per project, in `~/.conductor/projects/`, which `conductor init`
writes; see `projects/example.json` in this repository, the template and never
a project, for every key. Git ignores every other file in `projects/`, since
each holds paths of its own machine. `clonePath` is a clone
used only by the Conductor. `pinnedIssue` is the number of the issue whose
`conductor:paused` label stops the whole Conductor. `maxParallelTickets`
(optional, a whole number of at least 1, default 1) caps how many tickets the
Conductor works at once. The host's own cap, across every project, lives in
`~/.conductor/host.json` (see
[The host's cap](tick.md#the-hosts-cap)).

`branchPrefix` and `branchName` name each ticket's branch, and with it the logs
of its runs. `branchName` (optional) is `"number"`, the default, for the prefix
and the ticket's number (`agent/12`), or `"title"` to add a short form of the
ticket's title (`agent/12-add-the-journal`), in whatever language the title is.
A ticket that already ran keeps the branch its journal names.

## The App and the notified person

`githubApp` and `notify` are required (ADR 0019). `githubApp` is
`{ "appId": <the App's id>, "privateKeyPath": "<absolute path>" }`: the App the
Conductor writes as and its private key on the host, which must be under
`~/.conductor/`. `notify` is the GitHub
login, with no `@`, that the Conductor mentions when it needs a person; it is
apart from `trustedAuthors`. A JSON without either does not load, and says
which one it lacks; `conductor init` adds them to a file written before them.

## Actions minutes

`actionsMinutes` is optional: `{ "budget": 2000, "reserve": 100 }` gives the
Actions minutes the repository's owner has each month and how many of them to
keep back (`reserve`, default 0, at most the budget). Each tick then reads the
minutes used this month once, as it starts, with `gh api`, from
`organizations/<owner>/settings/billing/usage` (or `users/<owner>/...` when the
owner is no organization), summing the minutes of the `actions` product as the
plan counts them: Linux once, Windows twice, macOS ten times, and a runner it
does not know once, which the summary names. An answer with no Actions minutes,
or a `gh` silent for 20 seconds, is a read that failed.

With fewer minutes left than the reserve, a ticket whose GO stands is held in
`agent:review`: the Conductor pushes no branch and opens no pull request, which
would start CI, comments once on the ticket, and opens the pull request in a
later tick that reads enough minutes. The merge, the agents, the walks and the
reviewers go on. A read that fails, for want of the billing scope or a network,
holds nothing back, and the tick's summary says why. Each summary says the
minutes read and the tickets held, and the panel shows them (ADR 0015). Left
out, the Conductor never reads the minutes.

## Services

`services` is optional. Each service has a `name`, an `image` pinned by digest
(`@sha256:...`), the `port` it listens on in the container, its container
`environment`, a `ready` command that Docker runs inside the container until it
succeeds, and `urls`: the sandbox variables to set, where `{port}` becomes the
port on `127.0.0.1`. A variable may not replace one the sandbox uses (`HOME`,
`PATH`, `TMPDIR`, `CLAUDE_*` and the like). Docker runs on the host, so the
sandbox has none of its own. Container names start with
`conductor-<project>-<ticket>-`.

## What every sandbox gets

Every sandbox has `CONDUCTOR_SANDBOX=1`, so a project's checks can leave out the
tests that need the host, such as those that call `ps`, which `seatbelt()`
refuses; the pull request checks still run every test before a merge.

Every sandbox may run headless Chromium: it gets Chromium's Mach services and
the host's Playwright browsers (`PLAYWRIGHT_BROWSERS_PATH`, default
`~/Library/Caches/ms-playwright`), read-only, at the same path.

## The pnpm store

Every run of an agent or a reviewer installs with the pnpm that the project's
`packageManager` pins, which corepack downloads into the sandbox's empty home,
from a store copy of the run's own (`PNPM_CONFIG_STORE_DIR`). The project's
store lives in the clone's `.sandcastle/pnpm/store`, which no sandbox sees, and
only one command writes it: `pnpm fetch`, in a sandbox of its own at the sha a
fetch of `<baseBranch>` from origin reports, each time that sha has changed
since the last fill. The fill checks that sha out in a copy of the trusted clone
of its own, under `.sandcastle/pnpm/copies`, with no Claude token, and removes
the copy when it ends: no agent's sandbox sees it, and git reads a rewritten
object without checking it. A `.sandcastle/pnpm/clone` that an older Conductor
left is no longer read, and a person can remove it.

A base without `pnpm-lock.yaml` has nothing to fetch. `pnpm fetch` runs no
install script, but it does run the base's own pnpm settings and
`.pnpmfile.cjs`: code a reviewer passed and the Conductor merged. A fill stops
after `FILL_TIMEOUT_MINUTES` (`src/pnpm-store.ts`), each of its sandboxes gets
`CLOSE_TIMEOUT_SECONDS` to close, and either way the store's lock goes.

Every git command the Conductor runs on the host ignores `refs/replace/*`, the
commit-graph and the list of shallow commits, which an agent can write and which
would change what git reads or takes for a commit's parents (`hostGitEnv` in
`src/shared-clone.ts`).

Each run gets a copy of the store, made with one `clonefile(2)` call (APFS
shares the blocks, so a copy of a store of 150,000 files takes about two
seconds), writable, and removed when the run ends, whatever flags, access lists
or permissions an agent left on it; a copy that will not go is moved aside, so
it never keeps the next copy from being made, and each later copy tries it again
and says in the tick's output, with its size, when it still will not go. So
`pnpm install --frozen-lockfile` downloads only what the base's lockfile lacks,
and nothing an agent changes in its copy reaches another run (ADR 0003).

A fill that fails keeps the packages it fetched before it stopped; the run
downloads what the store still lacks, and the next run tries the fill again.

The copy needs the store on APFS and the system's Python (`/usr/bin/python3`,
part of the Xcode Command Line Tools that git comes with), which reaches
`clonefile(2)`. pnpm 12 locks its stores in
`/tmp/pnpm-store-operation-locks-<uid>` unless `XDG_RUNTIME_DIR` is set, so each
run, and each fill, gets an empty lock folder of its own there: no sandbox
shares one with another run or with the host's own pnpm.

## Git hooks

`gitHooksInstall` is optional: the command, as a list of words run from the
repository's root, that writes the project's git hooks into the clone and
writes nothing when they are in place, such as
`["node", "tooling/git-hooks/install.ts"]`. Those hooks go into the clone's
`.git/hooks`, which no sandbox may write, since git on the host and every later
sandbox's commits run what is there (ADR 0004); each run's clone takes a copy
of them. Each fill runs the command at the base in a sandbox, in a copy of the
trusted clone of its own with the project's hooks, where it cannot write them:
when it fails, the project's hooks are not the base's, and the tick prints the
exact command to run on the host. That command takes the installer from the
base as the trusted clone has it, in a temporary folder, and points it at the
project's clone's git dir with `GIT_DIR`:

```sh
d=$(mktemp -d) && GIT_NO_REPLACE_OBJECTS=1 git -C <clonePath>/.sandcastle/trusted archive <base> | tar -x -C "$d" && (cd "$d" && GIT_DIR=<clonePath>/.git GIT_NO_REPLACE_OBJECTS=1 node tooling/git-hooks/install.ts)
```

Never run the installer from a checkout of the project's clone, nor a full
`pnpm install` there: an agent may have written that clone's HEAD, refs, index
and objects, and a full install runs every dependency's scripts, both outside
the sandbox and with the host's credentials. Once the hooks are in place, the
install inside the sandbox finds them and writes nothing.

A project needs `gitHooksInstall` whenever its `prepare` script, or anything
else its install runs, writes git hooks, as `tooling/git-hooks/install.ts` does
in the example of `projects/example.json`. Without it nothing checks the clone's
hooks, and with no hook in the clone every install in a sandbox fails: the
agent's, the reviewers' and the walk's.

A walk whose harness cannot install at the base reaches no reviewer. The
Conductor moves the ticket to `needs-decision`, with no failure counted, and its
comment names the install's command, its exit code and the end of its output.
With `gitHooksInstall` the comment also gives the command above, and says when
the check of the hooks found them not the base's; without it, the comment asks
for it. Once a person has run the command, they put the ticket back in
`agent:review`, and the Conductor walks and reviews the same commit again
(jhancarlosmj/conductor#27).

## Ignored files

`ignoredFiles` is optional: a list of paths relative to the repository, each a
file or a folder that git ignores, such as `["prototype"]`, none inside another.
`ignoredFilesFrom`, an absolute path outside `clonePath`, is the folder of the
host they come from, laid out as the repository, such as a person's own
checkout; `ignoredFiles` needs it. Seatbelt lets a run read nothing outside its
clone, so before each sandbox starts, the agent's and each reviewer's, the
Conductor copies those paths into the run's clone (jhancarlosmj/conductor#4). It
reads the folder on the host, and no sandbox mounts it.

The copy follows no symbolic link and refuses a FIFO, a socket or a device in
the folder, so nothing outside those paths reaches the clone. It also refuses a
path the clone's commit holds, or one that the commit's own `.gitignore` files
do not ignore: a folder must be ignored as a whole, not only its files. Those
`.gitignore` files are read from the commit in the trusted clone, so neither one
left uncommitted in the clone, nor its `.git/info/exclude`, nor the host's
excludes file counts. So no copy covers a file of the commit, and nothing copied
goes into one.

An agent's clone, kept for a resume, may still hold an earlier copy: whatever is
at the path is removed first, a link without what it points at, and copied again
from the folder, so the agent never gets a copy it could have touched. A path
missing from the folder moves the ticket to `needs-decision` with a comment that
names it, before any agent or reviewer runs; any other refusal does the same
before the run's sandbox starts.

An agent can still add one of those paths with `git add -f`. So when a commit
of the agent's branch adds or changes one, even one a later commit takes out
again, the ticket goes to `needs-decision` before any reviewer runs, unlike a
change to a protected path, which is reviewed first. The
comment names the paths and never quotes their content. Case is ignored, as
for protected paths. The Conductor reads those commits from the trusted clone
and checks them again before every push, so no copy reaches origin.

For a project `webapp` of `acme/webapp` whose ignored `prototype/` folder
sits beside an ignored `specification.pdf`, `~/.conductor/projects/webapp.json`
takes these two lines, the prototype only, never the PDF, with `<home>` the
absolute path of the home folder that holds the main checkout:

```json
  "ignoredFiles": ["prototype"],
  "ignoredFilesFrom": "<home>/projects/webapp",
```

## Toolchains

`toolchains` is optional: a list of folders of tools on the host whose commands
write inside their own installation, such as Flutter's, which writes
`bin/cache/engine.stamp` on every command, `flutter --version` and
`dart --version` included (jhancarlosmj/conductor#82). Seatbelt lets a sandbox
read `/opt` but not write it, so without a copy each of those commands exits
with 1. Each entry is `{ "folder", "path" }`:

- `folder` is an absolute path on the host, outside `clonePath` and not holding
  it. A link, as Homebrew makes, is followed.
- `path` lists the folders inside it, such as `["bin"]`, that go at the start of
  the `PATH`, in that order, before those of any later entry.

```json
  "toolchains": [{ "folder": "/opt/homebrew/share/flutter", "path": ["bin"] }],
```

The agent, each reviewer and the walk's stack get a copy of their own, made
with `clonefile(2)` under `.sandcastle/toolchains` of the project's clone,
writable, and removed when the run ends. The walk's harness, the triage, the
store's fill and the check of the git hooks get none. A copy of Flutter's 3.8
GB takes a fraction of a second, since APFS copies no byte, and its removal a
few seconds. What a run writes in its copy reaches neither the host's folder
nor another run's copy. A copy a dead tick left is removed by the next copy,
as the store's copies are.

Sandcastle puts the host's `PATH` over the one a sandbox is given, so the
Conductor writes the copy's folders in front of every command the sandbox runs.
A login shell, `zsh -lc`, `bash -lc` or `sh -lc`, runs `/etc/zprofile` or
`/etc/profile` first, which put `/opt/homebrew/bin`, and the host's Flutter,
first again. So before anything runs, the Conductor also writes `.zprofile`,
`.bash_profile` and `.profile` in the sandbox's home, each putting the copy
first once more. They are not protected from the agent: they only change its
own shells, and go with the sandbox. `command -v flutter` names the copy in
every one of those shells.

`clonefile(2)` clones only within one volume. `conductor doctor` fails when a
folder or a folder of its `path` does not exist, or when the folder is on
another volume than `clonePath`. Each run checks the same before it makes
anything; when the check fails, no agent or reviewer starts, and the ticket goes
to `needs-decision` with a comment that names the folder. A project without
`toolchains` gets no copy, no profile files and no doctor check.

Pub's cache of packages (`PUB_CACHE`) is not part of a toolchain: each run
downloads its packages into its own home.

## The walk of the screens

`screenWalk` is optional: the walk of a ticket's screens, which the Conductor
runs before the release reviewer when the agent's commit changes the walk file
(ADR 0008). `file` is the walk file's path in the repository, with `{ticket}`
for the ticket's number. `install`, also optional, runs in both sandboxes
before anything else. `start` and `stop` run in the stack's sandbox, a copy at
the agent's sha with the run's services, where the harness is read-only.
`walk` runs in the harness's sandbox, a copy at the exact base, the only one
that may write the results. `child` runs the walk file in a process the host
starts, which may write nothing, reaches no network and reads only the
system, Node and the harness's folder. `timeoutMinutes` (a whole number of at
least 1, default 30) bounds the whole walk; `stop` runs whatever happens.
Seatbelt refuses a signal from one command of a sandbox to a process another
command started, so `stop` must end the stack some other way, such as a file
the stack watches. A stack that
outlives the walk can still write nothing of the harness or the results.

### The commands' placeholders

Each command is a list of words, and may use only these placeholders:

| Placeholder                | Value                                                                              | In                                 |
| -------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------- |
| `{ticket}`                 | the ticket's number                                                                | every command                      |
| `{sha}`, `{base}`          | the agent's commit, the base's sha                                                 | `install`, `start`, `walk`, `stop` |
| `{checkout}`               | the stack's checkout                                                               | `start`, `stop`                    |
| `{harness}`                | the harness's checkout                                                             | `start`, `walk`, `stop`, `child`   |
| `{port}`, `{origin}`       | a free port on 127.0.0.1, and `http://127.0.0.1:<port>`, which the stack serves on | `start`, `walk`, `stop`            |
| `{walk}`                   | the walk file, in the harness's checkout                                           | `walk`, `child`                    |
| `{results}`                | the results folder                                                                 | `walk`                             |
| `{fromChild}`, `{toChild}` | the two FIFOs to the walk file's process                                           | `walk`                             |
| `{stackLog}`               | the stack's log, an empty file the host makes for the walk                         | `start`, `walk`, `stop`            |

`walk` never gets `{checkout}`: the harness's sandbox cannot read the stack's
copy. What it needs of the stack, such as the mail codes a walk signs in with,
the stack writes in `{stackLog}`, a file the host makes outside both copies
before either sandbox opens. The stack's sandbox may write that file and the
harness's may only read it; the walk file's process cannot read it at all. The
host removes it once the walk ends (#34).

### The harness and the walk file

The harness speaks to the walk file's process through the two FIFOs: it reads
what the process writes on its standard output from `{fromChild}`, and what it
writes into `{toChild}` reaches the process's standard input. The process has no
IPC channel, its errors go nowhere, and it may start no process of its own: its
sandbox allows no fork, so the walk file runs in that one Node process. The
harness opens `{toChild}` for writing before it opens `{fromChild}` for reading.
Once done, it closes `{toChild}`; the host kills the process two seconds later,
and the harness reads the end of `{fromChild}`. Each way carries at most 64 MiB;
past that the walk is inconclusive.

Only then does it write the `.md` files at the top of `{results}`, which say
what passed and what failed, and it exits 0 once they are all written. A step
that fails, a timeout, a walk that leaves no `.md` file, and a walk command that
ends any other way, with another code or by a signal, make the walk
inconclusive, with the reason in the reviewer's prompt; the files such a harness
left are there as context only. An `install` that fails in the harness, at the
base, is the one exception: the environment failed, not the change, so no
reviewer runs and the ticket waits for a person (see [Git hooks](#git-hooks)). A
stack that fails the same `install` where the harness passed it is the change's,
and its cause goes to the reviewer.

The walk always runs with the harness at the base, never with a harness the
change edits (ADR 0008). After a STOP on a commit whose walk failed, the agent
is told the walk ran with the base's harness: a walk that relies on what the
change adds to the harness fails, and a change to the harness proves itself with
the harness's own tests. The results stay under
`<clonePath>/.sandcastle/walks/<ticket>` until the ticket closes.

### What a walk with no evidence keeps

A walk that gives no evidence on some criterion once the stack was asked to
start also leaves the stack's output in `stack/` of its results folder (#46):
`stack.log`, the end of `{stackLog}`, and `start.log` and `stop.log`, the end of
each command's output. A walk gives no evidence on some criterion when it is
inconclusive or when one of its `.md` files holds the word `failed`, `refused`
or `inconclusive`, in any case; a `stop` that exits with another code than 0 or
does not end keeps the same.

The host reads at most the last 64 KiB of `{stackLog}`, without following a link
and only as a plain file. It takes out the colours, then what may hold a secret
(the values of the run's services, private key blocks, every line with `[mail]`,
the user and password of an address, the value of a key whose name ends in a
word such as `token`, `secret` or `password`, tokens with a known shape, and the
host's home, written `~`), and then cuts each text to its last 40 lines and
4,000 characters. Words that say why a stack fell over, such as Node's `code:
'EADDRINUSE'`, stay. The reviewer's prompt quotes the three, and the comment of
the move after the review quotes the end of the log and the output of `stop` in
code blocks. A walk that gives evidence and stops cleanly keeps nothing more,
and `{stackLog}` itself is still removed.

### The repository's copy of the block

A project may keep a copy of its block in its repository, at
`docs/conductor-screen-walk.json`, as `{"screenWalk": {...}}`, so its agents,
who cannot read the host, know how they are walked. The Conductor runs only
the host's block, never the copy (ADR 0008). Before each walk it reads the copy
from the base, as data, checks it with the same rules as the configuration
(each command's placeholders), and compares it with the host's block (#41).
A copy that is not valid, or that differs, is named in the walk's result:
which command, which words, which placeholder the Conductor refuses. The
release reviewer reads it, and so does the comment of a ticket that goes to
`needs-decision` after the walk. A repository without the copy is walked as
before, with no warning. Every prompt of the agent, a resume and a hand-back
included, lists the host's commands with their placeholders unfilled and the
placeholders each may use.

### An example

For `webapp`, whose harness takes `--stack-log`, `~/.conductor/projects/webapp.json`
takes this block, which its `docs/conductor-screen-walk.json` must match:

```json
  "screenWalk": {
    "file": "tooling/walks/{ticket}.ts",
    "install": ["pnpm", "install", "--frozen-lockfile"],
    "start": [
      "node", "{harness}/tooling/walk/stack.ts", "start", "--ticket", "{ticket}",
      "--checkout", "{checkout}", "--port", "{port}", "--stack-log", "{stackLog}"
    ],
    "walk": [
      "node", "tooling/walk/walk.ts", "walk", "--walk", "{walk}",
      "--origin", "{origin}", "--out", "{results}", "--commit", "{sha}",
      "--stack-log", "{stackLog}",
      "--from-child", "{fromChild}", "--to-child", "{toChild}"
    ],
    "child": ["node", "tooling/walk/child.ts", "{walk}"],
    "stop": ["node", "{harness}/tooling/walk/stack.ts", "stop", "--ticket", "{ticket}", "--checkout", "{checkout}"],
    "timeoutMinutes": 30
  },
```

The stack needs the project's PostgreSQL, so its `services` keep naming
`TEST_POSTGRES_URL`: the walk gets the services of the review it runs for.

## The wiki

`wiki` is optional. `wiki.clonePath` is a clone of the wiki used only by this
project's Conductor, `wiki.branch` (default `main`) is where it commits and
pushes, `wiki.paths` are the globs an agent's patch may change, and
`wiki.commitScope` goes into the commit's `docs(<scope>): <subject> (#<ticket>)`
message. Keep the wiki's own instructions out of `wiki.paths`.

## The policy

The policy lives in the reviewed repository, at `policyPath` (default
`.conductor/policy.json`), and is read only from `origin/<baseBranch>`, as is
every reviewer's prompt. A change to any of them on an agent's branch has no
effect.

```json
{
  "protectedPaths": [".conductor/**", ".github/**", ".claude/**"],
  "verdictReviewer": {
    "prompt": ".claude/agents/release-reviewer.md",
    "model": "claude-opus-5-5",
    "effort": "high"
  },
  "pathReviewers": [
    {
      "name": "database",
      "paths": ["migrations/**", "src/db/**"],
      "exclude": ["**/*.spec.ts"],
      "prompt": ".claude/agents/database-reviewer.md",
      "model": "claude-sonnet-5-5"
    }
  ]
}
```

`effort` (`low`, `medium`, `high`, `xhigh` or `max`) and `maxTurns`, a positive
integer, are optional, as they are for the project's `agent`. `pathReviewers` is
optional; each name is unique and made of letters, digits, dots, dashes or
underscores. `exclude`, a list of globs, is optional: a path that both `paths`
and `exclude` cover does not run that reviewer, though another path of the same
change may. Every glob of the policy matches a name that starts with a dot as
any other, in `protectedPaths`, `paths` and `exclude` alike: `**` covers
`.gitignore` and `.claude/`, and an `exclude` of `**/*.md` leaves out
`.github/pull_request_template.md` too.

`hostChecks`, a list of commands, is optional. They are the checks no sandbox
can run, such as one that needs a tool of the host. The Conductor runs none of
them: the comment of a protected change in `needs-decision` names them, between
the command that shows the change and the one that pushes it, for the person to
run on the host first.

The policy file and every reviewer's prompt are always protected paths, whatever
`protectedPaths` says, so that an agent's change to them waits for a person
after the GO. The reviewers of such a change still run with the prompts and the
policy of `origin/<base>`, never the ones the change edits (ADR 0005).
