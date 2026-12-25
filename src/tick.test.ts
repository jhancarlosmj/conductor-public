import { agentClone } from '../test/agent-clone.ts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CALL, expectMentionsOnlyWhenNeeded } from '../test/comment-mentions.ts';
import type { AgentOutcome, AgentRun, AgentRunner } from './agent-runner.ts';
import { MemoryJournal } from './journal.ts';
import type { ProjectConfig } from './config.ts';
import { Brake, PAUSE_LABEL } from './brake.ts';
import { MemoryLocks, slotLock, ticketLock, type Locks } from './lock.ts';
import { tick, TickError, type TickOptions } from './tick.ts';
import { MemoryTracker } from './trackers/memory.ts';
import { MemoryTriageJournal } from './triage-journal.ts';
import { triage, type TriageRun, type TriageRunner } from './triage.ts';
import { testProject } from '../test/project-config.ts';

/** The project's pinned issue, which carries the global brake. */
const PINNED = 99;

const config: ProjectConfig = testProject({
  name: 'demo',
  tracker: { kind: 'github', repo: 'owner/demo' },
  clonePath: '/clones/demo',
  baseBranch: 'develop',
  branchPrefix: 'agent/',
  readyLabel: 'ready-for-agent',
  trustedAuthors: ['jhancarlosmj', 'conductor'],
  policyPath: '.conductor/policy.json',
  pinnedIssue: PINNED,
  agent: { model: 'claude-test' },
});

/** A sandbox that returns a scripted outcome and records what it was given. */
class ScriptedRunner implements AgentRunner {
  readonly runs: AgentRun[] = [];
  private readonly outcome: AgentOutcome | Error;
  /** What happens on the tracker while the agent works. */
  during: (run: AgentRun) => void | Promise<void> = () => undefined;
  constructor(outcome: AgentOutcome | Error) {
    this.outcome = outcome;
  }
  async run(run: AgentRun): Promise<AgentOutcome> {
    this.runs.push(run);
    await this.during(run);
    if (this.outcome instanceof Error) throw this.outcome;
    return this.outcome;
  }
  async resume(): Promise<AgentOutcome> {
    throw new Error('this suite never resumes an agent');
  }
  async review(): Promise<unknown> {
    throw new Error('this suite never reviews');
  }
  async screenWalk(): Promise<never> {
    throw new Error('this suite never walks screens');
  }
}

const finished: AgentOutcome = {
  completed: true,
  commits: ['a1b2c3d4e5f6', 'f6e5d4c3b2a1'],
  sessionId: 'session-1',
  report: { proofs: [] },
};

/** The trackers of the test under way. */
const trackers: MemoryTracker[] = [];

// Every path a test takes is held to who its comments mention (jhancarlosmj/conductor#64).
afterEach(() => {
  for (const tracker of trackers.splice(0)) expectMentionsOnlyWhenNeeded(tracker);
});

const setup = (
  outcome: AgentOutcome | Error = finished,
  {
    project = config,
    locks,
    triager,
  }: { project?: ProjectConfig; locks?: Locks; triager?: TriageRunner } = {},
) => {
  const tracker = new MemoryTracker('conductor', project.readyLabel);
  trackers.push(tracker);
  tracker.add({ number: PINNED });
  const runner = new ScriptedRunner(outcome);
  const journal = new MemoryJournal();
  const triageJournal = new MemoryTriageJournal();
  const repository = agentClone(['a1b2c3d4e5f6', 'f6e5d4c3b2a1']);
  return {
    tracker,
    runner,
    journal,
    triageJournal,
    repository,
    run: (options?: TickOptions) =>
      tick(
        {
          config: project,
          tracker,
          runner,
          repository,
          journal,
          ...(locks ? { locks } : {}),
          ...(triager
            ? { triage: { tracker, runner: triager, journal: triageJournal, brakeWatchMs: 5 } }
            : {}),
        },
        options,
      ),
  };
};

describe('tick', () => {
  it('launches a ready ticket and takes it through queued and running to review', async () => {
    const { tracker, runner, run } = setup();
    tracker.add({ number: 5, title: 'Añadir el saludo', labels: ['ready-for-agent'] });

    const result = await run();

    expect(result).toEqual({ moved: [{ ticket: 5, state: 'agent:review' }] });
    expect(tracker.stateOf(5)).toBe('agent:review');
    expect(tracker.movedTo(5)).toEqual(['agent:queued', 'agent:running', 'agent:review']);
    expect(runner.runs).toEqual([
      expect.objectContaining({ ticket: 5, branch: 'agent/5-anadir-el-saludo' }),
    ]);
  });

  it('does nothing when no ticket is ready', async () => {
    const { tracker, runner, run } = setup();
    tracker.add({ number: 1, labels: [] });

    expect(await run()).toEqual({ moved: [] });
    expect(runner.runs).toEqual([]);
  });

  it('does not launch a ticket with an open blocker', async () => {
    const { tracker, runner, run } = setup();
    tracker.add({ number: 1, open: true });
    tracker.add({ number: 2, labels: ['ready-for-agent'], blockedBy: [1] });

    expect(await run()).toEqual({ moved: [] });
    expect(runner.runs).toEqual([]);
    expect(tracker.issue(2).comments).toEqual([]);
  });

  it('launches a ticket once all its blockers are closed', async () => {
    const { tracker, run } = setup();
    tracker.add({ number: 1, open: false });
    tracker.add({ number: 2, labels: ['ready-for-agent'], blockedBy: [1] });

    expect(await run()).toEqual({ moved: [{ ticket: 2, state: 'agent:review' }] });
  });

  it('does not launch a ticket already running', async () => {
    const { tracker, runner, run } = setup();
    tracker.add({ number: 3, labels: ['ready-for-agent', 'agent:running'] });

    expect(await run()).toEqual({ moved: [] });
    expect(runner.runs).toEqual([]);
  });

  it('does not launch the same ticket on the next tick', async () => {
    // It ends in needs-decision, so the next tick has nothing to review either.
    const { tracker, runner, run } = setup({ completed: true, commits: [] });
    tracker.add({ number: 3, labels: ['ready-for-agent'] });

    await run();
    expect(await run()).toEqual({ moved: [] });
    expect(runner.runs).toHaveLength(1);
  });

  it('takes the lowest-numbered ready ticket first', async () => {
    const { tracker, runner, run } = setup();
    tracker.add({ number: 9, labels: ['ready-for-agent'] });
    tracker.add({ number: 4, labels: ['ready-for-agent'] });

    await run();
    expect(runner.runs.map((r) => r.ticket)).toEqual([4, 9]);
  });

  it.each(['agent:queued', 'agent:running'] as const)(
    'moves a ticket left in %s by an interrupted tick to needs-decision',
    async (state) => {
      const { tracker, runner, run } = setup();
      tracker.add({ number: 3, labels: ['ready-for-agent', state] });

      expect(await run()).toEqual({ moved: [] });
      expect(tracker.stateOf(3)).toBe('needs-decision');
      expect(tracker.issue(3).comments.at(-1)?.body).toContain('se interrumpió');
      expect(runner.runs).toEqual([]);
    },
  );

  it('launches no agent on a ready ticket a person closed after the listing (jhancarlosmj/conductor#30)', async () => {
    const { tracker, runner, run } = setup();
    tracker.add({ number: 5, labels: ['ready-for-agent'] });
    const list = tracker.listLabelled.bind(tracker);
    tracker.listLabelled = async (label) => {
      const listed = await list(label);
      tracker.issue(5).open = false;
      return listed;
    };

    expect(await run()).toEqual({ moved: [], closed: [5] });

    expect(runner.runs).toEqual([]);
    expect(tracker.issue(5).labels).toEqual(['ready-for-agent']);
    expect(tracker.issue(5).comments).toEqual([]);
  });

  it('starts no step on a ready ticket a person closed after the listing, and gives its slot to the next (jhancarlosmj/conductor#54)', async () => {
    const { tracker, runner, repository, run } = setup();
    for (const number of [5, 6]) tracker.add({ number, labels: ['ready-for-agent'] });
    const list = tracker.listLabelled.bind(tracker);
    tracker.listLabelled = async (label) => {
      const listed = await list(label);
      tracker.issue(5).open = false;
      return listed;
    };
    /** The tickets whose run clone a step read. */
    const cloneRead: number[] = [];
    repository.branchTip = async (ticket) => {
      cloneRead.push(ticket);
      return null;
    };

    // One slot: ticket 6 runs in this tick only if ticket 5 holds no slot past its reread.
    expect(await run()).toEqual({ moved: [{ ticket: 6, state: 'agent:review' }], closed: [5] });

    expect(runner.runs.map((r) => r.ticket)).toEqual([6]);
    expect(cloneRead).toEqual([6]);
    expect(tracker.issue(5).labels).toEqual(['ready-for-agent']);
    expect(tracker.issue(5).comments).toEqual([]);
  });

  it('leaves a ticket a person closed during the attempt where it was (jhancarlosmj/conductor#30)', async () => {
    const { tracker, runner, run } = setup();
    tracker.add({ number: 5, labels: ['ready-for-agent'] });
    runner.during = () => {
      tracker.issue(5).open = false;
    };

    expect(await run()).toEqual({ moved: [], closed: [5] });

    expect(tracker.stateOf(5)).toBe('agent:running');
    expect(tracker.movedTo(5)).toEqual(['agent:queued', 'agent:running']);
    expect(tracker.issue(5).comments).toHaveLength(2);
  });

  it('leaves a ticket whose label a person changed during the attempt as the person left it', async () => {
    const { tracker, runner, run } = setup();
    tracker.add({ number: 5, labels: ['ready-for-agent'] });
    runner.during = () => {
      tracker.issue(5).labels = ['ready-for-agent', 'needs-decision'];
    };

    expect(await run()).toEqual({
      moved: [],
      untouched: [{ ticket: 5, expected: 'agent:running', found: 'needs-decision' }],
    });

    expect(tracker.issue(5).labels).toEqual(['ready-for-agent', 'needs-decision']);
    expect(tracker.movedTo(5)).toEqual(['agent:queued', 'agent:running']);
    expect(tracker.issue(5).comments).toHaveLength(2);
  });

  it('moves a ticket with two state labels to needs-decision, naming both', async () => {
    const { tracker, runner, run } = setup();
    tracker.add({ number: 3, labels: ['agent:review', 'ready-for-agent', 'agent:running'] });

    expect(await run()).toEqual({ moved: [] });

    expect(tracker.issue(3).labels).toEqual(['ready-for-agent', 'needs-decision']);
    expect(tracker.movedTo(3)).toEqual(['needs-decision']);
    const comment = tracker.issue(3).comments.at(-1)?.body ?? '';
    expect(comment).toContain('`agent:review`');
    expect(comment).toContain('`agent:running`');
    expect(runner.runs).toEqual([]);
  });

  it('launches again a ticket whose agent made no commit once its needs-decision label is removed (jhancarlosmj/conductor#31)', async () => {
    const { tracker, runner, run } = setup({ ...finished, commits: [] });
    tracker.add({ number: 3, labels: ['ready-for-agent'] });
    expect(await run()).toEqual({ moved: [{ ticket: 3, state: 'needs-decision' }] });
    tracker.issue(3).labels = ['ready-for-agent'];

    expect(await run()).toEqual({ moved: [{ ticket: 3, state: 'needs-decision' }] });
    expect(runner.runs.map((r) => r.branch)).toEqual(['agent/3-ticket-3', 'agent/3-ticket-3']);
  });

  it("never launches again a ticket handed back with the agent's commit (jhancarlosmj/conductor#31)", async () => {
    const { tracker, runner, run } = setup();
    tracker.add({ number: 3, labels: ['ready-for-agent'] });
    await run();
    tracker.issue(3).labels = ['ready-for-agent'];

    expect(await run()).toEqual({ moved: [{ ticket: 3, state: 'needs-decision' }] });
    expect(runner.runs).toHaveLength(1);
  });
});

describe('the brake', () => {
  it('with the global brake on at the start, changes no label, comments nothing and launches nothing', async () => {
    const { tracker, runner, run } = setup();
    tracker.issue(PINNED).labels = [PAUSE_LABEL];
    tracker.add({ number: 3, labels: ['ready-for-agent', 'agent:running'] });
    tracker.add({ number: 4, labels: ['ready-for-agent', 'agent:review', 'agent:queued'] });
    tracker.add({ number: 5, labels: ['ready-for-agent'] });

    expect(await run()).toEqual({ moved: [], paused: true });

    expect(tracker.moves).toEqual([]);
    expect(tracker.pullRequests).toEqual([]);
    for (const number of [3, 4, 5]) expect(tracker.issue(number).comments).toEqual([]);
    expect(runner.runs).toEqual([]);
  });

  it('with the global brake put on while the agent runs, moves the ticket to review and nothing more', async () => {
    const { tracker, run, runner } = setup();
    tracker.add({ number: 5, labels: ['ready-for-agent'] });
    runner.during = () => {
      tracker.issue(PINNED).labels = [PAUSE_LABEL];
    };

    expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'agent:review' }] });
    expect(tracker.movedTo(5)).toEqual(['agent:queued', 'agent:running', 'agent:review']);
    expect(tracker.moves).toHaveLength(3);
  });

  it('with the global brake put on before the launch, leaves the ticket as it was', async () => {
    const { tracker, runner, run } = setup();
    tracker.add({ number: 5, labels: ['ready-for-agent'] });
    // The brake comes on after the tick read it: the first write sees it.
    const get = tracker.get.bind(tracker);
    let reads = 0;
    tracker.get = async (number) => {
      // The first read is the tick's, the second the one before the ticket starts.
      if (number === PINNED && ++reads === 3) tracker.issue(PINNED).labels = [PAUSE_LABEL];
      return get(number);
    };

    expect(await run()).toEqual({ moved: [], braked: [5] });
    expect(tracker.moves).toEqual([]);
    expect(tracker.issue(5).comments).toEqual([]);
    expect(runner.runs).toEqual([]);
  });

  it('with the brake on one ticket, leaves it alone and launches the next', async () => {
    const { tracker, runner, run } = setup();
    tracker.add({ number: 3, labels: ['ready-for-agent', PAUSE_LABEL] });
    tracker.add({ number: 4, labels: ['ready-for-agent', 'agent:running', PAUSE_LABEL] });
    tracker.add({ number: 5, labels: ['ready-for-agent'] });

    expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'agent:review' }] });

    expect(tracker.movedTo(3)).toEqual([]);
    expect(tracker.movedTo(4)).toEqual([]);
    expect(tracker.issue(3).comments).toEqual([]);
    expect(tracker.issue(4).comments).toEqual([]);
    expect(runner.runs.map((r) => r.ticket)).toEqual([5]);
  });

  it('launches a ticket again once its brake is lifted', async () => {
    const { tracker, run } = setup();
    tracker.add({ number: 3, labels: ['ready-for-agent', PAUSE_LABEL] });
    expect(await run()).toEqual({ moved: [] });

    tracker.issue(3).labels = ['ready-for-agent'];
    expect(await run()).toEqual({ moved: [{ ticket: 3, state: 'agent:review' }] });
  });
});

describe('tickets at once', () => {
  const twoAtOnce: ProjectConfig = { ...config, maxParallelTickets: 2 };

  /** Runs that wait a moment, counting how many were running at once. */
  const overlapping = (runner: ScriptedRunner) => {
    const seen = {
      inside: 0,
      most: 0,
      ended: [] as number[],
      endedBefore: new Map<number, number>(),
    };
    runner.during = async ({ ticket }) => {
      seen.endedBefore.set(ticket, seen.ended.length);
      seen.inside++;
      seen.most = Math.max(seen.most, seen.inside);
      await new Promise((resolve) => setTimeout(resolve, 10));
      seen.inside--;
      seen.ended.push(ticket);
    };
    return seen;
  };

  it('with the cap at 2, runs two ready tickets at once and the third once a slot frees', async () => {
    const { tracker, runner, run } = setup(finished, { project: twoAtOnce });
    for (const number of [5, 3, 4]) tracker.add({ number, labels: ['ready-for-agent'] });
    const seen = overlapping(runner);

    expect(await run()).toEqual({
      moved: [
        { ticket: 3, state: 'agent:review' },
        { ticket: 4, state: 'agent:review' },
        { ticket: 5, state: 'agent:review' },
      ],
    });

    expect(seen.most).toBe(2);
    expect(runner.runs.map((r) => r.ticket)).toEqual([3, 4, 5]);
    // The third waited: it started only after one of the first two had ended.
    expect(seen.endedBefore.get(5)).toBe(1);
  });

  it('runs one ticket at a time, lowest first, when the project sets no cap', async () => {
    const { tracker, runner, run } = setup();
    for (const number of [4, 3]) tracker.add({ number, labels: ['ready-for-agent'] });
    const seen = overlapping(runner);

    expect(await run()).toEqual({
      moved: [
        { ticket: 3, state: 'agent:review' },
        { ticket: 4, state: 'agent:review' },
      ],
    });
    expect(seen.most).toBe(1);
    expect(runner.runs.map((r) => r.ticket)).toEqual([3, 4]);
  });

  it('gives a ticket in needs-decision no slot', async () => {
    const { tracker, runner, run } = setup(finished, { project: twoAtOnce });
    tracker.add({ number: 3, labels: ['ready-for-agent', 'needs-decision'] });
    for (const number of [4, 5]) tracker.add({ number, labels: ['ready-for-agent'] });
    const seen = overlapping(runner);

    expect(await run()).toEqual({
      moved: [
        { ticket: 4, state: 'agent:review' },
        { ticket: 5, state: 'agent:review' },
      ],
    });
    expect(seen.most).toBe(2);
    expect(tracker.movedTo(3)).toEqual([]);
  });

  it('leaves the tickets another tick is working alone, and counts their slots against the cap', async () => {
    const locks = new MemoryLocks();
    const { tracker, runner, run } = setup(finished, {
      project: { ...config, maxParallelTickets: 3 },
      locks,
    });
    tracker.add({ number: 3, labels: ['ready-for-agent', 'agent:running'] });
    tracker.add({ number: 6, labels: ['ready-for-agent', 'agent:review'] });
    for (const number of [4, 5]) tracker.add({ number, labels: ['ready-for-agent'] });
    // Another tick holds tickets 3 and 6, each with a slot.
    for (const name of [ticketLock(3), slotLock(0), ticketLock(6), slotLock(1)]) {
      await locks.take(name);
    }
    const seen = overlapping(runner);

    expect(await run()).toEqual({
      moved: [
        { ticket: 4, state: 'agent:review' },
        { ticket: 5, state: 'agent:review' },
      ],
    });

    expect(seen.most).toBe(1);
    expect(tracker.movedTo(3)).toEqual([]);
    expect(tracker.movedTo(6)).toEqual([]);
    expect(tracker.issue(3).comments).toEqual([]);
  });

  it('spends no slot on a ticket another tick holds without one', async () => {
    const locks = new MemoryLocks();
    const { tracker, runner, run } = setup(finished, { locks });
    tracker.add({ number: 3, labels: ['ready-for-agent', 'agent:review'] });
    tracker.add({ number: 4, labels: ['ready-for-agent'] });
    // Another tick holds ticket 3 for a move that needs no slot.
    await locks.take(ticketLock(3));

    expect(await run()).toEqual({ moved: [{ ticket: 4, state: 'agent:review' }] });
    expect(runner.runs.map((r) => r.ticket)).toEqual([4]);
  });

  it('gives the slot to the next ticket when another tick takes a lock the read found free (jhancarlosmj/conductor#53)', async () => {
    const memory = new MemoryLocks();
    // The read says ticket 3 is free; another tick takes it before this one does.
    const locks: Locks = {
      take: async (name) => (name === ticketLock(3) ? null : memory.take(name)),
      hold: (name, use) => memory.hold(name, use),
      held: (name) => memory.held(name),
    };
    const { tracker, runner, run } = setup(finished, { locks });
    for (const number of [3, 4]) tracker.add({ number, labels: ['ready-for-agent'] });

    expect(await run()).toEqual({ moved: [{ ticket: 4, state: 'agent:review' }] });
    expect(runner.runs.map((r) => r.ticket)).toEqual([4]);
    expect(tracker.movedTo(3)).toEqual([]);
  });

  it('gives the slot of a step that ends at once to the next ready ticket, in the same tick', async () => {
    const { tracker, runner, run } = setup();
    for (const number of [3, 4]) tracker.add({ number, labels: ['ready-for-agent'] });
    // Ticket 3 is no longer ready by the time its step reads it again.
    const list = tracker.listLabelled.bind(tracker);
    tracker.listLabelled = async (label) => {
      const listed = await list(label);
      tracker.issue(3).labels = ['ready-for-agent', 'needs-decision'];
      return listed;
    };

    expect(await run()).toEqual({ moved: [{ ticket: 4, state: 'agent:review' }] });
    expect(runner.runs.map((r) => r.ticket)).toEqual([4]);
  });

  it('moves a ticket left in agent:running to needs-decision once no tick holds it', async () => {
    const locks = new MemoryLocks();
    const { tracker, run } = setup(finished, { locks });
    tracker.add({ number: 3, labels: ['ready-for-agent', 'agent:running'] });

    await run();
    expect(tracker.stateOf(3)).toBe('needs-decision');
    expect(await locks.take(ticketLock(3))).not.toBeNull();
  });

  it("leaves alone, without calling it a person's move, a ticket the tick that held it moved on", async () => {
    const { tracker, run } = setup();
    tracker.add({ number: 3, labels: ['ready-for-agent', 'agent:running'] });
    // The tick running it ends the attempt after this tick listed it.
    const list = tracker.listLabelled.bind(tracker);
    tracker.listLabelled = async (label) => {
      const listed = await list(label);
      tracker.issue(3).labels = ['ready-for-agent', 'agent:review'];
      return listed;
    };

    expect(await run()).toEqual({ moved: [] });
    expect(tracker.movedTo(3)).toEqual([]);
    expect(tracker.issue(3).comments).toEqual([]);
  });

  /**
   * Locks whose take of `name` first runs `meanwhile`: what another tick does
   * after admission read the ticket and before this tick holds its lock.
   */
  const movedBeforeTheLock = (name: string, meanwhile: () => void): Locks => {
    const memory = new MemoryLocks();
    return {
      take: async (taken) => {
        if (taken === name) meanwhile();
        return memory.take(taken);
      },
      hold: (taken, use) => memory.hold(taken, use),
      held: (taken) => memory.held(taken),
    };
  };

  it('reads an orphan again under its lock, and leaves one another tick moved on before it took the lock (jhancarlosmj/conductor#53)', async () => {
    // Called only once the tick runs, by when `at` is set.
    const locks = movedBeforeTheLock(ticketLock(3), () => {
      at.tracker.issue(3).labels = ['ready-for-agent', 'agent:review'];
    });
    const at = setup(finished, { locks });
    const { tracker } = at;
    tracker.add({ number: 3, labels: ['ready-for-agent', 'agent:running'] });

    expect(await at.run()).toEqual({ moved: [] });
    expect(tracker.movedTo(3)).toEqual([]);
    expect(tracker.issue(3).comments).toEqual([]);
  });

  it('reads an unfinished closing again under its lock, and hands over one a person moved before it took the lock (jhancarlosmj/conductor#53)', async () => {
    // Called only once the tick runs, by when `at` is set.
    const locks = movedBeforeTheLock(ticketLock(20), () => {
      at.tracker.issue(20).labels = ['needs-decision'];
    });
    const at = setup(finished, { locks });
    const { tracker } = at;
    tracker.add({ number: 20, labels: ['agent:review'], open: false });
    await at.journal.record(20, {
      type: 'attempt',
      kind: 'launch',
      branch: 'agent/20-x',
      sessionId: 'session-1',
      sha: 'a1b2c3d4e5f6',
      completed: true,
    });
    await at.journal.record(20, {
      type: 'verdict',
      sha: 'a1b2c3d4e5f6',
      verdict: 'GO',
      reasons: [],
    });
    await at.journal.record(20, { type: 'pull-request', number: 41, sha: 'a1b2c3d4e5f6' });
    await at.journal.record(20, { type: 'merged', sha: 'a1b2c3d4e5f6' });

    expect(await at.run()).toEqual({ moved: [] });
    expect(tracker.moves).toEqual([]);
    expect(tracker.issue(20).comments).toEqual([]);
    expect((await at.journal.read(20))?.finished).toBe('handed-over');
  });

  it('moves the conflicts first, then reads each orphan and each closing under its lock, as before admission (jhancarlosmj/conductor#53)', async () => {
    const { tracker, journal, run } = setup();
    tracker.add({ number: 3, labels: ['ready-for-agent', 'agent:queued', 'agent:review'] });
    tracker.add({ number: 4, labels: ['ready-for-agent', 'agent:running'] });
    tracker.add({ number: 20, labels: ['needs-decision'], open: false });
    await journal.record(20, {
      type: 'attempt',
      kind: 'launch',
      branch: 'agent/20-x',
      sessionId: 'session-1',
      sha: 'a1b2c3d4e5f6',
      completed: true,
    });
    await journal.record(20, { type: 'verdict', sha: 'a1b2c3d4e5f6', verdict: 'GO', reasons: [] });
    await journal.record(20, { type: 'pull-request', number: 41, sha: 'a1b2c3d4e5f6' });
    await journal.record(20, { type: 'merged', sha: 'a1b2c3d4e5f6' });
    const order: string[] = [];
    const get = tracker.get.bind(tracker);
    tracker.get = async (number) => {
      if (number !== PINNED) order.push(`get #${number}`);
      return get(number);
    };
    const move = tracker.move.bind(tracker);
    tracker.move = async (number, from, to, message, options) => {
      order.push(`move #${number}`);
      return move(number, from, to, message, options);
    };
    const unfinished = journal.unfinished.bind(journal);
    journal.unfinished = async () => {
      order.push('unfinished');
      return unfinished();
    };
    const read = journal.read.bind(journal);
    journal.read = async (number) => {
      order.push(`read #${number}`);
      return read(number);
    };

    await run();

    expect(order).toEqual([
      'get #3',
      'move #3',
      'get #4',
      'get #4',
      'move #4',
      'unfinished',
      // The journal reads each record to list the unfinished ones.
      'read #20',
      'read #20',
      'get #20',
    ]);
  });

  it('fails the tick with every error once all steps end, and still reports the tickets it moved', async () => {
    const { tracker, run } = setup(finished, { project: twoAtOnce });
    for (const number of [3, 4, 5]) tracker.add({ number, labels: ['ready-for-agent'] });
    const get = tracker.get.bind(tracker);
    tracker.get = async (number) => {
      if (number === 4 || number === 5) throw new Error(`#${number} did not answer`);
      return get(number);
    };

    const error = await run().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TickError);
    const { errors, report } = error as TickError;
    expect(errors.map((e: Error) => e.message)).toEqual(['#4 did not answer', '#5 did not answer']);
    expect(report).toEqual({ moved: [{ ticket: 3, state: 'agent:review' }] });
  });

  it("lets one ticket's error wait for the other to end, then fails the tick and frees the locks", async () => {
    const locks = new MemoryLocks();
    const { tracker, runner, run } = setup(finished, { project: twoAtOnce, locks });
    for (const number of [3, 4]) tracker.add({ number, labels: ['ready-for-agent'] });
    const get = tracker.get.bind(tracker);
    tracker.get = async (number) => {
      if (number === 4) throw new Error('the tracker did not answer');
      return get(number);
    };
    const seen = overlapping(runner);

    await expect(run()).rejects.toThrow('the tracker did not answer');

    expect(seen.inside).toBe(0);
    expect(tracker.stateOf(3)).toBe('agent:review');
    for (const name of [ticketLock(3), ticketLock(4), slotLock(0), slotLock(1)]) {
      expect(await locks.take(name)).not.toBeNull();
    }
  });
});

describe('a tick that lives on (jhancarlosmj/conductor#45)', () => {
  const twoAtOnce: ProjectConfig = { ...config, maxParallelTickets: 2 };
  /** A launch whose agent made no commit ends in needs-decision, which no later listing takes. */
  const noCommit: AgentOutcome = { ...finished, commits: [] };
  /** Listings a few milliseconds apart, so no test waits the minutes a real tick does. */
  const fast: TickOptions = { relistAfterMs: 5 };

  /**
   * What each wait that ran out was for. A wait inside an agent's run throws
   * into the attempt, so every test checks this first, for a clear failure.
   */
  let timedOut: string[] = [];
  beforeEach(() => {
    timedOut = [];
  });

  /** Wait until `done` holds, for at most `ms`, or throw saying `what` never came. */
  const until = async (what: string, done: () => boolean, ms = 1_000): Promise<void> => {
    const deadline = Date.now() + ms;
    while (!done()) {
      if (Date.now() > deadline) {
        const message = `waited ${ms} ms for ${what}`;
        timedOut.push(message);
        throw new Error(message);
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  };

  /** Let the timers and promises due now run, without waiting any real time. */
  const settle = async (): Promise<void> => {
    for (let pass = 0; pass < 5; pass++) await new Promise((resolve) => setTimeout(resolve, 0));
  };

  /** Wait until no step holds ticket `number`'s lock. */
  const freed = async (locks: Locks, number: number): Promise<void> => {
    for (;;) {
      const release = await locks.take(ticketLock(number));
      if (release) return release();
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  };

  /** Counts the tick's listings, running `after(n)` once the n-th has returned. */
  const countListings = (tracker: MemoryTracker, after: (n: number) => void = () => undefined) => {
    const seen = { listings: 0 };
    const list = tracker.listLabelled.bind(tracker);
    tracker.listLabelled = async (label) => {
      const listed = await list(label);
      after(++seen.listings);
      return listed;
    };
    return seen;
  };

  it('gives the verdict on a ticket that reached agent:review after the first listing, without waiting for a long step', async () => {
    const { tracker, runner, run } = setup(noCommit, { project: twoAtOnce });
    tracker.add({ number: 3, labels: ['ready-for-agent'] });
    tracker.add({ number: 7, labels: ['ready-for-agent'] });
    // Another tick's attempt on ticket 7 ends once this tick has listed.
    countListings(tracker, (n) => {
      if (n === 1) tracker.issue(7).labels = ['ready-for-agent', 'agent:review'];
    });
    let verdictWhileLong = false;
    runner.during = async () => {
      await until("ticket 7's verdict", () => tracker.movedTo(7).length > 0);
      verdictWhileLong = tracker.movedTo(7).length > 0;
    };

    const result = await run(fast);

    expect(timedOut).toEqual([]);
    expect(result).toEqual({
      moved: [
        { ticket: 3, state: 'needs-decision' },
        { ticket: 7, state: 'needs-decision' },
      ],
    });
    // Its verdict step ran, in the free slot, while the long step still ran.
    expect(verdictWhileLong).toBe(true);
    expect(tracker.movedTo(7)).toEqual(['needs-decision']);
    expect(tracker.issue(7).comments.at(-1)?.body).toContain('no tiene el commit del agente');
    expect(runner.runs.map((r) => r.ticket)).toEqual([3]);
  });

  it('takes the tickets that became ready during the tick once a slot frees, those in review first', async () => {
    const { tracker, runner, run } = setup(noCommit);
    tracker.add({ number: 3, labels: ['ready-for-agent'] });
    const seen = countListings(tracker);
    runner.during = async ({ ticket }) => {
      if (ticket !== 3) return;
      tracker.add({ number: 4, labels: ['ready-for-agent'] });
      tracker.add({ number: 8, labels: ['ready-for-agent', 'agent:review'] });
      // The listing that finds them comes while ticket 3 holds the one slot.
      await until('a second listing', () => seen.listings >= 2);
    };

    const result = await run(fast);

    expect(timedOut).toEqual([]);
    expect(result).toEqual({
      moved: [
        { ticket: 3, state: 'needs-decision' },
        { ticket: 8, state: 'needs-decision' },
        { ticket: 4, state: 'needs-decision' },
      ],
    });
    expect(runner.runs.map((r) => r.ticket)).toEqual([3, 4]);
    // Ticket 8's verdict came before ticket 4's launch, and both after ticket 3 ended.
    expect(tracker.moves.map(({ ticket, to }) => `${ticket}:${to}`)).toEqual([
      '3:agent:queued',
      '3:agent:running',
      '3:needs-decision',
      '8:needs-decision',
      '4:agent:queued',
      '4:agent:running',
      '4:needs-decision',
    ]);
  });

  it('lets the steps going end and report when a later listing fails, and lists again', async () => {
    const { tracker, runner, run } = setup(noCommit);
    tracker.add({ number: 3, labels: ['ready-for-agent'] });
    const list = tracker.listLabelled.bind(tracker);
    let listings = 0;
    tracker.listLabelled = async (label) => {
      if (++listings === 2) throw new Error('the tracker did not list');
      return list(label);
    };
    runner.during = async () => {
      await until('a third listing', () => listings >= 3);
    };

    const error = await run(fast).catch((caught: unknown) => caught);

    expect(timedOut).toEqual([]);
    expect(error).toBeInstanceOf(TickError);
    const { errors, report } = error as TickError;
    expect(errors.map((e: Error) => e.message)).toEqual(['the tracker did not list']);
    expect(report).toEqual({ moved: [{ ticket: 3, state: 'needs-decision' }] });
    expect(listings).toBeGreaterThanOrEqual(3);
  });

  it('starts nothing while the global brake is on mid-tick, nor a ticket under its own brake once it is lifted', async () => {
    const { tracker, runner, run } = setup(noCommit, { project: twoAtOnce });
    tracker.add({ number: 3, labels: ['ready-for-agent'] });
    const seen = countListings(tracker);
    const get = tracker.get.bind(tracker);
    let brakeReads = 0;
    tracker.get = async (number) => {
      if (number === PINNED) brakeReads++;
      return get(number);
    };
    const braked = { listings: 0, brakeReads: 0, moves: [] as string[] };
    runner.during = async ({ ticket }) => {
      if (ticket !== 3) return;
      tracker.issue(PINNED).labels = [PAUSE_LABEL];
      tracker.add({ number: 4, labels: ['ready-for-agent'] });
      tracker.add({ number: 5, labels: ['ready-for-agent', PAUSE_LABEL] });
      const [listings, reads] = [seen.listings, brakeReads];
      // Two listings come due with the global brake on: each reads it, and lists nothing.
      await until('two listings with the brake on', () => brakeReads >= reads + 2);
      braked.listings = seen.listings - listings;
      braked.brakeReads = brakeReads - reads;
      braked.moves = [...tracker.movedTo(4), ...tracker.movedTo(5)];
      tracker.issue(PINNED).labels = [];
      await until("ticket 4's launch", () => tracker.movedTo(4).length > 0);
    };

    const result = await run(fast);

    expect(timedOut).toEqual([]);
    expect(braked).toEqual({ listings: 0, brakeReads: 2, moves: [] });
    // Lifted, the next listing takes ticket 4; ticket 5 keeps its own brake.
    expect(result).toEqual({
      moved: [
        { ticket: 3, state: 'needs-decision' },
        { ticket: 4, state: 'needs-decision' },
      ],
    });
    expect(tracker.movedTo(5)).toEqual([]);
    expect(tracker.issue(5).comments).toEqual([]);
    expect(runner.runs.map((r) => r.ticket)).toEqual([3, 4]);
  });

  it('gives the verdict on a ticket the first listing did not have, once a later one finds it in agent:review', async () => {
    const { tracker, runner, run } = setup(noCommit, { project: twoAtOnce });
    tracker.add({ number: 3, labels: ['ready-for-agent'] });
    // Another tick's attempt on ticket 8 ends once this tick has listed.
    countListings(tracker, (n) => {
      if (n === 1) tracker.add({ number: 8, labels: ['ready-for-agent', 'agent:review'] });
    });
    runner.during = () => until("ticket 8's verdict", () => tracker.movedTo(8).length > 0);

    const result = await run(fast);

    expect(timedOut).toEqual([]);
    expect(result).toEqual({
      moved: [
        { ticket: 3, state: 'needs-decision' },
        { ticket: 8, state: 'needs-decision' },
      ],
    });
    expect(tracker.movedTo(8)).toEqual(['needs-decision']);
  });

  it('lists once more as its last step ends, and gives the verdict on a ticket that reached agent:review since', async () => {
    const { tracker, runner, run } = setup(noCommit, { project: twoAtOnce });
    tracker.add({ number: 3, labels: ['ready-for-agent'] });
    runner.during = () => {
      tracker.add({ number: 8, labels: ['ready-for-agent', 'agent:review'] });
    };

    // No listing comes due while ticket 3 runs.
    expect(await run({ relistAfterMs: 60_000 })).toEqual({
      moved: [
        { ticket: 3, state: 'needs-decision' },
        { ticket: 8, state: 'needs-decision' },
      ],
    });
    expect(tracker.movedTo(8)).toEqual(['needs-decision']);
  });

  it('ends when the last listing finds only tickets its steps worked', async () => {
    const { tracker, run } = setup(noCommit);
    tracker.add({ number: 3, labels: ['ready-for-agent'] });
    // Every listing shows ticket 3 ready, though a person moved it since the first.
    const list = tracker.listLabelled.bind(tracker);
    let first: Awaited<ReturnType<typeof list>> | undefined;
    let listings = 0;
    tracker.listLabelled = async (label) => {
      listings++;
      first ??= await list(label);
      tracker.issue(3).labels = ['ready-for-agent', 'needs-decision'];
      return first;
    };

    expect(await run({ relistAfterMs: 60_000 })).toEqual({ moved: [] });
    // The first listing, and the one as its step ended: no third.
    expect(listings).toBe(2);
  });

  it('starts no ticket left in the queue once the global brake is on', async () => {
    const locks = new MemoryLocks();
    const { tracker, runner, run } = setup(noCommit, { project: twoAtOnce, locks });
    for (const number of [3, 4, 5]) tracker.add({ number, labels: ['ready-for-agent'] });
    runner.during = async ({ ticket }) => {
      if (ticket === 3) tracker.issue(PINNED).labels = [PAUSE_LABEL];
      // Ticket 4 runs on until ticket 3's slot is free and the tick has had its chance at 5.
      if (ticket === 4) {
        await freed(locks, 3);
        await settle();
      }
    };

    expect(await run()).toEqual({
      moved: [
        { ticket: 3, state: 'needs-decision' },
        { ticket: 4, state: 'needs-decision' },
      ],
    });
    expect(runner.runs.map((r) => r.ticket)).toEqual([3, 4]);
    expect(tracker.movedTo(5)).toEqual([]);
    expect(tracker.issue(5).comments).toEqual([]);
  });

  it('waits for the steps going and frees the ticket when taking a slot throws', async () => {
    const memory = new MemoryLocks();
    const locks: Locks = {
      take: async (name) => {
        if (name === slotLock(1)) throw new Error('the locks did not answer');
        return memory.take(name);
      },
      hold: (name, use) => memory.hold(name, use),
    };
    const { tracker, runner, run } = setup(noCommit, { project: twoAtOnce, locks });
    for (const number of [3, 4]) tracker.add({ number, labels: ['ready-for-agent'] });
    runner.during = settle;

    const error = await run().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TickError);
    const { errors, report } = error as TickError;
    expect(errors.map((e: Error) => e.message)).toEqual(['the locks did not answer']);
    expect(report).toEqual({ moved: [{ ticket: 3, state: 'needs-decision' }] });
    expect(runner.runs.map((r) => r.ticket)).toEqual([3]);
    for (const number of [3, 4]) expect(await memory.take(ticketLock(number))).not.toBeNull();
  });

  it('reports a listing that keeps failing once, with how many times it failed', async () => {
    const { tracker, runner, run } = setup(noCommit);
    tracker.add({ number: 3, labels: ['ready-for-agent'] });
    const list = tracker.listLabelled.bind(tracker);
    let listings = 0;
    tracker.listLabelled = async (label) => {
      if ([2, 3, 4].includes(++listings)) throw new Error('the tracker did not list');
      return list(label);
    };
    runner.during = () => until('a fifth listing', () => listings >= 5);

    const error = await run(fast).catch((caught: unknown) => caught);

    expect(timedOut).toEqual([]);
    expect((error as TickError).errors.map((e: Error) => e.message)).toEqual([
      'the tracker did not list (3 listings failed alike)',
    ]);
  });

  it('never starts a second step on a ticket in agent:review whose step of this tick goes on', async () => {
    const { tracker, run } = setup(noCommit, { project: twoAtOnce });
    tracker.add({ number: 8, labels: ['ready-for-agent', 'agent:review'] });
    const seen = countListings(tracker);
    const get = tracker.get.bind(tracker);
    let readsWhileHeld = 0;
    tracker.get = async (number) => {
      if (number === 8 && seen.listings < 3) {
        // Ticket 8's verdict step waits here, holding its lock, while two more listings come.
        readsWhileHeld++;
        await until('two more listings', () => seen.listings >= 3);
      }
      return get(number);
    };

    const result = await run(fast);

    expect(timedOut).toEqual([]);
    expect(result).toEqual({ moved: [{ ticket: 8, state: 'needs-decision' }] });
    expect(readsWhileHeld).toBe(1);
    expect(tracker.movedTo(8)).toEqual(['needs-decision']);
  });

  it('gives a slot a step frees during a fill to the next ticket in that same fill, as before admission (jhancarlosmj/conductor#53)', async () => {
    const locks = new MemoryLocks();
    const { tracker, runner, run } = setup(finished, { locks });
    for (const number of [3, 4]) tracker.add({ number, labels: ['ready-for-agent'] });
    // Ticket 3 is no longer ready by the time its step reads it again, and its
    // step ends while the fill reads the brake before ticket 4.
    const seen = countListings(tracker, (n) => {
      if (n === 1) tracker.issue(3).labels = ['ready-for-agent', 'needs-decision'];
    });
    const get = tracker.get.bind(tracker);
    tracker.get = async (number) => {
      if (number === PINNED && (await locks.held(ticketLock(3)))) {
        await freed(locks, 3);
        await settle();
      }
      return get(number);
    };
    let listingsAtLaunch = 0;
    runner.during = () => {
      listingsAtLaunch = seen.listings;
    };

    expect(await run()).toEqual({ moved: [{ ticket: 4, state: 'agent:review' }] });
    expect(timedOut).toEqual([]);
    expect(runner.runs.map((r) => r.ticket)).toEqual([4]);
    // Started in the first fill, before any second listing.
    expect(listingsAtLaunch).toBe(1);
  });
});

/** A triage model that answers each issue as a test scripts it, and records what it was given. */
class ScriptedTriage implements TriageRunner {
  readonly runs: TriageRun[] = [];
  /** The answer for an issue; by default a proposal of an agent ticket. */
  answer: (run: TriageRun) => unknown = ({ issue }) => ({
    issue,
    label: 'ready-for-agent',
    reason: 'Tiene criterios de aceptación que un agente puede comprobar.',
  });
  /** What happens on the tracker while the model reads. */
  during: (run: TriageRun) => void | Promise<void> = () => undefined;
  async triage(run: TriageRun): Promise<unknown> {
    this.runs.push(run);
    await this.during(run);
    return this.answer(run);
  }
}

const triaged = (runs: readonly TriageRun[]) => runs.map((run) => run.issue);

describe('the triage of untriaged issues (jhancarlosmj/conductor#57)', () => {
  const withTriage = (
    project: ProjectConfig = { ...config, triage: { model: 'triage-model' } },
  ) => {
    const triager = new ScriptedTriage();
    return { triager, ...setup(finished, { project, triager }) };
  };

  it('proposes a label for an issue with no labels and one with only bug, and leaves needs-triage, a state and the brake issue alone', async () => {
    const { tracker, triager, run } = withTriage();
    tracker.add({ number: 1, title: 'Sin etiquetas' });
    tracker.add({ number: 2, title: 'Un fallo', labels: ['bug'] });
    tracker.add({ number: 3, labels: ['needs-triage'] });
    tracker.add({ number: 4, labels: ['agent:review'] });

    const report = await run();

    expect(triaged(triager.runs)).toEqual([1, 2]);
    expect(report.triage?.proposed).toEqual([
      { issue: 1, label: 'ready-for-agent' },
      { issue: 2, label: 'ready-for-agent' },
    ]);
    expect(tracker.issue(1).labels).toEqual(['needs-triage']);
    expect(tracker.issue(2).labels).toEqual(['bug', 'needs-triage']);
    for (const number of [1, 2]) {
      const comments = tracker.issue(number).comments;
      expect(comments).toHaveLength(1);
      expect(comments[0]?.author).toBe('conductor');
      expect(comments[0]?.body).toContain('`ready-for-agent`');
      expect(comments[0]?.body).toContain('Tiene criterios de aceptación');
    }
    for (const number of [3, 4, PINNED]) expect(tracker.issue(number).comments).toEqual([]);
    expect(tracker.issue(3).labels).toEqual(['needs-triage']);
    expect(tracker.issue(4).labels).toEqual(['agent:review']);
    expect(tracker.issue(PINNED).labels).toEqual([]);
  });

  it('keeps each proposal in the triage journal, with the title and a digest of the title and body', async () => {
    const { tracker, triageJournal, run } = withTriage();
    tracker.add({ number: 1, title: 'Pagos', body: 'El cuerpo.' });

    await run();

    expect((await triageJournal.read(1)).proposal).toMatchObject({
      label: 'ready-for-agent',
      reason: 'Tiene criterios de aceptación que un agente puede comprobar.',
      title: 'Pagos',
      digest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it('triages ten issues in a tick, and the two left in the next', async () => {
    const { tracker, triager, run } = withTriage();
    for (let number = 1; number <= 12; number++) tracker.add({ number });

    const first = await run();
    expect(triaged(triager.runs)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(first.triage?.waiting).toEqual([11, 12]);

    const second = await run();
    expect(triaged(triager.runs).slice(10)).toEqual([11, 12]);
    expect(second.triage?.waiting).toEqual([]);
    for (let number = 1; number <= 12; number++) {
      expect(tracker.issue(number).labels).toEqual(['needs-triage']);
      expect(tracker.issue(number).comments).toHaveLength(1);
    }
  });

  it('proposes nothing again for an issue a person took needs-triage off without a label, until its body changes', async () => {
    const { tracker, triager, run } = withTriage();
    tracker.add({ number: 5, title: 'Pagos', body: 'Primero.' });
    await run();
    tracker.issue(5).labels = [];

    const unchanged = await run();
    expect(triaged(triager.runs)).toEqual([5]);
    expect(unchanged.triage?.unchanged).toEqual([5]);
    expect(tracker.issue(5).comments).toHaveLength(1);
    expect(tracker.issue(5).labels).toEqual([]);

    tracker.issue(5).body = 'Segundo, con criterios.';
    await run();
    expect(triaged(triager.runs)).toEqual([5, 5]);
    expect(tracker.issue(5).comments).toHaveLength(2);
    expect(tracker.issue(5).labels).toEqual(['needs-triage']);
  });

  it('proposes again for an issue whose title changed', async () => {
    const { tracker, triager, run } = withTriage();
    tracker.add({ number: 5, title: 'Pagos' });
    await run();
    tracker.issue(5).labels = [];
    tracker.issue(5).title = 'Pagos con tarjeta';

    await run();

    expect(triaged(triager.runs)).toEqual([5, 5]);
  });

  it('writes nothing on the issue for an answer outside the schema, and proposes ready-for-human at the third in a row', async () => {
    const { tracker, triager, triageJournal, run } = withTriage();
    tracker.add({ number: 5 });
    triager.answer = () => 'no es JSON';

    for (const tickNumber of [1, 2]) {
      const report = await run();
      expect(report.triage?.left, `tick ${tickNumber}`).toEqual([
        { issue: 5, why: expect.stringContaining('outside the schema') },
      ]);
      expect(tracker.issue(5).comments).toEqual([]);
      expect(tracker.issue(5).labels).toEqual([]);
    }
    expect((await triageJournal.read(5)).invalidInARow).toBe(2);

    const third = await run();

    expect(third.triage?.proposed).toEqual([{ issue: 5, label: 'ready-for-human' }]);
    expect(tracker.issue(5).labels).toEqual(['needs-triage']);
    expect(tracker.issue(5).comments).toHaveLength(1);
    expect(tracker.issue(5).comments[0]?.body).toContain('`ready-for-human`');
    expect(tracker.issue(5).comments[0]?.body).toContain('No pude clasificarla');
    expect((await triageJournal.read(5)).proposal).toMatchObject({
      label: 'ready-for-human',
      reason: expect.stringContaining('No pude clasificarla'),
    });
  });

  it.each([
    ['a label off the list', { issue: 5, label: 'agent:done', reason: 'Hecho.' }],
    ['needs-triage', { issue: 5, label: 'needs-triage', reason: 'Espera.' }],
    ['another issue', { issue: 6, label: 'spec', reason: 'Una especificación.' }],
    ['no reason', { issue: 5, label: 'spec', reason: ' ' }],
    ['a field more', { issue: 5, label: 'spec', reason: 'Una especificación.', extra: 1 }],
  ])('takes an answer with %s as outside the schema', async (_, answer) => {
    const { tracker, triager, run } = withTriage();
    tracker.add({ number: 5 });
    triager.answer = () => answer;

    const report = await run();

    expect(report.triage?.left).toEqual([{ issue: 5, why: expect.stringContaining('schema') }]);
    expect(tracker.issue(5).comments).toEqual([]);
  });

  it('triages nothing with the brake on', async () => {
    const { tracker, triager, run } = withTriage();
    tracker.issue(PINNED).labels = [PAUSE_LABEL];
    tracker.add({ number: 5 });

    expect(await run()).toEqual({ moved: [], paused: true });
    expect(triager.runs).toEqual([]);
    expect(tracker.issue(5).comments).toEqual([]);
  });

  it('writes nothing more once the brake comes on mid-triage', async () => {
    const { tracker, triager, run } = withTriage();
    tracker.add({ number: 5 });
    tracker.add({ number: 6 });
    triager.during = () => {
      tracker.issue(PINNED).labels = [PAUSE_LABEL];
    };

    const report = await run();

    expect(triaged(triager.runs)).toEqual([5]);
    expect(tracker.issue(5).comments).toEqual([]);
    expect(tracker.issue(6).comments).toEqual([]);
    expect(report.triage?.left).toEqual([
      { issue: 5, why: 'the brake came on' },
      { issue: 6, why: 'the brake came on' },
    ]);
  });

  it('writes nothing on an issue a person labelled or closed while the model read it', async () => {
    const { tracker, triager, run } = withTriage();
    tracker.add({ number: 5 });
    tracker.add({ number: 6 });
    triager.during = ({ issue }) => {
      if (issue === 5) tracker.issue(5).labels = ['spec'];
      else tracker.issue(6).open = false;
    };

    const report = await run();

    expect(tracker.issue(5).comments).toEqual([]);
    expect(tracker.issue(5).labels).toEqual(['spec']);
    expect(tracker.issue(6).comments).toEqual([]);
    expect(report.triage?.left).toEqual([
      { issue: 5, why: 'a person triaged or closed it meanwhile' },
      { issue: 6, why: 'a person triaged or closed it meanwhile' },
    ]);
  });

  it('runs the model with the triage settings of the project, and says in the reason when the author is not a trusted one', async () => {
    const { tracker, triager, triageJournal, run } = withTriage();
    tracker.add({ number: 5, author: 'stranger', title: 'Pagos', body: 'El cuerpo.' });
    tracker.add({ number: 6, author: 'jhancarlosmj' });

    await run();

    expect(triager.runs[0]).toMatchObject({ issue: 5, settings: { model: 'triage-model' } });
    expect(triager.runs[0]?.prompt).toContain('stranger');
    expect(triager.runs[0]?.prompt).toContain('El cuerpo.');
    const reason = (await triageJournal.read(5)).proposal?.reason;
    expect(reason).toContain('`stranger`');
    expect(reason).toContain('no está entre los autores de confianza');
    expect(tracker.issue(5).comments[0]?.body).toContain('no está entre los autores de confianza');
    expect((await triageJournal.read(6)).proposal?.reason).not.toContain('autores de confianza');
  });

  it("gives the model the issue's parent and sub-issues", async () => {
    const { tracker, triager, run } = withTriage();
    tracker.add({ number: 1, title: 'La especificación', labels: ['spec'] });
    tracker.add({ number: 5, title: 'El hijo', parent: 1 });
    tracker.add({ number: 7, title: 'El nieto', parent: 5, labels: ['ready-for-agent'] });

    await run();

    expect(triaged(triager.runs)).toEqual([5]);
    expect(triager.runs[0]?.prompt).toContain('#1 La especificación');
    expect(triager.runs[0]?.prompt).toContain('#7 El nieto');
  });

  it("takes the policy's reviewer settings when the project names none for the triage", async () => {
    const { tracker, triager, repository, run } = withTriage(config);
    repository.readFile = async (_, path) => {
      if (path !== config.policyPath) throw new Error(`no ${path}`);
      return JSON.stringify({
        protectedPaths: [],
        verdictReviewer: { prompt: 'review.md', model: 'reviewer-model', effort: 'high' },
      });
    };
    tracker.add({ number: 5 });

    await run();

    expect(triager.runs[0]?.settings).toEqual({ model: 'reviewer-model', effort: 'high' });
  });

  it('puts no triage label but needs-triage, and moves no issue, on any path of the triage', async () => {
    const { tracker, triager, run } = withTriage();
    const labels = ['spec', 'ready-for-human', 'ready-for-agent', 'needs-info'] as const;
    labels.forEach((label, at) => tracker.add({ number: at + 1, title: label }));
    tracker.add({ number: 5, title: 'fuera del esquema' });
    triager.answer = ({ issue }) =>
      issue === 5 ? 'no es JSON' : { issue, label: labels[issue - 1], reason: 'Por su forma.' };

    for (let tickNumber = 1; tickNumber <= 3; tickNumber++) await run();
    tracker.issue(1).labels = [];
    tracker.issue(1).body = 'Cambió.';
    await run();

    expect(tracker.moves).toEqual([]);
    expect(tracker.labelsAdded.length).toBeGreaterThan(0);
    expect(new Set(tracker.labelsAdded.map((added) => added.label))).toEqual(
      new Set(['needs-triage']),
    );
    for (let number = 1; number <= 5; number++) {
      expect(tracker.issue(number).labels).toEqual(['needs-triage']);
    }
  });

  it('leaves the tick and its tickets alone when the issues cannot be listed for the triage, and says so', async () => {
    const { tracker, run } = withTriage();
    tracker.add({ number: 5, title: 'Añadir el saludo', labels: ['ready-for-agent'] });
    tracker.listOpenIssues = async () => {
      throw new Error('the tracker did not list the issues');
    };

    const report = await run();

    expect(report.moved).toEqual([{ ticket: 5, state: 'agent:review' }]);
    expect(report.triage).toEqual({
      proposed: [],
      left: [],
      unchanged: [],
      waiting: [],
      unplanned: { cause: 'listing', why: 'the tracker did not list the issues' },
    });
  });

  it('says the triage journal could not be read, not that the issues could not be listed', async () => {
    const { tracker, triager, triageJournal, run } = withTriage();
    tracker.add({ number: 5, title: 'Añadir el saludo', labels: ['ready-for-agent'] });
    tracker.add({ number: 6 });
    triageJournal.read = async () => {
      throw new SyntaxError('Unexpected end of JSON input');
    };

    const report = await run();

    expect(report.moved).toEqual([{ ticket: 5, state: 'agent:review' }]);
    expect(triaged(triager.runs)).toEqual([]);
    expect(report.triage).toEqual({
      proposed: [],
      left: [],
      unchanged: [],
      waiting: [],
      unplanned: { cause: 'journal', why: 'Unexpected end of JSON input' },
    });
  });

  it('leaves the issues it has not reached when the brake cannot be read, and throws nothing', async () => {
    const { tracker, triager, triageJournal, repository, runner, journal } = withTriage();
    tracker.add({ number: 1 });
    tracker.add({ number: 2 });
    tracker.add({ number: 3 });
    const brake = new Brake(tracker, PINNED);
    // Read well until #1 has its needs-triage, then not at all.
    brake.global = async () => {
      if (tracker.labelsAdded.length) throw new Error('gh timed out');
      return false;
    };

    const report = await triage(
      {
        config: { ...config, triage: { model: 'triage-model' } },
        tracker,
        runner,
        repository,
        journal,
      },
      { tracker, runner: triager, journal: triageJournal },
      brake,
    );

    expect(triaged(triager.runs)).toEqual([1]);
    expect(report.proposed).toEqual([{ issue: 1, label: 'ready-for-agent' }]);
    expect(report.left).toEqual([
      { issue: 2, why: 'the brake could not be read: gh timed out' },
      { issue: 3, why: 'the brake could not be read: gh timed out' },
    ]);
  });

  it("proposes the project's own ready label, and counts only that one as a triage label", async () => {
    const project = { ...config, readyLabel: 'listo', triage: { model: 'triage-model' } };
    const { tracker, triager, triageJournal, run } = withTriage(project);
    tracker.add({ number: 5 });
    tracker.add({ number: 6, labels: ['ready-for-agent'] });
    triager.answer = ({ issue }) => ({ issue, label: 'listo', reason: 'Un agente puede.' });

    const report = await run();

    expect(triaged(triager.runs)).toEqual([5, 6]);
    expect(triager.runs[0]?.prompt).toContain('- `listo`: an agent ticket.');
    expect(triager.runs[0]?.prompt).not.toContain('ready-for-agent');
    expect(report.triage?.proposed).toEqual([
      { issue: 5, label: 'listo' },
      { issue: 6, label: 'listo' },
    ]);
    const comment = tracker.issue(5).comments[0]?.body ?? '';
    expect(comment).toContain('Propuesta de triaje: `listo`.');
    expect(comment).not.toContain('ready-for-agent');
    expect((await triageJournal.read(5)).proposal?.label).toBe('ready-for-agent');
  });

  it('opens the proposal with a mention of the notified person, and keeps it out of the journal', async () => {
    const { tracker, triager, triageJournal, run } = withTriage();
    tracker.add({ number: 5 });
    triager.answer = ({ issue }) => ({ issue, label: 'spec', reason: 'Pregunta a @octo.' });

    await run();

    const comment = tracker.issue(5).comments[0]?.body ?? '';
    expect(comment.startsWith(`${CALL}Propuesta de triaje: \`spec\`.`)).toBe(true);
    // What the panel reads (ADR 0017) is the model's reason as it gave it.
    expect((await triageJournal.read(5)).proposal?.reason).toBe('Pregunta a @octo.');
  });

  it('refuses ready-for-agent from the model in a project whose ready label is another', async () => {
    const project = { ...config, readyLabel: 'listo', triage: { model: 'triage-model' } };
    const { tracker, triager, run } = withTriage(project);
    tracker.add({ number: 5 });
    triager.answer = ({ issue }) => ({
      issue,
      label: 'ready-for-agent',
      reason: 'Un agente puede.',
    });

    const report = await run();

    expect(tracker.issue(5).comments).toEqual([]);
    expect(report.triage?.left).toEqual([
      { issue: 5, why: expect.stringContaining('ready-for-human, listo, needs-info') },
    ]);
  });

  it('posts the proposal once when needs-triage could not be added, and adds it on the next tick', async () => {
    const { tracker, triager, triageJournal, run } = withTriage();
    tracker.add({ number: 5 });
    tracker.refuseNeedsTriage = 'GitHub refused the label';

    const first = await run();

    expect(tracker.issue(5).comments).toHaveLength(1);
    expect(tracker.issue(5).labels).toEqual([]);
    expect(first.triage?.left).toEqual([
      { issue: 5, why: expect.stringContaining('GitHub refused the label') },
    ]);

    tracker.refuseNeedsTriage = undefined;
    const second = await run();

    expect(triaged(triager.runs)).toEqual([5]);
    expect(tracker.issue(5).comments).toHaveLength(1);
    expect(tracker.issue(5).labels).toEqual(['needs-triage']);
    expect(second.triage?.proposed).toEqual([{ issue: 5, label: 'ready-for-agent' }]);

    tracker.issue(5).labels = [];
    const third = await run();

    expect(tracker.issue(5).comments).toHaveLength(1);
    expect(tracker.issue(5).labels).toEqual([]);
    expect(third.triage?.unchanged).toEqual([5]);
    expect((await triageJournal.read(5)).proposal?.labelled).toBe(true);
  });

  it('counts the answers outside the schema again from one once the issue is edited', async () => {
    const { tracker, triager, triageJournal, run } = withTriage();
    tracker.add({ number: 5 });
    triager.answer = () => 'no es JSON';

    await run();
    await run();
    tracker.issue(5).body = 'Ahora con criterios.';
    const third = await run();

    expect(tracker.issue(5).comments).toEqual([]);
    expect(third.triage?.proposed).toEqual([]);
    expect((await triageJournal.read(5)).invalidInARow).toBe(1);
  });

  it('records no answer outside the schema once the brake comes on while the model reads', async () => {
    const { tracker, triager, triageJournal, run } = withTriage();
    tracker.add({ number: 5 });
    triager.answer = () => 'no es JSON';
    triager.during = () => {
      tracker.issue(PINNED).labels = [PAUSE_LABEL];
    };

    const report = await run();

    expect((await triageJournal.read(5)).invalidInARow).toBe(0);
    expect(report.triage?.left).toEqual([{ issue: 5, why: 'the brake came on' }]);
  });

  it("stops the model's run as soon as the brake comes on while it reads (jhancarlosmj/conductor#66)", async () => {
    const { tracker, triager, run } = withTriage();
    tracker.add({ number: 5 });
    const signals: (AbortSignal | undefined)[] = [];
    triager.during = (given) => {
      signals.push(given.signal);
      tracker.issue(PINNED).labels = [PAUSE_LABEL];
      return new Promise((_, reject) => {
        given.signal?.addEventListener('abort', () => reject(given.signal?.reason));
      });
    };

    const report = await run();

    expect(signals[0]?.aborted).toBe(true);
    expect(tracker.issue(5).comments).toEqual([]);
    expect(report.triage?.left).toEqual([{ issue: 5, why: 'the brake came on' }]);
  });

  it('leaves the ready tickets to the tick as before', async () => {
    const { tracker, triager, run } = withTriage();
    tracker.add({ number: 5, title: 'Añadir el saludo', labels: ['ready-for-agent'] });

    const report = await run();

    expect(report.moved).toEqual([{ ticket: 5, state: 'agent:review' }]);
    expect(triager.runs).toEqual([]);
  });
});
