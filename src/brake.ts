// The brake: the pause label on the project's pinned issue stops the
// whole Conductor; on one ticket, that ticket alone. It is checked in one
// place: braked() wraps the tracker, the clone, the wiki and the reviewer of
// one tick's step, and reads the brake before each write outward. A braked
// write throws BrakeError, which tick() treats as it treats StaleMoveError:
// the ticket stays as it is and the tick goes on. Only the move that records
// an attempt the step ran gets through, so the next tick does not take the
// ticket for an orphan. The agent's run and resume need no check of their own:
// each follows the move to agent:running, which the brake stops. The merge
// is the push to the base (ADR 0002); the tracker's merge only reads.
import type { AgentRunner } from './agent-runner.ts';
import { hasLabel } from './label-names.ts';
import type { TickDeps } from './deps.ts';
import type { Repository } from './repository.ts';
import type { LabelledState, TicketState, TicketSummary } from './ticket.ts';
import type { Tracker } from './tracker.ts';
import type { Wiki } from './wiki.ts';

export const PAUSE_LABEL = 'conductor:paused';

/** A write outward that the brake stopped before it reached the adapter. */
export class BrakeError extends Error {
  override name = 'BrakeError';
  /** The issue carrying the pause label: the pinned issue or the ticket. */
  readonly issue: number;

  constructor(issue: number) {
    super(`#${issue} carries ${PAUSE_LABEL}`);
    this.issue = issue;
  }
}

/** Whether a ticket, as listed, carries its own brake. */
export const isBraked = (ticket: Pick<TicketSummary, 'labels'>): boolean =>
  hasLabel(ticket.labels, PAUSE_LABEL);

/** The brake as the tracker holds it, read afresh on every call. */
export class Brake {
  private readonly tracker: Tracker;
  private readonly pinnedIssue: number;

  constructor(tracker: Tracker, pinnedIssue: number) {
    this.tracker = tracker;
    this.pinnedIssue = pinnedIssue;
  }

  /** Whether the whole Conductor is stopped. */
  async global(): Promise<boolean> {
    return isBraked(await this.tracker.get(this.pinnedIssue));
  }

  /** Throw BrakeError if the whole Conductor, or `ticket` alone, is stopped. */
  async check(ticket: number): Promise<void> {
    if (await this.global()) throw new BrakeError(this.pinnedIssue);
    if (isBraked(await this.tracker.get(ticket))) throw new BrakeError(ticket);
  }
}

/** How often the brake is read while a run goes on, so the run stops as it comes on. */
export const BRAKE_WATCH_SECONDS = 60;

/** A watch of the brake for one run. */
export interface BrakeWatch {
  /** Fired with the BrakeError as soon as a check finds the brake on. */
  readonly signal: AbortSignal;
  stop(): void;
}

/**
 * Run `check` every `intervalMs` until stopped, and fire the signal with the
 * BrakeError it throws (ADR 0020). A brake that cannot be read stops nothing:
 * the next write outward reads it again.
 */
export const watchBrake = (
  check: () => Promise<void>,
  { intervalMs = BRAKE_WATCH_SECONDS * 1000 }: { readonly intervalMs?: number } = {},
): BrakeWatch => {
  const aborting = new AbortController();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const next = () => {
    if (stopped || aborting.signal.aborted) return;
    timer = setTimeout(() => {
      check().then(next, (error: unknown) => {
        if (error instanceof BrakeError) aborting.abort(error);
        else next();
      });
    }, intervalMs);
  };
  next();
  return {
    signal: aborting.signal,
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
};

/** The signal that fires when either `given` or `watch` does. */
const eitherOf = (given: AbortSignal | undefined, watch: AbortSignal): AbortSignal =>
  given ? AbortSignal.any([given, watch]) : watch;

/** The move out of agent:running that records an attempt's end. */
const endsAttempt = (from: LabelledState, to: TicketState) =>
  from === 'agent:running' && (to === 'agent:review' || to === 'needs-decision');

/**
 * `deps` for one step on `ticket`: every write outward checks the brake first.
 * A write that names its own ticket checks that one; the others check `ticket`.
 */
export const braked = (
  deps: TickDeps,
  brake: Brake,
  ticket: number,
  { watchMs }: { readonly watchMs?: number } = {},
): TickDeps => {
  const { tracker, repository, runner, wiki } = deps;
  /** `go` with a signal the brake fires as it comes on, read every `watchMs` while it runs. */
  const watched = async <T>(
    given: AbortSignal | undefined,
    go: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const watch = watchBrake(() => brake.check(ticket), watchMs ? { intervalMs: watchMs } : {});
    try {
      return await go(eitherOf(given, watch.signal));
    } finally {
      watch.stop();
    }
  };
  // Set once this step moves its ticket to agent:running: its attempt has run
  // by the time it leaves, and an orphan's move out of there is no such record.
  let running = false;

  const brakedTracker: Tracker = {
    listLabelled: (label) => tracker.listLabelled(label),
    get: (number) => tracker.get(number),
    move: async (number, from, to, message, options) => {
      const recordsAttempt = running && number === ticket && endsAttempt(from, to);
      if (!recordsAttempt) await brake.check(number);
      await tracker.move(number, from, to, message, options);
      if (number === ticket) running = to === 'agent:running';
    },
    comment: async (number, from, message) => {
      await brake.check(number);
      await tracker.comment(number, from, message);
    },
    openPullRequest: async (request) => {
      await brake.check(request.ticket);
      return tracker.openPullRequest(request);
    },
    merge: (pullRequest, sha) => tracker.merge(pullRequest, sha),
    checks: (pullRequest, sha) => tracker.checks(pullRequest, sha),
    close: async (number, body) => {
      await brake.check(number);
      return tracker.close(number, body);
    },
  };

  const brakedRepository: Repository = {
    fetchBase: () => repository.fetchBase(),
    exportCommand: (sha) => repository.exportCommand(sha),
    diffCommand: (base, sha) => repository.diffCommand(base, sha),
    pushCommand: (branch, sha) => repository.pushCommand(branch, sha),
    readFile: (sha, path) => repository.readFile(sha, path),
    hasFile: (sha, path) => repository.hasFile(sha, path),
    changedFiles: (base, sha) => repository.changedFiles(base, sha),
    touchedFiles: (base, sha) => repository.touchedFiles(base, sha),
    commits: (base, sha) => repository.commits(base, sha),
    standing: (sha, base) => repository.standing(sha, base),
    branchTip: (number, branch) => repository.branchTip(number, branch),
    receive: (number, sha) => repository.receive(number, sha),
    push: async (branch, sha) => {
      await brake.check(ticket);
      return repository.push(branch, sha);
    },
    fastForwardBase: async (sha) => {
      await brake.check(ticket);
      return repository.fastForwardBase(sha);
    },
    removeTicket: async (number, branch) => {
      await brake.check(number);
      return repository.removeTicket(number, branch);
    },
  };

  // The reviewer follows no write, so it checks the brake itself. Each run is
  // stopped as soon as the brake comes on while it goes on (ADR 0020).
  const brakedRunner: AgentRunner = {
    run: (run) => watched(run.signal, (signal) => runner.run({ ...run, signal })),
    resume: (resume) => watched(resume.signal, (signal) => runner.resume({ ...resume, signal })),
    review: async (review) => {
      await brake.check(review.ticket);
      return watched(review.signal, (signal) => runner.review({ ...review, signal }));
    },
    screenWalk: async (walk) => {
      await brake.check(walk.ticket);
      return watched(walk.signal, (signal) => runner.screenWalk({ ...walk, signal }));
    },
  };

  const brakedWiki: Wiki | undefined = wiki && {
    apply: async (patch, message) => {
      await brake.check(ticket);
      return wiki.apply(patch, message);
    },
  };

  return {
    ...deps,
    checkBrake: () => brake.check(ticket),
    tracker: brakedTracker,
    repository: brakedRepository,
    runner: brakedRunner,
    ...(brakedWiki ? { wiki: brakedWiki } : {}),
  };
};
