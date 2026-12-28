# A new project

## Init

```sh
conductor init <owner/repo>
```

`init` needs the `conductor` executable installed on the `PATH` (`npm i -g
@jhancarlosmj/conductor`), since the launchd job runs it; without one it says so
and stops before any write. In a checkout with none installed, the job runs the
checkout's own `bin/conductor` instead.

Before any write it asks for the GitHub App's id, the path of its key (by
default `~/.conductor/github-app-<owner>.pem` for the repository's owner, where
the [wizard](github-app.md) leaves it; a key outside `~/.conductor/` stops it)
and the GitHub login to mention when the Conductor needs a person (by default
the host's `gh` login), unless `--app-id`, `--private-key` and `--notify` give
them; an id that is not a whole number, a key path that is not absolute or a
login with an `@` stops it there.

Then it makes the repository a project, step by step. Each step first checks
whether it is done, so a run that stopped midway, or one on a project that
already exists, does only what was left.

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
   stops it. It clones by the protocol `gh auth login` set. Over SSH, on a Mac
   that has never connected to github.com, it asks to add the host keys GitHub
   publishes (`gh api meta`) to `~/.ssh/known_hosts`; without a «sí» it stops.
   A host key that differs from the known one stops it with no question.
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
7. It runs [the doctor](#doctor) on the project, and fails when the
   doctor finds something missing. Right after `init`, the job not loaded is
   a note, not a failure. The starter policy not yet merged is a failure of
   the doctor, but when it is the only one, with its pull request open,
   `init` ends with 0 and its last line says the pull request is left to
   merge, with its link.

`--projects-dir` and `--launch-agents` name other folders for the JSON and the
plist, as the tests do. What `init` leaves out (`services`, `screenWalk`,
`gitHooksInstall`, `ignoredFiles`, `toolchains`, `wiki`) goes in the JSON by hand, as
[Configuration](configuration.md) describes, before the first tick.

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
   Then each run clone of a closed ticket that the ticks keep, since its work
   is not all on the base ([The clones of tickets a person
   closed](tick.md#the-clones-of-tickets-a-person-closed)), is named in one note,
   with its ticket, the size of its folder under `.sandcastle/runs` and why.
   It is never a failure, and the doctor removes nothing: a person decides.
   With no such clone there is no note.
   git also reaches the clone's origin with nobody to type a passphrase, as a
   tick must. When GitHub refuses the SSH key, the fix gives the commands that
   keep its passphrase in the macOS keychain. A key that works only while the
   SSH agent holds it is a note, since a restart may lose it. When git has no
   login for HTTPS, the fix is `gh auth setup-git`.
3. `.sandcastle/.env` holds a Claude token, with mode 0600. The doctor never
   prints the token.
4. For a project with `toolchains`, each `folder` exists and is a folder,
   each folder its `path` names is one inside it, and the folder, its links
   followed, is on the same volume as `clonePath`, since `clonefile(2)`
   copies only within one volume. Each one that is not is named, and the fix
   says to install what is missing or correct `toolchains` in the JSON. A
   project without `toolchains` has no such check
   ([Toolchains](configuration.md#toolchains)).
5. The repository has every label of the Conductor's list (`src/labels.ts`),
   and the pinned issue of the JSON is open and pinned. A closed one is
   reopened; one that does not exist is created anew and its number goes in
   `pinnedIssue`. A label the repository has under other capitals, such as
   `Ready-For-Agent` for `ready-for-agent`, is not missing: the doctor names
   it in a note, with the `gh label edit` that gives it the configuration's
   name, and init does not create it again. It only reads GitHub.
6. The GitHub App's key (`githubApp.privateKeyPath`) is a file, not a link,
   of the user the doctor runs as, with mode 0600, under `~/.conductor/`
   wherever the links of its path lead, and outside every clone: the
   project's, its wiki's, and those of every project in
   `~/.conductor/projects/`. Each failure comes with its fix, its paths
   quoted: the wizard for a missing key, `install` and `mv` for a link,
   `chown`, `chmod 600`, or the `mv` that brings it back to
   `~/.conductor/github-app-<owner>.pem`. The doctor never prints the key.
7. With that key, signed as RS256 with `node:crypto`, the App gets an
   installation token for the repository, found through the API; the token
   is given back at once and never printed. The App must have the
   permissions [the wizard asks for](github-app.md) and not `workflows`. A key GitHub refuses, an App not
   installed on the repository (with the page that installs it), a missing
   permission or `workflows` (with the App's settings page) fails. A key
   that failed step 6 is neither read nor signed with, and this step fails
   with its fix. The token goes to `https://api.github.com` and nowhere else;
   no variable changes that.
8. `trustedAuthors` does not name the App, as `<slug>`, `<slug>[bot]` or
   `app/<slug>`: its comments would count as a person's answer. While GitHub
   does not take the key, the App's name is unknown and this is a note.
9. The base holds the policy at `policyPath`, as GitHub holds it now, and
   `src/policy.ts` loads it. The base branch is read first, since GitHub
   answers 404 alike for a missing file, a missing branch and a repository
   the login may not read: a branch it cannot read fails as unread, not as a
   missing policy. While it is missing the project has no policy:
   the doctor fails, and names the open pull request of the starter policy,
   with the `gh pr view` that opens it, or says to run `init`, which proposes
   one.
10. Docker answers, for a project with `services`, the only part that needs it.
11. The launchd job is written and runs `conductor tick` on the project's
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
12. A dry run (`conductor tick <json> --dry-run`) ends, run as launchd would
    run it: with the job's `conductor` and its variables, over the few launchd gives
    every job. The doctor shows what it said.

A relative path is read from the folder the doctor runs in, as the tick reads it.
It exits with 1 when a check fails and with 0 otherwise, so `init` runs it as
its last step; with 3, still a failure, when every failure waits only on its
open pull request, the starter policy's, which `init` tells apart. `--projects-dir` and `--launch-agents` name other folders, as
for `init`.
