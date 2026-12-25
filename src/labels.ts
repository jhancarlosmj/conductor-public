// The labels the Conductor writes or reads on a repository, each with its
// color and description, in one list (jhancarlosmj/conductor#50): the
// tracker creates a state label from it the first time a move needs one,
// `conductor init` creates them all on a new project's repository, and the
// doctor says which a repository lacks. The triage labels are in it too
// (jhancarlosmj/conductor#56).
import { PAUSE_LABEL } from './brake.ts';
import { sameLabel } from './label-names.ts';
import type { TicketState } from './ticket.ts';

export interface LabelSpec {
  readonly name: string;
  /** Six hex digits, with no `#`, as `gh label create --color` takes it. */
  readonly color: string;
  readonly description: string;
}

/** The label a ticket carries once a person says it is ready, unless the project names another. */
export const DEFAULT_READY_LABEL = 'ready-for-agent';

/**
 * The triage labels a person puts on an issue, and the one the Conductor
 * proposes is among them (CONTEXT.md, «Triage label»). The list is closed:
 * the tick's proposal and the panel's writer (ADR 0017) both read it here.
 */
export const TRIAGE_LABELS = [
  'spec',
  'ready-for-human',
  DEFAULT_READY_LABEL,
  'needs-info',
] as const;

export type TriageLabel = (typeof TRIAGE_LABELS)[number];

/** The label a proposal waits under for a person: the one triage label the Conductor puts. */
export const NEEDS_TRIAGE = 'needs-triage';

export const isTriageLabel = (label: string): label is TriageLabel =>
  (TRIAGE_LABELS as readonly string[]).includes(label);

/**
 * The name on the tracker of the triage label `label` in a project whose
 * ready label is `readyLabel`: an agent ticket carries the project's own.
 */
export const triageLabelName = (label: TriageLabel, readyLabel: string): string =>
  label === DEFAULT_READY_LABEL ? readyLabel : label;

/**
 * The triage label named `name` in a project whose ready label is
 * `readyLabel`, if it is one, whatever the case of `name`, as GitHub reads it.
 */
export const triageLabelNamed = (name: string, readyLabel: string): TriageLabel | undefined =>
  TRIAGE_LABELS.find((label) => sameLabel(triageLabelName(label, readyLabel), name));

/** The names of the triage labels in a project whose ready label is `readyLabel`, in order. */
export const triageLabelNames = (readyLabel: string): readonly string[] =>
  TRIAGE_LABELS.map((label) => triageLabelName(label, readyLabel));

const READY = {
  color: '5319e7',
  description: 'Conductor: listo para que un agente lo tome',
} as const;

const STATES: Record<TicketState, Omit<LabelSpec, 'name'>> = {
  'agent:queued': { color: 'c5def5', description: 'Conductor: en cola para un agente' },
  'agent:running': { color: '1d76db', description: 'Conductor: un agente trabaja en él' },
  'agent:review': { color: 'fbca04', description: 'Conductor: el agente terminó, en revisión' },
  'needs-decision': { color: 'd93f0b', description: 'Conductor: espera una decisión' },
  'agent:done': { color: '0e8a16', description: 'Conductor: fusionado y cerrado' },
};

/**
 * The triage labels besides the ready one (CONTEXT.md, «Triage label»): a
 * person puts the first three, the Conductor only `needs-triage`.
 */
const TRIAGE: Record<
  Exclude<TriageLabel, typeof DEFAULT_READY_LABEL> | typeof NEEDS_TRIAGE,
  Omit<LabelSpec, 'name'>
> = {
  spec: { color: '0052cc', description: 'Conductor: una especificación, no un ticket' },
  'ready-for-human': { color: '7057ff', description: 'Conductor: una tarea para una persona' },
  'needs-info': {
    color: 'd876e3',
    description:
      'Conductor: sería un ticket, pero le faltan criterios que un agente pueda comprobar',
  },
  'needs-triage': {
    color: 'ededed',
    description: 'Conductor: una propuesta de triaje espera a una persona',
  },
};

const PAUSE = {
  color: 'b60205',
  description: 'Conductor: en el issue fijado frena todo el Conductor; en un ticket, solo ese',
} as const;

/** Every label of a project whose ready label is `readyLabel`. */
export const projectLabels = (readyLabel: string = DEFAULT_READY_LABEL): readonly LabelSpec[] => [
  { name: readyLabel, ...READY },
  ...Object.entries(STATES).map(([name, spec]) => ({ name, ...spec })),
  ...Object.entries(TRIAGE).map(([name, spec]) => ({ name, ...spec })),
  { name: PAUSE_LABEL, ...PAUSE },
];

/** The list, with the default ready label. */
export const CONDUCTOR_LABELS = projectLabels();

/** The label of the state `state`. */
export const stateLabel = (state: TicketState): LabelSpec => ({ name: state, ...STATES[state] });

/** The label of the list named `name`, if there is one. */
export const labelNamed = (name: string): LabelSpec | undefined =>
  CONDUCTOR_LABELS.find((label) => label.name === name);
