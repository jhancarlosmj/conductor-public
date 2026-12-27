# Conductor

The Conductor runs coding agents on the tickets of a GitHub repository. It takes
an issue that is ready, runs Claude Code on it inside a macOS sandbox with no
GitHub credentials, has another agent review the commit, opens the pull request,
merges it once the checks pass, and closes the issue. When it needs a person, it
stops, labels the issue `needs-decision` and says why in a comment. The
Conductor is the only part with the GitHub token, and a launchd job runs it on
your Mac every five minutes.

## What you need

- macOS: the sandbox is Seatbelt and the job is launchd's. Linux does not work
  yet.
- Node 24.
- `git` and `python3` from the Xcode Command Line Tools (`xcode-select --install`).
- [`gh`](https://cli.github.com), logged in (`gh auth login`) as someone who can
  create labels, issues and pull requests in the repository. git works over
  HTTPS or SSH, whichever you choose there. With HTTPS, let it authenticate
  git, or run `gh auth setup-git` later. With SSH, a key that has a passphrase
  needs it in the macOS keychain, since the Conductor has no terminal to ask
  for it:

  ```sh
  printf '\nHost github.com\n  UseKeychain yes\n  IdentityFile ~/.ssh/id_ed25519\n' >> ~/.ssh/config
  ssh-add --apple-use-keychain ~/.ssh/id_ed25519
  ```

- [`claude`](https://code.claude.com/docs), Claude Code, with an account that can
  run `claude setup-token`.
- Docker, only if the project's tests need services, such as a database.
- [Orca](docs/panel.md#the-panel-in-orca), optional: the panel also runs in the
  browser and in the terminal.

## Quick start

1. Install the package:

   ```sh
   npm i -g @jhancarlosmj/conductor
   ```

2. Create the GitHub App the Conductor writes as, and install it on your
   repository. A wizard opens each page and says what to click. At the end it
   prints the `conductor init` command to run, with the App's id and key:

   ```sh
   bash "$(npm root -g)/@jhancarlosmj/conductor/dist/scripts/create-github-app.sh"
   ```

3. Set the repository up as a project:

   ```sh
   conductor init <owner/repo>
   ```

   It asks before it writes on GitHub (answer `sí`). It creates the labels and
   the issue that holds the brake, clones the repository, opens a pull request
   with a starter policy, asks for a Claude token, writes the launchd job and
   runs the doctor.

4. Review and merge the pull request of the starter policy. Then check the
   project, named after its repository, until nothing fails. Each failure comes
   with the command that fixes it:

   ```sh
   conductor doctor <name>
   ```

5. See what a tick would do. This changes nothing:

   ```sh
   conductor tick <name> --dry-run
   ```

6. Load the job:

   ```sh
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.$(id -un).conductor.<name>.plist
   ```

7. Open the panel in the browser:

   ```sh
   conductor panel
   ```

   Or install it in Orca. Orca prints a fingerprint first; run the command again
   with `--approve <fingerprint>` to accept it:

   ```sh
   conductor panel install
   ```

To give the Conductor its first ticket, put the label `ready-for-agent` on an
open issue. To stop it, put `conductor:paused` on the pinned issue, or on one
ticket to stop only that one.

To update, run `npm i -g @jhancarlosmj/conductor` again, then
`conductor doctor <name>`.

## Commands

| Command                                    | What it does                                             |
| ------------------------------------------ | -------------------------------------------------------- |
| `conductor init <owner/repo>`              | Sets a repository up as a project                        |
| `conductor doctor <name>`                  | Says what a project lacks and how to fix it              |
| `conductor tick <name> [--dry-run]`        | Runs one tick, or only says what it would do             |
| `conductor status <name>`                  | Prints each ticket by state, the brake and the last tick |
| `conductor answer <name> <n> <text>`       | Comments your answer on ticket `n`                       |
| `conductor hand-back <name> <n> [comment]` | Gives ticket `n` back to its agent                       |
| `conductor triage <name> <n> <label>`      | Puts a triage label on issue `n`                         |
| `conductor panel [--no-open]`              | Serves the panel as a web page on this Mac               |
| `conductor panel install`                  | Installs the panel in Orca                               |

Each command takes `--help`. The commands speak Spanish.

## Guides

- [A new project](docs/new-project.md): what `init` does step by step, and what
  the doctor checks.
- [The GitHub App](docs/github-app.md): its permissions, its key and what it
  writes.
- [Configuration](docs/configuration.md): the project's JSON, services, git
  hooks, the walk of the screens, and the policy with its reviewers.
- [One tick](docs/tick.md): the states of a ticket, the review, the closing, the
  brake, tickets in parallel and the dry run.
- [Clones and sandboxes](docs/sandboxes.md): where each agent works and what it
  can reach.
- [The panel](docs/panel.md): in Orca, from a terminal and as a web page.
- [Releases](docs/releases.md): the package, the public repository and the
  patched dependencies.
- [Development](docs/development.md): the tests, the checks and this
  repository's own setup.

The words the guides use are defined in [`CONTEXT.md`](CONTEXT.md), and each
decision has its record in [`docs/adr/`](docs/adr). Two diagrams show the whole:

- [How a ticket flows through the Conductor](docs/diagrams/ticket-flow.html), from the tick to the closing, each step cited to its code or ADR (source: [`ticket-flow.md`](docs/diagrams/ticket-flow.md)).
- [Topology](docs/diagrams/topology.png): what runs on the host, in each sandbox and outside, with the sources of each box and arrow in [topology.html](docs/diagrams/topology.html) (source `topology.src.html`, built by `python3 docs/diagrams/build.py`).

The code, the ADRs and the guides cite issues as `jhancarlosmj/conductor#N`.
Those issues live in the private repository where the Conductor is developed,
so from outside the links do not open (ADR 0023).

## License

[MIT](LICENSE)
