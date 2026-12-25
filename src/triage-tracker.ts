// What the triage reads and writes on the tracker (jhancarlosmj/conductor#57),
// beside the Tracker of the tickets: the open issues with their author and
// body, an issue's parent and sub-issues, and the two writes the triage makes:
// the proposal's comment, then `needs-triage`. No write takes a label from its
// caller, so no path of the triage can put the label it proposes.
import { sameLabel } from './label-names.ts';
import { NEEDS_TRIAGE, triageLabelNamed } from './labels.ts';
import { stateNamed } from './ticket.ts';

/** An open issue as the triage lists it. */
export interface ListedIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  /** The login that opened it; empty for a deleted account, which is never a trusted one. */
  readonly author: string;
  readonly labels: readonly string[];
}

/** An issue the triage names beside the one it reads. */
export interface RelatedIssue {
  readonly number: number;
  readonly title: string;
}

/** Where an issue sits among others: the specification above it and the issues under it. */
export interface IssueRelations {
  readonly parent: RelatedIssue | null;
  readonly subIssues: readonly RelatedIssue[];
}

/** The proposal's write was refused: the issue is closed or triaged since the listing. */
export class TriagedMeanwhileError extends Error {
  override name = 'TriagedMeanwhileError';
  readonly issue: number;

  constructor(issue: number) {
    super(`#${issue} is closed or triaged since the listing`);
    this.issue = issue;
  }
}

/**
 * Whether an issue with `labels` is untriaged (CONTEXT.md, «Untriaged
 * issue») in a project whose ready label is `readyLabel`: it carries no
 * triage label of the project, nor `needs-triage`, nor any state label,
 * whatever else it carries, each read whatever its case. The default ready
 * label is a triage label only in a project that keeps it.
 */
export const isUntriaged = (labels: readonly string[], readyLabel: string): boolean =>
  !labels.some(
    (label) =>
      stateNamed(label) !== undefined ||
      sameLabel(label, NEEDS_TRIAGE) ||
      triageLabelNamed(label, readyLabel) !== undefined,
  );

/**
 * The triage's tracker, which knows the project's ready label: both writes
 * happen only while the issue is open and untriaged for it. Otherwise they
 * throw TriagedMeanwhileError and write nothing, so a person's label wins.
 */
export interface TriageTracker {
  /** Every open issue of the repository, pull requests left out. */
  listOpenIssues(): Promise<ListedIssue[]>;
  relations(number: number): Promise<IssueRelations>;
  /** Comment `message` on the issue, and nothing else. */
  postProposal(number: number, message: string): Promise<void>;
  /** Add `needs-triage` to the issue, and nothing else. */
  addNeedsTriage(number: number): Promise<void>;
}
