// A path reviewer's report: structured output with a schema, like the
// verdict, never a file the agent could write. An empty list of defects
// passes. Anything that does not match the schema, or names another ticket,
// commit or reviewer, counts as a defect.
import type { OutputSchema } from './agent-runner.ts';
import {
  invalid,
  isTextList,
  outputSchema,
  readOutput,
  type OutputCheck,
  type OutputSubject,
} from './reviewer-output.ts';

export interface PathReport {
  readonly ticket: number;
  readonly commit: string;
  readonly reviewer: string;
  readonly defects: readonly string[];
}

/** The ticket, commit and reviewer a path reviewer was run as. */
export interface PathReportSubject extends OutputSubject {
  readonly reviewer: string;
}

const KEYS = ['ticket', 'commit', 'reviewer', 'defects'];

/** Check a path reviewer's output against the schema and the subject it was given. */
export const checkPathReport = (
  raw: unknown,
  subject: PathReportSubject,
): OutputCheck<PathReport> => {
  const read = readOutput(raw, KEYS, subject, 'report');
  if (!read.valid) return read;
  const { ticket, commit, reviewer, defects } = read.value;
  if (typeof reviewer !== 'string') return invalid('`reviewer` is not a string');
  if (!isTextList(defects)) return invalid('`defects` is not a list of strings');
  if (reviewer !== subject.reviewer) {
    return invalid(`the report is by reviewer ${reviewer.slice(0, 80)}, not ${subject.reviewer}`);
  }
  return { valid: true, value: { ticket, commit, reviewer, defects } };
};

/** The same check as a Standard Schema. */
export const pathReportSchema = (subject: PathReportSubject): OutputSchema =>
  outputSchema((raw) => checkPathReport(raw, subject));
