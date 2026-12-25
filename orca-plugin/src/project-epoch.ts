// Which project the panel shows, as a count that rises with each choice
// (jhancarlosmj/conductor#48). A request to the worker notes it as it starts, and an answer
// that comes back under another count was read for the last project: it is dropped, so
// nothing of one project's ticket lands on the ticket of the same number in the next.
let epoch = 0;
let shown = '';

/** The count of the project shown now. */
export const projectEpoch = (): number => epoch;

/**
 * The projects/<project>.json shown now, which a comment or a hand-back names, so a worker
 * whose project changed on the way writes nothing on the other project's ticket.
 */
export const shownProject = (): string => shown;

/** `path` is shown now: every answer still on its way is the last project's. */
export const nextProjectEpoch = (path: string): void => {
  epoch++;
  shown = path;
};

/** The project shown as the panel opens, read from its setting: no answer is on its way yet. */
export const firstProject = (path: string): void => {
  shown = path;
};
