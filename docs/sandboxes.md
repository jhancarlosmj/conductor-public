# Clones and sandboxes

Each agent and each reviewer runs inside Sandcastle's `seatbelt()` sandbox, with
no GitHub credentials. The Conductor is the only part with the token.

## The trusted clone

The Conductor reads nothing it decides on from the project's clone, whose
objects an agent can rewrite in place: the policy, the reviewers' prompts, what
the agent's commit changes, its commits and where it stands come from the
trusted clone, `.sandcastle/trusted`, which no sandbox mounts. It fetches the
base from origin and takes the agent's commit from the agent's own clone with a
fetch that checks every object against its hash; a commit that does not come
whole goes to `needs-decision`. A read of a commit the trusted clone does not
hold fails: no read takes it from the project's clone
(jhancarlosmj/conductor#22).

Each reviewer works in a `clonefile(2)` copy of it under `.sandcastle/reviews`,
with the project's git hooks and token, removed when the review ends (ADR 0005).

## A clone for each ticket

Each ticket's agent works in a clone of its own,
`.sandcastle/runs/<ticket>/clone`: a `clonefile(2)` copy of the trusted clone,
which the host sets up before any sandbox sees it, with the project's git hooks
and token, and the ticket's branch at the base origin gave. It stays until the
ticket closes, so a resume finds the branch, the work not yet committed and a
rebase left half done as the agent left them. The branch's tip is read, and the
agent's commit taken, only from that clone: a ticket with none has no tip and no
commit to take, and a branch of the same name in the project's clone changes
neither where a new clone starts nor what is reviewed
(jhancarlosmj/conductor#18).

Every run, the agent's, each reviewer's, the walk's and the store's fill, opens
a run site of its role (`src/run-site.ts`, as `src/site-roles.ts` says for each
role): its clone, a copy of the trusted clone (`src/site-copies.ts`), its store
copy, a copy of the project's toolchains for the agent, a reviewer or the
walk's stack when the project names any (`src/toolchains.ts`, see
[Toolchains](configuration.md#toolchains)), its token if its role gets one, and a
sandbox on the clone's own checkout (Sandcastle's `createSandbox()` with the
`head` strategy), so Sandcastle makes no worktree, and nothing one agent plants
in its clone's `.git` reaches another run or a decision of the host (ADR 0006).

As its sandbox starts, the site declares the sandbox run in
`.sandcastle/sandbox-runs/`, which no sandbox mounts: the ticket, the role, the
reviewer, the sha, the start, the tick's pid and start time, the log, and, as
Sandcastle makes the sandbox and before anything runs in it, its own
`sandcastle-seatbelt-*` folder. It withdraws it once the sandbox is closed, and
each tick first sweeps those a dead tick left (ADR 0010).

## What a run leaves running

Nothing a sandbox run starts outlives it (ADR 0020). Each run and each command
in its sandbox gets an abort signal. A timeout fires it as the time is up; the
brake, read every minute while the run goes on, as it comes on; and the site
fires it as it closes, should nothing have fired it before. Sandcastle then
kills the run's process group.

A process that called `setsid` has left that group, as Claude Code's background
commands do, so the host also kills, with `SIGKILL`, every process of its own
user whose `HOME` or `TMPDIR` lies in the run's `sandcastle-seatbelt-*` folder,
whose arguments name that folder, or whose working directory is inside it. It
does so before the sandbox closes, so none loses its home while it lives, and
again after, waits for them to end, and only then removes the copy, the store
copy and the declaration. One still alive after that keeps its run declared, for
a later sweep. The host kills only by a folder named `sandcastle-seatbelt-*`
right in its own temporary folder. A server an agent meant to keep goes too.

macOS shows `ps` no environment of its own binaries, such as `zsh` or `sleep`,
so for those only the arguments and the working directory count. The sweep kills
the processes of each run a dead tick declared, by the folder its declaration
holds, and lists the host's processes only when such a run is there. It never
touches a run still going. The tick's summary says how many it killed and of
which run, as `#7 agent run: killed 2 stray processes it left`.

A process an agent leaves running, out of Sandcastle's process group, keeps its
sandbox's rights, which Seatbelt grants by path: so between runs the clone stays
where no sandbox may write, and moves to `.sandcastle/runs/<ticket>/exposed`
only while its agent's sandbox runs. The host copies the ignored files, writes
the token and fetches the base with the clone out of that process's reach, and
moves every folder it removes out of it first. Such a process can still write to
files it opened before the clone moved, so it can fill the disk; it reaches
nothing the host reads, since the commits are hashed as the trusted clone
fetches them, and the token, the hooks and the ignored files are new files at
each run.

The push and the merge go from the trusted clone, as the GitHub App over HTTPS,
so the project's `pre-push` hook does not run. The trusted clone's reads (its
fetches and the tip of a branch) still use origin as the project's clone names
it, so a credential set only in the project's clone's config must be set for
`.sandcastle/trusted` too. Copying the trusted clone takes about 35 ms and a few
KiB on a repository of about 1,200 files; checking the branch out, about 120 ms
and the size of its files.

## Git on the host

Every git command of the host goes through `src/host-git.ts`, and none follows
what an agent plants in the git dir it shares: each names its git dir, so git
never climbs to the clone above an emptied one; a git dir a sandbox can write is
walked first, and anything but a plain file or folder in it (a link, a FIFO, a
socket, a device), an `alternates` file, a `commondir` file naming another git
dir, or, in a clone the Conductor made, the git dirs of submodules, sends the
ticket to `needs-decision`; each command is stopped once its time runs out.

`bin/git`, first on the Conductor's `PATH`, runs the same walk before
Sandcastle's commands and refuses `git gc`. It also refuses every command in a
git dir it cannot walk whole, such as one with a folder closed by its mode or an
ACL. The paths an agent's commit never
needs, or that git writes through a link, are read-only to every sandbox; a run
on its clone's own checkout may write that clone's `HEAD` and `ORIG_HEAD`, so
its agent can switch branches and rebase (ADR 0005, ADR 0006).

The trusted clone keeps its own lock (`src/trusted-clone.ts`): each of its
operations, such as a fetch, a read, the receipt of an agent's commit, a push
or the merge, holds it once for all it does, and making a run's clone holds it
once for every step, through `exclusive`. No other module runs git in the
trusted clone, finds its folder or takes its lock, and a test fails if one does.
Closing a ticket runs no git command in the project's clone, so it takes no
lock of that clone; the wiki's commits wait for the wiki's own lock, and no
lock is held while an agent or a reviewer runs. Every command
of the host runs with automatic gc and reflogs off, so no automatic gc repacks
refs meanwhile and no commit needs `logs`.

## What the agent receives

The agent receives the issue body and the comments of `trustedAuthors` as a
data block in its prompt, with the run's limits. The Conductor comments with the
host's `gh` login, so that login must be in `trustedAuthors` for its own
comments to reach the agent. Its only secret is `CLAUDE_CODE_OAUTH_TOKEN`, which
Sandcastle reads from the clone's `.sandcastle/.env` (keep `.sandcastle/` ignored
by git). [`conductor init`](new-project.md) writes it.
