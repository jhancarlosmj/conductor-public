// The Conductor's seam to the sandbox. The real runner is Sandcastle's
// seatbelt(); tests use a scripted one. Whoever runs an agent or a reviewer
// sees AgentRunner alone; a project with services gets a ServicedRunner, which
// starts them for each run and hands their URLs to the sandbox runner inside.
import type { AgentSettings } from './agent-settings.ts';
import type { ScreenWalkResult } from './screen-walk.ts';

/** A run with no agent output for this long fails. The prompt tells the agent. */
export const AGENT_IDLE_TIMEOUT_SECONDS = 600;

/**
 * What stops a run while it goes on: the brake, as it comes on (ADR 0020). The
 * runner fires its run's own signal with the same reason, and the run rejects
 * with it.
 */
export interface Abortable {
  readonly signal?: AbortSignal;
}

export interface AgentRun extends Abortable {
  readonly ticket: number;
  readonly branch: string;
  readonly prompt: string;
}

export interface AgentOutcome {
  /** True when the agent ended with the completion signal. */
  readonly completed: boolean;
  /**
   * True when the session stopped at its turn limit (`maxTurns`) without the
   * completion signal. Sandcastle 0.20.0 ends such a run as it ends any
   * other, with its commits and session, where 0.18.0 failed it.
   */
  readonly turnLimit?: boolean;
  /** Commits the agent made on its branch, oldest first. */
  readonly commits: readonly string[];
  readonly sessionId?: string;
  /**
   * The agent's closing report as it gave it: parsed JSON, text, or undefined
   * when it gave none. The Conductor validates it before the verdict.
   */
  readonly report?: unknown;
  /**
   * The agent's question as it gave it, read like the report: parsed JSON,
   * text, or undefined when it asked none. The Conductor validates it.
   */
  readonly question?: unknown;
  /**
   * The text of the session's final message, the model's own, as the
   * Conductor read it from the stream; undefined when it has none. It is the
   * agent's, so whoever shows it treats it as such (jhancarlosmj/conductor#31).
   */
  readonly finalMessage?: string;
}

/** The agent's own session, continued with a new prompt on the same branch. */
export interface AgentResume extends Abortable {
  readonly ticket: number;
  readonly branch: string;
  readonly sessionId: string;
  readonly prompt: string;
}

/**
 * A validator in the Standard Schema form, which Sandcastle's structured
 * output checks the reviewer's output with.
 */
/** What a schema says of a value: the value it accepts, or why not. */
export type SchemaResult =
  { readonly value: unknown } | { readonly issues: readonly { readonly message: string }[] };

export interface OutputSchema {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: string;
    /** A Standard Schema may check asynchronously, and then answers with a promise. */
    readonly validate: (value: unknown) => SchemaResult | Promise<SchemaResult>;
  };
}

/** The structured output a reviewer ends with: JSON inside `<tag>` tags, and its schema. */
export interface ReviewOutput {
  readonly tag: string;
  readonly schema: OutputSchema;
}

/** A reviewer, the release reviewer or a path reviewer, in a sandbox of its own on one exact commit. */
export interface ReviewRun extends Abortable {
  readonly ticket: number;
  readonly sha: string;
  /** The reviewer's name, which names its run. */
  readonly name: string;
  readonly prompt: string;
  readonly reviewer: AgentSettings;
  readonly output: ReviewOutput;
  /** The walk's results folder, which the reviewer may read and not write (ADR 0008). */
  readonly screens?: string;
}

/**
 * The walk of a commit's screens (ADR 0008): the walk file the agent
 * committed, run with the harness of the base, before any reviewer.
 */
export interface ScreenWalkRun extends Abortable {
  readonly ticket: number;
  /** The agent's commit, whose stack is walked. */
  readonly sha: string;
  /** The exact base the review reads, which the harness comes from. */
  readonly base: string;
  /** The walk file's path in the repository. */
  readonly file: string;
  /** The walk file as the trusted clone holds it at `sha`. */
  readonly walk: string;
}

export interface AgentRunner {
  run(run: AgentRun): Promise<AgentOutcome>;
  resume(resume: AgentResume): Promise<AgentOutcome>;
  /**
   * The reviewer's structured output, as the reviewer gave it. Output that is
   * missing or unreadable comes back as whatever could be read, or undefined;
   * the Conductor validates it. Throws only when the sandbox itself fails.
   */
  review(review: ReviewRun): Promise<unknown>;
  /**
   * The walk of a commit's screens. A step that fails, or the time limit,
   * gives an inconclusive result; it throws only when it cannot start.
   */
  screenWalk(walk: ScreenWalkRun): Promise<ScreenWalkResult>;
}

/** The URLs of a run's services, as the sandbox's variables. */
export type ServiceVariables = Readonly<Record<string, string>>;

/** A run as the sandbox receives it: with the URLs of its services, when it has any. */
export type WithServiceVariables<T> = T & { readonly variables?: ServiceVariables };

/**
 * The sandbox itself, which also takes the variables of a run's services.
 * Without them it is a runner like any other.
 */
export interface SandboxRunner extends AgentRunner {
  run(run: WithServiceVariables<AgentRun>): Promise<AgentOutcome>;
  resume(resume: WithServiceVariables<AgentResume>): Promise<AgentOutcome>;
  review(review: WithServiceVariables<ReviewRun>): Promise<unknown>;
  screenWalk(walk: WithServiceVariables<ScreenWalkRun>): Promise<ScreenWalkResult>;
}
