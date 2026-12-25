// The panel's commands, the panel from a terminal (ADR 0022, jhancarlosmj/conductor#71):
// named here alone, so the executable lists them without loading the panel's modules, and
// the tests check each one.
export const PANEL_COMMANDS = ['status', 'answer', 'hand-back', 'triage'] as const;

export type PanelCommand = (typeof PANEL_COMMANDS)[number];
