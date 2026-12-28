# One tick

```sh
conductor tick <name>
conductor tick <name> --dry-run
```

`conductor` is the package's one executable, with `init`, `doctor`,
`tick` and the panel's commands (see [The panel from a terminal](panel.md#the-panel-from-a-terminal)); each takes
`--help`. In a checkout, `pnpm run init|doctor|tick` and
`bin/conductor` run the same commands from the `.ts` files.

A name is its file in `~/.conductor/projects/<name>.json`, where every
project lives (ADR 0021); a path to a JSON, absolute or relative to the
folder the tick runs in, works too. `--projects-dir` names another folder for
the names, as the tests do.

## The dry run

With `--dry-run` the tick runs dry: it lists the tickets, reads the journal
and prints what a tick would do with each, in the order a tick takes them,
and does nothing of it. It moves, launches and comments on nothing, takes no
lock of a ticket or a slot, sweeps nothing, and writes neither the journal nor
any other file. It reads the locks only to say which tickets and slots a live
tick holds, the host's slots among them when `~/.conductor/host.json` sets a
cap. It decides each ticket where the tick does: the order in
`src/tick-order.ts`, a ticket in review in `src/review-step.ts`, with the tip
of its branch read as the review reads it, and a ready one in
`src/ready-step.ts`. It says too which clones of tickets a person closed a
tick would remove and keep, as in [The clones of tickets a person
closed](#the-clones-of-tickets-a-person-closed).

## When the tick says its configuration does not load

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
   requires, such as `githubApp` or `notify`, is set as [Configuration](configuration.md) says.
   For `githubApp`, the wizard in [The GitHub App](github-app.md) creates the App and its key.
3. Run `conductor doctor <name>` again until nothing fails. The next tick of
   the launchd job loads the JSON; there is no need to reload the job.

If no notification shows up, allow notifications for Script Editor in System
Settings: macOS shows those that `osascript` sends under its name.

## States and moves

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

## The review

A tick first takes a ticket in `agent:review`, if there is one. The review goes
in this order (ADR 0018). A change that holds the Conductor's own folder or an
ignored file goes to `needs-decision` at once, before any reviewer: those checks
protect the host.

When the agent's commit no longer sits on top of `origin/<base>` (a base
advance), no reviewer runs: the Conductor resumes the agent's session to rebase
onto the new base and run its checks again, and the next tick reviews the
rebased commit. A change to a protected path is rebased the same way. A base
advance is not a failure; a rebase that leaves the commit off that same base is.

Then the Conductor walks the screens, if the ticket has a walk. Then it runs,
one after another, each path reviewer whose `paths` in the policy cover a path
the change touches that its `exclude` does not, then the reviewer that gives the
verdict. Each runs in a fresh sandbox with services of its own, on a throwaway
branch at the exact commit the agent reported, in a copy of the trusted clone of
its own, after a check of the brake.

A path reviewer returns a report as structured output (`ticket`, `commit`,
`reviewer`, `defects`); an empty list of defects passes, and output outside the
schema counts as a defect. Every path reviewer that applies runs; the defects of
all of them make one failure, and with none their reports reach the verdict's
reviewer in its prompt. A path reviewer that does not finish leaves the ticket
in `needs-decision`.

The verdict's reviewer gives its verdict as structured output (`ticket`,
`commit`, `verdict`, `reasons`). Output that does not match the schema, or names
another ticket or commit, counts as STOP. A change to a protected path goes
through all of this as any other change does, and a defect or a STOP on it
resumes the agent's session in the same way.

With GO on a change that touches a protected path, the ticket goes to
`needs-decision` instead of being pushed. The comment opens with the verdict,
names the protected paths, and gives the command that shows the change on the
host and the one that pushes its branch from the trusted clone. The Conductor
pushes nothing of it, opens no pull request and merges nothing: a person does
that once they have read it.

With GO, no protected path touched and no commit crediting a tool, the Conductor
checks the base again, pushes that commit to its branch, opens a pull request
whose body quotes the verdict, records the `checks-pending` event in the
journal, and leaves the ticket in `agent:review`. Every wait for the checks
counts from that event.

The ticks that follow run no reviewer on it: they read the pull request checks
on that exact commit (check runs and commit statuses; one on another commit does
not count). While one is still running the ticket waits, and once
`CHECKS_TIMEOUT_MINUTES` (`src/review.ts`) have passed it goes to
`needs-decision`, with no failure counted. A failed check, `timed_out` and
`startup_failure` included, is a failure: the agent's session resumes with the
name of each check that failed and the end of its log. A check cancelled, stale
or waiting for approval leaves nothing for the agent to fix and goes to
`needs-decision`, as do checks the tracker cannot read.

With every check passed, or none at all once `NO_CHECKS_GRACE_MINUTES` have
passed (GitHub creates checks a little after the push), the Conductor checks the
base once more and merges by pushing the same commit to `origin/<base>` as a
fast-forward (ADR 0002). Git refuses that push if the base moved on in the
meantime, which counts as a base advance, as does a base that advanced while the
checks ran.

A tick that stopped after the GO and before `checks-pending` pushes the commit
and opens the pull request again, both idempotent, without another review. The
tracker then confirms that the pull request shows as merged.

A STOP, a credited commit or a failed check resumes the agent's own session with
the reasons; the third failure in a row, a GO on a protected path, or a branch
that moved goes to `needs-decision`.

## What the agent ends with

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

## A ticket handed back

A ticket handed back from `needs-decision` with the agent's commit on its
branch and no question open is never launched again from the base either. The
comments of `trustedAuthors` written since the Conductor's last comment count as
an answer: the tick resumes the agent's session with them, the journal records
them as a hand-back, and the count of failures starts again at zero. The agent
answers in its final message, which the Conductor posts on the ticket, and
commits only if they ask for a change. Without such a comment, the ticket goes
back to `needs-decision` and nothing runs. A ticket whose agent made no commit
is launched again.

## The closing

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

## The clones of tickets a person closed

The closing removes a ticket's clone only when the Conductor merged it. A
person who merges the pull request, as with every protected change, or closes
the ticket by hand, leaves no merge in the journal, so no closing removes its
clone. Each tick does it as it starts, before any step
(`src/closed-clones.ts`):

1. It looks at every ticket with a folder under `.sandcastle/runs`, but those
   whose closing the journal holds unfinished, which the closing takes up.
2. It takes the ticket's lock, so one another tick holds is left to it, and
   reads the ticket. An open ticket keeps its clone, and so do one under its own
   brake and one the tracker could not read.
3. Of a closed ticket, it checks that all the work of the clone is on the base,
   fetched from origin once for the whole cleanup: no change left uncommitted,
   untracked files included and ignored ones not; no stash; and for each local
   branch and for `HEAD`, no `+` line in `git cherry <base> <commit>`, so a
   commit merged or rebased onto the base counts as there, and no merge commit
   the base lacks, since `git cherry` leaves those out. Every git command
   runs in the clone through `hostGit`, which walks its `.git` first, since an
   agent wrote it (ADR 0005); the base is read from the trusted clone's objects,
   so nothing is written in the clone. A command that fails keeps the clone.
4. With all its work on the base, and the brake read again, it removes the
   clone, the results of its walks (`.sandcastle/walks/<ticket>`) and the commit
   the trusted clone kept for it. It leaves the journal, and the ticket's branch
   on origin, which is for the person who closed the ticket to keep or delete.
   Nothing is written on the ticket.
5. A clone with work off the base is kept, however old: a pull request merged
   as a squash of several commits is one, since `git cherry` cannot match their
   patches. The tick records why in `.sandcastle/kept-clones/<ticket>.json`, and
   `conductor doctor` names each such clone in a note, with its ticket, its size
   and why. A person decides what to do with it; the doctor removes nothing.

A clone that fails to clean fails no tick and stops the cleanup of no other:
the tick's summary names it and the next tick tries again. The summary names
too each clone removed, and each kept when a tick first keeps it or its reason
changes. A ticket reopened after its clone went is
launched again, in a clone made anew from the base. The dry run says, for each
ticket that is not open, whether a tick would remove its clone or keep it and
why, judged on the base the trusted clone holds, and removes, moves and records
nothing.

## The journal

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

## Services for each run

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

## The brake

The brake is the `conductor:paused` label. On the project's pinned issue
(`pinnedIssue`) it stops the whole Conductor; on one ticket, that ticket alone.
A tick that starts with the global brake on does nothing, and a tick leaves a
braked ticket as it is. The brake is read again before every write outward
(a move, the push, the pull request, the merge, the closing, the wiki commit,
the cleanup on origin, the removal of the clone of a ticket a person closed)
and before the reviewer runs, so a brake put on
mid-tick stops what follows and leaves the ticket where it was. The one move
it lets through records the end of an attempt that tick ran, from
`agent:running` to `agent:review` or `needs-decision`, so the next tick does
not take the ticket for an orphan.

## Tickets in parallel

A tick works up to `maxParallelTickets` tickets at once (1 when left out): the
tickets in `agent:review` first, lowest number first, then the ready ones.

Each ticket at work holds a slot, and a ticket in `needs-decision` holds none,
so a ticket waiting for a person never keeps another one waiting. A slot a step
frees goes to the next ticket in the tick's queue. launchd does not start a
project's job again while its last tick lives, so one long agent would hold back
every verdict if the tick read the tracker only once. Instead, while its steps
go on, a tick lists the tickets again every `RELIST_AFTER_MS` (`src/tick.ts`),
and that listing's queue, in the same order, replaces the old one: a ticket that
reached `agent:review` or became ready meanwhile takes the next free slot.

Each listing respects the global brake and each ticket's brake as they stand
then, and the global brake is read again before each ticket starts. A listing
that fails leaves the steps going, the next one tries again, and the tick
reports the failure once it ends, once per message with how many times it came.
Once no step goes on, a tick that started one since its last listing lists once
more and starts what it finds, except the tickets it has already worked, which
are left to the next tick; it ends when that listing starts nothing, or every
slot is another tick's.

Ticks run by hand may still overlap: each ticket a tick works is under its own
lock in the clone's `.sandcastle/locks/`, so a ticket another tick holds is left
to it and its slot counts against the cap. A ticket the first listing of a tick
finds in `agent:queued` or `agent:running` that no tick holds was left there by
a tick that died, so it goes to `needs-decision`, unless a tick moved it on
since the listing.

A step that fails leaves its ticket where it is; the tick still prints what the
other steps did, then exits with the errors. Each lock holds its holder's pid
and the time it started, so a lock whose pid another process got since its
holder died is taken over.

### The host's cap

Every project on the host runs its sandboxes in the same Docker, so two projects
with two slots each could open four sandboxes at once. An optional
`~/.conductor/host.json`, `{ "maxParallelTickets": 2 }`, caps the tickets at
work across every project of the host: each one then holds a slot of the host
too, a lock in `~/.conductor/locks/` with the same liveness as a project's, so a
host slot a tick that died held is taken over.

A tick takes the ticket's lock, then a slot of the project, then one of the
host; when one is missing it lets go of the ones it took and the ticket waits,
as it does for a slot of its project. No two ticks wait on each other, since
they all take them in that order, and only a ticket that already has its
project's slot takes one of the host's, so a project with no free slot never
holds the host's for a moment and leaves another project's tick waiting for
nothing.

Without `host.json`, or with no cap in it, only the project's slots count. A
`host.json` the tick cannot read, or whose cap is not a whole number of at least
1, fails the tick before it moves anything.

## More

- [Clones and sandboxes](sandboxes.md): where each run works and what the host reads.
- [Configuration](configuration.md): the project's JSON and the policy.
- [How a ticket flows through the Conductor](diagrams/ticket-flow.md), each step cited to its
  code or ADR.
