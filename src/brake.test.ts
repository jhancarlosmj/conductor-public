import { afterEach, describe, expect, it, vi } from 'vitest';
import { expectMentionsOnlyWhenNeeded } from '../test/comment-mentions.ts';
import type { AgentRunner } from './agent-runner.ts';
import { Brake, BrakeError, braked, PAUSE_LABEL, watchBrake } from './brake.ts';
import type { ProjectConfig } from './config.ts';
import type { TickDeps } from './deps.ts';
import { MemoryJournal } from './journal.ts';
import type { Repository } from './repository.ts';
import { TicketMoves } from './moves.ts';
import { MemoryTracker } from './trackers/memory.ts';
import { verdictSchema } from './verdict.ts';
import type { Wiki } from './wiki.ts';
import { testProject } from '../test/project-config.ts';

const PINNED = 1;

const config: ProjectConfig = testProject({
  name: 'demo',
  tracker: { kind: 'github', repo: 'owner/demo' },
  clonePath: '/clones/demo',
  baseBranch: 'develop',
  branchPrefix: 'agent/',
  readyLabel: 'ready-for-agent',
  trustedAuthors: ['conductor'],
  policyPath: '.conductor/policy.json',
  pinnedIssue: PINNED,
  agent: { model: 'claude-test' },
});

/** The trackers of the test under way. */
const trackers: MemoryTracker[] = [];

// Every path a test takes is held to who its comments mention (jhancarlosmj/conductor#64).
afterEach(() => {
  for (const tracker of trackers.splice(0)) expectMentionsOnlyWhenNeeded(tracker);
});

/** Adapters that record every call that reaches them. */
const setup = () => {
  const reached: string[] = [];
  const tracker = new MemoryTracker('conductor');
  trackers.push(tracker);
  tracker.add({ number: PINNED });
  tracker.add({ number: 5, labels: ['ready-for-agent', 'agent:review'] });
  tracker.add({ number: 6, labels: ['ready-for-agent', 'agent:review'] });
  for (const name of ['move', 'comment', 'openPullRequest', 'merge', 'close'] as const) {
    const real = tracker[name].bind(tracker) as (...args: unknown[]) => Promise<unknown>;
    (tracker as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      reached.push(name);
      return real(...args);
    };
  }
  const record =
    <T>(name: string, value: T) =>
    async () => {
      reached.push(name);
      return value;
    };
  const repository: Repository = {
    fetchBase: record('fetchBase', 'base'),
    readFile: record('readFile', ''),
    hasFile: record('hasFile', false),
    changedFiles: record('changedFiles', []),
    touchedFiles: record('touchedFiles', []),
    commits: record('commits', []),
    standing: record('standing', { place: 'on-top', base: 'base', fork: 'base' } as const),
    branchTip: record('branchTip', null),
    receive: record('receive', undefined),
    push: record('push', undefined),
    fastForwardBase: record('fastForwardBase', true),
    removeTicket: record('removeTicket', undefined),
    exportCommand: (sha) => `export ${sha}`,
    diffCommand: (base, sha) => `diff ${base}...${sha}`,
    pushCommand: (branch, sha) => `push ${sha}:${branch}`,
  };
  const wiki: Wiki = { apply: record('wiki.apply', 'wikisha') };
  const runner: AgentRunner = {
    run: record('run', { completed: true, commits: [] }),
    resume: record('resume', { completed: true, commits: [] }),
    review: record('review', {}),
    screenWalk: record('screenWalk', {
      kind: 'inconclusive',
      file: 'walks/5.ts',
      base: 'b',
      reason: 'test',
    } as const),
  };
  const deps: TickDeps = {
    config,
    tracker,
    runner,
    repository,
    journal: new MemoryJournal(),
    wiki,
  };
  const brake = new Brake(tracker, PINNED);
  return { reached, tracker, deps, scoped: braked(deps, brake, 5) };
};

/** The seven writes outward the brake stops, the merge now the push to the base, and the reviewer, each on ticket 5. */
const writes: Record<string, (deps: TickDeps) => Promise<unknown>> = {
  move: (d) => d.tracker.move(5, 'agent:review', 'agent:done', 'Hecho.'),
  comment: (d) => d.tracker.comment(5, 'agent:review', 'Sin PR por ahora.'),
  push: (d) => d.repository.push('agent/5-x', 'sha'),
  openPullRequest: (d) =>
    d.tracker.openPullRequest({
      ticket: 5,
      branch: 'agent/5-x',
      base: 'develop',
      title: 't',
      body: 'b',
    }),
  fastForwardBase: (d) => d.repository.fastForwardBase('sha'),
  close: (d) => d.tracker.close(5, 'body'),
  'wiki.apply': (d) => d.wiki!.apply('patch', 'message'),
  removeTicket: (d) => d.repository.removeTicket(5, 'agent/5-x'),
  review: (d) =>
    d.runner.review({
      ticket: 5,
      sha: 'sha',
      name: 'release-reviewer',
      prompt: '',
      reviewer: config.agent,
      output: { tag: 'verdict', schema: verdictSchema({ ticket: 5, sha: 'sha' }) },
    }),
  screenWalk: (d) =>
    d.runner.screenWalk({ ticket: 5, sha: 'sha', base: 'base', file: 'walks/5.ts', walk: '' }),
};

describe('the brake', () => {
  it.each(Object.keys(writes))(
    'with the global brake on, stops %s before it reaches the adapter',
    async (name) => {
      const { reached, tracker, scoped } = setup();
      tracker.issue(PINNED).labels = [PAUSE_LABEL];

      await expect(writes[name]!(scoped)).rejects.toBeInstanceOf(BrakeError);
      expect(reached).toEqual([]);
    },
  );

  it.each(Object.keys(writes))(
    "with the ticket's brake on, stops %s before it reaches the adapter",
    async (name) => {
      const { reached, tracker, scoped } = setup();
      tracker.issue(5).labels.push(PAUSE_LABEL);

      await expect(writes[name]!(scoped)).rejects.toBeInstanceOf(BrakeError);
      expect(reached).toEqual([]);
    },
  );

  it.each(Object.keys(writes))('with no brake on, lets %s through', async (name) => {
    const { reached, scoped } = setup();

    await writes[name]!(scoped);
    expect(reached).toEqual([name]);
  });

  it("does not stop a write on another ticket for this ticket's brake", async () => {
    const { reached, tracker, deps } = setup();
    tracker.issue(5).labels.push(PAUSE_LABEL);

    await braked(deps, new Brake(tracker, PINNED), 6).repository.push('agent/6-x', 'sha');
    expect(reached).toEqual(['push']);
  });

  it.each(['agent:review', 'needs-decision'] as const)(
    'lets through the move from agent:running to %s, which records an attempt this step ran',
    async (to) => {
      const { reached, tracker, scoped } = setup();
      tracker.issue(5).labels = ['ready-for-agent', 'agent:queued'];
      await scoped.tracker.move(5, 'agent:queued', 'agent:running', 'Lanzo el agente.');
      tracker.issue(5).labels.push(PAUSE_LABEL);
      tracker.issue(PINNED).labels = [PAUSE_LABEL];

      await new TicketMoves(scoped, 5, 'agent:running').to(to, 'El agente terminó.');
      expect(reached).toEqual(['move', 'move']);
      expect(tracker.stateOf(5)).toBe(to);
    },
  );

  it('stops the move of an orphan from agent:running, which records no attempt of this step', async () => {
    const { reached, tracker, scoped } = setup();
    tracker.issue(5).labels = ['ready-for-agent', 'agent:running'];
    tracker.issue(PINNED).labels = [PAUSE_LABEL];

    await expect(
      scoped.tracker.move(5, 'agent:running', 'needs-decision', 'Se interrumpió.'),
    ).rejects.toBeInstanceOf(BrakeError);
    expect(reached).toEqual([]);
  });

  it('checks the brake on demand for the step', async () => {
    const { tracker, scoped } = setup();
    await scoped.checkBrake?.();
    tracker.issue(5).labels.push(PAUSE_LABEL);
    await expect(scoped.checkBrake?.()).rejects.toBeInstanceOf(BrakeError);
  });

  it('stops the move from agent:review back to agent:queued', async () => {
    const { reached, tracker, scoped } = setup();
    tracker.issue(5).labels = ['ready-for-agent', 'agent:review'];
    tracker.issue(PINNED).labels = [PAUSE_LABEL];

    await expect(
      scoped.tracker.move(5, 'agent:review', 'agent:queued', 'Reanudo.'),
    ).rejects.toBeInstanceOf(BrakeError);
    expect(reached).toEqual([]);
  });

  it('lets reads through with the brake on, the check that the pull request merged too', async () => {
    const { reached, tracker, scoped } = setup();
    const { number } = await tracker.openPullRequest({
      ticket: 5,
      branch: 'agent/5-x',
      base: 'develop',
      title: 't',
      body: 'b',
    });
    reached.length = 0;
    tracker.issue(PINNED).labels = [PAUSE_LABEL];

    await scoped.repository.fetchBase();
    await scoped.repository.standing('sha');
    await scoped.repository.branchTip(5, 'agent/5-x');
    await scoped.tracker.merge(number, 'sha');
    expect((await scoped.tracker.get(5)).number).toBe(5);
    expect(reached).toEqual(['fetchBase', 'standing', 'branchTip', 'merge']);
  });

  it('names the issue that carries the brake', async () => {
    const { tracker, scoped } = setup();
    tracker.issue(PINNED).labels = [PAUSE_LABEL];
    await expect(scoped.repository.push('b', 's')).rejects.toMatchObject({ issue: PINNED });

    tracker.issue(PINNED).labels = [];
    tracker.issue(5).labels.push(PAUSE_LABEL);
    await expect(scoped.repository.push('b', 's')).rejects.toMatchObject({ issue: 5 });
  });
});

describe('the brake in other case (jhancarlosmj/conductor#65)', () => {
  it('stops a write when the pinned issue or the ticket carries it with other capitals', async () => {
    const { reached, tracker, scoped } = setup();
    tracker.issue(PINNED).labels = ['Conductor:Paused'];
    await expect(scoped.repository.push('b', 's')).rejects.toMatchObject({ issue: PINNED });

    tracker.issue(PINNED).labels = [];
    tracker.issue(5).labels.push('CONDUCTOR:PAUSED');
    await expect(scoped.repository.push('b', 's')).rejects.toMatchObject({ issue: 5 });
    expect(reached).toEqual([]);
  });
});

describe('the brake during a run (jhancarlosmj/conductor#66)', () => {
  /** A runner whose every run waits until its signal fires, and rejects with its reason. */
  const waitingRunner = (signals: (AbortSignal | undefined)[]): AgentRunner => {
    const wait = (given: { signal?: AbortSignal }) => {
      signals.push(given.signal);
      return new Promise<never>((_, reject) => {
        given.signal?.addEventListener('abort', () => reject(given.signal?.reason));
      });
    };
    return { run: wait, resume: wait, review: wait, screenWalk: wait };
  };

  const runs: Record<string, (deps: TickDeps) => Promise<unknown>> = {
    run: (d) => d.runner.run({ ticket: 5, branch: 'agent/5-x', prompt: '' }),
    resume: (d) => d.runner.resume({ ticket: 5, branch: 'agent/5-x', sessionId: 's', prompt: '' }),
    review: writes['review']!,
    screenWalk: writes['screenWalk']!,
  };

  it.each(Object.keys(runs))(
    'aborts %s with the brake as soon as it comes on while the run goes on',
    async (name) => {
      const { tracker, deps } = setup();
      const signals: (AbortSignal | undefined)[] = [];
      const scoped = braked(
        { ...deps, runner: waitingRunner(signals) },
        new Brake(tracker, PINNED),
        5,
        {
          watchMs: 5,
        },
      );

      const running = runs[name]!(scoped);
      await vi.waitFor(() => expect(signals).toHaveLength(1));
      expect(signals[0]?.aborted).toBe(false);
      tracker.issue(5).labels.push(PAUSE_LABEL);

      await expect(running).rejects.toBeInstanceOf(BrakeError);
      expect(signals[0]?.aborted).toBe(true);
      expect(signals[0]?.reason).toBeInstanceOf(BrakeError);
    },
  );
});

describe('watchBrake', () => {
  it('fires its signal with the BrakeError the check throws, and stops checking once stopped', async () => {
    let checks = 0;
    const watch = watchBrake(
      async () => {
        checks++;
        if (checks === 3) throw new BrakeError(1);
      },
      { intervalMs: 1 },
    );
    await vi.waitFor(() => expect(watch.signal.aborted).toBe(true));
    expect(watch.signal.reason).toBeInstanceOf(BrakeError);
    watch.stop();
    const seen = checks;
    await new Promise((done) => setTimeout(done, 20));
    expect(checks).toBe(seen);
  });

  it('does not fire for a brake it could not read: the run goes on', async () => {
    let checks = 0;
    const watch = watchBrake(
      async () => {
        checks++;
        throw new Error('GitHub is down');
      },
      { intervalMs: 1 },
    );
    await vi.waitFor(() => expect(checks).toBeGreaterThan(2));
    expect(watch.signal.aborted).toBe(false);
    watch.stop();
  });
});
