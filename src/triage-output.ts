// The triage model's structured output (jhancarlosmj/conductor#57): an object
// with exactly `issue`, `label` and `reason`, about the issue it was given, whose
// label is one of the triage labels a person puts, by the project's names. The problems are in English,
// as every reviewer's are; the tick's summary says them.
import { triageLabelNamed, triageLabelNames, type TriageLabel } from './labels.ts';
import { invalid, outputSchema, type OutputCheck } from './reviewer-output.ts';
import type { ReviewOutput } from './agent-runner.ts';

/** The tag the model's output sits in. */
export const TRIAGE_TAG = 'triage';

/** The longest reason the tick posts: the rest is cut. */
export const MAX_REASON_LENGTH = 2000;

export interface Proposed {
  /** The label's meaning; the project names an agent ticket with its own ready label. */
  readonly label: TriageLabel;
  readonly reason: string;
}

const KEYS = ['issue', 'label', 'reason'];

/**
 * `raw` as the proposal for `issue` in a project whose ready label is
 * `readyLabel`, or why it is none.
 */
export const readProposal = (
  raw: unknown,
  issue: number,
  readyLabel: string,
): OutputCheck<Proposed> => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return invalid('the model returned no proposal object');
  }
  const value = raw as Record<string, unknown>;
  const extra = Object.keys(value).filter((key) => !KEYS.includes(key));
  if (extra.length)
    return invalid(`the proposal has fields outside the schema: ${extra.join(', ')}`);
  if (value['issue'] !== issue) {
    return invalid(`the proposal is about issue #${String(value['issue'])}, not #${issue}`);
  }
  const { label: name, reason } = value;
  const label = typeof name === 'string' ? triageLabelNamed(name, readyLabel) : undefined;
  if (!label) return invalid(`\`label\` is not one of ${triageLabelNames(readyLabel).join(', ')}`);
  if (typeof reason !== 'string' || !reason.trim()) return invalid('`reason` says nothing');
  return { valid: true, value: { label, reason: reason.trim().slice(0, MAX_REASON_LENGTH) } };
};

/**
 * The output the model ends with, and its schema, for `issue`. The schema
 * gives back the output as the model wrote it, so the triage checks the same
 * object again with readProposal.
 */
export const triageOutput = (issue: number, readyLabel: string): ReviewOutput => ({
  tag: TRIAGE_TAG,
  schema: outputSchema((raw) => {
    const check = readProposal(raw, issue, readyLabel);
    return check.valid ? { valid: true, value: raw } : check;
  }),
});
