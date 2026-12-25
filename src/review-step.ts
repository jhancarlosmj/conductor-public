// What a tick does first with a ticket in agent:review, from the ticket, its
// record and the tip of its branch: the one place that decides it, so the
// review (review.ts) and the dry run (dry-run.ts) never part ways
// (jhancarlosmj/conductor#49). A ticket no longer in review is left alone. A
// record with no commit goes to a person; one merged has only its closing
// left. A closed ticket is a person's. Acceptance criteria changed since the
// attempt, or a branch whose tip is not the agent's commit, go to a person.
// Then, once the commit is taken from the ticket's clone: checks pending on
// that commit are read, a GO that stands opens its pull request, and anything
// else is reviewed.
import { answeredRequest, type ClosingRequest } from './closing-report.ts';
import type { ProjectConfig } from './config.ts';
import type { ChecksPendingEntry, TicketRecord } from './journal.ts';
import type { Ticket } from './ticket.ts';

/** A record that holds the agent's commit. */
export type ReviewedRecord = TicketRecord & { readonly sha: string };

export type ReviewStep =
  | { readonly kind: 'not-in-review' }
  | { readonly kind: 'no-sha' }
  | { readonly kind: 'closing'; readonly record: TicketRecord }
  | { readonly kind: 'closed' }
  | { readonly kind: 'criteria-changed' }
  | {
      readonly kind: 'tip-moved';
      readonly branch: string;
      readonly tip: string | null;
      readonly sha: string;
    }
  | {
      readonly kind: 'checks' | 'open-for-checks' | 'verdict';
      readonly record: ReviewedRecord;
      readonly request: ClosingRequest;
      /** The checks awaited on the commit, for `checks`. */
      readonly pending?: ChecksPendingEntry;
    };

/**
 * What the review of `ticket` does, its record being `record`. `branchTip`
 * reads the tip of the agent's branch, only once every check before it passed.
 */
export const reviewStepOf = async (
  ticket: Ticket,
  record: TicketRecord | null,
  config: Pick<ProjectConfig, 'wiki'>,
  branchTip: (branch: string) => Promise<string | null>,
): Promise<ReviewStep> => {
  if (ticket.state !== 'agent:review') return { kind: 'not-in-review' };
  if (!record?.sha) return { kind: 'no-sha' };
  // Merged by a tick that died before the closing: only the closing is left.
  if (record.mergedSha) return { kind: 'closing', record };
  // Only the closing above may go on with a closed ticket (jhancarlosmj/conductor#30).
  if (!ticket.open) return { kind: 'closed' };
  const reviewed = record as ReviewedRecord;
  const request = answeredRequest(record.closingRequest, ticket.body, config.wiki);
  if (!request) return { kind: 'criteria-changed' };
  // Only the sha the agent reported is reviewed, and only while its branch is there.
  const tip = await branchTip(record.branch);
  if (tip !== record.sha) return { kind: 'tip-moved', branch: record.branch, tip, sha: record.sha };
  // The GO stands and its pull request is open: only its checks are left.
  if (record.checksPending?.sha === record.sha) {
    return { kind: 'checks', record: reviewed, request, pending: record.checksPending };
  }
  // A tick stopped after the GO, before the wait for the checks began: the GO stands.
  if (record.approvedSha === record.sha)
    return { kind: 'open-for-checks', record: reviewed, request };
  return { kind: 'verdict', record: reviewed, request };
};
