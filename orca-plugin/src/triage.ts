// The Conductor panel's third write on the tracker (ADR 0017, jhancarlosmj/conductor#59):
// the triage label a person picks for an issue that waits for triage, put with the removal
// of `needs-triage`. Like the comment's writer (src/comment.ts) and the hand-back's
// (src/hand-back.ts), it is a writer apart that knows a single command. The label is an
// argument, but only one of the closed list written here, so no caller can put a state
// label, the brake or any other. It runs the host's `gh`, so the label is the person's.
// Every other call of the panel goes through readOnly() in src/github.ts.
import type { PanelReads } from './conductor.ts';
import type { Gh } from './github.ts';

/** How the Conductor compares label names (src/label-names.ts), which this writer is given. */
export type LabelNames = Pick<PanelReads, 'sameLabel' | 'inNamespace'>;

/**
 * The triage labels a person puts, in the order the panel offers them. The core keeps the
 * same list in `src/labels.ts`; `src/triage.test.ts` checks the two agree.
 */
export const TRIAGE_LABELS = ['spec', 'ready-for-human', 'ready-for-agent', 'needs-info'] as const;

export type TriageLabel = (typeof TRIAGE_LABELS)[number];

/**
 * The Conductor's state labels and its brake, which this writer never puts as a ready label.
 * The core keeps them in `src/ticket.ts` and `src/brake.ts`; `src/triage.test.ts` checks
 * the lists agree.
 */
export const STATE_LABELS = [
  'agent:queued',
  'agent:running',
  'agent:review',
  'needs-decision',
  'agent:done',
] as const;
export const PAUSE_LABEL = 'conductor:paused';

/** The label this writer takes off: the one the Conductor puts while a proposal waits. */
const NEEDS_TRIAGE = 'needs-triage';

/** The triage label whose name on the tracker is the project's ready label. */
const READY = 'ready-for-agent';

/** A label, or a ready label, this writer will not put. */
export class TriageLabelRefusedError extends Error {
  override name = 'TriageLabelRefusedError';
}

/** The label picked is not in the repository: nothing was written. */
export class TriageLabelMissingError extends Error {
  override name = 'TriageLabelMissingError';
}

export const isTriageLabel = (label: unknown): label is TriageLabel =>
  (TRIAGE_LABELS as readonly unknown[]).includes(label);

/**
 * Whether `name` could stand for the project's ready label: one label, not a state label,
 * the brake, `needs-triage` or another triage label. GitHub tells label names apart
 * regardless of case, so names and namespaces are compared as the Conductor compares them
 * (jhancarlosmj/conductor#65). `gh issue edit --add-label` reads
 * a comma as two labels, so a name with one is refused too. A name in the Conductor's
 * `agent:` or `conductor:` namespace is refused even when the core has no such label yet.
 */
const isReadyName = (name: string, { sameLabel, inNamespace }: LabelNames): boolean => {
  const refused: readonly string[] = [
    ...STATE_LABELS,
    PAUSE_LABEL,
    NEEDS_TRIAGE,
    ...TRIAGE_LABELS.filter((label) => label !== READY),
  ];
  return (
    name.trim() === name &&
    name !== '' &&
    !name.includes(',') &&
    !inNamespace(name, 'agent') &&
    !inNamespace(name, 'conductor') &&
    !refused.some((label) => sameLabel(label, name))
  );
};

/** Puts a triage label on issues of one repository: the configuration's, with its ready label. */
export class TriageLabeller {
  private readonly repo: string;
  private readonly readyLabel: string;
  private readonly gh: Gh;
  private readonly labelNames: LabelNames;

  constructor(repo: string, readyLabel: string, gh: Gh, labelNames: LabelNames) {
    if (!isReadyName(readyLabel, labelNames)) {
      throw new TriageLabelRefusedError(
        `La etiqueta de listo del proyecto, ${JSON.stringify(readyLabel)}, no es una que el panel pueda poner.`,
      );
    }
    this.repo = repo;
    this.readyLabel = readyLabel;
    this.gh = gh;
    this.labelNames = labelNames;
  }

  /** The label `label` is on GitHub: one of the four, the project's own for ready-for-agent. */
  private nameOf(label: string): string {
    if (!isTriageLabel(label)) {
      throw new TriageLabelRefusedError(
        `${JSON.stringify(label)} no es una etiqueta de triaje: el panel solo pone ${TRIAGE_LABELS.join(', ')}.`,
      );
    }
    return label === READY ? this.readyLabel : label;
  }

  /**
   * Whether the repository has `label`, refused when it has not. `gh issue edit` removes
   * needs-triage before it finds a label to add missing, which would leave the issue with
   * neither, so the worker asks this before it writes anything: the comment and the label.
   */
  async check(label: string): Promise<void> {
    const name = this.nameOf(label);
    const listed = await this.gh([
      'label',
      'list',
      '-R',
      this.repo,
      '--limit',
      '1000',
      '--json',
      'name',
    ]);
    const names = (JSON.parse(listed) as { name: string }[]).map((each) => each.name);
    if (!names.some((each) => this.labelNames.sameLabel(each, name))) {
      throw new TriageLabelMissingError(
        `${this.repo} no tiene la etiqueta ${name}, así que no he escrito nada en GitHub. La crea conductor init ${this.repo}, y conductor doctor dice si falta alguna más.`,
      );
    }
  }

  /**
   * Puts `label` on issue `number` and removes needs-triage, in one edit. The worker reads
   * the issue again and checks the label first.
   */
  async put(number: number, label: string): Promise<void> {
    const name = this.nameOf(label);
    await this.gh([
      'issue',
      'edit',
      String(number),
      '-R',
      this.repo,
      '--add-label',
      name,
      '--remove-label',
      NEEDS_TRIAGE,
    ]);
  }
}
