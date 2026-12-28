// The dry run, `conductor tick <project.json> --dry-run`
// (jhancarlosmj/conductor#49): it lists the tickets, reads the journal and
// says what a tick would do with each, in the order a tick takes them, and
// writes nothing. It moves, launches and comments on nothing, takes no lock of
// a ticket or a slot, and writes neither the journal nor any other file: it
// sees the tracker only through its two reads, the journal through a store
// that refuses every write, and the locks only by reading who holds them.
// Which tickets a tick takes and why it leaves out the others comes from
// admission.ts, and what a ticket taken gets from ready-step.ts and
// review-step.ts: the places the tick decides them too
// (jhancarlosmj/conductor#53). Which untriaged issues a tick would triage,
// and why it would leave the others, comes from triage.ts's planTriage, the
// plan the tick's triage follows: the dry run lists the open issues and
// reads the triage journal, and launches no model and posts nothing
// (jhancarlosmj/conductor#58). What the tick's cleanup would do with the clone of
// each ticket that is not open comes from closed-clones.ts, the rule the tick
// follows, with the base the trusted clone holds and nothing removed or moved
// (jhancarlosmj/conductor#87).
import {
  isRead,
  isShort,
  readActionsMinutes,
  type ActionsMinutesReading,
  type ActionsUsage,
} from './actions-minutes.ts';
import { admit, readSlots, type AdmissionEntry } from './admission.ts';
import { isBraked } from './brake.ts';
import { cleanupCandidates, judgeClone, type ClosedCloneReads } from './closed-clones.ts';
import { slotsOf, type ProjectConfig } from './config.ts';
import { Journal, readJournal, FileStore, type JournalStore } from './journal.ts';
import { ticketLock } from './lock.ts';
import { describeError } from './moves.ts';
import { rereadStepOf } from './ready-step.ts';
import { reviewStepOf } from './review-step.ts';
import { describeState, type LabelledState, type TicketSummary } from './ticket.ts';
import type { Tracker } from './tracker.ts';
import { readTriagePlan, TRIAGE_PER_TICK, type TriageUnplanned } from './triage.ts';
import { FileTriageJournal, type TriageJournal } from './triage-journal.ts';
import type { TriageTracker } from './triage-tracker.ts';

// How the dry run reads the locks, as lock.ts writes them.
export { heldLocks } from './lock.ts';

export interface DryRunDeps {
  readonly config: ProjectConfig;
  /** The tracker's reads alone: nothing here can write on it. */
  readonly tracker: Pick<Tracker, 'listLabelled' | 'get'>;
  readonly journal: Pick<Journal, 'read' | 'unfinished'>;
  /** Whether a live tick holds the lock called `name`; it never takes it. */
  readonly held: (name: string) => Promise<boolean>;
  /** The tip of the branch in the ticket's run clone, read as the review reads it. */
  readonly branchTip: (ticket: number, branch: string) => Promise<string | null>;
  /** Where to read the Actions minutes, when the project has a budget of them. */
  readonly actionsUsage?: ActionsUsage;
  /**
   * The host's slots, when host.json sets a cap (jhancarlosmj/conductor#51):
   * how many, and whether a live tick of any project holds each lock.
   */
  readonly host?: { readonly cap: number; readonly held: (name: string) => Promise<boolean> };
  /**
   * What the triage reads, when the tick would triage: the open issues and
   * the triage journal, and nothing that writes on either.
   */
  readonly triage?: {
    readonly tracker: Pick<TriageTracker, 'listOpenIssues'>;
    readonly journal: Pick<TriageJournal, 'read'>;
  };
  /**
   * What the cleanup of the clones of closed tickets reads, when the tick would clean
   * them (jhancarlosmj/conductor#87): the base as the trusted clone holds it, and each
   * clone where it is, with nothing written.
   */
  readonly closedClones?: ClosedCloneReads;
}

/** What a tick's triage would do with one issue it takes. */
export interface DryRunTriaged {
  readonly issue: number;
  /**
   * `propose`: the model would read it, and its proposal be posted with
   * `needs-triage`; `label`: its proposal is posted already, and it would
   * only get `needs-triage`; `braked`: it carries its own brake, and the
   * tick would leave it.
   */
  readonly does: 'propose' | 'label' | 'braked';
}

/** What a tick's triage would do, as planTriage decides it. */
export interface DryRunTriage {
  /** The issues it would take, in the order it would take them. */
  readonly taken: readonly DryRunTriaged[];
  /** The untriaged issues whose proposal stands: their title and body did not change. */
  readonly unchanged: readonly number[];
  /** The untriaged issues past the tick's limit, for the next tick. */
  readonly waiting: readonly number[];
  /** Why the tick could not plan its triage: it would triage nothing. */
  readonly unplanned?: TriageUnplanned;
}

/** What a tick would do with one ticket. */
export type DryRunTicket =
  | {
      readonly ticket: number;
      readonly does:
        | 'conflict'
        | 'orphan'
        | 'held'
        | 'finish-closing'
        | 'handed-over'
        | 'records-done'
        | 'gone'
        | 'no-sha'
        | 'closed'
        | 'criteria-changed'
        | 'tip-moved'
        | 'open-for-checks'
        | 'verdict'
        | 'launch'
        | 'answer'
        | 'no-answer'
        | 'hand-back'
        | 'no-hand-back-comments'
        | 'closing'
        | 'waits-for-slot'
        | 'waits-for-host-slot'
        | 'braked';
    }
  | {
      readonly ticket: number;
      readonly does: 'open-for-checks' | 'verdict';
      /**
       * The minutes reading leaves fewer than the reserve: a GO would wait in
       * `agent:review` without its pull request (jhancarlosmj/conductor#55).
       * For `open-for-checks`, only once its commit is still on top of the
       * base; for `verdict`, only once the reviewer says GO.
       */
      readonly waitsForMinutes: true;
    }
  | { readonly ticket: number; readonly does: 'checks'; readonly pullRequest: number }
  | { readonly ticket: number; readonly does: 'blocked'; readonly blockers: readonly number[] }
  | { readonly ticket: number; readonly does: 'waits-for-person'; readonly state: LabelledState };

/** What a tick's cleanup would do with the clone of one ticket that is not open. */
export type DryRunCleanup =
  | { readonly ticket: number; readonly does: 'remove' | 'held' | 'braked' }
  | { readonly ticket: number; readonly does: 'keep'; readonly why: string }
  | { readonly ticket: number | null; readonly does: 'failed'; readonly why: string };

export interface DryRunReport {
  /** The global brake is on: a tick would do nothing at all. */
  readonly paused: boolean;
  /** Each ticket the tick would see, in the order it would take them. */
  readonly tickets: readonly DryRunTicket[];
  /**
   * The project's slots, and how many no live tick holds; with a host cap,
   * the host's too, which every project on the host shares.
   */
  readonly slots: {
    readonly cap: number;
    readonly free: number;
    readonly host?: { readonly cap: number; readonly free: number };
  };
  readonly actionsMinutes?: ActionsMinutesReading;
  /** What the triage would do, when the dry run was given what it reads; none with the brake on. */
  readonly triage?: DryRunTriage;
  /** What the cleanup would do, when the dry run was given what it reads; none with the brake on. */
  readonly cleanup?: readonly DryRunCleanup[];
}

/**
 * What the tick's triage would do now. A listing or a journal the dry run
 * cannot read fails nothing, as in the tick: the report says why.
 */
const plannedTriage = async (
  config: ProjectConfig,
  { tracker, journal }: NonNullable<DryRunDeps['triage']>,
): Promise<DryRunTriage> => {
  const planning = await readTriagePlan(config, tracker, journal);
  if ('unplanned' in planning) {
    return { taken: [], unchanged: [], waiting: [], unplanned: planning.unplanned };
  }
  const { taken, unchanged, waiting } = planning.plan;
  return {
    taken: taken.map(({ issue, posted, braked }) => ({
      issue: issue.number,
      does: braked ? 'braked' : posted ? 'label' : 'propose',
    })),
    unchanged,
    waiting,
  };
};

/** What a tick would do now, read from the tracker, the journal and the locks. */
export const dryRun = async (deps: DryRunDeps): Promise<DryRunReport> => {
  const { config, tracker, journal, held } = deps;
  const slots = await readSlots(slotsOf(config), held, deps.host);
  if (isBraked(await tracker.get(config.pinnedIssue))) return { paused: true, tickets: [], slots };

  const actionsMinutes =
    config.actionsMinutes && deps.actionsUsage
      ? await readActionsMinutes(deps.actionsUsage, config.actionsMinutes, new Date())
      : undefined;
  const listed = await tracker.listLabelled(config.readyLabel);
  // What a tick takes and what it leaves out, decided where the tick decides
  // it (admission.ts); a ticket it would take gets the step the tick starts.
  const tickets: DryRunTicket[] = [];
  for (const entry of await admit(
    listed,
    { readyLabel: config.readyLabel, tracker, journal, held },
    slots,
  )) {
    tickets.push(await reported(deps, entry, isShort(actionsMinutes)));
  }

  const cleanup = deps.closedClones ? await plannedCleanup(deps, deps.closedClones) : undefined;
  const triage = deps.triage ? await plannedTriage(config, deps.triage) : undefined;

  return {
    paused: false,
    tickets,
    slots,
    ...(actionsMinutes ? { actionsMinutes } : {}),
    ...(cleanup?.length ? { cleanup } : {}),
    ...(triage ? { triage } : {}),
  };
};

/**
 * What the tick's cleanup would do with each clone it looks at, decided by
 * the rule the tick follows (closed-clones.ts): a ticket a live tick holds is
 * named, never judged, and its lock never taken. The clones of open tickets
 * go unsaid.
 */
const plannedCleanup = async (
  { tracker, journal, held }: DryRunDeps,
  clones: ClosedCloneReads,
): Promise<DryRunCleanup[]> => {
  const planned: DryRunCleanup[] = [];
  let base: Promise<string> | undefined;
  const baseOnce = () => (base ??= clones.base());
  let candidates: number[];
  try {
    candidates = await cleanupCandidates(clones, journal);
  } catch (error) {
    return [{ ticket: null, does: 'failed', why: describeError(error) }];
  }
  for (const ticket of candidates) {
    if (await held(ticketLock(ticket))) {
      planned.push({ ticket, does: 'held' });
      continue;
    }
    try {
      const judged = await judgeClone(ticket, tracker, clones, baseOnce);
      if (judged.does === 'remove' || judged.does === 'braked') {
        planned.push({ ticket, does: judged.does });
      }
      if (judged.does === 'keep') planned.push({ ticket, does: 'keep', why: judged.why });
    } catch (error) {
      planned.push({ ticket, does: 'failed', why: describeError(error) });
    }
  }
  return planned;
};

/** What the dry run says of a ticket as admission decides it. */
const reported = async (
  deps: DryRunDeps,
  entry: AdmissionEntry,
  short: boolean,
): Promise<DryRunTicket> => {
  switch (entry.does) {
    case 'take':
      return planned(deps, entry.summary, short);
    case 'blocked':
      return { ticket: entry.ticket, does: 'blocked', blockers: entry.blockers };
    case 'waits-for-person':
      return { ticket: entry.ticket, does: 'waits-for-person', state: entry.state };
    default:
      return { ticket: entry.ticket, does: entry.does };
  }
};

/**
 * What the step a tick starts on `summary` would do, decided where the tick
 * decides it: review-step.ts for a ticket in review, ready-step.ts for a
 * ready one, each read again first, as the tick does. With the minutes
 * `short`, a GO the review would reach waits for them, as review.ts holds it.
 */
const planned = async (
  deps: DryRunDeps,
  summary: TicketSummary,
  short: boolean,
): Promise<DryRunTicket> => {
  const number = summary.number;
  const ticket = await deps.tracker.get(number);
  const record = await deps.journal.read(number);
  if (summary.state === 'agent:review') {
    const next = await reviewStepOf(ticket, record, deps.config, (branch) =>
      deps.branchTip(number, branch),
    );
    switch (next.kind) {
      case 'not-in-review':
        return { ticket: number, does: 'gone' };
      case 'checks':
        return { ticket: number, does: 'checks', pullRequest: next.pending?.pullRequest ?? 0 };
      case 'open-for-checks':
      case 'verdict':
        return { ticket: number, does: next.kind, ...(short ? { waitsForMinutes: true } : {}) };
      default:
        return { ticket: number, does: next.kind };
    }
  }
  const next = rereadStepOf(ticket, record, deps.config.readyLabel, deps.config.trustedAuthors);
  switch (next.kind) {
    case 'not-ready':
    case 'closed':
      return { ticket: number, does: 'gone' };
    default:
      return { ticket: number, does: next.kind };
  }
};

/** The journal at `dir`, read as a tick reads it; any write throws, and nothing is written. */
export const readOnlyJournal = (dir: string): Journal => {
  const files = new FileStore(dir);
  const store: JournalStore = {
    read: (ticket) => readJournal(dir, ticket),
    tickets: () => files.tickets(),
    write: async (ticket) => {
      throw new Error(`el tick en seco no escribe en el diario (#${ticket})`);
    },
  };
  return new Journal(store);
};

/** The triage journal at `dir`, read as a tick reads it, with no way to write in it. */
export const readOnlyTriageJournal = (dir: string): Pick<TriageJournal, 'read'> => {
  const files = new FileTriageJournal(dir);
  return { read: (issue) => files.read(issue) };
};

const SAYS: Record<
  Exclude<DryRunTicket['does'], 'checks' | 'blocked' | 'waits-for-person'>,
  string
> = {
  conflict: 'tiene varias etiquetas de estado: lo pasaría a `needs-decision`.',
  orphan: 'lo dejó a medias un tick que murió: lo pasaría a `needs-decision`.',
  held: 'otro tick lo está trabajando: lo dejaría.',
  gone: 'al leerlo de nuevo ya no está donde lo vio la lista: no lo tocaría.',
  'no-sha': 'el diario no tiene el commit del agente: lo pasaría a `needs-decision`.',
  closed: 'una persona lo cerró: no lo tocaría.',
  'criteria-changed':
    'sus criterios de aceptación cambiaron desde el intento: lo pasaría a `needs-decision`.',
  'tip-moved': 'su rama no está en el commit del agente: lo pasaría a `needs-decision`.',
  'open-for-checks':
    'su GO sigue en pie: subiría la rama y abriría la pull request, sin revisar de nuevo.',
  'finish-closing': 'ya está fusionado: terminaría su cierre.',
  'handed-over': 'una persona lo movió tras la fusión: anotaría en el diario que es suyo.',
  'records-done': 'ya está en `agent:done`: anotaría en el diario que su cierre acabó.',
  verdict: 'revisaría el commit del agente y daría el veredicto.',
  launch: 'lo lanzaría: un agente nuevo en su rama.',
  answer: 'reanudaría la sesión del agente con la respuesta a su pregunta.',
  'no-answer': 'su pregunta sigue sin respuesta: lo devolvería a `needs-decision`.',
  'hand-back': 'reanudaría la sesión del agente con los comentarios de quien lo devolvió.',
  'no-hand-back-comments':
    'lo devolvieron sin comentarios y su rama tiene el commit del agente: lo devolvería a `needs-decision`.',
  closing: 'ya está fusionado: solo haría su cierre.',
  'waits-for-slot':
    'lo tomaría este tick si se libera un hueco mientras trabaja; si no, el siguiente.',
  'waits-for-host-slot':
    'esperaría un hueco de la máquina, que comparten todos sus proyectos: lo tomaría este tick si se libera uno mientras trabaja; si no, el siguiente.',
  braked: 'tiene su propio freno: no lo tocaría.',
};

/** What a GO would do with the minutes short, by the step that reaches it. */
const WAITS_FOR_MINUTES: Record<'open-for-checks' | 'verdict', string> = {
  'open-for-checks':
    'su GO sigue en pie: si su commit sigue encima de la base, esperaría minutos de Actions sin abrir la pull request.',
  verdict:
    'revisaría el commit del agente; un GO esperaría minutos de Actions sin abrir la pull request.',
};

const sayTicket = (planned: DryRunTicket): string => {
  if ('waitsForMinutes' in planned) return WAITS_FOR_MINUTES[planned.does];
  switch (planned.does) {
    case 'checks':
      return `leería los checks de la pull request #${planned.pullRequest}.`;
    case 'blocked':
      return planned.blockers.length
        ? `está bloqueado por ${planned.blockers.map((b) => `#${b}`).join(', ')}: esperaría.`
        : 'GitHub no da todos sus bloqueos: esperaría.';
    case 'waits-for-person':
      return planned.state === 'needs-decision'
        ? 'espera una decisión de una persona.'
        : planned.state === 'agent:done'
          ? 'ya está hecho.'
          : `está en \`${describeState(planned.state)}\`: no lo tocaría.`;
    default:
      return SAYS[planned.does];
  }
};

/** The report in words a person reads, one line each. */
export const describeDryRun = (config: ProjectConfig, report: DryRunReport): string[] => {
  const lines = [`${config.name} (${config.tracker.repo}): tick en seco, no escribe nada.`];
  if (report.paused) {
    lines.push(
      `- El freno global está puesto en el issue fijado #${config.pinnedIssue}: un tick no haría nada ni triaría ninguna issue.`,
    );
    return lines;
  }
  const { cap, free, host } = report.slots;
  lines.push(`- Huecos libres: ${free} de ${cap}.`);
  if (host) lines.push(`- Huecos libres de la máquina: ${host.free} de ${host.cap}.`);
  const minutes = report.actionsMinutes;
  if (isRead(minutes)) {
    lines.push(
      `- Minutos de Actions: ${minutes.used} usados de ${minutes.budget}, con ${minutes.reserve} de reserva${
        isShort(minutes) ? ': no abriría ninguna pull request.' : '.'
      }`,
    );
  } else if (minutes) {
    lines.push(`- No pude leer los minutos de Actions: ${minutes.problem}.`);
  }
  if (!report.tickets.length) lines.push('- Ningún ticket: no trabajaría ninguno.');
  for (const planned of report.tickets) lines.push(`- #${planned.ticket}: ${sayTicket(planned)}`);
  for (const planned of report.cleanup ?? []) lines.push(cleanupLine(planned));
  if (report.triage) lines.push(...triageLines(report.triage));
  return lines;
};

/** What the cleanup would do with one clone, in words a person reads, on one line. */
const cleanupLine = (planned: DryRunCleanup): string => {
  const why =
    'why' in planned
      ? planned.why
          .replaceAll(/\s*\n\s*/gu, ' ')
          .trim()
          .replace(/\.$/u, '')
      : '';
  switch (planned.does) {
    case 'remove':
      return `- #${planned.ticket} (limpieza): está cerrado y todo su trabajo está en la base: borraría su clon, sus recorridos y su ref en el clon de confianza, no su rama en origin.`;
    case 'keep':
      return `- #${planned.ticket} (limpieza): está cerrado, pero conservaría su clon: ${why}.`;
    case 'held':
      return `- #${planned.ticket} (limpieza): otro tick lo está trabajando: no tocaría su clon.`;
    case 'braked':
      return `- #${planned.ticket} (limpieza): tiene su propio freno: no tocaría su clon.`;
    case 'failed':
      return planned.ticket === null
        ? `- Limpieza: no pude listar los clones, el siguiente tick lo intentaría de nuevo: ${why}.`
        : `- #${planned.ticket} (limpieza): no pude decidir sobre su clon, así que lo conservaría: ${why}.`;
  }
};

const SAYS_TRIAGE: Record<DryRunTriaged['does'], string> = {
  propose: 'la triaría: el modelo propondría una etiqueta y le pondría `needs-triage`.',
  label: 'su propuesta ya está publicada: solo le pondría `needs-triage`.',
  braked: 'tiene su propio freno: no la triaría.',
};

const issueList = (issues: readonly number[]) => issues.map((issue) => `#${issue}`).join(', ');

/** What the dry run could not read, by the cause of a triage with no plan. */
const UNPLANNED: Record<TriageUnplanned['cause'], string> = {
  listing: 'no pude listar las issues',
  journal: 'no pude leer el diario de triaje',
};

/** What the triage would do, in words a person reads, one line each. */
const triageLines = (triage: DryRunTriage): string[] => {
  if (triage.unplanned) {
    return [
      `- Triaje: ${UNPLANNED[triage.unplanned.cause]}, el siguiente tick lo intentaría de nuevo: ${triage.unplanned.why}.`,
    ];
  }
  const { taken, unchanged, waiting } = triage;
  if (!taken.length && !unchanged.length && !waiting.length) {
    return ['- Triaje: ninguna issue que triar.'];
  }
  return [
    ...taken.map(({ issue, does }) => `- #${issue} (triaje): ${SAYS_TRIAGE[does]}`),
    ...(unchanged.length
      ? [
          `- Triaje: ${issueList(unchanged)} ${
            unchanged.length === 1 ? 'conserva su propuesta' : 'conservan su propuesta'
          }: su título y su cuerpo no cambiaron.`,
        ]
      : []),
    ...(waiting.length
      ? [
          `- Triaje: ${issueList(waiting)} ${
            waiting.length === 1 ? 'espera' : 'esperan'
          } al siguiente tick, pasado el límite de ${TRIAGE_PER_TICK} de este.`,
        ]
      : []),
  ];
};
