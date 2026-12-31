# Conductor panel for Orca

An Orca plugin (jhancarlosmj/conductor#3) that shows where every ticket of one Conductor
project stands, without opening GitHub or a terminal. It puts four sources in one sidebar
panel: the state labels on the tracker, each ticket's journal
(`<clone>/.sandcastle/journal/<n>.json`, which the panel calls the «registro del
Conductor»), the run logs (`<clone>/.sandcastle/logs/`) and the tick log
(`~/Library/Logs/conductor/<project>.log`).

- **Proyecto**, in the header: a picker of the projects in `~/.conductor/projects/`, where
  every project lives (ADR 0021), never a checkout's `projects/`, `example.json` left out,
  and a link only when it points inside that folder (ADR 0016, jhancarlosmj/conductor#48,
  #69). The `Carpeta de la máquina` setting names another folder than `~/.conductor`. The worker loads each file with the Conductor's
  `loadConfig` to give its `name`, or why it does not load: one that does not load shows
  that error and cannot be chosen. It lists again with each read of the board, so a new
  project shows within the minute, and it asks GitHub nothing for the list. Choosing one
  writes its path to `Configuración del proyecto` first, then empties `Registro de ticks`
  and `Job de launchd` when they are set, since both name the last project's, and reads
  the new project's board. Meanwhile it shows that project's last board read, if the
  panel ever read one, and otherwise none. Nothing kept by ticket number survives the
  choice: a draft, a thread, a reason shown whole or a run log of #12 is the last
  project's #12, and an answer of the worker read for the last project is dropped. A
  write Settings refuse shows as `No se pudo guardar el proyecto` until a choice is
  written. With the setting empty and one project there that loads, the panel takes it;
  with several, it asks which; with none that loads, it shows
  `conductor init <owner/repo>`. Beside each project, the picker says `frenado`,
  `detenido` or `sin ticks`, as the header says the Conductor is braked, its job unloaded
  or silent (see below). For the project shown it reads them from its board and live
  view; for another, from its last board read and what the listing reads of its own tick
  log, its clone's sandbox run declarations and its launchd job. A project chosen by hand
  outside `projects/` shows by its path.
- **Tablero**: one column per state (`Listo`, then `Listo, pero el Conductor no lo lanza
aún` for the tickets with the ready label that `isReady()` refuses, such as a blocked
  one, then `agent:queued`, `agent:running`, `agent:review`, `needs-decision` and
  `agent:done`), and one item per ticket, with its title, its branch and how long it has
  been in that column. A ticket with two state labels shows in both columns, marked
  `en conflicto`. A ticket's own brake, its open blockers, an open question, its failures
  in a row, its pull request and a record the Conductor would refuse show as badges.
  `agent:done` holds every done ticket, folded, in one table, the latest closed first.
  A column the person opens or folds stays that way across refreshes and restarts of the
  panel; one nobody touched is open while it has tickets, except `agent:done`.
- **Ticket**: pressing a ticket opens its record in order (attempts, failures with their
  count, path reviews, verdicts, questions and answers, base advances, the pull request
  and its checks, the merge and the closing), with the sha of each step and links to the
  issue and the pull request. A record written before the event log (ADR 0001) reads as
  its events, without times. A record that breaks one of the journal's invariants reads up
  to the event the Conductor refuses, and says why. Above the record, the detail shows the
  ticket's title and state as the board's last read listed them, so it asks GitHub
  nothing, and it opens again when the board sees its ticket move. For a ticket in
  `needs-decision`, it also shows why, from the comment the Conductor wrote since the
  ticket's state last changed, without its footer or mark, since the journal does not
  keep that reason (jhancarlosmj/conductor#36). An older comment of the Conductor's, or
  a label a person put by hand, shows that no reason is written. Its commands and the
  lists of paths show as code blocks. A long reason shows its beginning and `Ver entero`,
  as a long comment does, so the comment box below it stays near
  (jhancarlosmj/conductor#44). Only that detail reads the ticket's comments; a
  tracker that does not answer leaves the record shown, and says why. Below the record, the logs of the
  ticket's sandbox runs, finished ones too (jhancarlosmj/conductor#37): the agent's, on
  the journal's branch, named from the journal with the Conductor's own naming, and one
  per reviewer of the sha the agent last committed. The reviewers' are found by the
  prefix the Conductor gives every review log of that sha, so one cut short before it
  left a review in the journal is listed too: that lists the logs folder once, when a
  detail opens, never in the live view's poll (jhancarlosmj/conductor#35). Each is
  folded, and read only when it unfolds: what its latest sandbox run wrote, cut to 12 KB
  as in `Agentes`, shown as its notes as `Agentes` shows them. Only a log the ticket's
  detail lists is read, opened so that a link is refused; a name that leads out of the
  clone's run logs is never read. Under the
  title and state, `Conversación` (jhancarlosmj/conductor#39), read only while it shows
  open. It opens first with the comment box and, in `needs-decision`, the
  `Devolver al agente` button (see below), then the link to the issue on GitHub, then the
  thread, newest first, so the Conductor's last question sits by the box and the issue's
  body comes last (jhancarlosmj/conductor#44). Each post shows its author, its time and
  its text as Markdown, the Conductor's marked and shown without mark or footer. One longer
  than 12 lines or 800 characters shows its beginning and a `Ver entero` button, and stays
  whole, for that panel run, when the thread is read again. The thread scrolls in a box of
  its own height, so the record and the logs below stay near. The section is folded,
  except that it opens unasked for a ticket whose detail shows it in `needs-decision`, and
  stays open after a hand-back moves it on; one the person opened or folded stays as they
  left it, across runs of the panel, as the board's columns do (`src/fold.ts`). A thread that cannot be read says so there
  and leaves the rest of the detail.
- **Agentes**: each sandbox run going on now, as the host declared it (ADR 0010): the
  agent, a reviewer, the screen walk's stack and harness, a store fill and a check of the
  git hooks. The panel
  infers none: the Conductor's `readSandboxRuns()` gives each run whose declaration is
  there and whose tick lives, so a run a dead tick left does not show. For the agent and
  a reviewer, the card shows the end of its log, kept current as the log grows; the other
  roles write none. It shows the run's notes first, what the agent or reviewer told
  without its commands, with a `Ver todo el log` switch for the whole log
  (jhancarlosmj/conductor#38). The host writes the notes beside the log, from the text
  events Sandcastle hands it, since in the log a command's arguments run over several
  lines with no mark where they end. A run with no notes of its own shows its log: one
  from before them, one whose notes do not open with the log's `--- Run started: … ---`
  line, and one whose notes stopped part way, which its log says. The agent's card shows the session its record knows, the
  one a resume continues. A reviewer's card shows none: Sandcastle writes no session in a
  run's log, and the Conductor keeps none for a review.
- Above the tabs: the global brake (`conductor:paused` on the pinned issue), the slots a
  live tick holds out of `maxParallelTickets`, the host's slots a live tick of any project
  holds out of the cap in `~/.conductor/host.json` (`Huecos de la máquina`), or
  `Esperando hueco de la máquina` when the host has none free while the project has one
  (jhancarlosmj/conductor#51); the folder is the `hostDir` setting, `~/.conductor` when
  empty. Then what the last tick moved (`Lo que movió el
último tick`) and what the tick at work printed since (`El tick en curso`, or
  `Después del último resumen` when no tick runs). The summary
  is history, so each move whose ticket the board shows elsewhere says where it is now,
  as in `#53 → needs-decision · ahora agent:running`, or that the board no longer lists it
  (jhancarlosmj/conductor#43). The worker reads the moves with the core's own reader,
  `summaryMoveOf` beside the line's one writer, and the panel compares them with the board
  it already has, so nothing new is asked of GitHub. A board read before the tick ended
  cannot tell, and leaves the lines as the tick printed them.
- The Actions minutes the last tick read, for a project with `actionsMinutes`
  (jhancarlosmj/conductor#47): `Minutos de Actions: 2020 de 2000`, red with fewer left
  than the reserve, or `Minutos de Actions sin leer` with why. With fewer left than the
  reserve, the header says no pull request opens, and names the tickets the tick held
  back, if any. The worker reads
  the minutes from the tick's summary with the core's readers, beside their one writer,
  so the panel asks GitHub nothing of them (ADR 0015).
- A stalled Conductor, in the header: `launchd no tiene cargado el job del Conductor`
  when Settings names the job (`Job de launchd`) and `launchctl print gui/<uid>/<label>`
  does not find it, and `El Conductor no hace ticks` when the last tick ended more than
  two intervals ago, no tick is at work, and the board has a ticket in `Listo`,
  `agent:queued`, `agent:running` or `agent:review` without its own brake. An old
  job, which runs `src/main.ts` of a checkout and no longer ticks, gives that notice too
  when no tick has ever ended, and every notice of these names the job and says to run
  `conductor doctor` (jhancarlosmj/conductor#78); one not loaded is read from its plist. The interval
  is the job's `run interval` as launchd prints it, or the `StartInterval` of the plist it
  names. With no `Job de launchd` in Settings, the panel asks about the job
  `conductor init` names for the project, `com.<user>.conductor.<name>`, only when its plist
  is in `~/Library/LaunchAgents`; with none, it asks launchd nothing and takes the
  interval for five minutes, so set the job for one that ticks at another pace. With the
  global brake on, no tick is called missing, and an unloaded job reads as
  `El Conductor está frenado y launchd no tiene su job`. The worker runs only
  `launchctl print` and `plutil -extract`, at most every 30 seconds, and never loads or
  unloads the job.

The board is read again when a tick ends (its `--- Tick ended: … ---` line, not each line
of progress) or a ticket's journal changes, and once a minute, so a brake or a label set
by hand between two ticks shows within the minute. The open ticket's record is read again
only when its own journal changes. Once it is done, the panel lets it go and shows the
board; a done ticket opened from the board stays until the panel closes. Requests that come within two seconds of each other
make one read, and no two reads overlap, since each asks the tracker several times. Each
read lists the open issues and, at the same time, the closed ones that carry a state label,
the only closed ones the board shows (jhancarlosmj/conductor#42). It asks for the label
timeline only of those whose labels changed since the worker last read them; a worker that
restarts asks about every issue once.

The panel keeps the last board it read of each project across its runs, in a persisted
atom (`lastBoards`), by the path of the project's configuration. It drops the board of a
project gone from `projects/`, and a board that answers after another project was chosen.
Closing Orca's sidebar closes the panel, and a worker with no request in flight stops after
five minutes, so neither could keep it in memory. A panel that opens draws that board at
once, says when it was read, and swaps it for the new read when that answers. While a read
is going on, it says `Actualizando el tablero…` above the board it shows.

What each step of a read of the board took on a project with 420 issues (23 on the board,
9 of them closed), on 2026-12-22. GitHub's times varied a lot between runs, so each is a range.

| Step                                           | Before                  | After                         |
| ---------------------------------------------- | ----------------------- | ----------------------------- |
| List the issues                                | 9.8–15.9 s, all 420     | 3.7–4.3 s, 127 + 9 at once    |
| View the pinned issue                          | 0 s, it was in the list | 0 s, it was in the list       |
| Read the journal of each ticket on the board   | 0.01 s                  | 0.01 s                        |
| Label timelines, first read of a worker        | 2.5 s                   | 2.5 s                         |
| Label timelines, later reads, labels unchanged | 0 s, no call            | 0 s, no call                  |
| `board.get` on the installed worker            | 11.9 s and 13.8 s       | not measured: needs a restart |

A second measure the same day, of the listings alone with the same fields: the old one took
4.7 s, the two new ones together 1.9 s and 2.0 s. A read makes two listing calls where it
made one, each far smaller. An issue closed or reopened between them can come in both or in
neither: the read keeps its newer reading, and views on its own one the last read listed that
neither has, so no card shows twice or drops out.

The listing was most of a read, so it is the step cut. The journal and the timelines were
left as they were: the first costs nothing, and the second already asks only about issues
whose labels changed (jhancarlosmj/conductor#35).

What the live part costs grows with the work going on (jhancarlosmj/conductor#35): each
second the worker checks the logs the sandbox run declarations name, the
declarations, the locks, the journal and the tick log, never the logs of past runs.

## It reads, and writes three things on GitHub

The panel's first action is a person's comment on a ticket, from its conversation (ADR
0013). The worker posts it with a writer of its own (`src/comment.ts`) that runs only
`gh issue comment <n> -R <repo> --body-file -`, for the configuration's repository, with
the body on standard input, so the comment is signed by the person's `gh` account. It
posts only when the body is not empty, carries neither the Conductor's mark nor its
footer, and the number is a ticket of the board; once posted, the panel reads the
conversation again. `src/thread.test.ts` checks each of these.

The second is handing a ticket in `needs-decision` back to its agent, with the
`Devolver al agente` button beside the comment box (ADR 0014, jhancarlosmj/conductor#40).
The worker reads the issue again and writes nothing unless it is still open with
`needs-decision` as its one state label. It then posts the comment, if there is one, and
removes the label with a second writer of one command (`src/hand-back.ts`):
`gh issue edit <n> -R <repo> --remove-label needs-decision`. The comment goes first, so the
tick that finds the label gone resumes the agent with it. Without a comment the button asks
first, since the Conductor resumes nothing without a person's comment written since the
agent's last run. A removal that fails after the comment says the comment is on GitHub and
the label still on. Afterwards the panel reads the board, the detail and the
conversation again. `src/hand-back.test.ts` and `src/hand-back.test.tsx` check these.

The third is the triage label a person picks for an issue that waits for triage, in the
`Triaje` tab (ADR 0017, jhancarlosmj/conductor#59). The tab lists the open issues that carry
`needs-triage` and neither a triage label nor a state label, each with the proposal and its
reason as the tick kept them in the triage journal, read through `panel-reads.ts` and never
from the Conductor's comment. It offers the four triage labels, the proposed one first, with
the project's ready label standing for `ready-for-agent`, and an optional comment. One press
puts the label, with nothing to confirm, and there is no way to put several at once. The
worker checks the label, the comment and that the issue waits for triage on the board, reads
it again and writes nothing unless it still does, posts the comment, if there is one, then
runs a third writer of one command (`src/triage.ts`):
`gh issue edit <n> -R <repo> --add-label <label> --remove-label needs-triage`, which accepts
only `spec`, `ready-for-human`, `ready-for-agent` and `needs-info`. Afterwards the panel reads
the board again. `src/triage.test.ts` and `src/triage.test.tsx` check these.

A row above that list searches it and filters it by proposal (`src/triage-filter.ts`). Every
word typed must be in the issue's number, title or reason, whatever its case and accents, and
`#48` finds the numbers that start with 48. The row changes only what the tab shows: it
writes nothing, on GitHub or in the panel's settings, and no button acts on the issues it
leaves. An issue whose triage failed stays on screen whatever the filter, since only its card
says so. The filter empties when another project is chosen.

A screen reader does not announce the line that says how many issues the filter leaves, «12 de
101 issues», when it changes. Orca's `Text` takes no live region, and its only components with
the role `status` are `Spinner` and `Skeleton`, which say that something loads (Orca 1.4.321).
The page draws what Orca draws (ADR 0022), so neither has one until Orca offers a live text.

The panel also writes one of its own settings, `Configuración del proyecto`, when a person
chooses a project in the header, and then empties `Registro de ticks` and `Job de launchd`
(ADR 0016). That touches neither GitHub nor the disk. `src/project-picker.test.tsx` checks it.

Everything else reads. The worker reads the tracker with the host's `gh`, through a
wrapper that refuses every command but `gh issue list`, `gh issue view` and a GraphQL
query (`src/github.ts`). The issues come through that wrapper to the Conductor's own
`GitHubIssues`, the module the ticks read them with, so the panel and the ticks turn an
issue into a ticket the same way. It reads the clone's files and never opens one for writing,
creates a directory or takes a lock (`src/clone.ts`). `src/worker.test.ts` runs every
request but the comment and the hand-back against a demonstration project and checks that the stand-in `gh` got only reads,
and that the clone, the tick log and the Conductor's checkout are the same, file by file,
afterwards. `src/projects.test.ts` checks that listing the projects asks `gh` nothing.

## The Conductor's code, not a copy

The worker loads one module from the Conductor's `src/` when it starts
(`src/conductor.ts`): `panel-reads.ts`, which re-exports what the panel reads and nothing
that reviews or writes on the tracker, the repository, a run site or the journal (ADR
0011). So the panel replays the journal, reads the labels, decides what is ready and validates the
configuration exactly as the ticks do. `host-files.ts`, behind it, holds what both sides
name the same way: the folders under `.sandcastle/`, the line that opens each run in a
log, and the prefix of the tick log's summary. Orca refuses a relative import outside the
plugin's folder, so the worker imports the file by its absolute path, which Node 24 runs
as TypeScript. The checkout is the one the `Checkout del Conductor` setting names, or else
the one the plugin ships in. The types come from the same file through the `#conductor/*`
path in `tsconfig.json`, and ESLint refuses any other `#conductor/` module. The demo and
the tests also load `panel-fixtures.ts`, the writers they set up a clone with; the worker
never does. The demo writes each file the core has a writer for with that writer (the
journals, the log names, the live locks and the sandbox run declarations), so a change to
one of those formats reaches the panel's tests with no change to the demo.

Node keeps a module for the life of the worker. When a file the worker loaded changes, as
after a `git pull`, the panel says so and gives the command that restarts the worker:
`orca plugin restart local.conductor-flow`. A change to a test, or to a module only the
ticks load, asks for no restart.

To see which files those are in the running worker, load this folder with
`orca plugin dev load orca-plugin` and run
`orca plugin dev request local.conductor-flow code.get`: it answers with the checkout,
its `codeFiles` and whether one changed since the worker loaded it. The panel does not
use it.

## Settings

| Setting                      | What it holds                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| `Configuración del proyecto` | The absolute path of `~/.conductor/projects/<project>.json`. The header's picker sets it.  |
| `Checkout del Conductor`     | The checkout whose `src/` the worker loads. Default: the one the plugin ships in.          |
| `Carpeta de la máquina`      | The host's folder, whose `projects/` the picker lists. Default: `~/.conductor`.            |
| `Registro de ticks`          | The tick log. Default: `~/Library/Logs/conductor/<project>.log`.                           |
| `Ejecutable de gh`           | The `gh` to read the tracker with. Default: Homebrew's, then the `PATH`'s.                 |
| `Job de launchd`             | The launchd job that runs the ticks. Default: the one `init` names, if its plist is there. |

## Install it in Orca

The plugin runs its own Node worker, so Orca asks for approval. With the Conductor installed
from npm, whose package carries this folder without its tests (`scripts/copy-plugin.ts`):

```sh
conductor panel install                          # Orca lists what it asks for, and a fingerprint
conductor panel install --approve <fingerprint>  # installs it, and prints the folder to set below
```

Run again, as after an update of the Conductor, it replaces the installed plugin, which keeps
its approval unless the new one asks for more or comes from another folder.

From the root of the Conductor's main checkout, Orca's own commands do the same:

```sh
orca plugin validate orca-plugin
orca plugin inspect orca-plugin --json   # what it asks for: a worker and settings:own
orca plugin install ./orca-plugin        # prints approval_required and the --approve command
orca plugin install ./orca-plugin --approve <fingerprint from the line above>
orca plugin open local.conductor-flow --panel conductor-flow
```

Then, in Settings → Plugins → Conductor, set `Checkout del Conductor` to the folder
`conductor panel install` printed, or to the checkout, for example
`/Users/<you>/Developer/conductor`, and choose the project in the
panel's header. Setting `Configuración del proyecto` to the project's file, as
`/Users/<you>/.conductor/projects/webapp.json`, does the same.

To work on the plugin instead, load the folder as a development plugin, which reloads on
each save: `orca plugin dev watch orca-plugin --check` (it asks for the same approval).

## Seeing every state (the e2e part)

Without installing anything, `orca plugin check orca-plugin` renders the `e2e` scenario of
`src/panel.check.ts`: the real worker reads a demonstration project, made in a temporary
folder, through this checkout's code and a stand-in `gh` that answers from files, and the
summary lists a ticket in every column. `pnpm run check` runs it. Only the live part is
stubbed there, since a still frame cannot wait for live.next's wait.

To see it drawn by Orca, still without installing it, minimize Orca's window and run:

```sh
orca plugin shot orca-plugin --scenario e2e --out e2e.png
```

Orca refuses that shot while its window is on screen, so it was not taken for this change.

To see it in the installed panel, live part included, run
`node orca-plugin/scripts/demo.ts`. It writes the same demonstration project, prints the
four settings to give the panel, then stays and adds a line to #13's log every two
seconds. With those settings the board shows a ticket in every column, and the `Agentes`
tab shows #13's log growing without a reload. Add `--paused` to see the global brake.
Ctrl-C stops it; put the panel's settings back to the real project after.

## The same view as a web page

The panel also runs as a page in the browser, for those who do not use Orca (ADR 0022).
`web/` brings the components and atoms of `orca` that the view uses, with the same names
and props, drawn as the page's own HTML; `web/orca.ts` is what `orca` resolves to there.
`pnpm run build:web` bundles `src/panel.tsx` with esbuild into `dist/web-panel/`, and
`prepack` runs it, so the package carries the page built and installs no bundler.

The same build bundles `web/server.ts`, the server of `conductor panel`, for Node into
`dist/web-panel/server.js`. The server runs the worker of `src/worker.ts`, the code Orca
runs, with no copy: for each project a request names it calls the worker's `activate` once,
with a host of its own that keeps the handlers the worker registers and answers its
settings, `projectConfig` being that project. The worker imports Orca only as types, so
the bundle imports nothing but Node's modules, and an import of `orca` stops the build. It
loads the Conductor's code from the install at run time, as in Orca: `src/panel-reads.ts`
of a checkout, or `src/panel-reads.js` of the package's `dist/`, which holds no `.ts`.

### What `conductor panel` serves to the page

The page (`web/connection.ts`) expects this of the server (`web/server.ts`,
jhancarlosmj/conductor#73), and the server answers it. It listens on `127.0.0.1` alone.
Each start makes a random token, `T` below. The project shown, `P`, is the absolute path
of its configuration, the value Orca's `projectConfig` setting takes, and a file of
`~/.conductor/projects/`, the folder the picker lists. Choosing another project rewrites
the page's address, so the server keeps no choice.

| Route                             | Token                                             | Answer                                                      |
| --------------------------------- | ------------------------------------------------- | ----------------------------------------------------------- |
| `GET /?token=T&project=P`         | in the address                                    | `index.html` (`project` may be missing until one is chosen) |
| `GET /panel.js`, `GET /panel.css` | none: they hold no data                           | the built files                                             |
| `POST /request`                   | header `x-conductor-token: T`                     | JSON, below                                                 |
| `GET /events?token=T&project=P`   | in the address: an `EventSource` sends no headers | `text/event-stream`, below                                  |

`POST /request` takes `{ "name": string, "input": JSON or null, "project": P }` and runs
the handler the worker registers with `orca.panels.handle(name)` for that project, with the
same code. It answers `200` with `{ "ok": true, "output": JSON }`, what the handler returned,
or with `{ "ok": false, "code": string, "message": string }`. The code is one of Orca's
(`web/host-errors.ts`): `unknown_method` when no handler has that name, `invalid_params`
when `P` is not a file of the projects folder, `too_large` for a body past 1 MiB, the one
the handler threw when it is Orca's, else `action_failed`; the page also rejects with
`timeout` and `unavailable`. Every name is allowed except `live.next`, which the stream
replaces. The three writes (`ticket.comment`, `ticket.handBack`, `ticket.triage`) come only
this way. The server starts a worker for a project only when a request names a handler and
that project, or no project at all, so a request it refuses leaves nothing behind it.

`GET /events` sends one event of type `live` as soon as it opens, then one each time the
project's live view changes. Each `data` is one line of JSON, what the worker's
`live.next` answers: `{ "ok": true, "value": Live }`, with the `version` that tells one view
from the next, or `{ "ok": false, "problem": string }`. The page counts a `live` with the
`version` it already has as no news. A stream that fails is a worker that is unavailable to
the view, which asks again; the `EventSource` reconnects by itself. A stream for a `P` that
is not a file of the projects folder sends one `live` with the problem, and nothing after.

Any request without the token, or with a `Host` or an `Origin` that is not the server's own,
is refused with `403` and changes nothing; a write by any method other than `POST` too. The
`Host` is `127.0.0.1:<port>`, not `localhost`, so a name another site points at the host's
loopback is not it. A request with no `Origin`, as from a tool other than a browser, is
answered when it carries the token. The page is served with a Content Security Policy that
lets it load only its own script and styles, reach only its own server, and sit in no frame.
A failure of the server itself answers `500` with no detail, since `/panel.js` needs no
token, and the detail goes to standard error.

### How it is tested

`web/server.test.ts` runs the server with the real worker on two demonstration projects:
a request without the token, with another `Host` or `Origin`, or a write by `GET` is refused
and the stand-in `gh` gets no call, while the same write sent as the page sends it does
reach it; a change in a journal reaches an open stream; two streams and two boards with two
projects each see their own; it is reached on `127.0.0.1` and on no other address of
the machine; a project outside the projects folder, or a name no handler has, starts no
worker; a body past its limit is answered `413`; and a failure answers `500` with no
detail. `src/panel.test.ts` checks the command, and `src/package.test.ts` runs
`conductor panel` from the installed package.

`web/parity.test.ts` renders the same view, with the same answers of the worker, with
Orca's components and with the page's, and compares the words and the controls after each
step; `web/props.test.ts` makes `tsc` fail when a web component stops taking what Orca's
does. A component the view starts to use needs its web counterpart in
`web/components.ts`.

## Develop

```sh
cd orca-plugin
orca plugin types .     # writes .orca/types, which git ignores
npx tsc -p .            # types, with the Conductor's own files
orca plugin test .      # the panel, the worker on the demonstration project, the readers
orca plugin check .     # renders the panel in each scenario of src/panel.check.ts
orca plugin validate .
```

`pnpm run check` at the root runs all of these (`pnpm run check:panel`), so it needs the
`orca` CLI on the machine; `pnpm run lint` also covers this folder.
