# Conductor

Takes tickets that are ready from a tracker, runs a coding agent on each in a sandbox with no credentials, and carries the agent's work through review and merge to a closed ticket.

## Language

**State**:
Where a ticket stands for the Conductor, written as exactly one label on it: `agent:queued`, `agent:running`, `agent:review`, `needs-decision` or `agent:done`. Every label name is read as GitHub reads it, regardless of case, so `Agent:Review` is `agent:review`, as `Ready-For-Agent` is the ready label `ready-for-agent`. A ticket with none is the Conductor's to launch once ready; a ticket with two is in conflict and waits for a person. A person hands a ticket back by removing its label, and takes it by moving it to another state or by closing it: closing leaves the labels, `needs-decision` included, for no tick removes them, and the Conductor no longer moves the ticket nor runs anything on it.
_Avoid_: status, phase

**Move**:
The Conductor changing a ticket's state, allowed by the transition table and explained in a comment. A move happens only while the ticket is still in the state the Conductor read and still open; whatever a person did since wins. The one move a closed ticket allows is the closing's after the merge, which moves the ticket it closed to `agent:done`, or to `needs-decision` when a later step fails. The verdict reads the ticket again before the push, and the closing before it starts, so a person who moves it meanwhile stops them too, and a person who closes it stops the push. Every launch and every resume starts with a move, so each reads the ticket again rather than trusting the listing the tick began with. A tick says in its summary which tickets it left alone and why.
_Avoid_: transition (for the act), update

**Attempt**:
One run of the agent on a ticket, from `agent:queued` until the ticket is in `agent:review` or `needs-decision`. Every attempt is either a launch or a resume. The final message of its session is quoted in a fenced block, with the host's home as `~` and cut to a few thousand characters, whenever the comment would otherwise lose it: an attempt that ends with no commit of the agent or without the completion signal, one that ends in `agent:review` with no new commit, and one that answers a person, so what the agent said is not left in its log alone.
_Avoid_: run (for the whole thing), execution, try

**Launch**:
The attempt that starts a ticket's work: a new agent session on the ticket's branch. The first one starts the branch from the base; the ticket's run clone stays until it closes, so a later one finds the branch where the agent left it, and its comments say so with the commit it holds. It succeeds only with the completion signal and at least one new commit.
_Avoid_: first run, start

**Resume**:
The attempt that continues the agent's own session on its branch, told the reasons of a failure or the answer to its question. It succeeds with the completion signal while the branch holds a commit of the agent, old or new, since a failure may leave nothing to change.
_Avoid_: retry, rerun

**Failure**:
A verdict step that sends the ticket back to the agent: a STOP, a verdict outside the schema, a defect a path reviewer found, a commit crediting a tool, a closing report outside its schema, a rebase that left the agent's commit off the new base, or pull request checks that failed. Three in a row since the last launch, the last answer or the last hand-back send the ticket to `needs-decision`. A base advance alone is not one.
_Avoid_: error, rejection

**Question**:
The agent ending an attempt with a business doubt instead of the completion signal: what it asks, the options and its recommendation. A question counts even when the completion signal comes with it. The Conductor posts it on the ticket and moves it to `needs-decision`; while it is open, a person who hands the ticket back gets the same session resumed, never a new launch.
_Avoid_: doubt, blocker, query

**Answer**:
The comments a trusted author wrote on the ticket after its question, excluding the Conductor's own. When a person hands the ticket back, an answer resumes the session that asked; no answer puts the question back in `needs-decision`.
_Avoid_: reply, response

**Protected path**:
A path only a person merges: one the policy on the base names, and the policy and the reviewers' prompts even when no glob covers them. A change that touches one is reviewed like any other change, and goes to `needs-decision` only after the reviewers' GO, with the verdict on top. The Conductor pushes nothing of it, since the checks on origin run what a pushed branch brings. The comment gives the command that shows the change on the host and the one that pushes it from the trusted clone, so the person who read it can review it in a pull request, and between them the policy's host checks, which no sandbox can run. Every glob of the policy covers a name that starts with a dot as any other. The Conductor opens no pull request for it, not even a draft: putting the branch where the checks run it is the person's choice, once they have read the change.
_Avoid_: locked path, sensitive file

**Host checks**:
The commands a person runs on the host before pushing a protected change, because no sandbox can run them: they need a tool of the host or powers `seatbelt()` refuses. The policy on the base lists them, and the comment of the protected change names them. The Conductor runs none of them.
_Avoid_: manual checks, CI

**Host tests**:
The test files of the Conductor's own fast suite that need what only the host gives: they start `ps`, open sandboxes of their own or listen on Unix sockets. `vitest.host-tests.ts` names them; the agent's check leaves them out and one of the host checks runs them.
_Avoid_: slow tests, integration tests

**Hand-back**:
A person removing the label of a ticket in `needs-decision` whose branch holds the agent's commit, with no question open. The comments its trusted authors wrote since the Conductor's last one count as an answer: they resume the agent's own session, which answers in its final message, posted on the ticket, and changes the branch only if they ask for it; the count of failures starts again at zero. With no such comment, the ticket goes back to `needs-decision` and nothing runs. Such a ticket is never launched again from the base. A ticket whose agent has made no commit is launched again.
_Avoid_: relaunch, retry, unblock

**Path reviewer**:
A reviewer the policy assigns to some paths, run in its own sandbox on the agent's commit when the change touches them and no exclusion of its own covers them, before the release reviewer. It returns defects; the release reviewer reads its report.
_Avoid_: sub-reviewer, checker

**Pull request checks**:
The checks the tracker runs on the agent's commit once its pull request is open, after the GO. The Conductor merges only once all of them pass; ticks in between leave the ticket in `agent:review`. A check that fails, timed out or failed to start included, is a failure. A check cancelled, stale or waiting for a person's approval leaves the agent nothing to fix, so the ticket goes to `needs-decision` with no failure counted, as it does when checks never finish. Every wait counts from when the Conductor started waiting, its `checks-pending` event. A pull request with no checks counts as passed only after a short grace from that event, since the tracker creates its checks a little after the push.
_Avoid_: CI (for the concept), status checks, build

**Base advance**:
The base branch on origin moving on, so the agent's commit no longer sits on top of it. The Conductor resumes the agent to rebase onto the new base and reviews the new commit; it never merges a commit that is not on top of the base.
_Avoid_: drift, outdated branch

**Brake**:
The pause label on the project's pinned issue, which stops the whole Conductor, or on one ticket, which stops that ticket alone. A braked tick launches and resumes nothing and writes nothing outside the host, except the move that records an attempt already run.
_Avoid_: kill switch, freeze, stop

**Agent settings**:
The model, effort and turn limit that an agent or a reviewer runs with.
_Avoid_: model config, agent options

**Run services**:
The containers a project declares, such as a database, started on the host for one attempt or one review alone and removed when it ends. The sandbox knows them only by the variables that hold their URLs.
_Avoid_: infrastructure, dependencies, containers (for the concept)

**Store**:
The project's pnpm store on the host, which only a fetch of the base's lockfile writes, at the sha origin gives for the base. Each attempt and each review installs from a store copy of its own, writable, removed when the run ends, so nothing one agent changes reaches another run.
_Avoid_: package store, cache, shared store, layer

**Toolchain**:
A folder of tools on the host, such as Flutter's, that a project names because its commands write inside their own installation. The agent, each reviewer and the screen walk's stack get a copy of their own, writable and first on their `PATH`, removed when the run ends, so nothing a run writes reaches the host's folder or another run.
_Avoid_: SDK, installation, tool cache

**Trusted clone**:
The Conductor's own clone of origin, which no sandbox mounts. It fetches the base from origin and takes each agent's commit from the agent's run clone with every object checked against its hash, and pushes and merges from there, so the policy, the reviewers' prompts and what a commit changes are read from it. Each review works in a copy of it of its own, removed when the review ends. Every command names its git dir, so one emptied is cloned again from origin, never read through the project's clone above it.
_Avoid_: mirror, base clone, safe clone

**Run clone**:
The clone each ticket's agent works in, `.sandcastle/runs/<ticket>/clone`: a copy of the trusted clone that the host sets up before any sandbox sees it, kept until the ticket closes so a resume finds the agent's work as it left it. The agent runs on its own checkout, with no worktree, and what it plants in its `.git` reaches no other run and no decision of the host. The closing removes it once the Conductor merged; the clone of a ticket a person closed goes in the clone cleanup.
_Avoid_: worktree (for the agent's place), sandbox clone, workspace

**Clone cleanup**:
What each tick does as it starts with the run clone of a ticket a person closed, by merging its pull request or by hand, which no closing of the Conductor's removes. A ticket closed, with no closing left unfinished in the journal, under no brake and not another tick's, loses its run clone, its walks and the commit the trusted clone kept for it once all the clone's work is on the base: nothing left uncommitted, no stash, and no commit of its local branches or of its `HEAD` whose patch the base lacks, as `git cherry` finds it, so a merge and a rebase both count and a squash of several commits does not, and no merge commit the base lacks, which `git cherry` leaves out. Every git command runs in the clone through the host's guard, and one that fails keeps it. A clone with work off the base is kept, whatever its age, and the doctor names it with its size; a person decides. The journal stays, and so does the ticket's branch on origin, which is the person's who closed it. A ticket reopened after the cleanup is launched again in a clone made anew. A failure on one clone fails no tick and stops the cleanup of no other; the dry run says what the cleanup would remove and keep.
_Avoid_: sweep (that is what a dead tick left), garbage collection, prune

**Safe git dir**:
A clone's git dir that holds only what git makes there, so a git command of the host may run in it: no link, FIFO, socket or device, no list or name of another repository, no folder closed to the host, and, in a clone the host made, no submodule. The project's git hooks are left out, since no sandbox may write them. Anything else is an agent's doing, and the ticket goes to `needs-decision` with its path.
_Avoid_: clean git dir, valid git dir, trusted git dir

**Run site**:
The folder the host prepares for one role (the agent, a reviewer, the screen walk's stack or harness, a store fill, or the check of the git hooks), holding a clone at one sha, and the sandbox that mounts it. The role alone decides what the site gets, such as the Claude token, the ignored files or a store copy, so no caller picks an unsafe mix. Every site but the agent's run clone is removed when its run ends.
_Avoid_: workspace, worktree, sandbox (that is only the isolated process)

**Sandbox run**:
One session of an agent, a reviewer, a part of a screen walk, a store fill or the check of the git hooks inside a sandbox, from the moment it opens to the moment it closes. The host declares each one as it opens, with its ticket, its role, its sha and the process that runs it, and withdraws it as it closes. A sandbox run counts as going on while its declaration is there and that process lives, so one a dead tick left behind does not. Nothing it started outlives it: when it closes, the host kills its stray processes.
_Avoid_: run (alone), session (that is the agent's), live run, activity

**Stray process**:
A process a sandbox run started that left the run's process group, and so would outlive the run: one whose `HOME` or `TMPDIR` lies in the run's own sandbox folder, whose arguments name that folder, or whose working directory is inside it. The host kills them as the run closes, and the sweep kills those of a run a dead tick left behind.
_Avoid_: orphan, zombie, leftover

**Run notes**:
What an agent or a reviewer told in a sandbox run, without its commands: the text events the host writes to a file beside the run's log, in the clone's logs folder, which no sandbox mounts. Each run's part opens with the line that opened the run in its log, so the panel shows a run's notes only when they are that run's.
_Avoid_: story, summary, transcript

**Ignored files**:
The paths git ignores that a project's runs still need, such as its prototype, copied by the host into each run's clone, the agent's and each reviewer's, before its sandbox starts. They come from a folder of the host no sandbox mounts, and the copy follows no link there. A path the clone's commit holds, or does not ignore, is refused, so nothing copied covers a file of the commit or goes into one.
_Avoid_: assets, untracked files, extras

**Screen walk**:
The Conductor's run of a ticket's walk file, before the release reviewer, when the agent's commit changes it: the stack at the agent's sha in one sandbox, the harness at the exact base in another, the only one that writes the results, and the walk file in a process of its own with no write and no network, which reaches the harness only through two FIFOs the host relays. Of the stack, the harness reads only its log, a file the host makes outside both copies, which the stack writes and the harness may only read. The reviewer gets the results in its prompt and their folder read-only; it does not walk again. A walk that cannot run is inconclusive, never a pass. A harness that does not install at the base is the environment's fault, not the change's: no reviewer runs, and the ticket goes to `needs-decision` with the cause, with no failure counted. A stack that does not install where the harness did is the change's, and the release reviewer sees why.
_Avoid_: e2e, smoke test, the reviewer's walk

**Stack output**:
What the stack said during a screen walk that gave no evidence on some criterion once it was asked to start, or whose stop failed: the end of its log and of the output of its start and stop commands, each cut to its end and with what may hold a secret taken out, kept in the walk's results folder. The reviewer's prompt quotes all three, and the comment of the next move quotes the end of the log and the stop's output. A walk that gives evidence and stops cleanly keeps none, and the log itself is still removed when the walk ends.
A walk gives no evidence on some criterion when it is inconclusive or when one of its result files says a criterion `failed`, was `refused` or was `inconclusive`: the harness judges, the Conductor only reads those words.
_Avoid_: stack logs, walk logs, debug output

**Redaction**:
The Conductor's own rule for taking out of a sandbox's text what may hold a secret before it keeps or quotes it, new with the stack output: before it the Conductor only wrote the host's home as `~`. It takes out the values it is given, private key blocks, lines about a mail the stack sent, the user and password of an address, the value of a key whose name ends in a secret word and tokens with a known shape, and leaves the words that say why something failed.
_Avoid_: scrubbing, sanitising, masking

**Walk block copy**:
The copy of the screen walk's block a project keeps in its repository, `docs/conductor-screen-walk.json`, so its agents can read the commands they are walked with. The Conductor reads it from the base as data only, never runs it, and tells the release reviewer and the person who decides the ticket where it differs from the host's block or would be refused; the walk always runs the host's block.
_Avoid_: walk config, the repository's walk, screen walk file

**Admission**:
The decision of which tickets a tick takes and why it leaves out the others, made in one place for the tick and the dry run. It covers the tick's first read of a listing: each ticket with two state labels, each one a dead tick left in `agent:queued` or `agent:running`, read again, each closing left unfinished, the queue with the free slots of the project and of the host, and the tickets left out, under their own brake, blocked or waiting for a person. It has no effects: it decides on the listing, on which locks a live tick holds and how many slots are free, and on reads of the tracker and the journal. The tick then takes each lock and each slot, and asks it again with every new listing and every slot that frees; a lock another process took first counts as held. The tick reads an orphan and a closing left unfinished only once it holds the ticket's lock, and decides on what it reads there by the same rules. What a ticket's first step does is decided where the step runs, not here.
_Avoid_: scheduling, dispatch, selection

**Dry run**:
A tick run with `--dry-run`, which its output calls a «tick en seco»: it lists the tickets, reads the journal and says what a tick would do with each, and which untriaged issues it would triage, and which run clones the clone cleanup would remove and keep, and does nothing of it. Which tickets it says a tick would take, and why it would leave out the others, is the tick's own admission. It writes nothing on the tracker, in the journal or anywhere else on the host, takes no lock and sweeps nothing; it reads the locks only to say which tickets and slots a live tick holds.
_Avoid_: simulation, preview, test tick

**Doctor**:
The command that checks, in order, what a project needs to tick: its JSON, its clone and trusted clone, whether git reaches origin with nobody at a terminal, its Claude token, the folders of its toolchains when it names any, there and on the clone's volume, its labels and pinned issue, Docker when it has run services, its launchd job and a dry run. Each check that fails comes with the command that fixes it, and any failure makes it exit with an error, so `init` ends with it. A launchd job written but not loaded is a note, not a failure, as is a label of the project GitHub has under other capitals, which the note names, and each run clone the clone cleanup keeps, with its ticket, its size and why.
_Avoid_: health check, diagnose, lint

**Broken configuration**:
A project's JSON that a tick cannot load, because it is missing or invalid. The tick, dry or not, does nothing else: it says in one line what is wrong and the doctor's fix, and exits with 78. The first tick of each one tells the person at the Mac by a notification; the ticks after it stay quiet while it stays the same.
_Avoid_: config failure (a failure is a verdict step), config error

**Sweep**:
Removing the run services, the stray processes and the declarations of sandbox runs that a tick which died left behind, as each tick starts. It never removes those of a run still going, in that tick or in another.
_Avoid_: cleanup (that is the closing's, and the clone cleanup's)

**Slot**:
One of the tickets the Conductor may work at once, as many as the project's configuration allows. A ticket in `agent:review` or ready holds one while a tick works it; a ticket in `needs-decision` holds none. A ready ticket with no free slot waits until one frees, in the same tick or a later one. While its steps go on, a tick lists the tickets again every few minutes, so a ticket that reaches `agent:review` or becomes ready meanwhile takes a slot that frees in that same tick.
_Avoid_: worker, seat, concurrency (for the count)

**Host slot**:
One of the tickets every project on the host may work at once, as many as `maxParallelTickets` in the host's `~/.conductor/host.json` allows, since all of them share its Docker. With a host cap, a ticket at work holds a host slot and a slot of its project, an agent and a verdict alike; a tick takes the ticket's lock, then the project's slot, then the host slot, and lets go of all of them when one is missing, so the ticket waits. Only a ticket that has its project's slot takes a host slot. A host slot a tick that died held is taken over. With no `host.json`, or no cap in it, there are no host slots and only the project's count.
_Avoid_: global slot, machine slot, host concurrency

**Actions budget**:
The Actions minutes the repository's owner has each month, and the reserve the Conductor keeps back from them, as the project's configuration gives them. Pushing an agent's branch and opening its pull request start CI, which spends those minutes; nothing else the Conductor does spends any.
_Avoid_: quota, CI budget

**Minutes reading**:
What a tick read of the Actions minutes used this month, once, as it started: the minutes used against the budget, or why they could not be read. A reading that failed holds nothing back. The tick prints it in its summary, and the panel reads it there.
_Avoid_: usage check, billing call

**Held for minutes**:
A ticket in `agent:review` whose GO stands but whose push and pull request wait, because the tick's minutes reading left fewer minutes than the reserve. It stays in `agent:review` with one comment that says so, and a later tick with enough minutes opens the pull request without reviewing again. The dry run says of each GO that stands, and each commit it would review, that its GO would wait, and on what: a commit still on top of the base, or a reviewer's GO.
_Avoid_: blocked, paused (the brake is a person's)

**Stalled Conductor**:
What the panel calls a Conductor that is not ticking: launchd does not have its job, or no tick has ended in more than two intervals while no tick is at work and some ticket waits for one. An old launchd job, which runs a checkout's `src/main.ts` and so cannot tick, makes it stalled even when no tick has ever ended, and the panel names that job and the doctor. It is never a Conductor at rest, whose board has nothing for a tick to do, nor one a person braked: with the global brake on, the panel says braked, not stopped.
_Avoid_: idle, down

**Project**:
One tracker the Conductor works, given by one configuration file in `~/.conductor/projects/`, named by the `name` inside it. `example.json` is the template, never a project. Each project has its own launchd job and tick log. The panel shows one project at a time, the one its project picker chose: in Orca it keeps that choice in its own `projectConfig` setting, and the web panel keeps it in the page's address.
_Avoid_: repo (the tracker's repository is one part of it), config (for the project itself)

**Journal**:
The Conductor's own history of each ticket, kept on the host where no agent and no tracker comment can change it. It outlives the ticket, for audit.
_Avoid_: log, diary, state file

**Ticket record**:
What the journal knows about one ticket: its attempts, failures, path reviewers' reports, verdicts, pull request, merge, wiki commit and closing, in the order they happened.
_Avoid_: entry, status

**Closing request**:
What the agent's closing report must cover: the ticket's acceptance criteria as they stood when the attempt ran, and whether the wiki needs a word.
_Avoid_: report spec, checklist

**Untriaged issue**:
An open issue of the project that carries neither a triage label nor a state label, whatever other labels it has, such as `bug`. The project's brake issue is never one.
_Avoid_: unlabelled issue, new issue

**Triage label**:
The label that says what an issue is: `spec` for a specification, `ready-for-human` for a human task, `ready-for-agent` for an agent ticket, `needs-info` for one that would be an agent ticket but lacks acceptance criteria an agent can check, and `needs-triage` while a proposal waits for a person. Only a person puts `spec`, `ready-for-human`, `ready-for-agent` or `needs-info` on an issue; the Conductor puts only `needs-triage`.
_Avoid_: type, category

**Triage**:
The Conductor reading an untriaged issue and proposing a triage label for it, with its reason. A person decides; the Conductor never applies the label it proposes. It proposes again only when the issue's title or body changed since its last proposal, so a person who removes `needs-triage` without choosing leaves the issue alone. A braked tick triages nothing.
_Avoid_: classification (for the act), labelling

**Proposal**:
What a triage gives for one issue: one triage label other than `needs-triage`, and the reason for it, which says when the author is not a trusted one. The Conductor keeps it in the journal and posts it on the issue; a person accepts it, picks another label or leaves it.
_Avoid_: suggestion, recommendation

**Specification**:
An issue that describes a whole piece of work and whose implementation lives in its sub-issues. No agent works it.
_Avoid_: spec issue, parent, epic

**Human task**:
An issue with at least one step only a person can do, such as opening an account or a lawyer's review, even when the rest is code. Its proposal says which part an agent could take if a person splits it off; the Conductor never splits it.
_Avoid_: manual task, human ticket

**Agent ticket**:
An issue an agent can carry from start to merge with nothing a person must do along the way.
_Avoid_: AFK ticket, task

**Conductor identity**:
The GitHub App the Conductor writes as, apart from every person: its comments, labels and pull requests, and its pushes of agents' branches, of the base and of the wiki. A person's own writes stay theirs: the panel's, the push of a protected change, and the reading of their Actions minutes. With no credential for it the Conductor does not tick, rather than write as a person.
_Avoid_: bot account, Conductor user

**Notified person**:
The GitHub login the Conductor mentions when it needs a person: a ticket moved to `needs-decision`, and a proposal. Being a trusted author does not make someone the notified person.
_Avoid_: owner, assignee

**Web panel**:
The panel as a page in the person's browser, served by `conductor panel` on the host's loopback address, for those who do not use Orca. It shows what the panel in Orca shows and makes the same three writes, only from a request that carries the token of that start.
_Avoid_: dashboard, web app, site

**Starter policy**:
The policy and the verdict reviewer's prompt that `init` proposes to a project that has neither, in a pull request a person reviews and merges. Until it is merged the project has no policy, and the doctor says so.
_Avoid_: default policy, template policy

**Private repository**:
This repository, where the Conductor is developed: its full history, its issues and what serves only it, such as its agents' skills and the policy of the Conductor that runs on it. It stays private, since its history and its issues name a private project (ADR 0023).
_Avoid_: dev repo, upstream, source repo

**Public repository**:
The repository people read, open issues on and send pull requests to, `PUBLIC_REPO` of the release script. It holds only releases: each one a single commit of `main`'s tree, but what serves only the private repository, on top of the last, with its tag. Nothing of the private history reaches it. What arrives there is imported into the private repository by hand.
_Avoid_: mirror, fork, open-source repo

**Release**:
One version in the public repository: the commit `release: vX.Y.Z`, with the version of `package.json`, its tag `vX.Y.Z`, and the npm package published from it.
_Avoid_: deploy, snapshot, export (for the commit)

**Private names**:
The names nothing published may carry, one per line of `.private-names` at the root, a file git ignores so the list is never published. They match whatever their case, in a file's text or in its path. A versioned file that holds one fails `check:agent`, and a tree that holds one is no release.
_Avoid_: blocklist, secrets, banned words

**Import**:
Bringing back by hand what arrived at the public repository: a pull request's commits, with their authors, onto a branch `public/pr-<n>` from `main`, or an issue into a private issue that links to it. Only an import with `--close` writes on the public repository.
_Avoid_: sync, merge (for the pull request), mirror back
