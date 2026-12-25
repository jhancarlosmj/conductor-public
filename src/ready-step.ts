// What a tick does with a ready ticket, from its record in the journal: the
// one place that decides it, so the tick (tick.ts) and the dry run
// (dry-run.ts) never part ways (jhancarlosmj/conductor#49). Merged before a
// person handed it back, only its closing is left. Handed back with the
// agent's question open, an answer resumes the session that asked and no
// answer puts the question back. Handed back with the agent's commit on
// its branch, the comments since the agent's last run resume its session and
// none puts it back (jhancarlosmj/conductor#31). Anything else is a launch.
// Read again in full before its step, a ticket no longer ready gets nothing,
// and nor does one a person closed since the listing, unless the journal
// holds its merge: its closing goes on whoever closed it (ADR 0012,
// jhancarlosmj/conductor#54).
import { asking, resumable, type AskingRecord, type ResumableRecord } from './attempt.ts';
import type { TicketRecord } from './journal.ts';
import { answerTo, handBackComments, type AnswerComment } from './question.ts';
import { isReady, type Ticket } from './ticket.ts';

export type ReadyStep =
  | { readonly kind: 'closing'; readonly record: TicketRecord }
  | {
      readonly kind: 'answer';
      readonly record: AskingRecord;
      readonly answer: readonly AnswerComment[];
    }
  | { readonly kind: 'no-answer'; readonly record: AskingRecord }
  | {
      readonly kind: 'hand-back';
      readonly record: ResumableRecord;
      readonly answer: readonly AnswerComment[];
    }
  | { readonly kind: 'no-hand-back-comments'; readonly record: ResumableRecord }
  | { readonly kind: 'launch' };

/** What a tick does with the ready `ticket`, whose record is `record`. */
export const readyStepOf = (
  ticket: Ticket,
  record: TicketRecord | null,
  trustedAuthors: readonly string[],
): ReadyStep => {
  if (!record) return { kind: 'launch' };
  if (record.mergedSha) return { kind: 'closing', record };
  if (asking(record)) {
    const answer = answerTo(record.question, ticket.comments, trustedAuthors);
    return answer.length ? { kind: 'answer', record, answer } : { kind: 'no-answer', record };
  }
  if (resumable(record)) {
    const answer = handBackComments(
      ticket.comments,
      trustedAuthors,
      record.attempts.at(-1)?.at ?? null,
    );
    return answer.length
      ? { kind: 'hand-back', record, answer }
      : { kind: 'no-hand-back-comments', record };
  }
  return { kind: 'launch' };
};

/** What a tick does with a ticket of its queue that was ready when listed, read again in full. */
export type RereadStep = ReadyStep | { readonly kind: 'not-ready' } | { readonly kind: 'closed' };

/**
 * What a tick does with the ticket it read again in full, `ticket`, which
 * was ready when listed, whose record is `record`: the one rule the tick and
 * the dry run share. A listing holds only open tickets, so only the reread
 * sees one closed since.
 */
export const rereadStepOf = (
  ticket: Ticket,
  record: TicketRecord | null,
  readyLabel: string,
  trustedAuthors: readonly string[],
): RereadStep => {
  if (!isReady(ticket, readyLabel)) return { kind: 'not-ready' };
  const next = readyStepOf(ticket, record, trustedAuthors);
  if (!ticket.open && next.kind !== 'closing') return { kind: 'closed' };
  return next;
};
