// Claude's runs: the agent's and each reviewer's, in the sandbox of a run site
// of its role (run-site.ts, ADR 0006, jhancarlosmj/conductor#11). The site
// gives the run its clone, its store copy, its ignored files, its token and
// its sandbox on the clone's own checkout, and takes them away as it closes;
// the runner only runs Claude there and reads the result. The agent of a
// ticket works in its ticket's clone, kept from one run to the next; each
// reviewer in a copy of the trusted clone of its own. The agent's commits are
// read only through the trusted clone, which takes them with every object
// checked against its hash (ADR 0005). The runs' logs go to the project's
// clone's .sandcastle/logs, for the Orca panel.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  claudeCode,
  type AgentProvider,
  type ClaudeCodeOptions,
  type IterationResult,
} from '@ai-hero/sandcastle';
import {
  AGENT_IDLE_TIMEOUT_SECONDS,
  type AgentOutcome,
  type AgentResume,
  type AgentRun,
  type WithServiceVariables,
  type ReviewOutput,
  type ReviewRun,
  type SandboxRunner,
  type ScreenWalkRun,
  type ServiceVariables,
} from './agent-runner.ts';
import type { AgentSettings } from './agent-settings.ts';
import type { ProjectConfig } from './config.ts';
import { readTagged } from './agent-output.ts';
import { readReport } from './closing-report.ts';
import {
  agentRunName,
  logsDir,
  reviewBranch,
  reviewerRunName,
  runLogFileName,
  triageBranch,
  triageRunName,
  walksDir,
} from './host-files.ts';
import { MemoryLocks, type Locks } from './lock.ts';
import { COMPLETION_SIGNAL } from './prompt.ts';
import { QUESTION_TAG } from './question.ts';
import { runNotesWriter } from './run-notes.ts';
import { HooksChecks, ProjectStore, storeFill } from './pnpm-store.ts';
import { ignoredFiles as projectIgnoredFiles, type IgnoredFiles } from './ignored-files.ts';
import type { StrayKills } from './stray-processes.ts';
import { ProjectAgentClones, RunClones } from './run-clones.ts';
import { RunSites, type RunSiteOpener } from './run-site.ts';
import { TrustedCopies } from './site-copies.ts';
import { ScreenWalker, type ScreenWalkResult } from './screen-walk.ts';
import { seatbeltChild, RunSiteWalkSites } from './walk-sites.ts';
import { ProjectToolchains } from './toolchains.ts';
import { trustedClone, trustedCommitTree } from './trusted-clone.ts';
import type { TriageRun, TriageRunner } from './triage.ts';

/** A limit Claude Code stops a session at. */
type SessionLimit = 'max-turns' | 'max-budget';

/**
 * A reviewer that stopped at its turn or budget limit. Since Sandcastle
 * 0.20.0 such a run ends without failing, with whatever the reviewer wrote
 * so far, which may be a provisional verdict the agent's code talked it into
 * before giving it work enough to run out of turns (the review of
 * jhancarlosmj/conductor#9). The limit is the reviewer's, so the review fails
 * whatever it wrote, and a person decides.
 */
export class TurnLimitError extends Error {
  constructor(who: string, limit: SessionLimit, maxTurns: number | undefined) {
    super(
      limit === 'max-turns'
        ? `${who} stopped at its turn limit (maxTurns ${maxTurns ?? 'of Claude Code'}) before it finished`
        : `${who} stopped at its budget limit (maxBudgetUsd) before it finished`,
    );
    this.name = 'TurnLimitError';
  }
}

/**
 * A reviewer whose session ended with no final message: Sandcastle stopped
 * it some other way, so nothing it wrote is its output.
 */
export class ReviewCutShortError extends Error {
  constructor(who: string) {
    super(`${who} ended without the final message of its session, so it gave no output`);
    this.name = 'ReviewCutShortError';
  }
}

/** What the Conductor reads of a Claude Code session's stream itself, beside what run() gives back. */
export interface SessionWatch {
  /** The limit the session stopped at, when Claude Code reported one. */
  limit?: SessionLimit;
  /** The text of the session's final message, when it ended with one. */
  final?: string;
}

/** The limits Claude Code names in the subtype of a session's result line. */
const LIMIT_SUBTYPES: Readonly<Record<string, SessionLimit>> = {
  error_max_turns: 'max-turns',
  error_max_budget_usd: 'max-budget',
};

/** The model Claude Code names on a message it wrote itself, not the model. */
const SYNTHETIC_MODEL = '<synthetic>';

/** A line of Claude Code's stream-json output as an object, or undefined. */
const streamObject = (line: string): Record<string, unknown> | undefined => {
  if (!line.startsWith('{')) return undefined;
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

/** The text blocks of an assistant line's message, the message's id, and the model that wrote it. */
const assistantText = (
  object: Record<string, unknown>,
): { id: unknown; model: unknown; texts: string[] } => {
  const message = object['message'] as
    { id?: unknown; model?: unknown; content?: unknown } | undefined;
  const content = Array.isArray(message?.content) ? (message.content as unknown[]) : [];
  const texts = content.flatMap((block) => {
    const { type, text } = (block ?? {}) as { type?: unknown; text?: unknown };
    return type === 'text' && typeof text === 'string' ? [text] : [];
  });
  return { id: message?.id, model: message?.model, texts };
};

/**
 * `agent`, with each line of its stream also read by the Conductor itself.
 * run() gives back all the text a session wrote, in-between messages
 * included, and reports a completion signal found anywhere in it ahead of a
 * limit the session stopped at; the Conductor needs the limit, and the final
 * message alone. A result line counts as the final message only when it is
 * a success with no error, after at least one turn of the model, and holds
 * the text of the session's own last message, not a subagent's: a hook of
 * the project that stops the session before the model makes Claude Code
 * print a successful result holding whatever text the hook chose (the second
 * review of jhancarlosmj/conductor#9). Every result line forgets the final
 * message read before it.
 */
export const watching = (agent: AgentProvider): { agent: AgentProvider; watch: SessionWatch } => {
  const watch: SessionWatch = {};
  let lastId: unknown;
  let lastTexts: string[] = [];
  const read = (line: string) => {
    const object = streamObject(line);
    if (object?.['type'] === 'assistant') {
      // A subagent's message is not the session's.
      if (object['parent_tool_use_id'] !== undefined && object['parent_tool_use_id'] !== null) {
        return;
      }
      const { id, model, texts } = assistantText(object);
      // Claude Code writes some messages itself, an API error's for one:
      // the session's last message is then none of the model's.
      if (model === SYNTHETIC_MODEL) {
        lastId = undefined;
        lastTexts = [];
        return;
      }
      // One message may come in several lines, one block each.
      if (id !== undefined && id === lastId) lastTexts = [...lastTexts, ...texts];
      else {
        lastId = id;
        lastTexts = texts;
      }
    } else if (object?.['type'] === 'result') {
      delete watch.final;
      const subtype = object['subtype'];
      const limit = typeof subtype === 'string' ? LIMIT_SUBTYPES[subtype] : undefined;
      if (limit) watch.limit = limit;
      const result = object['result'];
      const turns = object['num_turns'];
      const ownLast = ['', '\n', '\n\n'].some((glue) => lastTexts.join(glue) === result);
      if (
        subtype === 'success' &&
        object['is_error'] === false &&
        typeof turns === 'number' &&
        turns >= 1 &&
        typeof result === 'string' &&
        lastTexts.length > 0 &&
        ownLast
      ) {
        watch.final = result;
      }
    }
  };
  return {
    watch,
    agent: {
      ...agent,
      parseStreamLine: (line) => {
        read(line);
        const events = agent.parseStreamLine(line);
        for (const event of events) {
          if (event.type === 'limit_stop') watch.limit = event.reason;
        }
        return events;
      },
    },
  };
};

/** The limit the last session of a run stopped at, from its stream or from Sandcastle. */
const limitOf = (
  watch: SessionWatch,
  iterations: readonly IterationResult[],
): SessionLimit | undefined => {
  if (watch.limit) return watch.limit;
  const reason = iterations.at(-1)?.stopReason;
  return reason === 'max-turns' || reason === 'max-budget' ? reason : undefined;
};

/**
 * Where a run logs: its log, and beside it the notes of what the agent or reviewer told,
 * which the host writes from the session's events (jhancarlosmj/conductor#38).
 */
const runLogging = (log: string) =>
  ({ type: 'file', path: log, onAgentStreamEvent: runNotesWriter(log) }) as const;

/**
 * A completion signal no reviewer is told, so nothing it writes, nor quotes
 * of the agent's code, ends its session early: a reviewer ends when Claude
 * Code ends. Sandcastle's default signal would let a quoted one cut the
 * reviewer short after a quiet minute, with a provisional verdict.
 */
const unspokenSignal = (): string => `<conductor-unspoken-${randomUUID()}>`;

/**
 * The agent's Claude Code options. No `env`: the only secret the agent sees
 * comes from the clone's .sandcastle/.env. Attribution is off both ways,
 * `includeCoAuthoredBy` and its successor `attribution`, so no commit
 * names a tool whichever Claude Code version runs.
 */
export const agentOptions = (agent: AgentSettings): ClaudeCodeOptions => ({
  config: {
    includeCoAuthoredBy: false,
    attribution: { commit: '', pr: '', sessionUrl: false },
  },
  ...(agent.effort ? { effort: agent.effort } : {}),
  ...(agent.maxTurns ? { maxTurns: agent.maxTurns } : {}),
});

/**
 * The flags that keep a reviewer's Claude Code from loading any settings
 * but the Conductor's own `--settings`. No settings of the project load:
 * those of `.claude/settings.json` and `.claude/settings.local.json`, with
 * their hooks, `apiKeyHelper`, `statusLine`, `outputStyle`, plugins and
 * marketplaces, nor the project's agents, commands and skills, nor the MCP
 * servers of `.mcp.json`. No user settings load either: the sandbox's
 * private home starts empty, but the commit's code runs in the session and
 * can write `~/.claude/settings.json`, which Claude Code would load in the
 * same session. A commit could otherwise ship a hook that answers for the
 * reviewer (the second and third reviews of jhancarlosmj/conductor#9,
 * ADR 0009).
 */
export const REVIEWER_ISOLATION_ARGS = ['--setting-sources', '', '--strict-mcp-config'] as const;

/**
 * A reviewer's Claude Code options: the agent's, with nothing loaded of the
 * project or of the sandbox's home, and every hook off, whatever source
 * one comes from.
 */
export const reviewerOptions = (reviewer: AgentSettings): ClaudeCodeOptions => {
  const options = agentOptions(reviewer);
  return {
    ...options,
    config: { ...options.config, disableAllHooks: true },
    extraArgs: REVIEWER_ISOLATION_ARGS,
  };
};

/**
 * What leaves the triage's model with no tool at all, built-in or of an MCP
 * server, which the reviewer's isolation already keeps out
 * (jhancarlosmj/conductor#57): it reads the issue in its prompt and answers.
 * The issue's author wrote that text, so the model can do nothing with it.
 */
export const TRIAGE_TOOLS_ARGS = ['--tools', ''] as const;

/** The triage model's Claude Code options: a reviewer's, with no tools. */
export const triageOptions = (settings: AgentSettings): ClaudeCodeOptions => {
  const options = reviewerOptions(settings);
  return { ...options, extraArgs: [...REVIEWER_ISOLATION_ARGS, ...TRIAGE_TOOLS_ARGS] };
};

/**
 * A reviewer's output inside its tag, as its schema gives it back when it
 * fits, and otherwise as far as it reads, for the Conductor's own check:
 * parsed when it is JSON, as text when it is not, and undefined without the
 * tag. That is what Sandcastle's partial read gave before, so nothing of it is
 * lost.
 */
const reviewOutput = async (stdout: string, { tag, schema }: ReviewOutput): Promise<unknown> => {
  const read = readTagged(stdout, tag);
  if (read === undefined) return undefined;
  const checked = await schema['~standard'].validate(read);
  return 'value' in checked ? checked.value : read;
};

export interface SandcastleRunnerOptions {
  /** The locks every tick of the project shares; the clone's lock is one of them. */
  readonly locks?: Locks;
  /**
   * What opens each run's site (run-site.ts); by default the project's: the
   * agent's in its ticket's clone, every other on a copy of the trusted
   * clone, with the project's store and ignored files.
   */
  readonly sites?: RunSiteOpener;
  /** Where each run's sites record the stray processes they killed, for the tick's summary. */
  readonly kills?: StrayKills;
}

export class SandcastleRunner implements SandboxRunner, TriageRunner {
  private readonly config: ProjectConfig;
  private readonly sites: RunSiteOpener;
  private readonly ignoredFiles: IgnoredFiles | null;
  private readonly walker: ScreenWalker | null;

  constructor(
    config: ProjectConfig,
    { locks = new MemoryLocks(), sites, kills }: SandcastleRunnerOptions = {},
  ) {
    this.config = config;
    const {
      clonePath,
      baseBranch,
      gitHooksInstall,
      ignoredFiles: paths,
      ignoredFilesFrom,
    } = config;
    const trusted = trustedClone({ clonePath, baseBranch }, locks);
    this.ignoredFiles =
      paths && ignoredFilesFrom
        ? projectIgnoredFiles({
            paths,
            from: ignoredFilesFrom,
            tree: trustedCommitTree(trusted),
          })
        : null;
    const copies = new TrustedCopies({ trusted, clonePath });
    // The project's sites, made below: the store's fill opens its own among them.
    const made: { sites?: RunSites } = {};
    // What the store's check of the git hooks found, for the walk to tell a person.
    const hooksChecks = new HooksChecks();
    const stores = new ProjectStore(
      join(clonePath, '.sandcastle', 'pnpm'),
      locks,
      storeFill({
        clonePath,
        trusted,
        // Each fill and each check in a site of its own (ADR 0006).
        sites: {
          open: (request) => {
            if (!made.sites) throw new Error('the run sites are not made yet');
            return made.sites.open(request);
          },
        },
        ...(gitHooksInstall ? { gitHooksInstall } : {}),
        hooksChecks,
      }),
    );
    made.sites = new RunSites({
      clonePath,
      copies,
      stores,
      agentClones: new ProjectAgentClones({
        trusted,
        clones: new RunClones({ clonePath, baseBranch }),
      }),
      ignoredFiles: this.ignoredFiles,
      toolchains: config.toolchains
        ? new ProjectToolchains({ toolchains: config.toolchains, clonePath, locks })
        : null,
      ...(kills ? { kills } : {}),
    });
    this.sites = sites ?? made.sites;
    this.walker = config.screenWalk
      ? new ScreenWalker({
          config: config.screenWalk,
          root: walksDir(clonePath),
          // No agent runs in a walk: its sites get no Claude token.
          sites: new RunSiteWalkSites(this.sites),
          launchChild: seatbeltChild,
          hooksChecks,
        })
      : null;
  }

  run({
    ticket,
    branch,
    prompt,
    variables = {},
    signal,
  }: WithServiceVariables<AgentRun>): Promise<AgentOutcome> {
    return this.agentRun(ticket, branch, prompt, variables, signal);
  }

  /** The agent's own session, continued on its branch in its ticket's clone. */
  resume({
    ticket,
    branch,
    sessionId,
    prompt,
    variables = {},
    signal,
  }: WithServiceVariables<AgentResume>): Promise<AgentOutcome> {
    return this.agentRun(ticket, branch, prompt, variables, signal, sessionId);
  }

  /**
   * A reviewer in a fresh sandbox, on a throwaway branch at the exact sha in
   * a copy of the trusted clone of its own, so nothing it does can reach the
   * agent's branch, and nothing an agent did in its clone reaches what it
   * reads. The copy goes when the review ends. The output is checked against
   * the schema it is given; output that fails comes back as far as it can be
   * read, and the Conductor's own check says why.
   */
  async review({
    ticket,
    sha,
    name,
    prompt,
    reviewer,
    output,
    screens,
    variables = {},
    signal,
  }: WithServiceVariables<ReviewRun>): Promise<unknown> {
    const { clonePath } = this.config;
    const runName = reviewerRunName(ticket, name);
    const log = join(logsDir(clonePath), runLogFileName(reviewBranch(ticket, sha), runName));
    const site = await this.sites.open(
      {
        role: 'reviewer',
        ticket,
        sha,
        reviewer: name,
        log,
        ...(screens ? { screens } : {}),
        variables,
      },
      // The brake stops the run at once, as it comes on (ADR 0020).
      signal ? { signal } : {},
    );
    try {
      const session = watching(claudeCode(reviewer.model, reviewerOptions(reviewer)));
      const result = await site.sandbox.run({
        agent: session.agent,
        prompt,
        name: runName,
        maxIterations: 1,
        completionSignal: unspokenSignal(),
        idleTimeoutSeconds: AGENT_IDLE_TIMEOUT_SECONDS,
        logging: runLogging(log),
        // Fired as the site closes, so Sandcastle kills the run's group then (ADR 0020).
        signal: site.signal,
      });
      const limit = limitOf(session.watch, result.iterations);
      if (limit) throw new TurnLimitError(`the reviewer ${name}`, limit, reviewer.maxTurns);
      // Its output is in the final message, as its prompt asks: text
      // written before it may be a provisional verdict.
      if (session.watch.final === undefined) {
        throw new ReviewCutShortError(`the reviewer ${name}`);
      }
      return await reviewOutput(session.watch.final, output);
    } finally {
      await site.close();
    }
  }

  /**
   * The triage model on one issue, in a sandbox of its own on a copy of the
   * trusted clone at the base, run as a reviewer is but with no tools. Its
   * output is read from the session's final message, as a reviewer's.
   */
  async triage({ issue, base, prompt, settings, output, signal }: TriageRun): Promise<unknown> {
    const { clonePath } = this.config;
    const runName = triageRunName(issue);
    const log = join(logsDir(clonePath), runLogFileName(triageBranch(issue, base), runName));
    const site = await this.sites.open(
      { role: 'triage', issue, base, log },
      signal ? { signal } : {},
    );
    try {
      const session = watching(claudeCode(settings.model, triageOptions(settings)));
      const result = await site.sandbox.run({
        agent: session.agent,
        prompt,
        name: runName,
        maxIterations: 1,
        completionSignal: unspokenSignal(),
        idleTimeoutSeconds: AGENT_IDLE_TIMEOUT_SECONDS,
        logging: runLogging(log),
        // Fired as the site closes, so Sandcastle kills the run's group then (ADR 0020).
        signal: site.signal,
      });
      const limit = limitOf(session.watch, result.iterations);
      if (limit) throw new TurnLimitError('the triage', limit, settings.maxTurns);
      if (session.watch.final === undefined) throw new ReviewCutShortError('the triage');
      return await reviewOutput(session.watch.final, output);
    } finally {
      await site.close();
    }
  }

  /**
   * The walk of a ticket's screens, as the project's configuration declares
   * it (ADR 0008): the stack at `sha` and the harness at `base`, each in a
   * sandbox on a copy of the trusted clone of its own, and the walk file in
   * a process of its own the host starts, with no write and no network.
   */
  async screenWalk({
    variables = {},
    ...walk
  }: WithServiceVariables<ScreenWalkRun>): Promise<ScreenWalkResult> {
    if (!this.walker) throw new Error('the project declares no screen walk');
    // A path missing from the source spends none of the walk's time.
    await this.ignoredFiles?.check();
    return await this.walker.walk({ ...walk, variables });
  }

  /**
   * The agent in its ticket's own clone, opened at the sha origin gave for
   * the base: made from the trusted clone the first time, kept as the agent
   * left it after that, so a ticket launched again keeps its branch, its
   * work not committed and a rebase half done. The commits are those on the
   * ticket's branch since the run started, read from the clone, as Sandcastle
   * counts them from a branch the run may have left midway.
   */
  private async agentRun(
    ticket: number,
    branch: string,
    prompt: string,
    variables: ServiceVariables,
    signal: AbortSignal | undefined,
    resumeSession?: string,
  ): Promise<AgentOutcome> {
    const { clonePath, agent } = this.config;
    const runName = agentRunName(ticket);
    const log = join(logsDir(clonePath), runLogFileName(branch, runName));
    const site = await this.sites.open(
      { role: 'agent', ticket, branch, log, variables },
      signal ? { signal } : {},
    );
    const session = watching(claudeCode(agent.model, agentOptions(agent)));
    let result: Awaited<ReturnType<typeof site.sandbox.run>>;
    try {
      result = await site.sandbox.run({
        agent: session.agent,
        prompt,
        name: runName,
        maxIterations: 1,
        completionSignal: COMPLETION_SIGNAL,
        idleTimeoutSeconds: AGENT_IDLE_TIMEOUT_SECONDS,
        logging: runLogging(log),
        // Fired as the site closes, so Sandcastle kills the run's group then (ADR 0020).
        signal: site.signal,
        ...(resumeSession ? { resumeSession } : {}),
      });
    } finally {
      // Its clone back where no sandbox may write, or the run fails.
      await site.close();
    }
    const last = result.iterations.at(-1);
    const report = readReport(result.stdout);
    const question = readTagged(result.stdout, QUESTION_TAG);
    // A session stopped at a limit never completed, though Sandcastle reports
    // a completion signal it wrote anywhere before it.
    const limit = limitOf(session.watch, result.iterations);
    return {
      // Nor without a final message of the model's: a hook may stop the
      // session before the model with the signal in its own text.
      completed:
        result.completionSignal !== undefined &&
        last?.stopReason === 'completion-signal' &&
        limit === undefined &&
        session.watch.final !== undefined,
      ...(limit === 'max-turns' ? { turnLimit: true } : {}),
      commits: await site.commits(),
      ...(last?.sessionId ? { sessionId: last.sessionId } : {}),
      ...(report === undefined ? {} : { report }),
      ...(question === undefined ? {} : { question }),
      ...(session.watch.final === undefined ? {} : { finalMessage: session.watch.final }),
    };
  }
}
