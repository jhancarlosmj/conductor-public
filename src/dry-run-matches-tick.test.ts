// The dry run against the tick (jhancarlosmj/conductor#52): on one state of
// the tracker, the journal and the locks, the tickets the dry run says a tick
// would take a slot for, in its order and with the step it names, are what a
// tick starts in its first wave. The dry run decides on its own what the tick
// would do, and it parted ways with the tick twice (c3c62ed, 3e56424); no type
// or lint can see two modules make the same decision two ways, so this test
// runs both and compares. Each case changes only its own state: the locks live
// in folders of its own under the system's temporary folder, the tracker and
// the journal in memory. The issues the dry run says a tick would triage are
// those the tick puts needs-triage on (jhancarlosmj/conductor#58).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { expectMentionsOnlyWhenNeeded } from '../test/comment-mentions.ts';
import { agentClone } from '../test/agent-clone.ts';
import { isRead, isShort, type ActionsUsage } from './actions-minutes.ts';
import type { AgentOutcome, AgentRun, AgentRunner, ReviewRun } from './agent-runner.ts';
import { slotsOf, type ProjectConfig } from './config.ts';
import { dryRun, heldLocks, type DryRunReport, type DryRunTicket } from './dry-run.ts';
import type { HostSlots } from './host-slots.ts';
import { MemoryJournal } from './journal.ts';
import { FileLocks, hostSlotLock, slotLock, ticketLock, type Locks, type Release } from './lock.ts';
import type { Repository } from './repository.ts';
import { tick, type TickReport } from './tick.ts';
import { queueOf } from './tick-order.ts';
import { PAUSE_LABEL } from './brake.ts';
import { MemoryTracker } from './trackers/memory.ts';
import { issueDigest, MemoryTriageJournal } from './triage-journal.ts';
import type { TriageRunner } from './triage.ts';
import { testProject } from '../test/project-config.ts';

const PINNED = 99;
const AGENT_SHA = 'a1b2c3d4e5f6';
const POLICY = {
  protectedPaths: ['.conductor/**'],
  verdictReviewer: { prompt: '.claude/agents/release-reviewer.md', model: 'claude-test' },
};

const project: ProjectConfig = testProject({
  name: 'demo',
  tracker: { kind: 'github', repo: 'owner/demo' },
  clonePath: '/clones/demo',
  baseBranch: 'main',
  branchPrefix: 'agent/',
  readyLabel: 'ready-for-agent',
  trustedAuthors: ['jhancarlosmj'],
  policyPath: '.conductor/policy.json',
  pinnedIssue: PINNED,
  maxParallelTickets: 3,
  agent: { model: 'claude-test' },
});

/** The trackers of the test under way. */
const trackers: MemoryTracker[] = [];

// Every path a test takes is held to who its comments mention (jhancarlosmj/conductor#64).
afterEach(() => {
  for (const tracker of trackers.splice(0)) expectMentionsOnlyWhenNeeded(tracker);
});

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const tempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-dry-run-matches-tick-'));
  made.push(dir);
  return dir;
};

/**
 * Wait until `done` holds, or throw saying `what` never came once `ms` have
 * passed. The wait is on the condition: the limit only turns a hang into a
 * failure.
 */
const until = async (what: string, done: () => boolean, ms = 5_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`waited ${ms} ms for ${what}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

/** A promise every held step waits on, until `open`. */
class Gate {
  open!: () => void;
  readonly opened = new Promise<void>((resolve) => {
    this.open = resolve;
  });
}

/** What a tick's step did with its ticket, as far as the test sees it. */
type Action = 'launch' | 'verdict' | 'needs-decision';

/**
 * A sandbox that holds each agent and each reviewer until the gate opens,
 * recording what each ticket got: so every step of the tick's first wave
 * stays at work, holding its slots, while the test reads what the tick did.
 */
class HoldingRunner implements AgentRunner {
  private readonly gate: Gate;
  private readonly did: Map<number, Action>;

  constructor(gate: Gate, did: Map<number, Action>) {
    this.gate = gate;
    this.did = did;
  }

  async run(run: AgentRun): Promise<AgentOutcome> {
    this.did.set(run.ticket, 'launch');
    await this.gate.opened;
    return {
      completed: true,
      commits: [AGENT_SHA],
      sessionId: 'session-1',
      report: { proofs: [] },
    };
  }
  async resume(): Promise<AgentOutcome> {
    throw new Error('no case resumes an agent');
  }
  async review(review: ReviewRun): Promise<unknown> {
    this.did.set(review.ticket, 'verdict');
    await this.gate.opened;
    return { ticket: review.ticket, commit: review.sha, verdict: 'GO', reasons: ['Cumple.'] };
  }
  async screenWalk(): Promise<never> {
    throw new Error('no case walks screens');
  }
}

/** `locks`, calling `taken` with each name as it is taken and keeping the names held now. */
const watched = (locks: Locks, holding: Set<string>, taken: (name: string) => void): Locks => ({
  take: async (name) => {
    const release = await locks.take(name);
    if (!release) return null;
    holding.add(name);
    taken(name);
    const tracked: Release = async () => {
      holding.delete(name);
      await release();
    };
    return tracked;
  },
  hold: (name, use) => locks.hold(name, use),
});

interface Case {
  readonly config: ProjectConfig;
  readonly tracker: MemoryTracker;
  readonly journal: MemoryJournal;
  /** The tip of each ticket's branch, as its run clone holds it. */
  readonly tips: Map<number, string>;
  /** Where another tick of the project holds its locks. */
  readonly projectLocks: FileLocks;
  readonly projectLocksDir: string;
  readonly host?: { readonly slots: HostSlots; readonly locksDir: string };
  readonly actionsUsage?: ActionsUsage;
}

const setup = async ({
  config = project,
  hostCap,
  actionsUsage,
}: {
  config?: ProjectConfig;
  hostCap?: number;
  actionsUsage?: ActionsUsage;
} = {}): Promise<Case> => {
  const root = await tempDir();
  const tracker = new MemoryTracker('conductor');
  trackers.push(tracker);
  tracker.add({ number: PINNED });
  const projectLocksDir = join(root, 'project-locks');
  const hostLocksDir = join(root, 'host-locks');
  return {
    config,
    tracker,
    journal: new MemoryJournal(),
    tips: new Map(),
    projectLocks: new FileLocks(projectLocksDir),
    projectLocksDir,
    ...(hostCap
      ? {
          host: {
            slots: { cap: hostCap, locks: new FileLocks(hostLocksDir) },
            locksDir: hostLocksDir,
          },
        }
      : {}),
    ...(actionsUsage ? { actionsUsage } : {}),
  };
};

/** A ticket in agent:review whose agent ended on its commit, its branch at that commit. */
const inReview = async (at: Case, number: number): Promise<void> => {
  at.tracker.add({ number, labels: ['ready-for-agent', 'agent:review'] });
  await at.journal.record(number, {
    type: 'attempt',
    kind: 'launch',
    branch: `agent/${number}-x`,
    sessionId: 'session-1',
    sha: AGENT_SHA,
    completed: true,
    report: { proofs: [] },
    closingRequest: { criteria: [] },
  });
  at.tips.set(number, AGENT_SHA);
};

const ready = (at: Case, ...numbers: number[]): void => {
  for (const number of numbers) at.tracker.add({ number, labels: ['ready-for-agent'] });
};

/** The clone the tick reads: the agent's commit on top of the base, the policy on the base. */
const repositoryOf = (at: Case): Repository => ({
  ...agentClone([AGENT_SHA]),
  branchTip: async (ticket) => at.tips.get(ticket) ?? null,
  readFile: async (_, path) =>
    path === at.config.policyPath ? JSON.stringify(POLICY) : 'You are the release reviewer.',
});

const planOf = (at: Case): Promise<DryRunReport> =>
  dryRun({
    config: at.config,
    tracker: at.tracker,
    journal: at.journal,
    held: heldLocks(at.projectLocksDir),
    branchTip: async (ticket) => at.tips.get(ticket) ?? null,
    ...(at.actionsUsage ? { actionsUsage: at.actionsUsage } : {}),
    ...(at.host ? { host: { cap: at.host.slots.cap, held: heldLocks(at.host.locksDir) } } : {}),
  });

interface Wave {
  /** The tickets the tick took every slot for, in the order it took them. */
  readonly started: readonly number[];
  /** What the tick did with each ticket while its first wave held. */
  readonly did: ReadonlyMap<number, Action>;
  /** What the tick threw once it ended, if it threw. */
  readonly error?: unknown;
  /** What the tick reported once it ended, if it did not throw. */
  readonly report?: TickReport;
}

/**
 * Run a tick on `at` and read what it started in its first wave: every
 * ticket it took its slots for before it listed the tickets a second time.
 * The tick lists again only once it has started all it can, or ends when it
 * could start nothing. Each step is held where the test sees what it does: an
 * agent or a reviewer in the runner, a move to needs-decision in the tracker;
 * a step held nowhere ends and lets go of its ticket's lock. Then the gate
 * opens and the tick ends, whatever the waits did.
 *
 * The tick lists again every 0 ms here, where a real tick waits
 * RELIST_AFTER_MS. Once the gate opens, each listing leaves out the tickets
 * the tick has worked, as its last listing does: otherwise a step that ends at
 * once, such as a GO held for Actions minutes, is taken again on every
 * listing while the other steps end, and the tick lists in a loop as long as
 * they take, which under load came near the test's 5 s.
 */
const firstWaveOf = async (at: Case): Promise<Wave> => {
  const gate = new Gate();
  const did = new Map<number, Action>();
  const runner = new HoldingRunner(gate, did);
  const tickets = [...at.tracker.issues.keys()].filter((number) => number !== PINNED);
  const ticketOf = (name: string) => tickets.find((number) => ticketLock(number) === name);
  const holding = new Set<string>();
  const started: number[] = [];
  let lastTicket: number | undefined;
  // A ticket is started once it has its last slot: the host's with a host cap, else the project's.
  const lastSlot = at.host ? hostSlotLock : slotLock;
  const cap = at.host ? at.host.slots.cap : slotsOf(at.config);
  const lastSlots = new Set(Array.from({ length: cap }, (_, slot) => lastSlot(slot)));
  /** Every ticket the tick took the lock of. */
  const worked = new Set<number>();
  const taken = (name: string) => {
    const ticket = ticketOf(name);
    if (ticket !== undefined) {
      worked.add(ticket);
      lastTicket = ticket;
    } else if (lastSlots.has(name) && lastTicket !== undefined) started.push(lastTicket);
  };
  const locks = watched(at.projectLocks, holding, taken);
  const hostSlots = at.host && {
    cap: at.host.slots.cap,
    locks: watched(at.host.slots.locks, holding, taken),
  };

  let listings = 0;
  let opened = false;
  void gate.opened.then(() => (opened = true));
  const listLabelled = at.tracker.listLabelled.bind(at.tracker);
  at.tracker.listLabelled = async (label) => {
    listings++;
    const listed = await listLabelled(label);
    return opened ? listed.filter((ticket) => !worked.has(ticket.number)) : listed;
  };
  const move = at.tracker.move.bind(at.tracker);
  at.tracker.move = async (number, from, to, message, options) => {
    if (to === 'needs-decision') {
      did.set(number, 'needs-decision');
      await gate.opened;
    }
    return move(number, from, to, message, options);
  };

  let ended = false;
  let error: unknown;
  let report: TickReport | undefined;
  const ticking = tick(
    {
      config: at.config,
      tracker: at.tracker,
      runner,
      repository: repositoryOf(at),
      journal: at.journal,
      locks,
      ...(hostSlots ? { hostSlots } : {}),
      ...(at.actionsUsage ? { actionsUsage: at.actionsUsage } : {}),
    },
    // Listed again at once: the second listing is the sign the first wave is out.
    { relistAfterMs: 0 },
  ).then(
    (reported) => {
      ended = true;
      report = reported;
    },
    (thrown: unknown) => {
      ended = true;
      error = thrown;
    },
  );
  let wave: Omit<Wave, 'error'>;
  try {
    await until('the tick to list again or end', () => listings >= 2 || ended);
    const first = [...started];
    const reached = (ticket: number) => did.has(ticket) || !holding.has(ticketLock(ticket));
    await until('each step of the first wave to be held', () => ended || first.every(reached));
    wave = { started: first, did: new Map(did) };
  } finally {
    gate.open();
    await ticking;
  }
  return error === undefined ? { ...wave, ...(report ? { report } : {}) } : { ...wave, error };
};

/** The steps planned() names, each of which holds a slot of the tick. */
const STARTS: ReadonlySet<DryRunTicket['does']> = new Set([
  'checks',
  'no-sha',
  'closed',
  'criteria-changed',
  'tip-moved',
  'open-for-checks',
  'verdict',
  'launch',
  'answer',
  'no-answer',
  'hand-back',
  'no-hand-back-comments',
  'closing',
]);

/** What the test sees the tick do on a ticket the dry run gives `does`, if anything. */
const ACTION_OF: Partial<Record<DryRunTicket['does'], Action>> = {
  launch: 'launch',
  verdict: 'verdict',
  'no-sha': 'needs-decision',
  'tip-moved': 'needs-decision',
  'criteria-changed': 'needs-decision',
  'no-answer': 'needs-decision',
  'no-hand-back-comments': 'needs-decision',
};

const doing = (report: DryRunReport, does: string): number[] =>
  report.tickets.flatMap((planned) => (planned.does === does ? [planned.ticket] : []));

const list = (items: readonly string[]): string => (items.length ? items.join(', ') : 'none');

const step = (ticket: number, action: Action | undefined) =>
  `#${ticket} ${action ?? 'held nowhere'}`;

/**
 * Whether the dry run says `planned` takes a slot of the tick: a step it
 * names, or a ticket of the queue that is gone by its reread. The tick takes
 * that one a slot before it reads it again, and lets go of it once the reread
 * starts no step; a ticket gone off agent:queued or agent:running takes none.
 */
const takesSlot = (planned: DryRunTicket, queued: ReadonlySet<number>): boolean =>
  STARTS.has(planned.does) || (planned.does === 'gone' && queued.has(planned.ticket));

/** The dry run on `at`, then a tick on the same state, and the two compared. */
const expectSameStarts = async (at: Case): Promise<{ report: DryRunReport; wave: Wave }> => {
  const queued = new Set(
    queueOf(await at.tracker.listLabelled(at.config.readyLabel), at.config.readyLabel).map(
      (ticket) => ticket.number,
    ),
  );
  const report = await planOf(at);
  const planned = report.tickets.filter((ticket) => takesSlot(ticket, queued));
  const wave = await firstWaveOf(at);
  const tickError = wave.error;
  const failed = tickError === undefined ? '' : `; the tick threw: ${String(tickError)}`;

  const wouldLaunch = doing(report, 'launch').map((ticket) => `#${ticket}`);
  const launched = wave.started
    .filter((ticket) => wave.did.get(ticket) === 'launch')
    .map((ticket) => `#${ticket}`);
  expect(
    launched,
    `the tick launched ${list(launched)}, while the dry run would launch ${list(wouldLaunch)}${failed}`,
  ).toEqual(wouldLaunch);

  const wouldDo = planned.map((ticket) => step(ticket.ticket, ACTION_OF[ticket.does]));
  const did = wave.started.map((ticket) => step(ticket, wave.did.get(ticket)));
  expect(
    did,
    `the tick started ${list(did)}, while the dry run would start ${list(wouldDo)}${failed}`,
  ).toEqual(wouldDo);
  expect(tickError, `the tick threw: ${String(tickError)}`).toBeUndefined();
  return { report, wave };
};

describe('the dry run starts what the tick starts (#52)', () => {
  it('ready tickets, with the project slots another tick of the project leaves free', async () => {
    const at = await setup();
    ready(at, 7, 8, 9);
    // Another tick of the project holds one of its three slots.
    const other = await at.projectLocks.take(slotLock(0));
    expect(other).not.toBeNull();
    try {
      const { report } = await expectSameStarts(at);

      expect(doing(report, 'launch')).toEqual([7, 8]);
    } finally {
      await other?.();
    }
  });

  it('the host cap, with one host slot held by another project (c3c62ed)', async () => {
    const at = await setup({ hostCap: 2 });
    ready(at, 7, 8, 9);
    // Another project's tick holds one of the host's two slots.
    const otherProject = await at.host?.slots.locks.take(hostSlotLock(0));
    expect(otherProject).toBeTruthy();
    try {
      const { report } = await expectSameStarts(at);

      expect(doing(report, 'launch')).toEqual([7]);
    } finally {
      await otherProject?.();
    }
  });

  it('labels in other case, as GitHub keeps them: the ready label, a state and the brake (jhancarlosmj/conductor#65)', async () => {
    const at = await setup();
    at.tracker.add({ number: 7, labels: ['Ready-For-Agent'] });
    at.tracker.add({ number: 8, labels: ['READY-FOR-AGENT', 'Needs-Decision'] });
    at.tracker.add({ number: 9, labels: ['Ready-For-Agent', 'Conductor:Paused'] });

    const { report } = await expectSameStarts(at);

    expect(doing(report, 'launch')).toEqual([7]);
    expect(report.tickets).toContainEqual({
      ticket: 8,
      does: 'waits-for-person',
      state: 'needs-decision',
    });
    expect(doing(report, 'braked')).toEqual([9]);
  });

  it('the global brake in other case on the pinned issue: nothing starts (jhancarlosmj/conductor#65)', async () => {
    const at = await setup();
    at.tracker.issue(PINNED).labels = ['Conductor:Paused'];
    ready(at, 7);

    const { report } = await expectSameStarts(at);

    expect(doing(report, 'launch')).toEqual([]);
  });

  it('a ticket in agent:review goes first, and gets the step the review gives it (3e56424)', async () => {
    const at = await setup({ config: { ...project, maxParallelTickets: 2 } });
    ready(at, 7, 8);
    // Its branch moved off the agent's commit: the review hands it to a person, with no verdict.
    await inReview(at, 6);
    at.tips.set(6, 'b2c3d4e5f6a1');

    const { report } = await expectSameStarts(at);

    expect(report.tickets.slice(0, 3)).toEqual([
      { ticket: 6, does: 'tip-moved' },
      { ticket: 7, does: 'launch' },
      { ticket: 8, does: 'waits-for-slot' },
    ]);
  });

  it('a ready ticket a person closed after the listing: no launch, and no step on it (jhancarlosmj/conductor#54)', async () => {
    const at = await setup();
    ready(at, 7, 8, 9);
    // A person closed ticket 7, and every listing is too old to know it.
    const closed = at.tracker.issue(7);
    closed.open = false;
    const listLabelled = at.tracker.listLabelled.bind(at.tracker);
    at.tracker.listLabelled = async (label) => {
      closed.open = true;
      try {
        return await listLabelled(label);
      } finally {
        closed.open = false;
      }
    };

    const { report } = await expectSameStarts(at);

    expect(report.tickets.slice(0, 3)).toEqual([
      { ticket: 7, does: 'gone' },
      { ticket: 8, does: 'launch' },
      { ticket: 9, does: 'launch' },
    ]);
  });

  it('a merged ready ticket a person closed after the listing still gets its closing (jhancarlosmj/conductor#54)', async () => {
    const at = await setup();
    ready(at, 6, 7);
    // Handed back as ready after the merge, then closed once every listing was made.
    await inReview(at, 6);
    at.tracker.issue(6).labels = ['ready-for-agent'];
    await at.journal.record(6, { type: 'verdict', sha: AGENT_SHA, verdict: 'GO', reasons: [] });
    await at.journal.record(6, { type: 'pull-request', number: 40, sha: AGENT_SHA });
    await at.journal.record(6, { type: 'merged', sha: AGENT_SHA });
    const closed = at.tracker.issue(6);
    closed.open = false;
    const listLabelled = at.tracker.listLabelled.bind(at.tracker);
    at.tracker.listLabelled = async (label) => {
      closed.open = true;
      try {
        return await listLabelled(label);
      } finally {
        closed.open = false;
      }
    };

    const { report } = await expectSameStarts(at);

    expect(report.tickets.slice(0, 2)).toEqual([
      { ticket: 6, does: 'closing' },
      { ticket: 7, does: 'launch' },
    ]);
  });

  it('a GO the dry run says would wait for Actions minutes is one the tick holds (jhancarlosmj/conductor#55)', async () => {
    const usage: ActionsUsage = { minutesUsed: async () => ({ minutes: 100, unknownSkus: [] }) };
    const at = await setup({
      // A slot for each ticket: a held GO frees its slot at once, and a ticket
      // waiting for one would take it in the same wave.
      config: { ...project, maxParallelTickets: 4, actionsMinutes: { budget: 100, reserve: 10 } },
      actionsUsage: usage,
    });
    ready(at, 7, 8);
    // A commit not reviewed yet: the reviewer the case runs says GO.
    await inReview(at, 5);
    // A GO that stands, its pull request not open yet.
    await inReview(at, 6);
    await at.journal.record(6, { type: 'verdict', sha: AGENT_SHA, verdict: 'GO', reasons: [] });

    const { report, wave } = await expectSameStarts(at);

    // Each wait holds on a condition the case meets: the clone keeps the agent's
    // commit on top of the base, and the reviewer says GO.
    const wouldWait = report.tickets.flatMap((planned) =>
      'waitsForMinutes' in planned && planned.waitsForMinutes ? [planned.ticket] : [],
    );
    const minutes = report.actionsMinutes;
    expect(isRead(minutes) && isShort(minutes)).toBe(true);
    expect(
      wave.report?.heldForMinutes ?? [],
      `the tick held ${list((wave.report?.heldForMinutes ?? []).map((t) => `#${t}`))} for minutes, while the dry run would hold ${list(wouldWait.map((t) => `#${t}`))}`,
    ).toEqual(wouldWait);
    expect(wouldWait).toEqual([5, 6]);
    expect(at.tracker.pullRequests).toEqual([]);
  });
});

/** A triage model that proposes an agent ticket for every issue it reads. */
const proposing: TriageRunner = {
  triage: async ({ issue }) => ({
    issue,
    label: 'ready-for-agent',
    reason: 'Tiene criterios de aceptación que un agente puede comprobar.',
  }),
};

describe('the dry run triages what the tick triages (jhancarlosmj/conductor#58)', () => {
  it('the issues it says a tick would triage are those the tick puts needs-triage on', async () => {
    const at = await setup({ config: { ...project, triage: { model: 'triage-model' } } });
    const triageJournal = new MemoryTriageJournal();
    const proposal = (number: number) =>
      ({
        type: 'proposal',
        label: 'ready-for-agent',
        reason: 'Ya propuesta.',
        title: `Ticket ${number}`,
        digest: issueDigest(`Ticket ${number}`, ''),
      }) as const;
    at.tracker.add({ number: 1 });
    at.tracker.add({ number: 2, labels: ['bug'] });
    // Its proposal stands and was labelled; a person took needs-triage off.
    at.tracker.add({ number: 3 });
    await triageJournal.record(3, proposal(3));
    await triageJournal.record(3, { type: 'labelled', digest: proposal(3).digest });
    // Its proposal is posted, and the tracker refused needs-triage.
    at.tracker.add({ number: 4 });
    await triageJournal.record(4, proposal(4));
    // A proposal on a body since changed.
    at.tracker.add({ number: 5, body: 'Con criterios nuevos.' });
    await triageJournal.record(5, proposal(5));
    at.tracker.add({ number: 6, labels: [PAUSE_LABEL] });
    at.tracker.add({ number: 7, labels: ['needs-triage'] });
    for (let number = 11; number <= 19; number++) at.tracker.add({ number });

    const plan = await dryRun({
      config: at.config,
      tracker: at.tracker,
      journal: at.journal,
      held: heldLocks(at.projectLocksDir),
      branchTip: async () => null,
      triage: { tracker: at.tracker, journal: triageJournal },
    });
    const report = await tick({
      config: at.config,
      tracker: at.tracker,
      runner: new HoldingRunner(new Gate(), new Map()),
      repository: repositoryOf(at),
      journal: at.journal,
      locks: at.projectLocks,
      triage: { tracker: at.tracker, runner: proposing, journal: triageJournal },
    });

    const triage = plan.triage;
    const wouldLabel = (triage?.taken ?? []).flatMap(({ issue, does }) =>
      does === 'braked' ? [] : [issue],
    );
    const labelled = at.tracker.labelsAdded.flatMap(({ issue, label }) =>
      label === 'needs-triage' ? [issue] : [],
    );
    expect(
      labelled,
      `the tick put needs-triage on ${list(labelled.map((n) => `#${n}`))}, while the dry run would on ${list(wouldLabel.map((n) => `#${n}`))}`,
    ).toEqual(wouldLabel);
    expect(wouldLabel).toEqual([1, 2, 4, 5, 11, 12, 13, 14, 15]);
    const braked = (triage?.taken ?? []).flatMap(({ issue, does }) =>
      does === 'braked' ? [issue] : [],
    );
    const carriesBrake = `it carries ${PAUSE_LABEL}`;
    const leftBraked = (report.triage?.left ?? []).flatMap(({ issue, why }) =>
      why === carriesBrake ? [issue] : [],
    );
    expect(
      leftBraked,
      `the tick left ${list(leftBraked.map((n) => `#${n}`))} for their brake, while the dry run would leave ${list(braked.map((n) => `#${n}`))}`,
    ).toEqual(braked);
    expect(braked).toEqual([6]);
    // Anything else the tick left is a failure of this case, said as what it is.
    expect(report.triage?.left.filter(({ why }) => why !== carriesBrake)).toEqual([]);
    expect(report.triage?.unchanged).toEqual(triage?.unchanged);
    expect(report.triage?.waiting).toEqual(triage?.waiting);
    expect(triage?.waiting).toEqual([16, 17, 18, 19]);
  });
});
