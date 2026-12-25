// The order in which a tick takes the tickets of a listing, and what it does
// with a closing left unfinished: the one place that decides them, so the
// tick (tick.ts) and the dry run (dry-run.ts) never part ways
// (jhancarlosmj/conductor#49). A ticket under its own brake is not the tick's
// to touch. First each ticket with two state labels goes to a person, then
// each one a dead tick may have left in agent:queued or agent:running, then
// the closings left unfinished, then the queue: the tickets in review, lowest
// number first, then the ready ones.
import { isBraked } from './brake.ts';
import { isConflict, isReady, type Ticket, type TicketSummary } from './ticket.ts';

const unbraked = (listed: readonly TicketSummary[]) => listed.filter((t) => !isBraked(t));

/** The tickets of `listed` with two state labels, which go to a person first. */
export const conflictsOf = (listed: readonly TicketSummary[]): TicketSummary[] =>
  unbraked(listed).filter((ticket) => isConflict(ticket.state));

/** The tickets of `listed` a dead tick may have left in agent:queued or agent:running. */
export const leftRunningOf = (listed: readonly TicketSummary[]): TicketSummary[] =>
  unbraked(listed).filter(
    (ticket) => ticket.state === 'agent:queued' || ticket.state === 'agent:running',
  );

/** The tickets of `listed` a tick works, in the order it takes them. */
export const queueOf = (listed: readonly TicketSummary[], readyLabel: string): TicketSummary[] => {
  const candidates = unbraked(listed);
  const byNumber = (a: TicketSummary, b: TicketSummary) => a.number - b.number;
  return [
    ...candidates.filter((summary) => summary.state === 'agent:review').sort(byNumber),
    ...candidates.filter((summary) => isReady(summary, readyLabel)).sort(byNumber),
  ];
};

/**
 * What a tick does with a closing the journal holds unfinished on `ticket`,
 * off the listing: nothing under its brake; still in agent:review, the
 * closing goes on; in agent:done, a tick before the end event finished it;
 * anywhere else, a person moved it, and it is theirs.
 */
export const closingStepOf = (
  ticket: Ticket,
): 'braked' | 'finish-closing' | 'records-done' | 'handed-over' =>
  isBraked(ticket)
    ? 'braked'
    : ticket.state === 'agent:review'
      ? 'finish-closing'
      : ticket.state === 'agent:done'
        ? 'records-done'
        : 'handed-over';
