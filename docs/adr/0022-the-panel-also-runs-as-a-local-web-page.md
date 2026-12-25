# The panel also runs as a local web page

The panel is an Orca plugin: its view uses Orca's components (`Text`, `Badge`, `Stack`, `Callout`, `Board` and the rest) and atoms, and its worker answers the view through `orca.panels.handle` and reads its one setting with `orca.settings.get`. The rest of the worker, the reads of the journal and of GitHub and the three writers, does not need Orca. A developer who installs the Conductor from npm (ADR 0021) and does not use Orca had no panel.

So the panel also runs as a web page (CONTEXT.md, «Web panel»), and its writes also run as commands:

- **One view.** The package brings its own components with the names and props of Orca's, and the same view is built for both. The web build is bundled by esbuild when the package is published, so the package carries the page already built and installs no bundler.
- **The server.** `conductor panel` serves the page on `127.0.0.1`, on a free port, and opens the browser. It answers the view's requests over HTTP where Orca's worker answered them through `orca.panels.handle`, and pushes the same refresh the worker pushes, by Server-Sent Events.
- **Who may use it.** Each start makes a random token, which is in the address it opens. A request without that token, or with a `Host` or an `Origin` that is not the server's own, is refused, so another site in the browser cannot reach it, by DNS rebinding or otherwise. Writes are `POST` only.
- **Which project.** The page lists `~/.conductor/projects/`, and the one chosen is in its address, so two tabs can show two projects and the server keeps no choice.
- **Writes.** The same three, by the same one-command writers as in Orca (ADR 0013, 0014, 0017), and no other.
- **Commands.** `conductor status` prints the board; `conductor answer`, `conductor hand-back` and `conductor triage <n> <label>` make the three writes from a terminal, with the panel's rules: `answer` needs its text, a `hand-back` with no comment asks for a confirmation as ADR 0014 says, and `triage` asks for none. `--yes` skips only that confirmation, for scripts.
- **Orca.** The plugin stays in the package, installed with `conductor panel install`. The tick, `init` and the doctor never need Orca.

We also looked at a terminal interface with Ink, which would have meant writing the view twice; at commands alone, which give no view that updates by itself; and at a desktop app with Electron, a heavy way to do what the page does.

## Consequences

- The components the package brings must keep the props of Orca's; a test renders the same view in both.
- The server is one more process on the host while a person has it open, and writes with the person's `gh`, which is why it takes only requests with its token.
- esbuild is a development dependency, checked before it is added.
