// When the panel says the Conductor has stopped (jhancarlosmj/conductor#47), from what it
// already reads: the time the latest tick ended, whether a tick is at work, the board,
// and, when Settings names the job, what launchd says of it. A Conductor whose job launchd
// does not have runs no tick at all; one whose last tick ended more than two intervals ago,
// with no tick at work and tickets waiting for it, has stopped too, whatever the reason; so
// has one whose old job is loaded and never ended a tick (jhancarlosmj/conductor#78).
import type { Board, ColumnId, LastTick, LaunchdJob } from './protocol.ts';

/** launchd's StartInterval for the Conductor's job when launchd gives none: five minutes. */
export const DEFAULT_TICK_INTERVAL_SECONDS = 300;

/** The columns whose tickets wait for a tick: a launch, a verdict, or an orphan's move. */
const WORK: readonly ColumnId[] = ['ready', 'agent:queued', 'agent:running', 'agent:review'];

export type Stall =
  | { readonly kind: 'unloaded'; readonly label: string; readonly braked: boolean }
  | {
      readonly kind: 'silent';
      /** When the last tick ended; null when none has, which only an old job makes a stall. */
      readonly at: number | null;
      readonly intervalSeconds: number;
    };

/** Whether a tick has something to do on `board`: a ticket under its own brake has not. */
const hasWork = (board: Board): boolean =>
  board.columns.some(
    (column) => WORK.includes(column.id) && column.cards.some((card) => !card.braked),
  );

/**
 * Why the Conductor looks stopped at `now`, or null when nothing says it is. A job launchd
 * does not have is said whatever the board holds: no tick runs until it is loaded. With
 * the global brake on, the Conductor is braked by a person, not stopped: no tick missing
 * is said, and a job launchd lacks is said as one the brake does not explain. With no tick
 * ever ended, a job that can tick may only be new, but an old one never will.
 */
export const stallOf = (
  board: Board | null,
  live: {
    readonly launchd: LaunchdJob | null;
    readonly lastTick: Pick<LastTick, 'at' | 'running'> | null;
  } | null,
  now: number,
): Stall | null => {
  if (!live) return null;
  const braked = board?.brake.global ?? false;
  if (live.launchd && !live.launchd.loaded) {
    return { kind: 'unloaded', label: live.launchd.label, braked };
  }
  const tick = live.lastTick;
  if (!board || braked || tick?.running || !hasWork(board)) return null;
  const intervalSeconds = live.launchd?.intervalSeconds ?? DEFAULT_TICK_INTERVAL_SECONDS;
  const at = tick?.at ?? null;
  const silent = at === null ? live.launchd?.oldJob : now - at > 2 * intervalSeconds * 1000;
  return silent ? { kind: 'silent', at, intervalSeconds } : null;
};

/**
 * What the project picker says beside a project (jhancarlosmj/conductor#48), in a word:
 * the header's notices said short. A Conductor braked by a person reads as braked whatever
 * launchd says, as the header says it.
 */
export const stallWord = (braked: boolean, stall: Stall | null): string | null =>
  braked
    ? 'frenado'
    : stall?.kind === 'unloaded'
      ? 'detenido'
      : stall?.kind === 'silent'
        ? 'sin ticks'
        : null;
