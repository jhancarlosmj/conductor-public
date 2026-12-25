// The release reviewer's verdict: structured output with a schema,
// never a file the agent could write. Anything that does not match the schema,
// or names another ticket or commit, counts as STOP.
import type { OutputSchema } from './agent-runner.ts';
import {
  invalid,
  isTextList,
  outputSchema,
  readOutput,
  type OutputCheck,
  type OutputSubject,
} from './reviewer-output.ts';

export interface Verdict {
  readonly ticket: number;
  readonly commit: string;
  readonly verdict: 'GO' | 'STOP';
  readonly reasons: readonly string[];
}

const KEYS = ['ticket', 'commit', 'verdict', 'reasons'];

/** Check the reviewer's output against the schema and the subject it was given. */
export const checkVerdict = (raw: unknown, subject: OutputSubject): OutputCheck<Verdict> => {
  const read = readOutput(raw, KEYS, subject, 'verdict');
  if (!read.valid) return read;
  const { ticket, commit, verdict, reasons } = read.value;
  if (verdict !== 'GO' && verdict !== 'STOP') return invalid('`verdict` is neither GO nor STOP');
  if (!isTextList(reasons)) return invalid('`reasons` is not a list of strings');
  if (verdict === 'STOP' && reasons.length === 0) return invalid('a STOP gives no reasons');
  return { valid: true, value: { ticket, commit, verdict, reasons } };
};

/** The same check as a Standard Schema. */
export const verdictSchema = (subject: OutputSubject): OutputSchema =>
  outputSchema((raw) => checkVerdict(raw, subject));
