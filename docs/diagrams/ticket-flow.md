# Ticket flow: source

The text behind `ticket-flow.html`: every state, move and decision the figures draw, with the file and line, or the ADR, it comes from. Files are under `src/` unless named otherwise. Change this list and the figure together.

## 1. A tick

| Step                                                                                                                                                                                                    | Source                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| launchd runs `conductor tick <project>`, "every few minutes"                                                                                                                                            | `main.ts:1`, `tick.ts:6`                                                 |
| The Sweep removes sandbox-run declarations and run services a dead tick left                                                                                                                            | `main.ts:40`, `main.ts:46`, ADR 0010                                     |
| The global brake (`conductor:paused` on the pinned issue) stops the whole tick                                                                                                                          | `tick.ts:51-52`, `brake.ts:18`, `brake.ts:47-49`                         |
| The tick lists open tickets with `readyLabel` and skips those with their own brake                                                                                                                      | `tick.ts:89-91`, `trackers/github.ts:150-169`                            |
| Two or more state labels: move to `needs-decision`                                                                                                                                                      | `tick.ts:103-114`, `ticket.ts:32-36`                                     |
| An orphan (`agent:queued` or `agent:running`, lock free, state unchanged): move to `needs-decision`                                                                                                     | `tick.ts:119-131`                                                        |
| A merged ticket whose closing did not end, off the listing: `close()` if still in `agent:review`, else journal `done` or `handed-over`                                                                  | `tick.ts:133`, `tick.ts:265-291`, `journal.ts:435-441`                   |
| The queue: `agent:review` first, then ready tickets (`isReady`), each by number                                                                                                                         | `tick.ts:136-139`, `ticket.ts:87-91`                                     |
| The ticket's lock first; held by another tick, the ticket is skipped                                                                                                                                    | `tick.ts:146-147`, `lock.ts:75`                                          |
| Then a slot, `0 .. maxParallelTickets - 1` (1 when left out); none free, wait for a step of this tick                                                                                                   | `tick.ts:148`, `tick.ts:162-165`, `tick.ts:184-190`, `config.ts:150-151` |
| Steps run at once, each on deps wrapped by `braked()`                                                                                                                                                   | `tick.ts:150-160`, `tick.ts:61`, `brake.ts:66`                           |
| `step()`: `agent:review` goes to `review()`; a ready ticket merged in the journal to `close()`; one with an open question to its answer or back to `needs-decision`; any other ready ticket to a launch | `tick.ts:294-323`, `tick.ts:338-353`                                     |
| A `BrakeError` or `StaleMoveError` leaves the ticket as it is and the tick goes on                                                                                                                      | `tick.ts:61-69`, `brake.ts:72-80`, `moves.ts:62-80`                      |

## 2. States and moves

States: `TICKET_STATES` at `ticket.ts:4-10`, plus ready, a ticket with no state label (`ticket.ts:93-94`). Every move goes through `TicketMoves.to` (`moves.ts:62-71`) and the table at `ticket.ts:108-118`.

| Move                                                                                                                                                 | Made by                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| ready → `agent:queued` (launch, or an answer)                                                                                                        | `attempt.ts:140`, called from `tick.ts:315` and `tick.ts:346`   |
| `agent:queued` → `agent:running`                                                                                                                     | `attempt.ts:141-146`                                            |
| `agent:running` → `agent:review` (completion signal and a commit of the agent)                                                                       | `attempt.ts:235-244`                                            |
| `agent:review` → `agent:done` (merged, closed, ready label removed)                                                                                  | `close.ts:111-115`, reached from `review.ts:682`                |
| ready → `agent:done` (a merged ticket handed back: only the closing)                                                                                 | `tick.ts:304-308`, `close.ts:111`                               |
| `agent:review` → `agent:queued` (resume after a failure, or a base advance)                                                                          | `review.ts:899-906`, `review.ts:726-736`, then `attempt.ts:140` |
| `agent:queued` → `needs-decision` (orphan)                                                                                                           | `tick.ts:119-131`                                               |
| `agent:running` → `needs-decision` (run failed, question, no signal, `maxTurns`, no commit)                                                          | `attempt.ts:157-233`                                            |
| `agent:review` → `needs-decision` (held or protected path, third failure, reviewer did not run, checks stopped or timed out, merge or closing stuck) | `review.ts:175-683`, `close.ts:34`                              |
| ready → `needs-decision` (question unanswered, closing stuck)                                                                                        | `tick.ts:345`, `close.ts:34`                                    |
| conflict → `needs-decision`                                                                                                                          | `tick.ts:103-114`, `ticket.ts:117-118`                          |
| any state → `needs-decision` (journal refuses an event, link in a git dir)                                                                           | `tick.ts:211-256`                                               |
| `needs-decision` → ready (a person removes the label)                                                                                                | `CONTEXT.md:8`, `ticket.ts:106-107`                             |

## 3. One attempt

| Step                                                                                                                                    | Source                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Move to `agent:queued`, then `agent:running`                                                                                            | `attempt.ts:140-146`                                          |
| Open the ticket's clone under one lock of the trusted clone: fetch base, `clonefile` copy, branch at base, receive the tip              | `sandcastle-runner.ts:470`, `run-clones.ts:215-235`, ADR 0006 |
| Run site: token, ignored files, read-only git paths, store copy                                                                         | `run-site.ts:207-219`, ADR 0003                               |
| Expose the clone at `runs/<n>/exposed`                                                                                                  | `run-site.ts:223-226`, `run-clones.ts:112-116`                |
| Declare the sandbox run                                                                                                                 | `run-site.ts:240-244`, ADR 0010                               |
| `createSandbox` with `head`; the Claude session, launch or resume                                                                       | `run-site.ts:254`, `sandcastle-runner.ts:474-482`             |
| Close: sandbox, clone withdrawn, declaration withdrawn                                                                                  | `sandcastle-runner.ts:484-486`, `run-site.ts:194-205`         |
| Journal the attempt                                                                                                                     | `attempt.ts:167-176`                                          |
| Receive the tip again and list the commits the base lacks                                                                               | `attempt.ts:115-126`, ADR 0005                                |
| Outcomes: run threw, question, no signal or `maxTurns`, no agent commit or rebase emptied it, all `needs-decision`; else `agent:review` | `attempt.ts:157-244`                                          |

## 4. Review, checks and merge

| Row | Step                                                                                                                                                                                   | Source                                                        |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| 0   | Re-read: still `agent:review`                                                                                                                                                          | `review.ts:179-180`                                           |
| 1   | Journal holds the sha; criteria unchanged; branch tip is the sha                                                                                                                       | `review.ts:184-203`                                           |
| 2   | Receive the sha into the trusted clone                                                                                                                                                 | `review.ts:207-215`, ADR 0005                                 |
| 3   | `checks-pending` on this sha: read the checks                                                                                                                                          | `review.ts:218-220`                                           |
| 4   | GO journalled on this sha (a GO resumed): push without reviewing again                                                                                                                 | `review.ts:222`, `review.ts:375-394`                          |
| 5   | Fetch the base; policy and prompt from it                                                                                                                                              | `review.ts:224-236`                                           |
| 6   | `.sandcastle/`, ignored files: `needs-decision`; a protected path goes on                                                                                                              | `review.ts:254-263`, ADR 0008                                 |
| 7   | On top of the base; behind: base advance and resume; in the base: `needs-decision`                                                                                                     | `review.ts:266-272`, `review.ts:647-658`, `review.ts:693-737` |
| 8   | Closing report schema; outside it: failure                                                                                                                                             | `review.ts:275-283`                                           |
| 9   | Screen walk when the change holds the walk file; inconclusive is never a STOP                                                                                                          | `review.ts:286`, `review.ts:745-766`, ADR 0008                |
| 10  | Path reviewers, one after another; defects: one failure                                                                                                                                | `review.ts:288-303`, `review.ts:822-863`                      |
| 11  | Release reviewer; STOP or outside the schema: failure                                                                                                                                  | `review.ts:307-353`                                           |
| 12  | GO: branch unchanged, ticket read again                                                                                                                                                | `review.ts:355-366`, `moves.ts:77-80`                         |
| 13  | Before the push: held paths, credited commits, still on top; a GO on a protected path: `needs-decision` (ADR 0018)                                                                     | `review.ts:404-462`, `attribution.ts`                         |
| 14  | Push the branch, open the PR, journal `pull-request` and `checks-pending`                                                                                                              | `review.ts:464-478`                                           |
| 15  | Read the checks: failed is a failure; stopped, unreadable or pending after `CHECKS_TIMEOUT_MINUTES` is `needs-decision`; no checks within `NO_CHECKS_GRACE_MINUTES`, or pending, waits | `review.ts:546-590`, `review.ts:88`, `review.ts:95`           |
| 16  | Push the sha to the base as a fast-forward; refused because the base moved: base advance                                                                                               | `review.ts:597-630`, ADR 0002                                 |
| 17  | Journal `merged`; the tracker confirms the PR shows as merged                                                                                                                          | `review.ts:666-683`, ADR 0002                                 |

## 5. Closing and failures

| Step                                                                           | Source                                     |
| ------------------------------------------------------------------------------ | ------------------------------------------ |
| Ticket read again                                                              | `close.ts:36`                              |
| Criteria unchanged, closing report valid                                       | `close.ts:39-50`                           |
| Wiki patch or the reason why not                                               | `close.ts:53-77`                           |
| Close the ticket, journal `closed`                                             | `close.ts:88-96`                           |
| Remove the clone, the trusted clone's ref, the walk results, the origin branch | `close.ts:98`, `repository.ts:166-181`     |
| Move to `agent:done`, removing `readyLabel` in the same write; journal `done`  | `close.ts:109-116`                         |
| A failure checks the brake, then journals `failure`                            | `review.ts:877-883`, `journal.ts:296-299`  |
| `failures >= MAX_FAILURES` (3): `needs-decision`                               | `review.ts:886-891`, `ticket.ts:18`        |
| No session or sha: `needs-decision`; else resume                               | `review.ts:893-906`, `attempt.ts:56-57`    |
| The count resets on a launch and on an answer                                  | `journal.ts:269-277`, `journal.ts:393-396` |
| The journal is an event log, written whole and renamed into place              | ADR 0001, `journal.ts:570-576`             |

## Where the code and the documents differ

- Path reviewers run one after another, not in parallel: `review.ts:2-3`, the loop at `review.ts:822`, and `docs/tick.md` agree. Only tickets run in parallel, one per slot.
- No file in the repository sets the launchd interval. `tick.ts:6` and `main.ts:1` say "every few minutes"; no plist is checked in.
