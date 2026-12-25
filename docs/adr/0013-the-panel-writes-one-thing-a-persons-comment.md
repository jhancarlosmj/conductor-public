# The panel writes one thing: a person's comment on a ticket

What is said about a ticket lives in its comments on GitHub: a person's questions, the agent's answers that the Conductor posts (jhancarlosmj/conductor#31) and the Conductor's own comments. To follow that conversation, a person had to leave the panel. The ticket's detail now shows the conversation and lets the person answer from it (jhancarlosmj/conductor#39). That answer is the panel's first write on the tracker, and ADR 0011 had the panel write nothing.

The answer goes through a writer of its own, `orca-plugin/src/comment.ts`, which knows one command: `gh issue comment <n> -R <repo> --body-file -`, with the body on standard input and the repository the configuration names. It runs the host's `gh`, so the comment is signed by the person's account, as if they had written it on GitHub, and the Conductor reads it as it reads any comment of a person. The panel asks for it with a request of its own, `ticket.comment`. The worker posts only when the body is not empty, does not carry the Conductor's mark (`<!-- conductor -->`) or its footer (_Comentario del Conductor_) anywhere, and the number is a ticket of the board. It checks the body first, so a comment refused for it asks GitHub nothing. A body with the mark would read as one of the Conductor's comments, to the ticks as well as to a person, so nobody can pass a comment of theirs off as the Conductor's.

Every other call of the panel still goes through `readOnly()` in `orca-plugin/src/github.ts`, which refuses `gh issue comment` like any other write. `src/panel-reads.ts` still exports nothing that writes, and the seam test still checks it. The writer is not in the core: the ticks write on the tracker through `tracker.ts`, which the panel must not load (ADR 0011), and the panel's one write is narrower than any of the tracker's.

We also looked at letting `readOnly()` accept `gh issue comment`. That would put the one write inside the wrapper every read trusts, and a bug in a read could then post a comment. A writer apart, with a single command and no way to name another, keeps the reads unable to write.

## Consequences

- The thread is read with `GitHubIssues.viewThread`, through `panel-reads.ts`, only when the person unfolds the conversation, never when the detail opens. `viewThread` now also asks for who opened the issue and when.
- A comment's text never becomes an argument of `gh`: it goes on standard input.
- Removing `needs-decision` from the panel is another write, and needs its own decision. ADR 0014 takes it, with a second writer of one command, so the panel now writes two things.
- `orca-plugin/src/thread.test.ts` checks that a comment runs only `gh issue comment` with the number, the repository and the body on standard input, that a number off the board, an empty body or one with the mark or footer is refused without calling `gh`, and that `readOnly()` still refuses every other command.
