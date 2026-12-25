// What a person's answer to a yes-or-no question of a command counts as yes: `init`'s
// questions and the confirmation of `conductor hand-back` (jhancarlosmj/conductor#71).

const YES = new Set(['sí', 'si', 's', 'yes', 'y']);

/** Whether `answer`, as the person typed it, says yes. */
export const isYes = (answer: string): boolean => YES.has(answer.trim().toLowerCase());
