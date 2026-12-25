# The panel hands a ticket back by removing needs-decision

A ticket in `needs-decision` goes back to its agent when a person removes the label (CONTEXT.md, «Hand-back»). Since jhancarlosmj/conductor#31 the Conductor then resumes the agent's session with the comments trusted authors wrote since its last run. ADR 0013 let the panel post that comment, but removing the label still meant going to GitHub, and in that order: a label removed before the comment is written finds no comment, and the tick puts the ticket back in `needs-decision` with «Sin comentarios: …». The ticket's detail now hands it back (jhancarlosmj/conductor#40). This is the panel's second write on the tracker, and ADR 0013 left it for its own decision.

The removal goes through a second writer of its own, `orca-plugin/src/hand-back.ts`, which knows one command: `gh issue edit <n> -R <repo> --remove-label needs-decision`. The label is written in the writer and not taken as an argument, so no caller can remove another label or add one. Like the comment's writer, it runs the host's `gh`, so the change is the person's, and it is stopped if `gh` hangs. The panel asks for it with `ticket.handBack`, which takes the number and the comment. The worker:

1. checks the comment as a comment is checked when it is not blank (ADR 0013), and that the number is a ticket of the board;
2. reads the issue again through `readOnly()`, and writes nothing unless it is open and carries `needs-decision` as its one state label; otherwise it says what it found, closed, in another state or with two state labels;
3. posts the comment, if there is one, with the comment's writer;
4. removes the label.

The comment goes before the label: the tick that finds the label gone reads the comments it will resume with, and a comment posted after that tick would be missed. If step 4 fails after step 3, the answer says the comment is already on GitHub and the label is still on, so the panel empties the comment box and nobody posts it twice.

With no comment the panel asks first. A ticket with an open question resumes only with the answer to it: a comment a trusted author wrote after the question. One whose agent made commits resumes only with a comment a trusted author wrote since its last run (`takeUpHandBack` in `src/tick.ts`). With neither, the tick puts the ticket back in `needs-decision` and runs nothing. A ticket with no question and no commit is launched again from the base. A person may have written that comment on GitHub already, so the panel does not refuse a hand-back without a comment. It says what will happen and waits for a second press.

We also looked at teaching the comment's writer this second command, as the issue first proposed. That would make one writer able to do two things, and a bug in the comment path could then take a label off. Two writers of one command each keep every write as narrow as the request that needs it. We also looked at letting `readOnly()` accept the edit, which ADR 0013 already turned down for the comment, for the same reason: a bug in a read could then write.

## Consequences

- The panel writes two things: a person's comment (ADR 0013) and the removal of `needs-decision`, only together in a hand-back or the comment alone. Every other call still goes through `readOnly()`, which refuses `gh issue edit` like any other write.
- GitHub has no conditional edit. A person who moves or closes the ticket between the worker's read and its removal loses to the removal, the same window a move of the Conductor's accepts (ADR 0012).
- The comment counts for the Conductor only if the person's `gh` login is one of the configuration's trusted authors, as for any comment written on GitHub.
- After a hand-back, whatever its result, the panel reads the board, then the detail, then the conversation again, so it shows what the worker found.
- `orca-plugin/src/hand-back.test.ts` checks the order and the two writes, that a ticket closed, in another state or in conflict is not written on, that a failed removal after the comment says so without posting it again, and that `readOnly()` still refuses the edit and every other write. `orca-plugin/src/hand-back.test.tsx` checks the button shows only in `needs-decision`, asks first without a comment, and reads the detail and the board again.
