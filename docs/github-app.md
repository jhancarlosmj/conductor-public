# The GitHub App

The Conductor writes on GitHub as a GitHub App of its own, `<slug>[bot]`, not
as the person who runs it (ADR 0019). A person creates the App and installs
it on the project's repository, once, with the wizard:

```sh
bash scripts/create-github-app.sh
```

From the installed package it is `dist/scripts/create-github-app.sh` beside the
package's `dist/src/`; the doctor names its full path. The wizard opens each
page of GitHub and says what to click there: the App's permissions (read and
write on issues, pull requests and contents; read on metadata, checks, commit
statuses and actions; no `workflows`), its id, its private key, and its
installation on the repository alone.

It copies the key the browser downloaded to
`~/.conductor/github-app-<owner>.pem`, one per owner of the repository (lower
case), always there, with mode 0600, sets `~/.conductor/` to 0700, offers to
delete the downloaded copy, and ends with the `conductor init` and `conductor
doctor` to run, their paths quoted. It writes nothing on GitHub itself and keeps
no answer between runs. One App serves every project of the same owner; a
project of another owner needs the wizard again, which leaves that owner's key
beside the first.

## An App made before commit statuses

An App made with an older wizard lacks `statuses: read`. The Conductor then
cannot read a pull request's checks, so it merges none and moves each ticket to
`needs-decision`; the doctor names the missing permission. A person adds it by
hand, in two steps:

1. In the App's settings, «Permissions & events», «Repository permissions», set
   «Commit statuses» to «Read-only» and save. `conductor doctor` gives the
   command that opens that page.
2. Accept the new permission in the App's installation, in the settings of the
   account that owns the repository. Until then the App keeps its old
   permissions.

Then run `conductor doctor` again, and put `agent:review` back on each ticket
that stopped for this.

## What the App writes

Every write of a tick goes as the App. Before it runs anything, the tick gets an
installation token for each repository it writes on: the tracker's, where the
pushes of an agent's branch and of the base go too, and, when the project keeps
a wiki, the origin of the wiki's clone.

A wiki in another repository needs the App installed there too: add it to the
installation's repositories on GitHub. The project's clone must have the
tracker's repository as its origin; one that names another stops the tick, since
a sandbox can change it. The tracker's `gh` runs with that token alone, and the
pushes go to `https://github.com/<owner>/<repo>.git` with it, in a setting of
that one command, never in a clone's config.

A token lives an hour; a tick asks for a new one before that, and gives each
back when it ends. With no key, or a token GitHub refuses, the tick does not
run: its summary says `not ticked, as the GitHub App has no token`, and why, and
it exits with 77. It never falls back to the person's `gh` login or SSH key.

## What stays the person's

What stays the person's: the panel's three writes, the push of a protected
change that the Conductor's comment gives as a command, and the reading of the
Actions minutes.

The Conductor knows its comments by their author, the App. The first tick as the
App keeps the time in `~/.conductor/app-writes/<project>.json`; a comment with
the Conductor's mark that one of the trusted authors wrote before then still
counts as the Conductor's, on every issue of the project, and one written after
is a person's. The tick, its dry run and the panel read the same file, so they
tell the Conductor's comments apart alike.
