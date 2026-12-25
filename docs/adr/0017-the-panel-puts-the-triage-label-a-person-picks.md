# The panel puts the triage label a person picks

The Conductor now triages: each tick reads up to ten untriaged issues, has a model with no tools propose a triage label and its reason, keeps the proposal in the journal, posts it on the issue and puts `needs-triage` on it (CONTEXT.md, «Triage»). It never puts the label it proposes; a person does. On GitHub that means opening each issue and editing its labels, and the first project started with 52 untriaged issues. The panel now shows each proposal and lets the person put a triage label with one press. This is the panel's third write on the tracker, after a person's comment (ADR 0013) and the removal of `needs-decision` (ADR 0014).

The label goes through a third writer of its own, `orca-plugin/src/triage.ts`, which knows one command: `gh issue edit <n> -R <repo> --add-label <label> --remove-label needs-triage`. The label is an argument, but the writer accepts only `spec`, `ready-for-human`, `ready-for-agent` or `needs-info`, a list written in the writer, so no caller can put a state label, the brake or any other. Like the other two writers, it runs the host's `gh`, so the label is the person's, and it is stopped if `gh` hangs. The panel asks for it with `ticket.triage`, which takes the number, the label and an optional comment. The worker:

1. checks the label against the list, the comment as a comment is checked when it is not blank (ADR 0013), and that the number is an issue awaiting triage on the board;
2. reads the issue again through `readOnly()`, and writes nothing unless it is open, carries `needs-triage` and no other triage label nor any state label; otherwise it says what it found;
3. posts the comment, if there is one, with the comment's writer;
4. puts the label and removes `needs-triage`.

The panel offers the four labels, the proposed one first, and asks nothing more: picking the label is the decision, and with no comment nothing else happens. It reads the proposal from the journal through `panel-reads.ts` (ADR 0011), never from the Conductor's comment, which anybody who can edit the issue could change. There is no way to accept every proposal at once: each `ready-for-agent` is a person's decision on that one issue, and a bulk press would launch agents on proposals nobody read.

We also looked at teaching the hand-back's writer to add labels. That would let a bug in the hand-back put `ready-for-agent` on an issue, and the hand-back's writer was kept to one command for that reason. We also looked at a writer that takes only the proposed label. It would leave a person who disagrees with the proposal going to GitHub, which is the trip this decision removes.

## Consequences

- The panel writes three things: a person's comment, the removal of `needs-decision`, and a triage label with the removal of `needs-triage`. Every other call still goes through `readOnly()`, which refuses `gh issue edit` like any other write.
- A label the panel puts is the person's, signed by their `gh` login, and a `ready-for-agent` put there makes the ticket ready for the next tick as one put on GitHub does.
- GitHub has no conditional edit. A person who labels or closes the issue between the worker's read and its write loses to the write, the same window ADR 0014 accepts.
- After a triage, whatever its result, the panel reads the board again.
- `orca-plugin/src/triage.test.ts` checks the order and the two writes, that a label off the list, a number off the board, an issue closed, already triaged or in a state is not written on, and that `readOnly()` still refuses the edit and every other write.
