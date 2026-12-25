// The board of the Conductor panel (jhancarlosmj/conductor#3): each ticket of the
// project in the column of its state, as the Conductor's GitHubIssues reads it, so
// a ticket with two state labels shows in each of their columns, marked as in conflict.
// The columns are the Conductor's TICKET_STATES, after two for tickets with no state
// yet: those its isReady() would launch, and those with the ready label it would not
// launch yet, such as one still blocked. Every ticket shows, done ones included.
import type { Issue, ProjectConfig, TicketRecord } from '#conductor/panel-reads.ts';
import { readProposal } from './clone.ts';
import type { Conductor } from './conductor.ts';
import type {
  ProposalReading,
  Board,
  Card,
  Column,
  ColumnId,
  Link,
  TriageBoard,
} from './protocol.ts';

/** The board's columns, in order. */
export const columnsFor = (conductor: Conductor): readonly ColumnId[] => [
  'ready',
  'blocked',
  ...conductor.TICKET_STATES,
];

/** The columns a ticket belongs in; none when it is not on the board. */
const columnsOf = (conductor: Conductor, config: ProjectConfig, issue: Issue): ColumnId[] => {
  const { isConflict, isReady } = conductor;
  const { state } = issue;
  if (isConflict(state)) return [...state.conflict];
  if (state) return [state];
  if (!issue.open || !conductor.hasLabel(issue.labels, config.readyLabel)) return [];
  return [isReady(issue, config.readyLabel) ? 'ready' : 'blocked'];
};

/** The issues the board shows: every one with a column. */
export const boardIssues = (
  conductor: Conductor,
  config: ProjectConfig,
  issues: readonly Issue[],
): Issue[] => issues.filter((issue) => columnsOf(conductor, config, issue).length > 0);

/**
 * Why `issue` does not wait for a person's triage, or null when it does: it is open, is not
 * the brake's issue, carries needs-triage and neither a triage label nor a state label
 * (ADR 0017). The board lists those, and the worker reads the issue again with it before it
 * puts a label, so a person who triaged, moved or closed it since wins.
 */
export const triageProblem = (
  conductor: Conductor,
  config: ProjectConfig,
  issue: Pick<Issue, 'number' | 'open' | 'labels'>,
): string | null => {
  if (!issue.open) return 'está cerrada';
  if (issue.number === config.pinnedIssue) return 'es la issue del freno';
  const triaged = issue.labels.filter((label) =>
    conductor.hasLabel(conductor.triageLabelNames(config.readyLabel), label),
  );
  if (triaged.length) return `ya lleva ${triaged.join(' + ')}`;
  const states = issue.labels.filter((label) => conductor.hasLabel(conductor.TICKET_STATES, label));
  if (states.length) return `está en ${states.join(' + ')}`;
  if (!conductor.hasLabel(issue.labels, conductor.NEEDS_TRIAGE)) {
    return `no lleva ${conductor.NEEDS_TRIAGE}`;
  }
  return null;
};

/** The issues of `issues` that wait for a person's triage, by number. */
export const awaitingTriage = (
  conductor: Conductor,
  config: ProjectConfig,
  issues: readonly Issue[],
): Issue[] =>
  issues
    .filter((issue) => triageProblem(conductor, config, issue) === null)
    .sort((a, b) => a.number - b.number);

/** What the panel offers for triage, from the proposals the journal gave for `waiting`. */
export const triageBoard = (
  conductor: Conductor,
  config: ProjectConfig,
  waiting: readonly Issue[],
  proposals: ReadonlyMap<number, ProposalReading>,
): TriageBoard => ({
  labels: conductor.TRIAGE_LABELS.map((label) => ({
    label,
    name: conductor.triageLabelName(label, config.readyLabel),
  })),
  issues: waiting.map((issue) => ({
    number: issue.number,
    title: issue.title,
    url: issue.url,
    ...(proposals.get(issue.number) ?? { proposal: null, proposalProblem: null }),
  })),
});

/** What the panel offers for triage among `issues`, with each one's proposal from the journal. */
export const readTriageBoard = async (
  conductor: Conductor,
  config: ProjectConfig,
  issues: readonly Issue[],
): Promise<TriageBoard> => {
  const waiting = awaitingTriage(conductor, config, issues);
  const proposals = new Map<number, ProposalReading>();
  for (const issue of waiting) {
    proposals.set(issue.number, await readProposal(conductor, config.clonePath, issue.number));
  }
  return triageBoard(conductor, config, waiting, proposals);
};

/** The link to a ticket. */
export const issueLink = (repo: string, number: number): Link => ({
  number,
  url: `https://github.com/${repo}/issues/${number}`,
});

/** The link to a ticket's pull request, or null while it has none. */
export const pullRequestLink = (repo: string, number: number | undefined): Link | null =>
  number === undefined ? null : { number, url: `https://github.com/${repo}/pull/${number}` };

/** A ticket's record as the journal gives it, or why the Conductor would refuse it. */
export interface RecordReading {
  readonly record: TicketRecord | null;
  readonly problem: string | null;
}

export interface BoardInputs {
  readonly issues: readonly Issue[];
  readonly pinned: Issue;
  /** The journal's reading of each issue shown. */
  readonly records: ReadonlyMap<number, RecordReading>;
  /** When each issue shown last changed state, in ms since the epoch. */
  readonly since: ReadonlyMap<number, number>;
  readonly readAt: number;
  /** The issues that wait for triage, with their proposals. */
  readonly triage: TriageBoard;
}

export const buildBoard = (
  conductor: Conductor,
  config: ProjectConfig,
  { issues, pinned, records, since, readAt, triage }: BoardInputs,
): Board => {
  const { branchName, isBraked, isConflict } = conductor;
  const repo = config.tracker.repo;
  const ids = columnsFor(conductor);
  const cards = new Map<ColumnId, Card[]>(ids.map((id) => [id, []]));

  for (const issue of boardIssues(conductor, config, issues)) {
    const { record = null, problem = null } = records.get(issue.number) ?? {};
    const { state } = issue;
    const card: Card = {
      number: issue.number,
      title: issue.title,
      url: issue.url,
      branch: record?.branch ?? branchName(config.branchPrefix, issue.number, issue.title),
      since: since.get(issue.number) ?? null,
      conflict: isConflict(state) ? [...state.conflict] : null,
      braked: isBraked(issue),
      blockedBy: issue.blockers.filter((blocker) => blocker.open).map((blocker) => blocker.number),
      blockersComplete: issue.blockersComplete,
      recordProblem: problem,
      openQuestion: record?.question !== undefined,
      failures: record?.failures ?? 0,
      pullRequest: pullRequestLink(repo, record?.pullRequest),
    };
    for (const column of columnsOf(conductor, config, issue)) cards.get(column)?.push(card);
  }

  // The Conductor takes the lowest number first; done shows the latest closed first.
  const closedAt = new Map(issues.map((issue) => [issue.number, issue.closedAt ?? '']));
  const byNumber = (a: Card, b: Card) => a.number - b.number;
  const byClosing = (a: Card, b: Card) =>
    (closedAt.get(b.number) ?? '').localeCompare(closedAt.get(a.number) ?? '') ||
    b.number - a.number;
  const columns: Column[] = ids.map((id) => ({
    id,
    cards: (cards.get(id) ?? []).sort(id === 'agent:done' ? byClosing : byNumber),
  }));

  return {
    project: config.name,
    repo,
    brake: { global: isBraked(pinned), pinnedIssue: issueLink(repo, pinned.number) },
    columns,
    triage,
    readAt,
  };
};
