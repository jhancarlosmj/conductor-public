// The agent's closing report: a proof for each acceptance criterion and
// what the wiki needs. The agent cannot see the wiki, so it hands over a patch
// or says why the wiki needs nothing; the Conductor applies the patch after the
// merge. Like the verdict, it is structured output read from the agent's
// stdout, and the Conductor checks it before any reviewer runs. The problems
// are in English: they reach the agent's prompt as well as the ticket.
import { readTagged } from './agent-output.ts';
import type { WikiConfig } from './config.ts';

/** The agent ends its reply with the report inside this tag. */
export const REPORT_TAG = 'closing-report';

export type WikiEntry =
  { readonly patch: string; readonly subject: string } | { readonly unchanged: string };

export interface ClosingReport {
  /** One proof per acceptance criterion, in the ticket's order. */
  readonly proofs: readonly string[];
  /** Present only when the project has a wiki. */
  readonly wiki?: WikiEntry;
}

export type ReportCheck =
  | { readonly valid: true; readonly report: ClosingReport }
  | { readonly valid: false; readonly problem: string };

const BOX = /^(\s*[-*]\s+\[)([ xX])(\]\s+)(.*)$/;
const HEADING = /^#{1,6}\s+(.*)$/;
const CRITERIA_HEADING = /criterios de aceptaci[oó]n|acceptance criteria/i;

/**
 * The lines of the body that hold the acceptance criteria: the checkboxes
 * under its acceptance-criteria heading, or every checkbox when there is no
 * such heading.
 */
const criteriaLines = (lines: readonly string[]): number[] => {
  const boxes = lines.flatMap((line, index) => (BOX.test(line) ? [index] : []));
  const start = lines.findIndex(
    (line) => HEADING.test(line) && CRITERIA_HEADING.test(HEADING.exec(line)?.[1] ?? ''),
  );
  if (start === -1) return boxes;
  const end = lines.findIndex((line, index) => index > start && HEADING.test(line));
  return boxes.filter((index) => index > start && (end === -1 || index < end));
};

/** The ticket's acceptance criteria, in order. */
export const acceptanceCriteria = (body: string): string[] => {
  const lines = body.split('\n');
  return criteriaLines(lines).map((index) => BOX.exec(lines[index] ?? '')?.[4]?.trim() ?? '');
};

/** The body with every acceptance criterion ticked, and nothing else changed. */
export const tickCriteria = (body: string): string => {
  const lines = body.split('\n');
  for (const index of criteriaLines(lines)) {
    lines[index] = (lines[index] ?? '').replace(BOX, '$1x$3$4');
  }
  return lines.join('\n');
};

/** What the agent's closing report must cover for this ticket and project. */
export interface ClosingRequest {
  /** The ticket's acceptance criteria as they stood when the attempt ran, in order. */
  readonly criteria: readonly string[];
  /** The wiki paths a patch may change; absent when the project has no wiki. */
  readonly wikiPaths?: readonly string[];
}

export const closingRequest = (body: string, wiki: WikiConfig | undefined): ClosingRequest => ({
  criteria: acceptanceCriteria(body),
  ...(wiki ? { wikiPaths: wiki.paths } : {}),
});

const invalid = (problem: string): ReportCheck => ({ valid: false, problem });

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();

const checkWiki = (raw: unknown): WikiEntry | string => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return '`wiki` is not an object';
  }
  const value = raw as Record<string, unknown>;
  const keys = Object.keys(value).sort().join(',');
  if (keys === 'unchanged') {
    return nonEmpty(value['unchanged'])
      ? { unchanged: value['unchanged'].trim() }
      : '`wiki.unchanged` gives no reason';
  }
  if (keys === 'patch,subject') {
    const { patch, subject } = value;
    if (!nonEmpty(patch)) return '`wiki.patch` is empty';
    if (!nonEmpty(subject) || subject.includes('\n')) {
      return '`wiki.subject` is not a one-line subject';
    }
    return { patch: patch.endsWith('\n') ? patch : `${patch}\n`, subject: subject.trim() };
  }
  return '`wiki` must hold either `unchanged` or both `patch` and `subject`';
};

/** Check the report against its schema, the ticket's criteria and the project's wiki. */
export const checkReport = (raw: unknown, request: ClosingRequest): ReportCheck => {
  const expected = { criteria: request.criteria.length, wiki: request.wikiPaths !== undefined };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return invalid('the agent gave no closing report');
  }
  const value = raw as Record<string, unknown>;
  const allowed = expected.wiki ? ['proofs', 'wiki'] : ['proofs'];
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length) {
    return invalid(`the closing report has fields outside the schema: ${extra.join(', ')}`);
  }
  const { proofs } = value;
  if (!Array.isArray(proofs) || !proofs.every(nonEmpty)) {
    return invalid('`proofs` is not a list of non-empty strings');
  }
  if (proofs.length !== expected.criteria) {
    return invalid(
      `the closing report gives ${proofs.length} proof(s) for ${expected.criteria} acceptance criteria`,
    );
  }
  const report = { proofs: proofs.map((proof) => proof.trim()) };
  if (!expected.wiki) return { valid: true, report };
  if (value['wiki'] === undefined) return invalid('the closing report says nothing about the wiki');
  const wiki = checkWiki(value['wiki']);
  if (typeof wiki === 'string') return invalid(wiki);
  return { valid: true, report: { ...report, wiki } };
};

/** Whether `body` still holds the criteria `request` was made with, in the same order. */
export const sameCriteria = (request: ClosingRequest, body: string): boolean => {
  const current = acceptanceCriteria(body);
  return (
    current.length === request.criteria.length &&
    current.every((criterion, index) => criterion === request.criteria[index])
  );
};

/**
 * The request an attempt's report answers: the one the attempt recorded, or
 * one made from `body` for an attempt older than the recorded request. Null when the body's
 * criteria changed since, because proofs pair with criteria by position.
 */
export const answeredRequest = (
  recorded: ClosingRequest | undefined,
  body: string,
  wiki: WikiConfig | undefined,
): ClosingRequest | null => {
  if (!recorded) return closingRequest(body, wiki);
  return sameCriteria(recorded, body) ? recorded : null;
};

/** The last closing report in the agent's output, as readTagged() reads it. */
export const readReport = (stdout: string): unknown => readTagged(stdout, REPORT_TAG);
