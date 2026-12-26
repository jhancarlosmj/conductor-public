# The panel

## The panel in Orca

`orca-plugin/` is an Orca plugin that shows the whole flow of one project in a sidebar
panel: the tickets by state, each ticket's journal, the agents at work with their logs,
the brake, the slots and the last tick. The runs it shows are the sandbox runs the
host declared, read through the Conductor's `src/sandbox-runs.ts`. It only reads, and it loads one module of this
checkout's `src/`, `panel-reads.ts`, to read the journal as the ticks write it (ADR 0011). See
[`orca-plugin/README.md`](../orca-plugin/README.md).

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
[`orca-plugin/README.md`](../orca-plugin/README.md) for what the server answers.
