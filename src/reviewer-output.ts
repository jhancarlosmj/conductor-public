// What every reviewer's structured output shares: an object with
// exactly its schema's fields, about the ticket and commit the reviewer ran
// on, and the same check as a Standard Schema, the form Sandcastle's
// `Output.object` validates with. The problems are in English: they reach the
// agent's prompt as well as the ticket's comment.
import type { OutputSchema } from './agent-runner.ts';

export type OutputCheck<T> =
  { readonly valid: true; readonly value: T } | { readonly valid: false; readonly problem: string };

export const invalid = (problem: string): { readonly valid: false; readonly problem: string } => ({
  valid: false,
  problem,
});

/** The ticket and commit a reviewer was run on. */
export interface OutputSubject {
  readonly ticket: number;
  readonly sha: string;
}

/** The fields every reviewer's output starts with, once they are checked. */
export type SubjectFields = Readonly<Record<string, unknown>> & {
  readonly ticket: number;
  readonly commit: string;
};

/**
 * `raw` as an object with exactly `keys`, whose `ticket` and `commit` are the
 * subject's. `noun` names the output in the problems, as "verdict" or "report".
 */
export const readOutput = (
  raw: unknown,
  keys: readonly string[],
  subject: OutputSubject,
  noun: string,
): OutputCheck<SubjectFields> => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return invalid(`the reviewer returned no ${noun} object`);
  }
  const value = raw as Record<string, unknown>;
  const extra = Object.keys(value).filter((key) => !keys.includes(key));
  if (extra.length)
    return invalid(`the ${noun} has fields outside the schema: ${extra.join(', ')}`);
  const { ticket, commit } = value;
  if (!Number.isInteger(ticket)) return invalid('`ticket` is not an integer');
  if (typeof commit !== 'string') return invalid('`commit` is not a string');
  if (ticket !== subject.ticket) {
    return invalid(`the ${noun} is about ticket #${String(ticket)}, not #${subject.ticket}`);
  }
  if (commit !== subject.sha) {
    return invalid(`the ${noun} is about commit ${commit.slice(0, 40)}, not ${subject.sha}`);
  }
  return { valid: true, value: value as SubjectFields };
};

/** Whether `value` is a list of strings that say something. */
export const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string' && !!item.trim());

/** `check` as a Standard Schema. */
export const outputSchema = <T>(check: (raw: unknown) => OutputCheck<T>): OutputSchema => ({
  '~standard': {
    version: 1,
    vendor: 'conductor',
    validate: (raw: unknown) => {
      const result = check(raw);
      return result.valid ? { value: result.value } : { issues: [{ message: result.problem }] };
    },
  },
});
