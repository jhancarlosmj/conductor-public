# A protected change is reviewed before a person decides

Until now a change that touched a protected path went to `needs-decision` before any reviewer ran (CONTEXT.md, «Protected path»). The reason in `src/review.ts` was that a reviewer's GO would not merge it anyway. So the person got a change nobody had reviewed and had to review all of it. In the first project, on 24 December 2026, four tickets waited like that. The person's review of one of them found a defect and handed it back, a round the Conductor would have run by itself (jhancarlosmj/conductor#60).

What a protected path protects is the push and the merge, not the review. A protected change now goes through the same review as any other:

1. The checks that protect the host stay before any reviewer: a change that holds the Conductor's folder or an ignored file goes to `needs-decision` at once, as before. Those protect the host, not the merge.
2. A change off the base is rebased by the agent's session, as any other is.
3. The Conductor walks the screens, if the ticket has a walk.
4. The path reviewers of its paths run, then `release-reviewer`. A defect or a STOP counts as a failure and resumes the agent's session, as for any other change.
5. With a GO, the check of the protected paths that the merge step already made after the verdict moves the ticket to `needs-decision`. Its comment opens with the verdict and gives the command that shows the change and the one that pushes it from the trusted clone, and between them the policy's host checks, when it lists any: the commands no sandbox can run, which the person runs on the host before the push (jhancarlosmj/conductor#75). The Conductor still pushes nothing, opens no pull request and merges nothing.

Reviewing a protected change gives the agent nothing it does not have today:

- Every reviewer's prompt and the policy are read from `origin/<base>` in the trusted clone (ADR 0005). A change that edits a reviewer's prompt or the policy is judged by the base's, not its own.
- A reviewer's Claude Code loads no settings, hooks, skills, agents, commands or MCP servers of the project or of the sandbox's home, and runs with every hook off (ADR 0009). A change to `.claude/` reaches the reviewer only as text in the diff, as any other file does.
- The walk runs with the harness at the base (ADR 0008). A change to the harness is not the harness that walks it.

The last point has a cost we accept. A change to the walk's harness whose own walk uses what it adds fails, since the base's harness does not know it, and the failure counts against the agent. The Conductor cannot tell which folder is the harness: the project's configuration gives it only commands. A change to the harness proves itself with the harness's own tests, as that ticket did. The failure's reason says the walk ran with the base's harness, so the agent can see why.

We also looked at running the walk with the commit's harness when the change touches it. That brings back what ADR 0008 removed: the code that judges the walk would be the agent's.

## Consequences

- A person receives a protected change only after the reviewers' GO, rebased onto the base, with the verdict on top of the comment.
- A protected change spends reviewer time and a walk even though the Conductor will not merge it.
- Until a path reviewer covers a protected folder (such as one for `tooling/` and `.github/`), only `release-reviewer` reviews a change there.
- `release-reviewer`'s prompt does not say which paths are protected: protection decides who merges, not what is reviewed.
- Tickets already in `needs-decision` for a protected path stay there. A person hands one back with a comment if they want the next attempt reviewed.
