// The agent's question through tick(): asked on a launch, then the
// ticket handed back with an answer, without one, or under the brake. The
// tracker and the journal are in memory and the sandbox is scripted.
import { agentClone } from '../test/agent-clone.ts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expectMentionsOnlyWhenNeeded } from '../test/comment-mentions.ts';
import { QUESTION } from '../test/question-fixture.ts';
import { ScriptedRunner } from '../test/scripted-runner.ts';
import type { AgentOutcome } from './agent-runner.ts';
import { PAUSE_LABEL } from './brake.ts';
import type { ProjectConfig } from './config.ts';
import { MemoryJournal } from './journal.ts';
import { tick } from './tick.ts';
import { MemoryTracker } from './trackers/memory.ts';
import { testProject } from '../test/project-config.ts';

const PINNED = 99;
const READY = 'ready-for-agent';

const config: ProjectConfig = testProject({
  name: 'demo',
  tracker: { kind: 'github', repo: 'owner/demo' },
  clonePath: '/clones/demo',
  baseBranch: 'develop',
  branchPrefix: 'agent/',
  readyLabel: READY,
  // The Conductor comments as `conductor`, which is also a trusted author.
  trustedAuthors: ['jhancarlosmj', 'conductor'],
  policyPath: '.conductor/policy.json',
  pinnedIssue: PINNED,
  agent: { model: 'claude-test' },
});

const asks: AgentOutcome = {
  completed: false,
  commits: ['a1b2c3d4e5f6a1b2'],
  sessionId: 'session-1',
  question: QUESTION,
};

const finished: AgentOutcome = {
  completed: true,
  commits: ['0123456789abcdef'],
  sessionId: 'session-1',
  report: { proofs: [] },
};

let tracker: MemoryTracker;
let runner: ScriptedRunner;
let journal: MemoryJournal;
/** The journal's clock; a test moves it on for a run it records later. */
let now: string;
const run = () =>
  tick({
    config,
    tracker,
    runner,
    repository: agentClone(['a1b2c3d4e5f6a1b2', '0123456789abcdef']),
    journal,
  });

/** A person writes on a ticket, after the Conductor's comments. */
const comment = (author: string, body: string, number = 5) =>
  tracker.issue(number).comments.push({ author, body, createdAt: '2026-12-11T10:00:00Z' });

/** A person hands a ticket back by removing its label. */
const handBack = (number = 5) => {
  tracker.issue(number).labels = [READY];
};

/** The last comment on a ticket. */
const lastComment = (number: number) => tracker.issue(number).comments.at(-1)?.body ?? '';

// Every path a test takes is held to who its comments mention (jhancarlosmj/conductor#64).
afterEach(() => expectMentionsOnlyWhenNeeded(tracker));

beforeEach(async () => {
  tracker = new MemoryTracker('conductor');
  tracker.add({ number: PINNED });
  tracker.add({ number: 5, title: 'Añadir el saludo', labels: [READY] });
  runner = new ScriptedRunner(
    () => asks,
    () => finished,
    () => {
      throw new Error('this suite never reviews');
    },
  );
  // Between the move to agent:running (09:02) and the one to needs-decision (09:03).
  now = '2026-12-11T09:02:30.000Z';
  journal = new MemoryJournal(() => now);

  expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'needs-decision' }] });
});

describe('a question asked on a launch', () => {
  it('posts the question and leaves the other tickets to go on', async () => {
    expect(tracker.issue(5).comments.at(-1)?.body).toContain(QUESTION.question);

    tracker.add({ number: 6, labels: [READY] });
    runner.onRun = () => finished;
    expect(await run()).toEqual({ moved: [{ ticket: 6, state: 'agent:review' }] });
  });
});

describe('a question that ends a launch', () => {
  beforeEach(() => {
    tracker.add({ number: 6, title: 'Añadir la despedida', labels: [READY] });
  });

  it('counts even with the completion signal', async () => {
    runner.onRun = () => ({ ...finished, question: QUESTION });

    expect(await run()).toEqual({ moved: [{ ticket: 6, state: 'needs-decision' }] });
    expect(tracker.movedTo(6)).toEqual(['agent:queued', 'agent:running', 'needs-decision']);
    expect(lastComment(6)).toContain(QUESTION.question);
    expect((await journal.read(6))?.question).toMatchObject(QUESTION);
  });

  it('outside its schema counts as no completion signal, and a hand-back resumes the session, as with no question (jhancarlosmj/conductor#31)', async () => {
    runner.onRun = () => ({ ...finished, question: { question: '¿A o B?' } });

    expect(await run()).toEqual({ moved: [{ ticket: 6, state: 'needs-decision' }] });
    expect(lastComment(6)).toContain('sin la señal de completado');
    expect(await journal.read(6)).not.toHaveProperty('question');

    comment('jhancarlosmj', 'Elige A.', 6);
    handBack(6);
    expect(await run()).toEqual({ moved: [{ ticket: 6, state: 'agent:review' }] });
    expect(runner.runs.filter((r) => r.ticket === 6)).toHaveLength(1);
    expect(runner.resumes.filter((r) => r.ticket === 6)).toHaveLength(1);
  });

  it('without commits, then a resume without commits either, waits in needs-decision', async () => {
    runner.onRun = () => ({ ...asks, commits: [] });
    runner.onResume = () => ({ ...finished, commits: [] });
    await run();
    comment('jhancarlosmj', 'En español.', 6);
    handBack(6);

    expect(await run()).toEqual({ moved: [{ ticket: 6, state: 'needs-decision' }] });
    expect(runner.resumes).toHaveLength(1);
    expect(lastComment(6)).toContain('sin ningún commit');
  });

  it('recorded by a tick that died before posting it, is shown when the ticket comes back unanswered', async () => {
    runner.onRun = () => ({ ...asks, question: { ...QUESTION, question: '¿Y la despedida?' } });
    const move = tracker.move.bind(tracker);
    tracker.move = async (number, from, to, message) => {
      if (number === 6 && to === 'needs-decision') throw new Error('the tick died');
      return move(number, from, to, message);
    };
    await expect(run()).rejects.toThrow('the tick died');
    tracker.move = move;
    expect(tracker.stateOf(6)).toBe('agent:running');

    // The next tick takes it for an orphan; the person hands it back without having seen it.
    expect(await run()).toEqual({ moved: [] });
    expect(tracker.stateOf(6)).toBe('needs-decision');
    handBack(6);

    expect(await run()).toEqual({ moved: [{ ticket: 6, state: 'needs-decision' }] });
    expect(lastComment(6)).toContain('Sin respuesta');
    expect(lastComment(6)).toContain('**Pregunta:** ¿Y la despedida?');
    expect(lastComment(6)).toContain(`**Recomendación:** ${QUESTION.recommendation}`);
    expect(runner.resumes).toEqual([]);
  });
});

describe('a question under the brake', () => {
  it('put on while the agent runs, is still posted and recorded, since its move ends the attempt', async () => {
    tracker.add({ number: 6, labels: [READY] });
    runner.onRun = () => {
      tracker.issue(PINNED).labels = [PAUSE_LABEL];
      return asks;
    };

    expect(await run()).toEqual({ moved: [{ ticket: 6, state: 'needs-decision' }] });
    expect(tracker.issue(6).comments.at(-1)?.body).toContain(QUESTION.question);
    expect((await journal.read(6))?.question).toMatchObject(QUESTION);
  });
});

describe('a ticket handed back with its question open', () => {
  it('resumes the session that asked with the comments written after the question', async () => {
    comment('jhancarlosmj', 'En español.');
    handBack();

    expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'agent:review' }] });

    expect(runner.runs).toHaveLength(1);
    expect(runner.resumes).toEqual([
      expect.objectContaining({
        ticket: 5,
        branch: 'agent/5-anadir-el-saludo',
        sessionId: 'session-1',
      }),
    ]);
    const prompt = runner.resumes[0]?.prompt ?? '';
    const answer = prompt.slice(prompt.indexOf('<answer>'));
    expect(answer).toContain('--- comment by jhancarlosmj at 2026-12-11T10:00:00Z\nEn español.');
    // The Conductor's own comment with the question, on a trusted login, is no answer.
    expect(answer).not.toContain(QUESTION.recommendation);
    const record = await journal.read(5);
    expect(record).not.toHaveProperty('question');
    expect(record).toMatchObject({ failures: 0, sha: '0123456789abcdef' });
  });

  it.each([
    ['no comment', () => undefined],
    ["another person's comment", () => comment('stranger', 'Elige inglés.')],
    ["a comment of the Conductor's", () => comment('conductor', 'Elige inglés.')],
  ])(
    'with %s since the question, puts it back in needs-decision and runs nothing',
    async (_, write) => {
      write();
      handBack();

      expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'needs-decision' }] });

      expect(tracker.issue(5).comments.at(-1)?.body).toContain(
        'Sin respuesta: contesta y quita la etiqueta.',
      );
      expect(runner.runs).toHaveLength(1);
      expect(runner.resumes).toEqual([]);
      expect((await journal.read(5))?.question).toMatchObject(QUESTION);
    },
  );

  it('under a brake put on before the resume, resumes nothing and keeps the question for the next tick', async () => {
    comment('jhancarlosmj', 'En español.');
    handBack();
    // The brake comes on after the tick read it, at its start and before the
    // ticket starts: the move to agent:queued sees it.
    const get = tracker.get.bind(tracker);
    let reads = 0;
    tracker.get = async (number) => {
      if (number === PINNED && ++reads === 3) tracker.issue(PINNED).labels = [PAUSE_LABEL];
      return get(number);
    };

    expect(await run()).toEqual({ moved: [], braked: [5] });
    expect(runner.resumes).toEqual([]);
    expect(tracker.stateOf(5)).toBeNull();
    expect((await journal.read(5))?.question).toMatchObject(QUESTION);

    tracker.issue(PINNED).labels = [];
    expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'agent:review' }] });
    expect(runner.resumes).toHaveLength(1);
  });
});

describe('a ticket handed back with no question open (jhancarlosmj/conductor#31)', () => {
  /** Ticket 5 asked, was answered, and waits again with the agent's commit and no question open. */
  const answeredAndHeld = async () => {
    comment('jhancarlosmj', 'En español.');
    handBack();
    // The resume that took the answer ends after it, as on a real host.
    now = '2026-12-11T10:30:00.000Z';
    await run();
    tracker.issue(5).labels = [READY, 'needs-decision'];
    tracker.issue(5).comments.push({
      author: 'conductor',
      body: 'Espera a una persona.',
      createdAt: '2026-12-11T11:00:00Z',
    });
  };

  it("resumes the agent's session with the comments since its last run, never a new launch", async () => {
    await answeredAndHeld();
    tracker.issue(5).comments.push({
      author: 'jhancarlosmj',
      body: 'Sigue así.',
      createdAt: '2026-12-11T12:00:00Z',
    });
    handBack();

    expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'agent:review' }] });
    expect(runner.runs).toHaveLength(1);
    expect(runner.resumes).toHaveLength(2);
    expect(runner.resumes[1]?.prompt).toContain('Sigue así.');
    expect(runner.resumes[1]?.prompt).not.toContain('En español.');
  });

  it('with no comment since, runs nothing and waits again', async () => {
    await answeredAndHeld();
    handBack();

    expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'needs-decision' }] });
    expect(runner.runs).toHaveLength(1);
    expect(runner.resumes).toHaveLength(1);
    expect(lastComment(5)).toContain('Sin comentarios');
  });
});
