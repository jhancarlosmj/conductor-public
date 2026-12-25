// Agent settings: the model, effort and turn limit an agent or a reviewer runs
// with. The project's configuration names the agent's, the policy the
// reviewer's; both read them here. The problems carry no prefix, so each
// caller says where in its own file they sit.

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

const isEffort = (value: unknown): value is Effort => EFFORTS.includes(value as Effort);

export interface AgentSettings {
  readonly model: string;
  readonly effort?: Effort;
  /** The turns after which the run stops. */
  readonly maxTurns?: number;
}

export type AgentSettingsCheck =
  | { readonly valid: true; readonly settings: AgentSettings }
  | { readonly valid: false; readonly problem: string };

const invalid = (problem: string): AgentSettingsCheck => ({ valid: false, problem });

/** Read the settings among `raw`'s fields, ignoring any others. */
export const parseAgentSettings = (raw: Readonly<Record<string, unknown>>): AgentSettingsCheck => {
  const { model, effort, maxTurns } = raw;
  if (typeof model !== 'string' || !model.trim()) {
    return invalid('model must be a non-empty string');
  }
  if (effort !== undefined && !isEffort(effort)) {
    return invalid(`effort must be one of ${EFFORTS.join(', ')}`);
  }
  if (
    maxTurns !== undefined &&
    !(typeof maxTurns === 'number' && Number.isInteger(maxTurns) && maxTurns > 0)
  ) {
    return invalid('maxTurns must be a positive integer');
  }
  return {
    valid: true,
    settings: {
      model,
      ...(effort === undefined ? {} : { effort }),
      ...(maxTurns === undefined ? {} : { maxTurns }),
    },
  };
};
