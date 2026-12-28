// The issues that wait for triage, in a tab of the panel (ADR 0017, jhancarlosmj/conductor#59):
// each with the proposal the tick kept in the triage journal and its reason, read through
// panel-reads.ts and never from the Conductor's comment, and the four triage labels, the
// proposed one first. A press puts that label through the worker's ticket.triage, signed by
// the person's `gh` account, with the comment if they wrote one: picking the label is the
// decision, so nothing asks again. There is no way to put several at once: each
// ready-for-agent is a person's decision on that one issue. The board is read again after
// every triage, whatever its result. A row above the list searches it and filters it by
// proposal (src/triage-filter.ts): it changes only what is drawn.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  EmptyState,
  Input,
  Link,
  Markdown,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Stack,
  Text,
  Textarea,
  update,
} from 'orca';
import { TRIAGE_TEXT } from './panel-text.ts';
import { projectEpoch, shownProject } from './project-epoch.ts';
import type { AwaitingTriage, TriageAnswer, TriageBoard } from './protocol.ts';
import {
  isFiltering,
  isProposalChoice,
  matchingIssues,
  NO_FILTER,
  proposalOptions,
  type TriageFilter,
} from './triage-filter.ts';

/** The comment being written on each issue, kept while a triage fails and when Orca reloads the panel. */
const drafts = atom<Record<number, string>>('triageDrafts', {});
/** The issues whose triage is on its way. */
const sending = atom<Record<number, boolean>>({});
/** Why the last triage of each issue failed. */
const problems = atom<Record<number, string>>({});
/** What is searched in the list, and the proposal it is filtered by. */
const filterChosen = atom<TriageFilter>(NO_FILTER);

const clearFilter = (): void => set(filterChosen, NO_FILTER);

const without = <T,>(record: Record<number, T>, number: number): Record<number, T> => {
  const rest = { ...record };
  delete rest[number];
  return rest;
};

/**
 * Another project is shown (jhancarlosmj/conductor#48): every draft and problem, by number,
 * was of the last project's issue, so none is sent to the new project's of the same number.
 * The filter goes too: the new project's list opens whole.
 */
export function forgetTriage(): void {
  set(drafts, {});
  set(sending, {});
  set(problems, {});
  clearFilter();
}

/** The labels as the panel offers them for `issue`: its proposal first, then the rest in order. */
export const offeredLabels = (
  labels: TriageBoard['labels'],
  issue: Pick<AwaitingTriage, 'proposal'>,
): TriageBoard['labels'] => {
  const proposed = labels.filter((each) => each.label === issue.proposal?.label);
  return [...proposed, ...labels.filter((each) => !proposed.includes(each))];
};

/** Puts `label` on issue `number` with its draft, once, and reads the board again after it. */
async function putLabel(
  number: number,
  label: string,
  afterwards: () => Promise<void>,
): Promise<void> {
  if (read(sending)[number]) return;
  const body = read(drafts)[number] ?? '';
  update(sending, (previous) => ({ ...previous, [number]: true }));
  const epoch = projectEpoch();
  let answer: TriageAnswer;
  try {
    answer = await plugin.request('ticket.triage', {
      number,
      label,
      body,
      project: shownProject(),
    });
  } catch (error) {
    // Nothing tells whether the worker got as far as the comment: the issue on GitHub does.
    answer = { ok: false, problem: (error as Error).message, posted: false };
  }
  // Sent for the last project: what it gave is not this one's.
  if (epoch !== projectEpoch()) return;
  update(sending, (previous) => without(previous, number));
  if (answer.ok) update(problems, (previous) => without(previous, number));
  else {
    const { problem } = answer;
    update(problems, (previous) => ({ ...previous, [number]: problem }));
  }
  // A comment that is on GitHub leaves the box, so it is not sent a second time.
  if (answer.ok || answer.posted) update(drafts, (previous) => without(previous, number));
  await afterwards();
}

function AwaitingTriageCard({
  issue,
  labels,
  afterwards,
}: {
  issue: AwaitingTriage;
  labels: TriageBoard['labels'];
  afterwards: () => Promise<void>;
}) {
  const busy = read(sending)[issue.number] ?? false;
  const problem = read(problems)[issue.number];
  const { proposal } = issue;
  const proposedName = labels.find((each) => each.label === proposal?.label)?.name;
  return (
    <Card title={`#${issue.number} ${issue.title}`}>
      <Stack gap="sm">
        <Link href={issue.url}>Abrir en GitHub</Link>
        {proposal ? (
          <Stack gap="xs">
            <Row gap="xs" wrap>
              <Badge tone="accent">{TRIAGE_TEXT.proposes(proposedName ?? proposal.label)}</Badge>
              <RelativeTime at={Date.parse(proposal.at)} muted />
            </Row>
            <Markdown content={proposal.reason} />
          </Stack>
        ) : (
          <Text muted size="sm">
            {TRIAGE_TEXT.noProposal}
          </Text>
        )}
        {issue.proposalProblem ? (
          <Callout tone="warning" title={TRIAGE_TEXT.proposalUnread}>
            <Text>{issue.proposalProblem}</Text>
          </Callout>
        ) : null}
        <Textarea
          label={`Comentario en #${issue.number}`}
          value={read(drafts)[issue.number] ?? ''}
          rows={2}
          placeholder="Opcional. Se publica en GitHub antes de la etiqueta, con tu cuenta de gh."
          disabled={busy}
          onChange={(value) =>
            update(drafts, (previous) => ({ ...previous, [issue.number]: value }))
          }
        />
        <Row gap="sm" wrap>
          {offeredLabels(labels, issue).map(({ label, name }) => (
            <Button
              key={`triage-${issue.number}-${label}`}
              variant={label === proposal?.label ? 'solid' : 'outline'}
              disabled={busy}
              onPress={() => void putLabel(issue.number, label, afterwards)}
            >
              {name}
            </Button>
          ))}
        </Row>
        {problem ? (
          <Callout tone="danger" title="No se puso la etiqueta">
            <Text>{problem}</Text>
          </Callout>
        ) : null}
      </Stack>
    </Card>
  );
}

/**
 * The search and the filter by proposal, and how many issues of `board` they leave, `shown`.
 * What says so sits inside this row's own Stack, so the list below keeps its place.
 */
function TriageFilterRow({
  board,
  filter,
  shown,
}: {
  board: TriageBoard;
  filter: TriageFilter;
  shown: number;
}) {
  return (
    <Stack gap="xs">
      <Row gap="sm" align="end" wrap>
        <Box grow minWidth={200}>
          <Input
            type="search"
            label="Buscar"
            placeholder="Número, título o motivo"
            value={filter.search}
            onChange={(search) => update(filterChosen, (previous) => ({ ...previous, search }))}
          />
        </Box>
        <Select
          label="Propuesta"
          value={filter.proposal}
          options={proposalOptions(board)}
          onChange={(proposal) => {
            if (isProposalChoice(proposal, board.labels))
              update(filterChosen, (previous) => ({ ...previous, proposal }));
          }}
        />
      </Row>
      {isFiltering(filter) ? (
        <Row gap="sm" wrap>
          <Text muted size="sm">
            {`${shown} de ${board.issues.length} issues`}
          </Text>
          <Button variant="ghost" size="sm" onPress={clearFilter}>
            Quitar filtros
          </Button>
        </Row>
      ) : null}
    </Stack>
  );
}

export function TriageView({
  value,
  afterwards,
}: {
  value: TriageBoard;
  afterwards: () => Promise<void>;
}) {
  if (!value.issues.length) {
    return (
      <EmptyState
        title="Ninguna issue espera triaje"
        description="Cuando un tick proponga una etiqueta, la issue aparece aquí con needs-triage."
      />
    );
  }
  const filter = read(filterChosen);
  const matching = new Set(matchingIssues(value.issues, filter));
  // Only its card says that a triage failed, so a filter never hides it.
  const failed = read(problems);
  const shown = value.issues.filter(
    (issue) => matching.has(issue) || failed[issue.number] !== undefined,
  );
  return (
    <Stack gap="sm">
      <Text muted size="xs">
        Pulsar una etiqueta la pone en la issue y quita needs-triage, con tu cuenta de gh. Si
        escribiste un comentario, se publica antes. Una etiqueta de listo hace que el siguiente tick
        pueda lanzar un agente, como si la pusieras en GitHub.
      </Text>
      <TriageFilterRow board={value} filter={filter} shown={shown.length} />
      {shown.length ? null : <EmptyState title="Ninguna issue coincide" />}
      {shown.map((issue) => (
        <AwaitingTriageCard
          key={issue.number}
          issue={issue}
          labels={value.labels}
          afterwards={afterwards}
        />
      ))}
    </Stack>
  );
}
