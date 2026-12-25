// The Actions minutes of the last tick as the panel shows them (jhancarlosmj/conductor#47).
// The panel cannot load the core's isRead, which runs in the worker, so this is its one
// place that tells the minutes read from why they could not be.
import type { ActionsMinutesRead } from '#conductor/panel-reads.ts';
import type { LastTick } from './protocol.ts';

/** The minutes `tick` read, or null when it read none or could not read them. */
export const minutesRead = (tick: LastTick | null | undefined): ActionsMinutesRead | null =>
  tick?.actionsMinutes && 'used' in tick.actionsMinutes ? tick.actionsMinutes : null;

/** Why `tick` could not read the minutes, or null. */
export const minutesProblem = (tick: LastTick | null | undefined): string | null =>
  tick?.actionsMinutes && 'problem' in tick.actionsMinutes ? tick.actionsMinutes.problem : null;
