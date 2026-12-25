# Conductor

Runs coding agents on tickets inside Sandcastle's `seatbelt()` sandbox, with no
GitHub credentials. The Conductor is the only part with the token: it reads the
tracker, labels and comments, and later pushes and merges.

The code, the ADRs and this README cite issues as `jhancarlosmj/conductor#N`.
Those issues live in the private repository where the Conductor is developed,
so from outside the links do not open (ADR 0023).

## One tick

```sh
conductor tick <name>
conductor tick <name> --dry-run
```

`conductor` is the package's one executable, with `init`, `doctor`,
`tick` and the panel's commands (see «The panel from a terminal»); each takes
`--help`. In a checkout, `pnpm run init|doctor|tick` and
`bin/conductor` run the same commands from the `.ts` files.

A name is its file in `~/.conductor/projects/<name>.json`, where every
project lives (ADR 0021); a path to a JSON, absolute or relative to the
folder the tick runs in, works too. `--projects-dir` names another folder for
the names, as the tests do.

With `--dry-run` the tick runs dry: it lists the tickets, reads the journal
and prints what a tick would do with each, in the order a tick takes them,
and does nothing of it. It moves, launches and comments on nothing, takes no
lock of a ticket or a slot, sweeps nothing, and writes neither the journal nor
any other file. It reads the locks only to say which tickets and slots a live
tick holds, the host's slots among them when `~/.conductor/host.json` sets a
cap. It decides each ticket where the tick does: the order in
`src/tick-order.ts`, a ticket in review in `src/review-step.ts`, with the tip
of its branch read as the review reads it, and a ready one in
`src/ready-step.ts`.

### When the tick says its configuration does not load

A broken configuration is a project's JSON that is missing or does not load.
A tick that finds one does nothing else. It writes one line to the tick log,
with no stack trace: the project, what is wrong (often the field that is
missing) and the command that fixes it, the same one the doctor gives. Then it
exits with 78 (`EX_CONFIG`), which marks an invalid configuration. The project
is named by the `name` in its JSON when the JSON still gives one, otherwise by
the name of its file.

The first tick with a given broken configuration also shows a macOS
notification titled `Conductor: <name>`, since the launchd job writes only to
its log. The ticks after it stay quiet while the line stays the same, and
notify again when it changes or when it comes back after a tick that loaded.
What was told is kept in `~/.conductor/broken-configs/` before the
notification goes out: when it cannot be kept there, no notification goes out,
rather than one on every tick, and a notification that could not be sent is
tried again on the next tick. A dry run says the same line and exits with 78,
but sends no notification and writes nothing.

When you see that notification or that line:

1. Run `conductor doctor <name>`. It names what the JSON lacks and how to fix
   it.
2. Fix `~/.conductor/projects/<name>.json`. A field that a newer version
   requires, such as `githubApp` or `notify`, is set as «Configuration» says.
   For `githubApp`, the wizard in «The GitHub App» creates the App and its key.
3. Run `conductor doctor <name>` again until nothing fails. The next tick of
   the launchd job loads the JSON; there is no need to reload the job.

If no notification shows up, allow notifications for Script Editor in System
Settings: macOS shows those that `osascript` sends under its name.

`tick()` takes the lowest-numbered ready ticket (open, labelled `readyLabel`, no
state label, every blocker closed), moves it to `agent:queued` and
`agent:running`, runs the agent on a new branch from `origin/<baseBranch>` in a
clone of the ticket's own, and moves it to `agent:review` when the agent ends with the
completion signal and at least one commit. Anything else moves it to
`needs-decision`. Each move leaves a comment on the ticket.

A move writes only while the ticket still carries the state label the tick
read; if a person changed it meanwhile, the tick writes nothing more on that
ticket, names it in its output, and the next tick reads it again. The verdict
reads the ticket the same way before it pushes, and the closing before it
touches the wiki, so a person who moves the ticket while the reviewer or the
merge runs stops the rest. A ticket with two state labels is in conflict: the
tick moves it to `needs-decision`, removes the other state labels and names them
in the comment. Nothing moves a ticket out of `needs-decision`; a person hands
it back by removing the label.

GitHub tells label names apart regardless of case, and so does the Conductor:
`Ready-For-Agent` on an issue is the ready label `ready-for-agent`, and
`Agent:Review` the state `agent:review`. The tick, the dry run, the doctor and
the panel all compare names through `src/label-names.ts`.

A tick first takes a ticket in `agent:review`, if there is one. The review
goes in this order (ADR 0018). A change that holds the Conductor's own folder
or an ignored file goes to `needs-decision` at once, before any reviewer:
those checks protect the host. When the agent's commit no longer sits on top
of `origin/<base>` (a base advance), no reviewer runs: the Conductor resumes
the agent's session to rebase onto the new base and run its checks again, and
the next tick reviews the rebased commit. A change to a protected path is
rebased the same way. A base advance is not a failure; a rebase that leaves
the commit off that same base is. Then the Conductor walks the screens, if the
ticket has a walk. Then it runs, one after another, each path reviewer whose
`paths` in the policy cover a path the change touches that its `exclude` does
not, then the reviewer that gives the verdict. Each runs in a fresh
sandbox with services of its own, on a throwaway branch at the exact commit the
agent reported, in a copy of the trusted clone of its own, after a check of the
brake. A path reviewer returns a report as
structured output (`ticket`, `commit`, `reviewer`, `defects`); an empty list of
defects passes, and output outside the schema counts as a defect. Every path
reviewer that applies runs; the defects of all of them make one failure, and
with none their reports reach the verdict's reviewer in its prompt. A path
reviewer that does not finish leaves the ticket in `needs-decision`. The
verdict's reviewer gives its verdict as structured output
(`ticket`, `commit`, `verdict`, `reasons`). Output that does not match the
schema, or names another ticket or commit, counts as STOP. A change to a
protected path goes through all of this as any other change does, and a defect
or a STOP on it resumes the agent's session in the same way. With GO on a
change that touches a protected path, the ticket goes to `needs-decision`
instead of being pushed. The comment opens with the verdict, names the
protected paths, and gives the command that shows the change on the host and
the one that pushes its branch from the trusted clone. The Conductor pushes
nothing of it, opens no pull request and merges nothing: a person does that
once they have read it. With GO, no
protected path touched and no commit crediting a tool, the Conductor checks the
base again, pushes that commit to its branch, opens a pull request whose body
quotes the verdict, records the `checks-pending` event in the journal, and
leaves the ticket in `agent:review`. Every wait for the checks counts from that
event. The ticks that follow run no reviewer on it: they read the pull request
checks on that exact commit (check runs and commit statuses; one on another
commit does not count). While one is still running the ticket waits, and once
`CHECKS_TIMEOUT_MINUTES` (`src/review.ts`) have passed it goes to
`needs-decision`, with no failure counted. A failed check, `timed_out` and
`startup_failure` included, is a failure: the agent's session resumes with the
name of each check that failed and the end of its log. A check cancelled,
stale or waiting for approval leaves nothing for the agent to fix and goes to
`needs-decision`, as do checks the tracker cannot read. With every check
passed, or none at all once `NO_CHECKS_GRACE_MINUTES` have passed (GitHub
creates checks a little after the push), the Conductor checks the base once
more and merges by pushing the same commit to `origin/<base>` as a fast-forward
(ADR 0002). Git refuses that push if the base moved on in the meantime, which
counts as a base advance, as does a base that advanced while the checks ran.
A tick that stopped after the GO and before `checks-pending` pushes the commit
and opens the pull request again, both idempotent, without another review.
The tracker then confirms that the pull request
shows as merged. A STOP, a credited commit or a failed check resumes the
agent's own session with the reasons; the third failure in a row, a GO on a
protected path, or a branch that moved goes to `needs-decision`.

The agent ends with a closing report inside `<closing-report>` tags: a proof
for each acceptance criterion of the ticket and, when the project has a wiki,
either a patch to it or the reason it needs nothing. The agent cannot see the
wiki. A report outside its schema counts as a failed attempt before any
reviewer runs.

Instead of the completion signal, the agent may end an attempt with a question
inside `<question>` tags: what it asks, at least two options and its
recommendation. A valid question counts even when the completion signal comes
with it; one outside its schema counts as no completion signal. The Conductor
records the question in the journal, after the attempt and its commit, and
posts it with the move to `needs-decision`. While the question is open, a
ticket handed back is never launched again. With an answer (the comments of
`trustedAuthors` written after the question, excluding the Conductor's own),
the tick resumes the session that asked with those comments, the journal
records the answer, and the count of failures starts again at zero. Without
one, the ticket goes back to `needs-decision`. The Conductor comments with a
person's login, so on GitHub every comment of a move ends with the hidden mark
`<!-- conductor -->`, which tells its comments apart. An attempt reaches
`agent:review` only while its branch holds a commit of the agent, old or new.

A ticket handed back from `needs-decision` with the agent's commit on its
branch and no question open is never launched again from the base either. The
comments of `trustedAuthors` written since the Conductor's last comment count as
an answer: the tick resumes the agent's session with them, the journal records
them as a hand-back, and the count of failures starts again at zero. The agent
answers in its final message, which the Conductor posts on the ticket, and
commits only if they ask for a change. Without such a comment, the ticket goes
back to `needs-decision` and nothing runs. A ticket whose agent made no commit
is launched again.

Once merged, the Conductor closes the ticket:

1. It commits the wiki patch on the wiki's `origin/<branch>`, citing the
   ticket, and pushes it. A patch that does not apply, or that changes
   anything but plain files under `wiki.paths`, leaves the ticket open in
   `needs-decision`.
2. It ticks the acceptance criteria in the ticket's body and closes it.
3. It removes the ticket's own clone under `.sandcastle/runs`, the commit the
   trusted clone kept for it, the results of its walks of the screens, and the
   branch on origin. It leaves the project's clone as it is.
4. It moves the ticket to `agent:done` with a comment that lists each
   criterion with its proof, and the wiki commit or the line
   «Wiki: sin cambios, porque …».

A tick that dies after the merge leaves the ticket in `agent:review`; the next
tick only finishes the closing. That holds once the ticket is closed too, and
so off the tracker's listing: the journal lists every merged ticket whose
closing has not ended, and a tick takes it up from where the last one stopped,
whether that one died or a brake stopped it. A person who moved the ticket
since keeps it: the journal records it as handed over and the Conductor leaves
it alone.

The local journal (`.sandcastle/journal/<ticket>.json` in the clone) keeps each
ticket's events in order: every attempt with its session, commit, closing
report and closing request, every failure with its reasons, every verdict, the
pull request and the wait for its checks, the merge, the wiki commit and the
closing. The ticket record is
replayed from them (`docs/adr/0001-journal-as-event-log.md`), so the failures in
a row since the last launch are counted from the history, and no tracker
comment can reset them. An event that breaks one of the journal's invariants is
a bug of the Conductor and sends the ticket to `needs-decision`. A ticket that
merged is never launched again: handed back as ready, it is only closed. The
cleanup leaves the journal, for a later audit.

Each run of an agent or a reviewer gets the project's `services`, started on
the host for that run alone: one container per service, published only on
`127.0.0.1` on a port Docker picks, with its URLs passed to the sandbox as
variables. The prompt names the variables, never the URLs. When the run ends,
however it ends, the containers go with their volumes, so a closed or
abandoned ticket leaves none; the database does not outlive the run. A service
that cannot start moves the ticket to `needs-decision` before the run. Each
tick first removes whatever containers a dead tick left for the project. Each
container carries the pid and start time of the tick that started it, so the
sweep never removes those of a run still going, in this tick or in another.

The brake is the `conductor:paused` label. On the project's pinned issue
(`pinnedIssue`) it stops the whole Conductor; on one ticket, that ticket alone.
A tick that starts with the global brake on does nothing, and a tick leaves a
braked ticket as it is. The brake is read again before every write outward
(a move, the push, the pull request, the merge, the closing, the wiki commit,
the cleanup on origin) and before the reviewer runs, so a brake put on
mid-tick stops what follows and leaves the ticket where it was. The one move
it lets through records the end of an attempt that tick ran, from
`agent:running` to `agent:review` or `needs-decision`, so the next tick does
not take the ticket for an orphan.

A tick works up to `maxParallelTickets` tickets at once (1 when left out):
the tickets in `agent:review` first, lowest number first, then the ready ones.
Each ticket at work holds a slot, and a ticket in `needs-decision` holds none,
so a ticket waiting for a person never keeps another one waiting. A slot a
step frees goes to the next ticket in the tick's queue. launchd does not start
a project's job again while its last tick lives, so one long agent would hold
back every verdict if the tick read the tracker only once. Instead, while its
steps go on, a tick lists the tickets again every `RELIST_AFTER_MS`
(`src/tick.ts`), and that listing's queue, in the same order, replaces the old
one: a ticket that reached `agent:review` or became ready meanwhile takes the
next free slot. Each listing respects the global brake and each ticket's brake
as they stand then, and the global brake is read again before each ticket
starts. A listing that fails leaves the steps going, the next one tries again,
and the tick reports the failure once it ends, once per message with how many
times it came. Once no step goes on, a tick that started one since its last
listing lists once more and starts what it finds, except the tickets it has
already worked, which are left to the next tick; it ends when that listing
starts nothing, or every slot is another tick's. Ticks run by hand may still overlap: each ticket a tick
works is under its own lock in the clone's `.sandcastle/locks/`, so a ticket
another tick holds is left to it and its slot counts against the cap. A ticket
the first listing of a tick finds in `agent:queued` or `agent:running` that no
tick holds was left there by a tick that died, so it goes to `needs-decision`,
unless a tick moved it on since the listing.
A step that fails leaves its ticket where it is; the tick still prints what the
other steps did, then exits with the errors. Each lock holds its holder's pid
and the time it started, so a lock whose pid another process got since its
holder died is taken over.

Every project on the host runs its sandboxes in the same Docker, so two
projects with two slots each could open four sandboxes at once. An optional
`~/.conductor/host.json`, `{ "maxParallelTickets": 2 }`, caps the tickets at
work across every project of the host: each one then holds a slot of the host
too, a lock in `~/.conductor/locks/` with the same liveness as a project's, so
a host slot a tick that died held is taken over. A tick takes the ticket's
lock, then a slot of the project, then one of the host; when one is missing it
lets go of the ones it took and the ticket waits, as it does for a slot of its
project. No two ticks wait on each other, since they all take them in that
order, and only a ticket that already has its project's slot takes one of the
host's, so a project with no free slot never holds the host's for a moment and
leaves another project's tick waiting for nothing. Without `host.json`, or with no cap in it, only the project's slots
count. A `host.json` the tick cannot read, or whose cap is not a whole number
of at least 1, fails the tick before it moves anything.

The Conductor reads nothing it decides on from the project's clone, whose
objects an agent can rewrite in place: the policy, the reviewers' prompts, what
the agent's commit changes, its commits and where it stands come from the
trusted clone, `.sandcastle/trusted`, which no sandbox mounts. It fetches the
base from origin and takes the agent's commit from the agent's own clone with a
fetch that checks every object against its hash; a commit that does not come
whole goes to `needs-decision`. A read of a commit the trusted clone does not
hold fails: no read takes it from the project's clone (jhancarlosmj/conductor#22). Each reviewer works in a `clonefile(2)` copy of
it under `.sandcastle/reviews`, with the project's git hooks and token, removed
when the review ends (ADR 0005).

Each ticket's agent works in a clone of its own,
`.sandcastle/runs/<ticket>/clone`: a `clonefile(2)` copy of the trusted clone,
which the host sets up before any sandbox sees it, with the project's git hooks
and token, and the ticket's branch at the base origin gave. It stays until the
ticket closes, so a resume finds the branch, the work not yet committed and a
rebase left half done as the agent left them. The branch's tip is read, and
the agent's commit taken, only from that clone: a ticket with none has no tip
and no commit to take, and a branch of the same name in the project's clone
changes neither where a new clone starts nor what is reviewed
(jhancarlosmj/conductor#18). Every run, the agent's, each
reviewer's, the walk's and the store's fill, opens a run site of its role
(`src/run-site.ts`, as `src/site-roles.ts` says for each role): its clone, a
copy of the trusted clone (`src/site-copies.ts`), its store copy, its token if its role gets one,
and a sandbox on the clone's own checkout (Sandcastle's `createSandbox()` with
the `head` strategy), so Sandcastle makes no worktree, and nothing one agent plants in its clone's `.git` reaches
another run or a decision of the host (ADR 0006). As its sandbox starts, the
site declares the sandbox run in `.sandcastle/sandbox-runs/`, which no sandbox
mounts: the ticket, the role, the reviewer, the sha, the start, the tick's pid
and start time, the log, and, as Sandcastle makes the sandbox and before
anything runs in it, its own `sandcastle-seatbelt-*` folder. It withdraws it once the sandbox is closed, and
each tick first sweeps those a dead tick left (ADR 0010).

Nothing a sandbox run starts outlives it (ADR 0020). Each run and each command
in its sandbox gets an abort signal. A timeout fires it as the time is up; the
brake, read every minute while the run goes on, as it comes on; and the site
fires it as it closes, should nothing have fired it before. Sandcastle then
kills the run's process group. A process that called `setsid` has left
that group, as Claude Code's background commands do, so the host also kills,
with `SIGKILL`, every process of its own user whose `HOME` or `TMPDIR` lies in
the run's `sandcastle-seatbelt-*` folder, whose arguments name that folder, or
whose working directory is inside it. It does so before the sandbox closes,
so none loses its home while it lives, and again after, waits for them to end,
and only then removes the copy, the store copy and the declaration. One still
alive after that keeps its run declared, for a later sweep. The host kills only
by a folder named `sandcastle-seatbelt-*` right in its own temporary folder. A server an agent meant to keep goes too. macOS shows
`ps` no environment of its own binaries, such as `zsh` or `sleep`, so for those
only the arguments and the working directory count. The sweep kills the
processes of each run a dead tick declared, by the folder its declaration
holds, and lists the host's processes only when such a run is there. It never
touches a run still going. The tick's summary says how many it killed and of
which run, as `#7 agent run: killed 2 stray processes it left`.

A process an agent leaves
running, out of Sandcastle's process group, keeps its sandbox's rights, which
Seatbelt grants by path: so between runs the clone stays where no sandbox may
write, and moves to `.sandcastle/runs/<ticket>/exposed` only while its agent's
sandbox runs. The host copies the ignored files, writes the token and fetches
the base with the clone out of that process's reach, and moves every folder it
removes out of it first. Such a process can still write to files it opened
before the clone moved, so it can fill the disk; it reaches nothing the host
reads, since the commits are hashed as the trusted clone fetches them, and the
token, the hooks and the ignored files are new files at each run. The push and the merge go
from the trusted clone, as the GitHub App over HTTPS, so the project's
`pre-push` hook does not run. The trusted clone's reads (its fetches and the
tip of a branch) still use origin as the project's clone names it, so a
credential set only in the project's clone's config must be set for
`.sandcastle/trusted` too. Copying the trusted clone takes about 35 ms and a few
KiB on a repository of about 1,200 files; checking the branch out, about 120 ms
and the size of its files.

Every git command of the host goes through `src/host-git.ts`, and none follows
what an agent plants in the git dir it shares: each names its git dir, so git
never climbs to the clone above an emptied one; a git dir a sandbox can write is
walked first, and anything but a plain file or folder in it (a link, a FIFO, a
socket, a device), an `alternates` file, a `commondir` file naming another
git dir, or, in a clone the Conductor made, the git dirs of submodules, sends
the ticket to `needs-decision`; each command is stopped once its
time runs out. `bin/git`, first on the Conductor's `PATH`, runs the same walk
before Sandcastle's commands and refuses `git gc`. The paths an agent's commit
never needs, or that git writes through a link, are read-only to every sandbox;
a run on its clone's own checkout may write that clone's `HEAD` and
`ORIG_HEAD`, so its agent can switch branches and rebase (ADR 0005, ADR 0006).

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

The agent receives the issue body and the comments of `trustedAuthors` as a
data block in its prompt, with the run's limits. The Conductor comments with the
host's `gh` login, so that login must be in `trustedAuthors` for its own
comments to reach the agent. Its only secret is `CLAUDE_CODE_OAUTH_TOKEN`, which
Sandcastle reads from the clone's `.sandcastle/.env` (keep `.sandcastle/` ignored
by git). `conductor init` writes it.

## Orca panel

`orca-plugin/` is an Orca plugin that shows the whole flow of one project in a sidebar
panel: the tickets by state, each ticket's journal, the agents at work with their logs,
the brake, the slots and the last tick. The runs it shows are the sandbox runs the
host declared, read through the Conductor's `src/sandbox-runs.ts`. It only reads, and it loads one module of this
checkout's `src/`, `panel-reads.ts`, to read the journal as the ticks write it (ADR 0011). See `orca-plugin/README.md`.

```sh
conductor panel install [--approve <fingerprint>]
```

The package carries the plugin, in `dist/orca-plugin/`, and `conductor panel install` gives
that folder to `orca plugin install`; in a checkout, it gives `orca-plugin/`. The plugin runs
code, so Orca lists what it asks for and stops until the command is run again with the
fingerprint Orca printed. Once installed, the command prints the folder to set as
`Checkout del Conductor` in the plugin's settings. Without Orca's CLI on the `PATH` it says so
and installs nothing. No other command of the Conductor calls Orca (ADR 0022).

## The panel from a terminal

```sh
conductor status <name>
conductor answer <name> <n> <text>
conductor hand-back <name> <n> [comment] [--yes]
conductor triage <name> <n> <spec | ready-for-human | ready-for-agent | needs-info>
```

`status` prints what the panel shows of a project: each ticket by state, with
the same badges, the global brake, the last tick and what it moved, and the
issues that wait for triage with the journal's proposal. The other three make
the panel's three writes, and no other: a person's comment on a ticket
(ADR 0013), a hand-back that posts the comment, if there is one, and removes
`needs-decision` (ADR 0014), and a triage label put with the removal of
`needs-triage` (ADR 0017). They run the panel's own code,
`orca-plugin/src/requests.ts`, so they read the issue again and refuse what the
panel refuses, and they write with the person's `gh`, the one on the PATH
(ADR 0022).

The panel's rules hold. `answer` needs its text. A `hand-back` with no comment
says what will happen and asks first, and writes nothing unless the answer is
yes; `--yes` skips only that question, for scripts. `triage` asks nothing:
picking the label is the decision. A name is found as for a tick, and
`--projects-dir` names another folder.

## The panel as a web page

```sh
conductor panel [--no-open]
```

`conductor panel` serves the panel as a page in the browser, for those who do
not use Orca (ADR 0022). It listens on `127.0.0.1` alone, on a free port,
prints the address and opens it; `--no-open` only prints it. The address
carries a token made for that start, and the server refuses any request
without it, or with a `Host` or an `Origin` that is not its own, so another
site open in the browser cannot reach it. The page lists
`~/.conductor/projects/`, and the project chosen is in its address, so two tabs
can show two projects. It shows what the panel in Orca shows and makes the same
three writes, with the person's `gh`, through the panel's own worker. Ctrl-C
stops it.

The package carries the page and its server built, in `dist/web-panel/`. In a
checkout, build them first with `pnpm run build:web`. See
`orca-plugin/README.md` for what the server answers.

## Diagrams

- [How a ticket flows through the Conductor](docs/diagrams/ticket-flow.html), from the tick to the closing, each step cited to its code or ADR (source: [`ticket-flow.md`](docs/diagrams/ticket-flow.md)).
- [Topology](docs/diagrams/topology.png): what runs on the host, in each sandbox and outside, with the sources of each box and arrow in [topology.html](docs/diagrams/topology.html) (source `topology.src.html`, built by `python3 docs/diagrams/build.py`).

## The GitHub App

The Conductor writes on GitHub as a GitHub App of its own, `<slug>[bot]`, not
as the person who runs it (ADR 0019). A person creates the App and installs
it on the project's repository, once, with the wizard:

```sh
bash scripts/create-github-app.sh
```

From the installed package it is `dist/scripts/create-github-app.sh` beside
the package's `dist/src/`; the doctor names its full path. The wizard opens
each page of GitHub and says what to click there: the App's permissions
(read and write on issues, pull requests and contents; read on metadata,
checks and actions; no `workflows`), its id, its private key, and its
installation on the repository alone. It copies the key the browser
downloaded to `~/.conductor/github-app-<owner>.pem`, one per owner of the
repository (lower case), always there, with mode 0600,
sets `~/.conductor/` to 0700, offers to delete the downloaded copy, and ends
with the `conductor init` and `conductor doctor` to run, their paths quoted.
It writes nothing on GitHub itself and keeps no answer between runs. One App serves every project of the same owner; a project of another owner
needs the wizard again, which leaves that owner's key beside the first.

Every write of a tick goes as the App. Before it runs anything, the tick
gets an installation token for each repository it writes on: the tracker's,
where the pushes of an agent's branch and of the base go too, and, when the
project keeps a wiki, the origin of the wiki's clone. A wiki in another
repository needs the App installed there too: add it to the installation's
repositories on GitHub. The project's clone must have the tracker's repository
as its origin; one that names another stops the tick, since a sandbox can
change it. The tracker's `gh` runs with that token alone, and the pushes go to
`https://github.com/<owner>/<repo>.git` with it, in a setting of that one
command, never in a clone's config. A token lives an hour; a tick asks for a
new one before that, and gives each back when it ends. With no key, or a token
GitHub refuses, the tick does not run: its summary says `not ticked, as the
GitHub App has no token`, and why, and it exits with 77. It never falls back
to the person's `gh` login or SSH key.

What stays the person's: the panel's three writes, the push of a protected
change that the Conductor's comment gives as a command, and the reading of the
Actions minutes. The Conductor knows its comments by their author, the App.
The first tick as the App keeps the time in `~/.conductor/app-writes/<project>.json`;
a comment with the Conductor's mark that one of the trusted authors wrote
before then still counts as the Conductor's, on every issue of the project, and
one written after is a person's. The tick, its dry run and the panel read the
same file, so they tell the Conductor's comments apart alike.

## New project

```sh
conductor init <owner/repo>
```

`init` needs the `conductor` executable installed on the `PATH`
(`npm i -g @jhancarlosmj/conductor`), since the launchd job runs it; without
one it says so and stops before any write. In a checkout with none
installed, the job runs the checkout's own `bin/conductor` instead. Before
any write it asks for the GitHub App's id, the path of its key (by default
`~/.conductor/github-app-<owner>.pem` for the repository's owner, where the
wizard leaves it; a key outside
`~/.conductor/` stops it) and the GitHub
login to mention when the Conductor needs a person (by default the host's
`gh` login), unless `--app-id`, `--private-key` and `--notify` give them; an
id that is not a whole number, a key path that is not absolute or a login
with an `@` stops it there. Then it makes the repository a project, step by
step. Each
step first checks whether it is done, so a run that stopped midway, or one on a
project that already exists, does only what was left.

1. On GitHub, it lists the labels it lacks and the pinned issue (the brake's,
   `Conductor: freno del proyecto`) it will create and pin, and writes them
   only after a «sí» on its standard input; `--yes` skips that question and
   the one of step 4, the other write on GitHub, and no other. Without a «sí» it writes nothing, on GitHub or on the host. The
   labels, with their colors and descriptions, come from `src/labels.ts`, the
   list the tracker also creates a missing state label from; it holds the
   triage labels (`spec`, `ready-for-human`, `needs-info`, `needs-triage`)
   with the ready and state labels and the brake. A pinned issue
   of the JSON that is closed is named, and left as it is.
2. It writes `~/.conductor/projects/<name>.json`, outside any checkout, with
   `name` (the repository's name),
   `baseBranch` (its default branch), `clonePath`
   (`~/.conductor/clones/<repo>`), `readyLabel` (`ready-for-agent`),
   `branchPrefix` (`agent/`), `maxParallelTickets` (1), the pinned issue, the
   host's `gh` login as the one trusted author, `githubApp` and `notify` from
   the answers above, and the `agent` that
   `projects/example.json`, the template the repository keeps, shows; the
   package carries no `projects/`, so `init` takes it from `STARTER_AGENT` in
   `src/project-init.ts`, and a test keeps the two the same. A flag sets each of the six: `--name`,
   `--base-branch`, `--clone-path`, `--ready-label`, `--branch-prefix` and
   `--max-parallel-tickets`. It writes the file before any step on the host,
   so a later run reads the values of the first and needs no flag: once the
   file exists, it wins, a flag that says otherwise stops `init`, and the
   change goes in the file. A file written before the App, with no
   `githubApp` or no `notify`, gets what it lacks, asked as above, and the
   rest of it stays as it was.
3. It clones the repository into `clonePath`, in a folder beside it first so
   a cut leaves no half clone, adds `/.sandcastle/` to the clone's
   `.git/info/exclude`, and makes the trusted clone as a tick makes it, with
   the first fetch of the base. A clone of another origin at `clonePath`
   stops it.
4. When the base has no policy at `policyPath`, as GitHub holds it now, and
   no pull request from the branch `conductor/starter-policy` is open, it
   proposes the starter policy: `.conductor/policy.json`, which protects
   `.conductor/**`, `.claude/**` and `.github/**` and gives the verdict with
   the prompt beside it, and `.claude/reviewers/release-reviewer.md`, a
   generic prompt to adapt to the repository. Both come from
   `templates/starter-policy/`, which the package carries in
   `dist/templates/`. After a «sí» (or `--yes`, since it writes on GitHub), it
   commits them on top of the base in the trusted clone, pushes the commit to
   `conductor/starter-policy` and opens the pull request with the person's
   `gh`. Those paths are protected, so a person reviews and merges it; until
   then the project has no policy, and the doctor says so. A base branch named
   `conductor/starter-policy` stops it, since the push would move the base
   with no review. Without a «sí» it
   writes nothing on GitHub, and goes on with the steps on the host.
5. For the Claude token, it asks whether to copy the one of another project
   in `~/.conductor/projects/` that has one, or copies the one of the project
   `--copy-token-from` names without asking. Otherwise it runs
   `claude setup-token` on the person's terminal, which shows the token
   there, and asks the person to paste it at a prompt that does not echo. It
   never reads the token from claude's output, and refuses what is not a
   whole token on one line: `sk-ant-`, no space, at least 100 characters. It
   writes the token to the clone's `.sandcastle/.env`, a new file with mode
   0600, and what it prints goes through the Conductor's redaction
   (`src/redact.ts`) with the token among the values it takes out. A token
   file it finds with another mode goes back to 0600, and one with no token,
   as a cut leaves it, is written again.
6. It writes the launchd job,
   `~/Library/LaunchAgents/com.<user>.conductor.<name>.plist`, which runs
   `<conductor> tick <json>` every five minutes, with `<conductor>` the
   absolute path of the installed executable as the `PATH` finds it and
   `<json>` the file of step 2, never a checkout; its output goes to
   `~/Library/Logs/conductor/<name>.log`, and does not load it. It prints the
   command that does: `launchctl bootstrap gui/$(id -u) <plist>`.
7. It runs the doctor (next section) on the project, and fails when the
   doctor finds something missing. Right after `init`, the job not loaded is
   a note, not a failure. The starter policy not yet merged is a failure of
   the doctor, but when it is the only one, with its pull request open,
   `init` ends with 0 and its last line says the pull request is left to
   merge, with its link.

`--projects-dir` and `--launch-agents` name other folders for the JSON and the
plist, as the tests do. What `init` leaves out (`services`, `screenWalk`,
`gitHooksInstall`, `ignoredFiles`, `wiki`) goes in the JSON by hand, as the
section after the next describes, before the first tick.

## Doctor

```sh
conductor doctor <name>
conductor doctor <path>/<name>.json
```

The doctor says what a project lacks, in this order, with the command that
fixes each thing that fails:

1. `~/.conductor/projects/<name>.json` loads. When it does not, the doctor
   stops here, since every other check needs it. A JSON still in `projects/`
   of a checkout of the Conductor, where projects lived before ADR 0021,
   fails with the `mkdir -p` and `mv` that move it; the doctor finds it there
   by name when `~/.conductor/projects/` lacks it, in the checkout it runs
   from or in the one the project's old launchd job runs (its
   `WorkingDirectory`, or the path of its `src/main.ts`), so the installed
   doctor finds it too. A JSON that is missing or does not load still lets
   the doctor name such an old job, with the commands that rewrite it.
2. The clone is at `clonePath`, and the trusted clone in its `.sandcastle/`.
   A trusted clone missing alone is a note: a tick's first fetch makes it.
3. `.sandcastle/.env` holds a Claude token, with mode 0600. The doctor never
   prints the token.
4. The repository has every label of the Conductor's list (`src/labels.ts`),
   and the pinned issue of the JSON is open and pinned. A closed one is
   reopened; one that does not exist is created anew and its number goes in
   `pinnedIssue`. A label the repository has under other capitals, such as
   `Ready-For-Agent` for `ready-for-agent`, is not missing: the doctor names
   it in a note, with the `gh label edit` that gives it the configuration's
   name, and init does not create it again. It only reads GitHub.
5. The GitHub App's key (`githubApp.privateKeyPath`) is a file, not a link,
   of the user the doctor runs as, with mode 0600, under `~/.conductor/`
   wherever the links of its path lead, and outside every clone: the
   project's, its wiki's, and those of every project in
   `~/.conductor/projects/`. Each failure comes with its fix, its paths
   quoted: the wizard for a missing key, `install` and `mv` for a link,
   `chown`, `chmod 600`, or the `mv` that brings it back to
   `~/.conductor/github-app-<owner>.pem`. The doctor never prints the key.
6. With that key, signed as RS256 with `node:crypto`, the App gets an
   installation token for the repository, found through the API; the token
   is given back at once and never printed. The App must have the
   permissions above and not `workflows`. A key GitHub refuses, an App not
   installed on the repository (with the page that installs it), a missing
   permission or `workflows` (with the App's settings page) fails. A key
   that failed step 5 is neither read nor signed with, and this step fails
   with its fix. The token goes to `https://api.github.com` and nowhere else;
   no variable changes that.
7. `trustedAuthors` does not name the App, as `<slug>`, `<slug>[bot]` or
   `app/<slug>`: its comments would count as a person's answer. While GitHub
   does not take the key, the App's name is unknown and this is a note.
8. The base holds the policy at `policyPath`, as GitHub holds it now, and
   `src/policy.ts` loads it. The base branch is read first, since GitHub
   answers 404 alike for a missing file, a missing branch and a repository
   the login may not read: a branch it cannot read fails as unread, not as a
   missing policy. While it is missing the project has no policy:
   the doctor fails, and names the open pull request of the starter policy,
   with the `gh pr view` that opens it, or says to run `init`, which proposes
   one.
9. Docker answers, for a project with `services`, the only part that needs it.
10. The launchd job is written and runs `conductor tick` on the project's
    JSON, the `conductor` it names is there, and its `PATH` holds `node`,
    `gh`, `git`, `claude` and, for a project with `services`, `docker`; then
    whether launchd has it loaded. A job that runs a checkout's `src/main.ts`,
    as `init` wrote it before ADR 0021, or another JSON, fails with the
    commands that rewrite it: `launchctl bootout` when it is loaded, `rm` of
    the plist and `init`. Nothing migrates it for you. Until it is rewritten,
    each run of such a job fails with 2 and one line in its log that says
    so: `src/main.ts`, `src/init.ts` and `src/doctor.ts` run only through
    `conductor`. A job that is not loaded is a note,
    with the `launchctl bootstrap` command that loads it, never a failure.
11. A dry run (`conductor tick <json> --dry-run`) ends, run as launchd would
    run it: with the job's `conductor` and its variables, over the few launchd gives
    every job. The doctor shows what it said.

A relative path is read from the folder the doctor runs in, as the tick reads it.
It exits with 1 when a check fails and with 0 otherwise, so `init` runs it as
its last step; with 3, still a failure, when every failure waits only on its
open pull request, the starter policy's, which `init` tells apart. `--projects-dir` and `--launch-agents` name other folders, as
for `init`.

## Configuration

One JSON file per project, in `~/.conductor/projects/`, which `conductor init`
writes; see `projects/example.json` in this repository, the template and never
a project, for every key. Git ignores every other file in `projects/`, since
each holds paths of its own machine. `clonePath` is a clone
used only by the Conductor. `pinnedIssue` is the number of the issue whose
`conductor:paused` label stops the whole Conductor. `maxParallelTickets`
(optional, a whole number of at least 1, default 1) caps how many tickets the
Conductor works at once. The host's own cap, across every project, lives in
`~/.conductor/host.json` (see above).

`githubApp` and `notify` are required (ADR 0019). `githubApp` is
`{ "appId": <the App's id>, "privateKeyPath": "<absolute path>" }`: the App the
Conductor writes as and its private key on the host, which must be under
`~/.conductor/`. `notify` is the GitHub
login, with no `@`, that the Conductor mentions when it needs a person; it is
apart from `trustedAuthors`. A JSON without either does not load, and says
which one it lacks; `conductor init` adds them to a file written before them.

`actionsMinutes` is optional: `{ "budget": 2000, "reserve": 100 }` gives the
Actions minutes the repository's owner has each month and how many of them to
keep back (`reserve`, default 0, at most the budget). Each tick then reads the
minutes used this month once, as it starts, with `gh api`, from
`organizations/<owner>/settings/billing/usage` (or `users/<owner>/...` when the
owner is no organization), summing the minutes of the `actions` product as the
plan counts them: Linux once, Windows twice, macOS ten times, and a runner it
does not know once, which the summary names. An answer with no Actions minutes,
or a `gh` silent for 20 seconds, is a read that failed. With
fewer minutes left than the reserve, a ticket whose GO stands is held in
`agent:review`: the Conductor pushes no branch and opens no pull request,
which would start CI, comments once on the ticket, and opens the pull request
in a later tick that reads enough minutes. The merge, the agents, the walks
and the reviewers go on. A read that fails, for want of the billing scope or a
network, holds nothing back, and the tick's summary says why. Each summary
says the minutes read and the tickets held, and the panel shows them
(ADR 0015). Left out, the Conductor never reads the minutes.

`services` is optional. Each service has a `name`, an `image` pinned by digest
(`@sha256:...`), the `port` it listens on in the container, its container
`environment`, a `ready` command that Docker runs inside the container until it
succeeds, and `urls`: the sandbox variables to set, where `{port}` becomes the
port on `127.0.0.1`. A variable may not replace one the sandbox uses (`HOME`,
`PATH`, `TMPDIR`, `CLAUDE_*` and the like). Docker runs on the host, so the
sandbox has none of its own. Container names start with
`conductor-<project>-<ticket>-`.

Every sandbox has `CONDUCTOR_SANDBOX=1`, so a project's checks can leave out the tests that need the host, such as those that call `ps`, which `seatbelt()` refuses; the pull request checks still run every test before a merge. Every sandbox may run headless Chromium: it gets Chromium's Mach services and
the host's Playwright browsers (`PLAYWRIGHT_BROWSERS_PATH`, default
`~/Library/Caches/ms-playwright`), read-only, at the same path.

Every run of an agent or a reviewer installs with the pnpm that the project's
`packageManager` pins, which corepack downloads into the sandbox's empty home,
from a store copy of the run's own (`PNPM_CONFIG_STORE_DIR`). The project's
store lives in the clone's `.sandcastle/pnpm/store`, which no sandbox sees, and
only one command writes it: `pnpm fetch`, in a sandbox of its own at the sha a
fetch of `<baseBranch>` from origin reports, each time that sha has changed
since the last fill. The fill checks that sha out in a copy of the trusted
clone of its own, under `.sandcastle/pnpm/copies`, with no Claude token, and
removes the copy when it ends: no agent's sandbox sees it, and git reads a
rewritten object without checking it. A `.sandcastle/pnpm/clone` that an older
Conductor left is no longer read, and a person can remove it.
A base without `pnpm-lock.yaml` has nothing to fetch. `pnpm fetch` runs no
install script, but it does run the base's own pnpm settings and
`.pnpmfile.cjs`: code a reviewer passed and the Conductor merged. A fill stops
after `FILL_TIMEOUT_MINUTES` (`src/pnpm-store.ts`), each of its sandboxes
gets `CLOSE_TIMEOUT_SECONDS` to close, and either way the store's lock goes. Every git command the Conductor runs on the host ignores
`refs/replace/*`, the commit-graph and the list of shallow commits, which an
agent can write and which would change what git reads or takes for a commit's
parents (`hostGitEnv` in `src/shared-clone.ts`). Each run gets a copy of the store, made with one
`clonefile(2)` call (APFS shares the blocks, so a copy of a store of 150,000
files takes about two seconds), writable, and removed when the run ends,
whatever flags, access lists or permissions an agent left on it; a copy that
will not go is moved aside, so it never keeps the next copy from being made, and
each later copy tries it again and says in the tick's output, with its size,
when it still will not go. So `pnpm install
--frozen-lockfile` downloads only what the base's lockfile lacks, and nothing
an agent changes in its copy reaches another run (ADR 0003). A fill that fails
keeps the packages it fetched before it stopped; the run downloads what the
store still lacks, and the next run tries the fill again. The copy needs the
store on APFS and the system's Python (`/usr/bin/python3`, part of the Xcode
Command Line Tools that git comes with), which reaches `clonefile(2)`. pnpm 12
locks its stores in `/tmp/pnpm-store-operation-locks-<uid>` unless
`XDG_RUNTIME_DIR` is set, so each run, and each fill, gets an empty lock
folder of its own there: no sandbox shares one with another run or with the
host's own pnpm.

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
in the example of `projects/example.json`. Without it nothing checks the clone's hooks, and with no hook in the
clone every install in a sandbox fails: the agent's, the reviewers' and the
walk's. A walk whose harness cannot install at the base reaches no reviewer. The Conductor moves
the ticket to `needs-decision`, with no failure counted, and its comment names
the install's command, its exit code and the end of its output. With
`gitHooksInstall` the comment also gives the command above, and says when the
check of the hooks found them not the base's; without it, the comment asks
for it. Once a person has run the command, they put the ticket back in
`agent:review`, and the Conductor walks and reviews the same commit again
(jhancarlosmj/conductor#27).

`ignoredFiles` is optional: a list of paths relative to the repository, each a
file or a folder that git ignores, such as `["prototype"]`, none inside
another. `ignoredFilesFrom`, an absolute path outside `clonePath`, is the
folder of the host they come from, laid out as the repository, such as a
person's own checkout; `ignoredFiles` needs it. Seatbelt lets a run read
nothing outside its clone, so before each sandbox starts, the agent's and each
reviewer's, the Conductor copies those paths into the run's clone
(jhancarlosmj/conductor#4). It reads the folder on the host, and no sandbox
mounts it. The copy follows no symbolic link and refuses a FIFO, a socket or a
device in the folder, so nothing outside those paths reaches the clone. It
also refuses a path the clone's commit holds, or one that the commit's own
`.gitignore` files do not ignore: a folder must be ignored as a whole, not
only its files. Those `.gitignore` files are read from the commit in the
trusted clone, so neither one left uncommitted in the clone, nor its
`.git/info/exclude`, nor the host's excludes file counts. So no copy covers a
file of the commit, and nothing copied goes into one. An agent's clone, kept
for a resume, may still hold an earlier copy: whatever is at the path is
removed first, a link without what it points at, and copied again from the
folder, so the agent never gets a copy it could have touched. A path missing from the folder moves the ticket to
`needs-decision` with a comment that names it, before any agent or reviewer
runs; any other refusal does the same before the run's sandbox starts.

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

The harness speaks to the walk file's process through the two FIFOs: it reads
what the process writes on its standard output from `{fromChild}`, and what
it writes into `{toChild}` reaches the process's standard input. The process
has no IPC channel, its errors go nowhere, and it may start no process of its
own: its sandbox allows no fork, so the walk file runs in that one Node process. The harness opens `{toChild}`
for writing before it opens `{fromChild}` for reading. Once done, it closes
`{toChild}`; the host kills the process two seconds later, and the harness
reads the end of `{fromChild}`. Each way carries at most 64 MiB; past that the
walk is inconclusive.
Only then does it write the `.md` files at the top of `{results}`, which say
what passed and what failed, and it exits 0 once they are all written. A
step that fails, a timeout, a walk that leaves no `.md` file, and a walk
command that ends any other way, with another code or by a signal, make the
walk inconclusive, with the reason in the reviewer's prompt; the files such a
harness left are there as context only. An `install` that fails in the
harness, at the base, is the one exception: the environment failed, not the
change, so no reviewer runs and the ticket waits for a person (see
`gitHooksInstall` above). A stack that fails the same `install` where the
harness passed it is the change's, and its cause goes to the reviewer. The
walk always runs with the harness at the base, never with a harness the change
edits (ADR 0008). After a STOP on a commit whose walk failed, the agent is told
the walk ran with the base's harness: a walk that relies on what the change
adds to the harness fails, and a change to the harness proves itself with the
harness's own tests. The results stay under
`<clonePath>/.sandcastle/walks/<ticket>` until the ticket closes.

A walk that gives no evidence on some criterion once the stack was asked to
start also leaves the stack's output in `stack/` of its results folder (#46):
`stack.log`, the end of `{stackLog}`, and `start.log` and `stop.log`, the end
of each command's output. A walk gives no evidence on some criterion when it is
inconclusive or when one of its `.md` files holds the word `failed`, `refused`
or `inconclusive`, in any case; a `stop` that exits with another code than 0
or does not end keeps the same. The host reads at most the last 64 KiB of
`{stackLog}`, without following a link and only as a plain file. It takes out
the colours, then what may hold a secret (the values of the run's services,
private key blocks, every line with `[mail]`, the user and password of an
address, the value of a key whose name ends in a word such as `token`,
`secret` or `password`, tokens with a known shape, and the host's home,
written `~`), and then cuts each text to its last 40 lines and 4,000
characters. Words that say why a stack fell over, such as Node's
`code: 'EADDRINUSE'`, stay. The reviewer's prompt quotes the
three, and the comment of the move after the review quotes the end of the log
and the output of `stop` in code blocks. A walk that gives evidence and stops
cleanly keeps nothing more, and `{stackLog}` itself is still removed.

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

`wiki` is optional. `wiki.clonePath` is a clone of the wiki used only by this
project's Conductor, `wiki.branch` (default `main`) is where it commits and
pushes, `wiki.paths` are the globs an agent's patch may change, and
`wiki.commitScope` goes into the commit's `docs(<scope>): <subject> (#<ticket>)`
message. Keep the wiki's own instructions out of `wiki.paths`.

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

To update Sandcastle:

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
build first, and lay the bundle out as npm expects. `npm pack` and
`npm publish` refuse to run. `src/package.test.ts` packs the checkout, installs
the tarball offline with an empty npm cache in a folder of its own, checks that
the Sandcastle there is the patched one, and runs
`conductor init|doctor|tick --help` there. Publishing is a person's step.

## Releases and the public repository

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

## The Conductor's own repository

This repository is a project of the Conductor too (ADR 0021), with a
configuration that is its own and not the starter policy `init` proposes:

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

## Tests

- `pnpm run check`: `pnpm run check:agent`, which is types, lint and the fast
  suite (in-memory tracker, scripted sandbox) but the host tests, and needs no
  Orca CLI; then `pnpm run test:host`, the rest of the fast suite; then the
  Orca panel's types, tests, rendered scenarios and manifest, and the plugin
  as the package carries it, built in `dist/`
  (`pnpm run check:panel`, which needs the `orca` CLI). `pnpm run test` runs
  the whole fast suite at once.
- `pnpm run test:github`: the GitHub adapter against a test repository. It
  opens issues and pull requests there and sets commit statuses on its own
  branches. Needs `CONDUCTOR_TEST_REPO=owner/name`.
- `pnpm run test:docker`: the services against the host's Docker: a
  PostgreSQL per ticket, unreachable from outside `127.0.0.1`, and no container
  or volume after the run. Run it by hand with Docker up.
- `pnpm run test:seatbelt`: a real ticket through a real agent in `seatbelt()`,
  two real tickets at once, each with its own clone and PostgreSQL, and a
  test inside `seatbelt()` that reaches its run's PostgreSQL. Both runs open
  issues in the test repository. Needs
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
