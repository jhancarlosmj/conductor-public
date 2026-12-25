# Closing an issue is a way a person takes the ticket

On one ticket of the first project, a person pushed the fix by hand and closed the issue while the reviewers ran on the agent's commit. The release reviewer gave a STOP an hour into the tick, and the Conductor moved the ticket from `agent:review` back to `agent:queued` and resumed its agent on a closed issue. A move only checked that the labels still said the state the Conductor read, and GitHub leaves the labels on an issue it closes.

Every move now also requires the ticket to be open. A tracker refuses a move on a closed ticket with `ClosedTicketError` and writes nothing, and the reread before the push (`TicketMoves.confirm`) refuses it the same way. The tick treats it as it treats a ticket a person moved: it writes nothing on the tracker, runs no agent, and its summary says `#42 left alone: a person closed it`. The one exception is the Conductor's own closing after the merge (`src/close.ts`), which closes the ticket and then moves it to `agent:done`, or to `needs-decision` when a step after the merge fails. Its moves say so (`MoveOptions.closing`), and nothing else does.

We also looked at checking whether the ticket is open only in the tick, before a launch or a resume. That leaves every other move free to write on a closed ticket, and each new caller would have to remember the check. Putting it in the tracker's move, where the state check already is, covers each move. Every launch and every resume starts with a move to `agent:queued`, so each one reads the ticket again from the tracker rather than from the listing the tick began with.

## Consequences

- A ticket closed by a person keeps whatever state label it had. The Conductor no longer lists it, and nothing it does touches it, so it stays there until a person reopens it or changes its labels.
- Once the journal holds the merge, the closing goes on whoever closed the issue, including a closing a tick left unfinished: the change is already in the base, and only the closing's own steps are left.
- GitHub has no conditional edit: a person who closes the issue between the move's read and its write loses to the move, the same window a move accepts for labels.
- A tracker adapter must report whether a ticket is open in `get`, and refuse a move on a closed one; `test/tracker-contract.ts` checks both for each adapter.
