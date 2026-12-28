// What a tick prints when it ends, for the tick log launchd appends it to: a line that
// says when it ended, then one line per thing it did, each starting with the project's
// prefix (host-files.ts). The Orca panel reads the latest of these.
import { isRead, type ActionsMinutesReading } from './actions-minutes.ts';
import { PAUSE_LABEL } from './brake.ts';
import { summaryPrefix, tickEndedLine } from './host-files.ts';
import type { CleanupReport } from './closed-clones.ts';
import type { Moved, TickReport } from './moves.ts';
import { describeState, isState } from './ticket.ts';
import { strayLine, type StrayKill } from './stray-processes.ts';
import type { TriageReport, TriageUnplanned } from './triage.ts';

interface SummaryOf {
  readonly project: string;
  readonly pinnedIssue: number;
  readonly report: TickReport;
  /** Whether a step failed: then the tick says nothing of having found no ticket. */
  readonly failed: boolean;
  readonly at: Date;
  /** The stray processes the tick killed, of its own runs and of a dead tick's (ADR 0020). */
  readonly strays?: readonly StrayKill[];
}

/** The line that says a tick moved `ticket` to `state`: the one place that writes it. */
const moveLine = (prefix: string, { ticket, state }: Moved) => `${prefix}#${ticket} → ${state}`;

/**
 * The move `line`, a line of `project`'s summary, records; null for any other line. The
 * panel reads the moves back with it to say where each ticket is now
 * (jhancarlosmj/conductor#43). A candidate counts only when moveLine writes it back the
 * same, so this reader cannot drift from the format the tick prints.
 */
export const summaryMoveOf = (project: string, line: string): Moved | null => {
  const prefix = summaryPrefix(project);
  const found = /^#(\d+) → (\S+)$/u.exec(line.startsWith(prefix) ? line.slice(prefix.length) : '');
  if (!found?.[1] || !found[2] || !isState(found[2])) return null;
  const moved: Moved = { ticket: Number(found[1]), state: found[2] };
  return moveLine(prefix, moved) === line ? moved : null;
};

/**
 * The line that says what the tick read of the Actions minutes (jhancarlosmj/conductor#47),
 * on one line whatever the problem holds: the one place that writes it.
 */
const actionsMinutesLine = (prefix: string, reading: ActionsMinutesReading) =>
  isRead(reading)
    ? `${prefix}actions minutes: ${reading.used} of ${reading.budget} used this month, reserve ${reading.reserve}`
    : `${prefix}actions minutes unread, pull requests open as before: ${reading.problem.replaceAll(/\s*\n\s*/gu, ' ').trim()}`;

/** The line that names a runner the plan does not, which the reading counted once a minute. */
const unknownSkuLine = (prefix: string, sku: string) =>
  `${prefix}actions minutes: counted ${JSON.stringify(sku)} once a minute, as a runner the plan does not name`;

/** The line that says the tick held `ticket`'s pull request back for the minutes. */
const heldLine = (prefix: string, ticket: number) =>
  `${prefix}#${ticket} held in agent:review: fewer Actions minutes left than the reserve`;

/** `line` without `project`'s prefix, or null when it is no summary line of that project. */
const unprefixed = (project: string, line: string): string | null => {
  const prefix = summaryPrefix(project);
  return line.startsWith(prefix) ? line.slice(prefix.length) : null;
};

/**
 * What `line`, a line of `project`'s summary, says of the Actions minutes; null for any
 * other line. As with the moves, a candidate counts only when the writer gives it back the
 * same, so the panel reads exactly what the tick prints.
 */
export const summaryActionsMinutesOf = (
  project: string,
  line: string,
): ActionsMinutesReading | null => {
  const rest = unprefixed(project, line);
  if (rest === null) return null;
  const read = /^actions minutes: (\d+) of (\d+) used this month, reserve (\d+)$/u.exec(rest);
  const unread = /^actions minutes unread, pull requests open as before: (.*)$/u.exec(rest);
  const reading: ActionsMinutesReading | null = read
    ? { used: Number(read[1]), budget: Number(read[2]), reserve: Number(read[3]) }
    : unread
      ? { problem: unread[1] ?? '' }
      : null;
  return reading && actionsMinutesLine(summaryPrefix(project), reading) === line ? reading : null;
};

/** The ticket `line` says the tick held back for the minutes; null for any other line. */
export const summaryHeldForMinutesOf = (project: string, line: string): number | null => {
  const found = /^#(\d+) held in agent:review: /u.exec(unprefixed(project, line) ?? '');
  const ticket = Number(found?.[1]);
  return found && heldLine(summaryPrefix(project), ticket) === line ? ticket : null;
};

const issueList = (issues: readonly number[]) => issues.map((issue) => `#${issue}`).join(', ');

/** What the triage did, which issues it left as they were and why (jhancarlosmj/conductor#57). */
const triageLines = (prefix: string, triage: TriageReport): string[] => [
  ...triage.proposed.map(({ issue, label }) => `${prefix}#${issue} triage: proposed ${label}`),
  ...triage.left.map(({ issue, why }) => `${prefix}#${issue} triage: left as it was: ${why}`),
  ...(triage.unchanged.length
    ? [
        `${prefix}triage: ${issueList(triage.unchanged)} keep their proposal: title and body unchanged`,
      ]
    : []),
  ...(triage.waiting.length
    ? [
        `${prefix}triage: ${issueList(triage.waiting)} wait for the next tick, past the limit of this one`,
      ]
    : []),
  ...(triage.unplanned === undefined
    ? []
    : [
        `${prefix}triage: ${UNPLANNED[triage.unplanned.cause]}, the next tick tries again: ${triage.unplanned.why}`,
      ]),
];

/** What could not be read, by the cause of a triage with no plan. */
const UNPLANNED: Record<TriageUnplanned['cause'], string> = {
  listing: 'the issues could not be listed',
  journal: 'the triage journal could not be read',
};

/** On one line, whatever it holds. */
const oneLine = (text: string) => text.replaceAll(/\s*\n\s*/gu, ' ').trim();

/** What the cleanup of the clones of closed tickets did (jhancarlosmj/conductor#87). */
const cleanupLines = (prefix: string, cleanup: CleanupReport): string[] => [
  ...cleanup.removed.map(
    (ticket) => `${prefix}#${ticket} clone removed: closed by a person, its work on the base`,
  ),
  ...cleanup.kept.map(
    ({ ticket, why }) =>
      `${prefix}#${ticket} clone kept, its work is not all on the base: ${oneLine(why)}`,
  ),
  ...cleanup.failed.map(({ ticket, why }) =>
    ticket === null
      ? `${prefix}cleanup of closed tickets' clones failed: ${oneLine(why)}`
      : `${prefix}#${ticket} clone not cleaned, the next tick tries again: ${oneLine(why)}`,
  ),
];

/**
 * The lines of a tick that did not run, since its GitHub App has no token, and
 * `why` (ADR 0019): the Conductor writes on GitHub as its App or not at all.
 */
export const notTickedSummary = ({
  project,
  at,
  why,
}: {
  readonly project: string;
  readonly at: Date;
  readonly why: string;
}): string[] => [
  tickEndedLine(at),
  `${summaryPrefix(project)}not ticked, as the GitHub App has no token: ${why.replaceAll(/\s*\n\s*/gu, ' ').trim()}`,
];

/** The lines a tick prints when it ends. */
export const tickSummary = ({
  project,
  pinnedIssue,
  report,
  failed,
  at,
  strays = [],
}: SummaryOf): string[] => {
  const prefix = summaryPrefix(project);
  const lines = [tickEndedLine(at)];
  if (report.paused) lines.push(`${prefix}paused: #${pinnedIssue} carries ${PAUSE_LABEL}`);
  for (const ticket of report.braked ?? []) {
    lines.push(`${prefix}#${ticket} left as it was: the brake came on`);
  }
  for (const { ticket, expected, found } of report.untouched ?? []) {
    lines.push(
      `${prefix}#${ticket} left alone: a person moved it from ${describeState(expected)} to ${describeState(found)}`,
    );
  }
  for (const ticket of report.closed ?? [])
    lines.push(`${prefix}#${ticket} left alone: a person closed it`);
  for (const moved of report.moved) lines.push(moveLine(prefix, moved));
  if (report.actionsMinutes) lines.push(actionsMinutesLine(prefix, report.actionsMinutes));
  if (isRead(report.actionsMinutes)) {
    for (const sku of report.actionsMinutes.unknownSkus ?? [])
      lines.push(unknownSkuLine(prefix, sku));
  }
  for (const ticket of report.heldForMinutes ?? []) lines.push(heldLine(prefix, ticket));
  if (
    !failed &&
    !report.moved.length &&
    !report.untouched &&
    !report.closed &&
    !report.braked &&
    !report.heldForMinutes &&
    !report.paused
  ) {
    lines.push(`${prefix}no ready ticket`);
  }
  if (report.triage) lines.push(...triageLines(prefix, report.triage));
  if (report.cleanup) lines.push(...cleanupLines(prefix, report.cleanup));
  for (const kill of strays) lines.push(`${prefix}${strayLine(kill)}`);
  return lines;
};
