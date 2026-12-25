// Which of the issues that wait for triage the panel's `Triaje` tab shows: those whose
// number, title or reason hold every word searched, and whose proposal is the one chosen. It
// only chooses what is drawn: it writes nothing, and nothing acts on the issues it leaves.
import type { TriageLabel } from '#conductor/panel-reads.ts';
import type { AwaitingTriage, TriageBoard } from './protocol.ts';

/** The options beside the four triage labels: every issue, and those with no proposal. */
export const ANY_PROPOSAL = 'any';
export const NO_PROPOSAL = 'none';

/** What the filter by proposal can choose: every issue, a triage label, or no proposal. */
export type ProposalChoice = TriageLabel | typeof ANY_PROPOSAL | typeof NO_PROPOSAL;

const CHOICES: ReadonlySet<string> = new Set([ANY_PROPOSAL, NO_PROPOSAL]);

/** Whether `value`, an option a select gave back, is one of `labels` or of the other two. */
export const isProposalChoice = (
  value: string,
  labels: readonly { readonly label: TriageLabel }[],
): value is ProposalChoice => CHOICES.has(value) || labels.some(({ label }) => label === value);

export interface TriageFilter {
  /** What the person typed. */
  readonly search: string;
  readonly proposal: ProposalChoice;
}

/** The filter that leaves every issue. */
export const NO_FILTER: TriageFilter = { search: '', proposal: ANY_PROPOSAL };

/** `text` with no accents and in lower case, so «Título» and «titulo» are the same. */
const folded = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

const wordsOf = (search: string): string[] => folded(search).split(/\s+/).filter(Boolean);

/** Whether the person searches or chose a proposal, even if every issue matches. */
export const isFiltering = ({ search, proposal }: TriageFilter): boolean =>
  proposal !== ANY_PROPOSAL || wordsOf(search).length > 0;

const hasProposal = (issue: AwaitingTriage, proposal: ProposalChoice): boolean =>
  proposal === ANY_PROPOSAL || (issue.proposal?.label ?? NO_PROPOSAL) === proposal;

/** The issues of `issues` that `filter` finds, in their order. */
export const matchingIssues = (
  issues: readonly AwaitingTriage[],
  { search, proposal }: TriageFilter,
): AwaitingTriage[] => {
  const words = wordsOf(search);
  return issues.filter((issue) => {
    if (!hasProposal(issue, proposal)) return false;
    const number = String(issue.number);
    const texts = [number, folded(issue.title), folded(issue.proposal?.reason ?? '')];
    // A word that starts with # is the start of a number: #48 finds 48 and 484, not 148.
    return words.every((word) =>
      word.startsWith('#')
        ? number.startsWith(word.slice(1))
        : texts.some((text) => text.includes(word)),
    );
  });
};

/** The proposals to choose from, each with its count over all the issues, zero included. */
export const proposalOptions = ({
  labels,
  issues,
}: TriageBoard): { value: ProposalChoice; label: string }[] => {
  const choices: { value: ProposalChoice; name: string }[] = [
    { value: ANY_PROPOSAL, name: 'Todas' },
    ...labels.map(({ label, name }) => ({ value: label, name })),
    { value: NO_PROPOSAL, name: 'Sin propuesta' },
  ];
  return choices.map(({ value, name }) => ({
    value,
    label: `${name} (${issues.filter((issue) => hasProposal(issue, value)).length})`,
  }));
};
