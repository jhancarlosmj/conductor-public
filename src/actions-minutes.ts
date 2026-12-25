// The project's budget of Actions minutes (jhancarlosmj/conductor#47). Every pull request
// the Conductor opens, and every push of its branch, starts CI, which spends minutes of
// the owner's monthly Actions allowance. A tick reads the minutes used this month once, as
// it starts, and holds back the push and the pull request while fewer minutes are left
// than the reserve; the agents, the walks and the reviewers spend none and go on. A read
// that fails holds back nothing: the Conductor goes on as it did before it had a budget,
// and the tick says why in its summary. No module here reads GitHub: the reader is
// trackers/github-actions-minutes.ts, so the panel can load these types and the summary.

/** The budget of `actionsMinutes` in a project's configuration. */
export interface ActionsMinutesConfig {
  /** The Actions minutes the owner has each month. */
  readonly budget: number;
  /** The minutes kept back: with fewer left, the Conductor opens no pull request. */
  readonly reserve: number;
}

/** The Actions minutes used in a month, as the plan counts them. */
export interface ActionsMinutesUsed {
  /** Each runner's minutes times its multiplier: Linux 1, Windows 2, macOS 10. */
  readonly minutes: number;
  /** The runners the usage named that the plan does not, each counted once a minute. */
  readonly unknownSkus: readonly string[];
}

/** Where the minutes used in a month come from: GitHub's billing usage, or a test's. */
export interface ActionsUsage {
  /** The Actions minutes used in the month `at` falls in, as the owner is billed. */
  minutesUsed(at: Date): Promise<ActionsMinutesUsed>;
}

/** The minutes a tick read, against the budget. */
export interface ActionsMinutesRead {
  readonly used: number;
  readonly budget: number;
  readonly reserve: number;
  /** Present when the usage named runners the plan does not: each was counted once a minute. */
  readonly unknownSkus?: readonly string[];
}

/** What a tick read of the minutes: the minutes used against the budget, or why it could not. */
export type ActionsMinutesReading = ActionsMinutesRead | { readonly problem: string };

/** Whether `reading` holds the minutes read, rather than why they could not be. */
export const isRead = (
  reading: ActionsMinutesReading | null | undefined,
): reading is ActionsMinutesRead => !!reading && 'used' in reading;

/** Whether `reading` leaves fewer minutes than its reserve: an unread one never does. */
export const isShort = (reading: ActionsMinutesReading | null | undefined): boolean =>
  isRead(reading) && reading.budget - reading.used < reading.reserve;

/**
 * The minutes used this month against the budget, or why they could not be read: a read
 * that fails is never the tick's error.
 */
export const readActionsMinutes = async (
  usage: ActionsUsage,
  { budget, reserve }: ActionsMinutesConfig,
  at: Date,
): Promise<ActionsMinutesReading> => {
  try {
    const { minutes, unknownSkus } = await usage.minutesUsed(at);
    return { used: minutes, budget, reserve, ...(unknownSkus.length ? { unknownSkus } : {}) };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
};

/**
 * The reading of one tick, shared by its steps, and the tickets it held back. A ticket
 * held twice in one tick, as a later listing of the same tick takes it again, counts once.
 */
export class ActionsMinutesGate {
  readonly reading: ActionsMinutesReading;
  private readonly heldTickets = new Set<number>();

  constructor(reading: ActionsMinutesReading) {
    this.reading = reading;
  }

  /** True, and `ticket` noted as held, when its push and pull request must wait. */
  holds(ticket: number): boolean {
    if (!isShort(this.reading)) return false;
    this.heldTickets.add(ticket);
    return true;
  }

  /** The tickets held back, lowest number first. */
  held(): number[] {
    return [...this.heldTickets].sort((a, b) => a - b);
  }
}

/**
 * How the Conductor's comment on a ticket it holds back starts, so a later tick that holds
 * it again sees it said so already and says nothing more.
 */
export const ACTIONS_HOLD_OPENING = 'Sin PR por ahora: faltan minutos de Actions.';

/** The comment on a ticket whose GO stands and whose pull request waits for minutes. */
export const actionsHoldComment = (reading: ActionsMinutesRead, sha: string): string =>
  `${ACTIONS_HOLD_OPENING} Este mes se han usado ${reading.used} de los ${reading.budget} minutos de Actions, y quedan menos que la reserva de ${reading.reserve}. El GO sobre \`${sha.slice(0, 12)}\` sigue en pie: no subo la rama ni abro la PR, que lanzarían CI, y lo intento de nuevo en cada tick. Los agentes, los recorridos y los revisores siguen.`;
