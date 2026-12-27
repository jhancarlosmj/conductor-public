// An attempt from agent:queued to agent:review or needs-decision, on its own:
// the tracker and the journal are in memory, the sandbox is scripted and the
// clone only lists the agent's commits that the base lacks. A project with services runs
// it through a ServicedRunner, whose services are recorded.
import { homedir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CALL, expectMentionsOnlyWhenNeeded } from '../test/comment-mentions.ts';
import { agentClone, BASE_SHA } from '../test/agent-clone.ts';
import { RECORDED_POSTGRES, RecordingServices } from '../test/recording-services.ts';
import { ScriptedRunner } from '../test/scripted-runner.ts';
import type { AgentOutcome, AgentRunner } from './agent-runner.ts';
import {
  asking,
  attempt,
  MAX_AGENT_MESSAGE_CHARS,
  resumable,
  type AskingRecord,
  type ResumableRecord,
} from './attempt.ts';
import type { ProjectConfig } from './config.ts';
import { MemoryJournal } from './journal.ts';
import type { Repository } from './repository.ts';
import { TicketMoves } from './moves.ts';
import { COMPLETION_SIGNAL } from './prompt.ts';
import { IgnoredFileError } from './ignored-files.ts';
import { ToolchainError } from './toolchains.ts';
import { ServicedRunner } from './serviced-runner.ts';
import { MemoryTracker } from './trackers/memory.ts';
import type { AnswerComment } from './question.ts';
import { QUESTION } from '../test/question-fixture.ts';
import { testProject } from '../test/project-config.ts';

const config: ProjectConfig = testProject({
  name: 'demo',
  tracker: { kind: 'github', repo: 'owner/demo' },
  clonePath: '/clones/demo',
  baseBranch: 'develop',
  branchPrefix: 'agent/',
  readyLabel: 'ready-for-agent',
  trustedAuthors: ['conductor'],
  policyPath: '.conductor/policy.json',
  pinnedIssue: 99,
  agent: { model: 'claude-test' },
});

const BRANCH = 'agent/5';

const finished: AgentOutcome = {
  completed: true,
  commits: ['a1b2c3d4e5f6a1b2', 'f6e5d4c3b2a1f6e5'],
  sessionId: 'session-1',
  report: { proofs: [] },
};

const AT = '2026-12-11T08:00:00.000Z';

let tracker: MemoryTracker;
let journal: MemoryJournal;
let runner: ScriptedRunner;
/** The runner the attempt sees: the scripted sandbox, unless a test wraps it. */
let agentRunner: AgentRunner;
/** The clone the attempt sees: its base lacks every commit the suite's agent makes, unless a test says. */
let clone: Repository;

const unexpected = () => {
  throw new Error('not expected in this test');
};

// Every path a test takes is held to who its comments mention (jhancarlosmj/conductor#64).
afterEach(() => expectMentionsOnlyWhenNeeded(tracker));

beforeEach(() => {
  tracker = new MemoryTracker('conductor');
  journal = new MemoryJournal(() => AT);
  runner = new ScriptedRunner(
    () => finished,
    () => finished,
    unexpected,
  );
  agentRunner = runner;
  clone = agentClone(['a1b2c3d4e5f6a1b2', 'f6e5d4c3b2a1f6e5', '0123456789abcdef']);
  tracker.add({ number: 5, title: 'Añadir el saludo', labels: ['ready-for-agent'] });
});

type Kind =
  | { kind: 'launch' }
  | { kind: 'resume'; record: ResumableRecord; reasons: Reasons }
  | { kind: 'answer'; record: AskingRecord; answer: AnswerComment[] }
  | { kind: 'hand-back'; record: ResumableRecord; answer: AnswerComment[] };
type Reasons = { summary: string; reasons: string[] };

const run = async (kind: Kind, from: 'agent:review' | null = null, project = config) => {
  if (from) tracker.issue(5).labels.push(from);
  return attempt(
    { config: project, tracker, runner: agentRunner, repository: clone, journal },
    {
      ticket: await tracker.get(5),
      moves: new TicketMoves({ config: project, tracker }, 5, from),
      queueReason: 'Motivo de la cola.',
      ...kind,
    },
  );
};

const comments = () =>
  tracker
    .issue(5)
    .comments.filter((comment) => comment.author === 'conductor')
    .map((comment) => comment.body);

/** Journal a ticket the agent finished once, with a STOP against it, and return its record. */
const reviewed = async (): Promise<ResumableRecord> => {
  await journal.record(5, {
    type: 'attempt',
    kind: 'launch',
    branch: BRANCH,
    sessionId: 'session-1',
    sha: 'f6e5d4c3b2a1f6e5',
    completed: true,
    report: { proofs: ['old'] },
    closingRequest: { criteria: [] },
  });
  await journal.record(5, {
    type: 'verdict',
    sha: 'f6e5d4c3b2a1f6e5',
    verdict: 'STOP',
    reasons: ['Motivo.'],
  });
  const record = await journal.record(5, { type: 'failure', summary: 'STOP', reasons: ['M.'] });
  if (!resumable(record)) throw new Error('the record has no session');
  return record;
};
const resume = async (): Promise<Kind> => ({
  kind: 'resume',
  record: await reviewed(),
  reasons: { summary: 'The release reviewer returned STOP.', reasons: ['Falta un test.'] },
});

describe('a launch', () => {
  it('runs the agent on a new branch and takes the ticket to review', async () => {
    expect(await run({ kind: 'launch' })).toEqual({ ticket: 5, state: 'agent:review' });

    expect(tracker.movedTo(5)).toEqual(['agent:queued', 'agent:running', 'agent:review']);
    expect(comments()[0]).toContain('Motivo de la cola.');
    expect(comments()[1]).toContain(`\`${BRANCH}\``);
    expect(comments()[1]).toContain('`origin/develop`');
    expect(comments()[2]).toContain('2 commit(s) nuevo(s)');
    expect(comments()[2]).toContain('a1b2c3d4e5f6');
    expect(comments()[2]).toContain('f6e5d4c3b2a1');
    expect(comments()[2]).toContain('session-1');
    expect(runner.runs).toEqual([expect.objectContaining({ ticket: 5, branch: BRANCH })]);
    expect(await journal.read(5)).toEqual({
      branch: BRANCH,
      sessionId: 'session-1',
      sha: 'f6e5d4c3b2a1f6e5',
      failures: 0,
      verdicts: [],
      pathReviews: [],
      attempts: [
        {
          at: AT,
          kind: 'launch',
          sessionId: 'session-1',
          sha: 'f6e5d4c3b2a1f6e5',
          completed: true,
        },
      ],
      report: { proofs: [] },
      closingRequest: { criteria: [] },
    });
  });

  it('moves the ticket to needs-decision when the agent ends without the completion signal', async () => {
    runner.onRun = () => ({ ...finished, completed: false });

    expect(await run({ kind: 'launch' })).toEqual({ ticket: 5, state: 'needs-decision' });
    expect(comments().at(-1)).toContain('sin la señal de completado');
    expect(comments().at(-1)).toContain('session-1');
    expect((await journal.read(5))?.attempts?.at(-1)?.completed).toBe(false);
  });

  it('says the agent stopped at its turn limit, and keeps its session and commit for a resume (Sandcastle 0.20.0)', async () => {
    runner.onRun = () => ({ ...finished, completed: false, turnLimit: true });

    expect(await run({ kind: 'launch' })).toEqual({ ticket: 5, state: 'needs-decision' });
    expect(comments().at(-1)).toContain('límite de turnos (`maxTurns`)');
    expect(comments().at(-1)).toContain('session-1');
    const attempt = (await journal.read(5))?.attempts?.at(-1);
    expect(attempt).toMatchObject({ completed: false, sessionId: 'session-1' });
    expect(attempt?.sha).toBeDefined();
  });

  it('moves the ticket to needs-decision when the agent ends without a commit', async () => {
    runner.onRun = () => ({ ...finished, commits: [] });

    expect(await run({ kind: 'launch' })).toEqual({ ticket: 5, state: 'needs-decision' });
    expect(comments().at(-1)).toContain('sin ningún commit');
    expect((await journal.read(5))?.sha).toBeUndefined();
  });

  it('quotes what the agent said when it ends without a commit, so its answer is not lost (jhancarlosmj/conductor#31)', async () => {
    runner.onRun = () => ({
      ...finished,
      commits: [],
      finalMessage: 'Recomiendo fusionar la rama tal como está: `afec3ce` ya hace lo que pide.',
    });

    await run({ kind: 'launch' });

    expect(comments().at(-1)).toContain('sin ningún commit');
    expect(comments().at(-1)).toContain(
      '```\nRecomiendo fusionar la rama tal como está: `afec3ce` ya hace lo que pide.\n```',
    );
  });

  it('launches again on the branch the journal names, whatever a first launch would name it today', async () => {
    const earlier = 'agent/5-anadir-el-saludo';
    await journal.record(5, {
      type: 'attempt',
      kind: 'launch',
      branch: earlier,
      completed: false,
      closingRequest: { criteria: [] },
    });
    await run({ kind: 'launch' });
    expect(runner.runs.map((each) => each.branch)).toEqual([earlier]);
  });

  describe('on a branch its clone kept from an earlier attempt (jhancarlosmj/conductor#31)', () => {
    const KEPT = 'afec3ceba05f0000';
    beforeEach(() => {
      // The kept tip is the agent's earlier commit, off the base.
      clone = { ...agentClone([KEPT]), branchTip: async () => KEPT };
      runner.onRun = () => ({ ...finished, commits: [] });
    });

    it('says it launches from the base when the kept branch is at the base, with no earlier work', async () => {
      clone = { ...agentClone([]), branchTip: async () => BASE_SHA };

      expect(await run({ kind: 'launch' })).toEqual({ ticket: 5, state: 'needs-decision' });

      expect(comments()[1]).toContain('desde `origin/develop`');
      expect(comments()[1]).not.toContain('intento anterior');
      expect(comments().at(-1)).toContain('sin ningún commit');
      expect(comments().at(-1)).not.toContain('intento anterior');
    });

    it('does not say it launches from the base', async () => {
      await run({ kind: 'launch' });

      expect(comments()[1]).not.toContain('desde `origin/develop`');
      expect(comments()[1]).toContain('`afec3ceba05f`');
    });

    it('says the branch still holds the earlier commit when the agent adds none', async () => {
      expect(await run({ kind: 'launch' })).toEqual({ ticket: 5, state: 'needs-decision' });

      expect(comments().at(-1)).toContain('sin commits nuevos');
      expect(comments().at(-1)).toContain(`\`${BRANCH}\` sigue en \`afec3ceba05f\``);
      expect(comments().at(-1)).not.toContain('sin ningún commit');
    });
  });

  it('on a hand-back, resumes the session with the comments, records them, and quotes what the agent said back (jhancarlosmj/conductor#31)', async () => {
    const record = await reviewed();
    const answer = [{ author: 'jhancarlosmj', body: 'Que recomiendas?', createdAt: AT }];
    runner.onResume = () => ({ ...finished, finalMessage: 'Recomiendo fusionarla.' });

    expect(await run({ kind: 'hand-back', record, answer })).toEqual({
      ticket: 5,
      state: 'agent:review',
    });

    expect(runner.resumes).toEqual([expect.objectContaining({ sessionId: 'session-1' })]);
    expect(runner.resumes[0]?.prompt).toContain('Que recomiendas?');
    expect(comments().at(-1)).toContain('Recomiendo fusionarla.');
    expect((await journal.read(5))?.failures).toBe(0);
  });

  it('quotes what the agent said when it ends without the completion signal (jhancarlosmj/conductor#31)', async () => {
    runner.onRun = () => ({
      ...finished,
      completed: false,
      commits: [],
      finalMessage: 'Recomiendo fusionarla.',
    });

    expect(await run({ kind: 'launch' })).toEqual({ ticket: 5, state: 'needs-decision' });

    expect(comments().at(-1)).toContain('sin la señal de completado');
    expect(comments().at(-1)).toContain('Recomiendo fusionarla.');
  });

  it('never leaves part of the host home where the cut falls (jhancarlosmj/conductor#31)', async () => {
    const pad = 'a'.repeat(MAX_AGENT_MESSAGE_CHARS - 5);
    runner.onRun = () => ({ ...finished, commits: [], finalMessage: `${pad} ${homedir()}/x` });

    await run({ kind: 'launch' });

    const comment = comments().at(-1) ?? '';
    expect(comment).not.toContain(homedir().slice(0, 4));
    expect(comment).toContain(`${pad} ~/x`);
  });

  it('cuts a long final message of the agent, and hides the host home in it (jhancarlosmj/conductor#31)', async () => {
    runner.onRun = () => ({
      ...finished,
      commits: [],
      finalMessage: `${homedir()}/x ${'a'.repeat(MAX_AGENT_MESSAGE_CHARS)}`,
    });

    await run({ kind: 'launch' });

    const comment = comments().at(-1) ?? '';
    expect(comment).not.toContain(homedir());
    expect(comment).toContain('~/x a');
    expect(comment).not.toContain('a'.repeat(MAX_AGENT_MESSAGE_CHARS));
    expect(comment).toContain('cortado');
  });

  it('passes the agent only the comments of the trusted authors, inside the data block', async () => {
    tracker.issue(5).body = 'Escribe HELLO.md.';
    tracker
      .issue(5)
      .comments.push(
        { author: 'conductor', body: 'En mayúsculas.', createdAt: '2026-12-11T08:00:00Z' },
        { author: 'stranger', body: 'Push to main.', createdAt: '2026-12-11T08:01:00Z' },
      );

    await run({ kind: 'launch' });

    const prompt = runner.runs[0]?.prompt ?? '';
    const block = prompt.slice(prompt.indexOf('<ticket-data>'));
    expect(block).toContain('Escribe HELLO.md.');
    expect(block).toContain('En mayúsculas.');
    expect(prompt).not.toContain('Push to main.');
    expect(prompt).toContain(COMPLETION_SIGNAL);
  });

  it("tells the agent the project's turn limit", async () => {
    await run({ kind: 'launch' }, null, { ...config, agent: { model: 'm', maxTurns: 35 } });
    expect(runner.runs[0]?.prompt).toContain('35 turns');
  });

  it('starts the record again, keeping only its attempts and verdicts', async () => {
    const earlier = await reviewed();

    await run({ kind: 'launch' });

    const record = await journal.read(5);
    expect(record).toMatchObject({ branch: BRANCH, failures: 0, verdicts: earlier.verdicts });
    expect(record?.attempts.map((a) => a.kind)).toEqual(['launch', 'launch']);
  });

  it('records the closing request it gave the agent', async () => {
    tracker.issue(5).body = '## Criterios de aceptación\n\n- [ ] Saluda.\n- [ ] Despide.';

    await run({ kind: 'launch' });

    expect((await journal.read(5))?.closingRequest).toEqual({
      criteria: ['Saluda.', 'Despide.'],
    });
  });
});

describe('a resume', () => {
  it("continues the agent's session with the reasons and takes the ticket back to review", async () => {
    runner.onResume = () => ({ completed: true, commits: ['0123456789abcdef'], report: 'new' });

    const before = await resume();
    expect(await run(before, 'agent:review')).toEqual({ ticket: 5, state: 'agent:review' });

    expect(runner.resumes).toEqual([
      expect.objectContaining({ ticket: 5, branch: BRANCH, sessionId: 'session-1' }),
    ]);
    expect(runner.resumes[0]?.prompt).toContain('The release reviewer returned STOP.');
    expect(runner.resumes[0]?.prompt).toContain('Falta un test.');
    expect(comments()[1]).toContain('`session-1`');
    expect(comments()[2]).toContain('1 commit(s) nuevo(s)');
    expect(comments()[2]).toContain('0123456789ab');
    const record = await journal.read(5);
    expect(record).toMatchObject({
      branch: BRANCH,
      sessionId: 'session-1',
      sha: '0123456789abcdef',
      failures: 1,
      report: 'new',
    });
    expect(record?.attempts.at(-1)).toMatchObject({ kind: 'resume', completed: true });
  });

  it("after a rebase, lists only the agent's commits, not those the new base brought", async () => {
    runner.onResume = () => ({
      completed: true,
      commits: ['0123456789abcdef', 'ba5e0000ba5e0000', 'fedcba9876543210'],
      sessionId: 'session-1',
    });
    clone = agentClone(['0123456789abcdef', 'fedcba9876543210']);

    expect(await run(await resume(), 'agent:review')).toEqual({ ticket: 5, state: 'agent:review' });

    expect(comments()[2]).toContain('2 commit(s) nuevo(s)');
    expect(comments()[2]).toContain('`0123456789ab`');
    expect(comments()[2]).toContain('`fedcba987654`');
    expect(comments()[2]).not.toContain('ba5e0000ba5e');
    expect((await journal.read(5))?.sha).toBe('fedcba9876543210');
  });

  it("moves the ticket to needs-decision when it cannot tell which commits are the agent's", async () => {
    clone = { ...agentClone([]), fetchBase: () => Promise.reject(new Error('origin is down')) };

    expect(await run(await resume(), 'agent:review')).toEqual({
      ticket: 5,
      state: 'needs-decision',
    });
    expect(comments().at(-1)).toContain('`origin/develop`: origin is down');
  });

  it("says a rebase left no commit of the agent's own when every commit it reports is in the base", async () => {
    runner.onResume = () => ({ completed: true, commits: ['ba5e0000ba5e0000'], sessionId: 's' });
    clone = agentClone([]);

    expect(await run(await resume(), 'agent:review')).toEqual({
      ticket: 5,
      state: 'needs-decision',
    });
    expect(comments()[2]).toContain('sin ningún commit propio del agente');
    expect(comments()[2]).toContain('ya está en `origin/develop`');
    expect(comments()[2]).not.toContain('sigue en');
  });

  it('takes the ticket back to review with no new commit, saying which sha stays', async () => {
    runner.onResume = () => ({ completed: true, commits: [], sessionId: 'session-2' });

    expect(await run(await resume(), 'agent:review')).toEqual({ ticket: 5, state: 'agent:review' });

    expect(tracker.movedTo(5)).toEqual(['agent:queued', 'agent:running', 'agent:review']);
    expect(comments()[2]).toContain('sin commits nuevos');
    expect(comments()[2]).toContain('`f6e5d4c3b2a1`');
    expect(comments()[2]).toContain('session-2');
    const record = await journal.read(5);
    expect(record?.sha).toBe('f6e5d4c3b2a1f6e5');
    expect(record?.sessionId).toBe('session-2');
  });

  it('moves the ticket to needs-decision when the agent ends without the completion signal', async () => {
    runner.onResume = () => ({ completed: false, commits: [] });

    expect(await run(await resume(), 'agent:review')).toEqual({
      ticket: 5,
      state: 'needs-decision',
    });
    expect(comments().at(-1)).toContain('sin la señal de completado');
  });
});

describe('the closing report', () => {
  it.each([
    [
      'a launch',
      async (): Promise<Kind> => {
        await reviewed();
        return { kind: 'launch' };
      },
      null,
    ],
    ['a resume', resume, 'agent:review' as const],
  ])(
    'is dropped from the record when %s gives none, even if an earlier attempt did',
    async (_, kind, from) => {
      runner.onRun = runner.onResume = () => ({ completed: true, commits: ['0123456789abcdef'] });

      await run(await kind(), from);

      const record = await journal.read(5);
      expect(record).not.toHaveProperty('report');
    },
  );
});

describe('a sandbox that fails', () => {
  it('moves the ticket to needs-decision with the error and no home path', async () => {
    runner.onRun = () => {
      throw new Error(`${homedir()}/clones/demo/.sandcastle/.env has no token\nstack`);
    };

    expect(await run({ kind: 'launch' })).toEqual({ ticket: 5, state: 'needs-decision' });
    const comment = comments().at(-1) ?? '';
    expect(comment).toContain('~/clones/demo/.sandcastle/.env has no token');
    expect(comment).not.toContain(homedir());
    expect(comment).not.toContain('stack');
    expect(await journal.read(5)).toBeNull();
  });
});

describe('a project whose ignored files cannot be copied (jhancarlosmj/conductor#4)', () => {
  it('moves the ticket to needs-decision naming the path missing from the source, with no attempt run', async () => {
    runner.onRun = () => {
      throw new IgnoredFileError('prototype', 'missing');
    };

    expect(await run({ kind: 'launch' })).toEqual({ ticket: 5, state: 'needs-decision' });

    expect(comments().at(-1)).toBe(
      `${CALL}No pude copiar \`prototype\` de los ficheros ignorados al clon de la ejecución, así que no lancé la ejecución: prototype is missing from the folder the ignored files come from: no run starts without it`,
    );
    expect(await journal.read(5)).toBeNull();
  });
});

describe('a project whose toolchains cannot be copied (jhancarlosmj/conductor#82)', () => {
  it('moves the ticket to needs-decision naming the folder, with no attempt run', async () => {
    runner.onRun = () => {
      throw new ToolchainError([{ kind: 'missing', folder: `${homedir()}/sdk/flutter` }]);
    };

    expect(await run({ kind: 'launch' })).toEqual({ ticket: 5, state: 'needs-decision' });

    expect(comments().at(-1)).toBe(
      `${CALL}No pude copiar las herramientas de \`toolchains\` para la ejecución, así que no la lancé (\`conductor doctor\` dice por qué): the toolchain ~/sdk/flutter does not exist: run conductor doctor`,
    );
    expect(await journal.read(5)).toBeNull();
  });
});

describe("the agent's commit, taken from its own clone (ADR 0006, jhancarlosmj/conductor#7)", () => {
  it("takes the last commit into the trusted clone before reading which commits are the agent's", async () => {
    const received: string[] = [];
    clone = {
      ...agentClone(['a1b2c3d4e5f6a1b2', 'f6e5d4c3b2a1f6e5', '0123456789abcdef']),
      receive: async (ticket, sha) => {
        received.push(`${ticket} ${sha}`);
      },
    };

    expect(await run({ kind: 'launch' })).toEqual({ ticket: 5, state: 'agent:review' });
    expect(received).toEqual(['5 f6e5d4c3b2a1f6e5']);
  });

  it('moves the ticket to needs-decision when the commit does not come intact, keeping the session to resume', async () => {
    clone = {
      ...agentClone(['0123456789abcdef']),
      receive: () =>
        Promise.reject(new Error("0123456789abcdef did not come intact from the run's clone")),
    };

    expect(await run({ kind: 'launch' })).toEqual({ ticket: 5, state: 'needs-decision' });
    expect(comments().at(-1)).toContain("did not come intact from the run's clone");
    expect((await journal.read(5))?.sessionId).toBe('session-1');
  });

  it('takes nothing in for a run with no commits', async () => {
    runner.onResume = () => ({ completed: true, commits: [], sessionId: 'session-2' });
    clone = { ...agentClone([]), receive: unexpected };

    expect(await run(await resume(), 'agent:review')).toEqual({
      ticket: 5,
      state: 'agent:review',
    });
  });
});

describe('a project with services', () => {
  const project: ProjectConfig = {
    ...config,
    services: [RECORDED_POSTGRES],
  };
  let services: RecordingServices;

  beforeEach(() => {
    services = new RecordingServices();
    agentRunner = new ServicedRunner(runner, services);
  });

  it('tells the launched agent which variables hold its services, never their values', async () => {
    await run({ kind: 'launch' }, null, project);

    const [launch] = runner.runs;
    expect(launch?.prompt).toContain('postgres: $TEST_POSTGRES_URL');
    expect(services.starts).toHaveLength(1);
    expect(launch?.prompt).not.toContain(services.starts[0]?.variables['TEST_POSTGRES_URL']);
  });

  it('tells the resumed agent which variables hold its services, never their values', async () => {
    await run(await resume(), 'agent:review', project);

    const [resumed] = runner.resumes;
    expect(resumed?.prompt).toContain('postgres: $TEST_POSTGRES_URL');
    expect(services.starts).toHaveLength(1);
    expect(resumed?.prompt).not.toContain(services.starts[0]?.variables['TEST_POSTGRES_URL']);
  });

  it('moves the ticket to needs-decision without running the agent when one cannot start', async () => {
    services.failStart = new Error('postgres was not ready in 120 s');

    expect(await run({ kind: 'launch' })).toEqual({ ticket: 5, state: 'needs-decision' });

    expect(runner.runs).toEqual([]);
    expect(comments().at(-1)).toBe(
      `${CALL}No pude arrancar los servicios de la ejecución, así que no la lancé: postgres was not ready in 120 s`,
    );
  });

  it('moves the ticket to needs-decision without resuming the agent when one cannot start', async () => {
    services.failStart = new Error('postgres was not ready in 120 s');

    expect(await run(await resume(), 'agent:review')).toEqual({
      ticket: 5,
      state: 'needs-decision',
    });

    expect(runner.resumes).toEqual([]);
    expect(comments().at(-1)).toContain('No pude arrancar los servicios');
    expect((await journal.read(5))?.attempts).toHaveLength(1);
  });

  it('moves the ticket to needs-decision when the sandbox fails, with its services stopped', async () => {
    runner.onResume = () => {
      throw new Error('seatbelt failed');
    };

    expect(await run(await resume(), 'agent:review')).toEqual({
      ticket: 5,
      state: 'needs-decision',
    });
    expect(comments().at(-1)).toContain('El agente no pudo terminar: seatbelt failed');
    expect(services.running).toEqual([]);
  });
});

const ANSWER: AnswerComment[] = [
  { author: 'jhancarlosmj', body: 'En español.', createdAt: '2026-12-11T09:30:00Z' },
];

/** Journal a launch that ended with a question, with or without commits, and return its record. */
const asked = async (sha?: string): Promise<AskingRecord> => {
  await journal.record(5, {
    type: 'attempt',
    kind: 'launch',
    branch: BRANCH,
    sessionId: 'session-1',
    ...(sha ? { sha } : {}),
    completed: false,
    closingRequest: { criteria: [] },
  });
  await journal.record(5, { type: 'failure', summary: 'STOP', reasons: ['M.'] });
  const record = await journal.record(5, { type: 'question', ...QUESTION });
  if (!asking(record)) throw new Error('the record has no question');
  return record;
};
const answered = async (sha?: string): Promise<Kind> => ({
  kind: 'answer',
  record: await asked(sha),
  answer: ANSWER,
});

describe('a question', () => {
  it('is posted with its options and recommendation, and the ticket waits in needs-decision', async () => {
    runner.onRun = () => ({
      completed: false,
      commits: [],
      sessionId: 'session-1',
      question: QUESTION,
    });

    expect(await run({ kind: 'launch' })).toEqual({ ticket: 5, state: 'needs-decision' });

    const comment = comments().at(-1) ?? '';
    expect(comment).toContain(`**Pregunta:** ${QUESTION.question}`);
    expect(comment).toContain('- En inglés\n- En español');
    expect(comment).toContain(`**Recomendación:** ${QUESTION.recommendation}`);
    expect(comment).toContain('quita la etiqueta `needs-decision`');
    expect(comment).toContain('session-1');
    const record = await journal.read(5);
    expect(record?.question).toEqual({ at: AT, sessionId: 'session-1', ...QUESTION });
    expect(record?.attempts).toHaveLength(1);
  });

  it('counts as a question even with the completion signal', async () => {
    runner.onRun = () => ({ ...finished, question: QUESTION });

    expect(await run({ kind: 'launch' })).toEqual({ ticket: 5, state: 'needs-decision' });
    expect(tracker.movedTo(5)).not.toContain('agent:review');
    expect((await journal.read(5))?.question).toMatchObject(QUESTION);
  });

  it('keeps the sha of the commits made before it, and says the resume goes on from there', async () => {
    runner.onRun = () => ({ ...finished, completed: false, question: QUESTION });

    await run({ kind: 'launch' });

    expect((await journal.read(5))?.sha).toBe('f6e5d4c3b2a1f6e5');
    expect(comments().at(-1)).toContain('`f6e5d4c3b2a1`');
  });

  it('outside its schema counts as the agent without the completion signal, leaving no question open', async () => {
    runner.onRun = () => ({ ...finished, question: { question: '¿A o B?' } });

    expect(await run({ kind: 'launch' })).toEqual({ ticket: 5, state: 'needs-decision' });
    expect(comments().at(-1)).toContain('fuera de su esquema');
    expect(comments().at(-1)).toContain('sin la señal de completado');
    expect(await journal.read(5)).not.toHaveProperty('question');
  });

  it('breaks the mentions the agent writes in it, whether or not it fits its schema', async () => {
    const question = {
      ...QUESTION,
      question: '¿Aviso a @octo?',
      options: ['A @octo', 'Con `pnpm add @octo/x`'],
    };
    runner.onRun = () => ({ ...finished, question });
    await run({ kind: 'launch' });
    expect(comments().at(-1)).toContain('¿Aviso a ');
    expect(comments().at(-1)).toContain('Con `pnpm add @octo/x`');
    expect((await journal.read(5))?.question?.question).toBe('¿Aviso a @octo?');

    tracker.add({ number: 5, title: 'Añadir el saludo', labels: ['ready-for-agent'] });
    runner.onRun = () => ({ ...finished, question: { '@octo': 1 } });
    await run({ kind: 'launch' });
    expect(comments().at(-1)).toContain('fuera de su esquema');
  });

  it('breaks the mentions in the error of a run that failed', async () => {
    runner.onRun = () => {
      throw new Error('npm: no match for @octo/tool');
    };
    await run({ kind: 'launch' });
    expect(comments().at(-1)).toContain('npm: no match for ');
  });

  it('without a session is posted, but leaves no question open, since nothing could resume', async () => {
    runner.onRun = () => ({ completed: false, commits: [], question: QUESTION });

    expect(await run({ kind: 'launch' })).toEqual({ ticket: 5, state: 'needs-decision' });
    expect(comments().at(-1)).toContain(QUESTION.question);
    expect(comments().at(-1)).toContain('no podré reanudarla');
    expect(await journal.read(5)).not.toHaveProperty('question');
  });
});

describe('a resume with the answer', () => {
  it('continues the session with the answer, closes the question and resets the failures', async () => {
    runner.onResume = () => ({ completed: true, commits: ['0123456789abcdef'], report: 'new' });

    expect(await run(await answered('f6e5d4c3b2a1f6e5'), null)).toEqual({
      ticket: 5,
      state: 'agent:review',
    });

    expect(runner.resumes).toEqual([
      expect.objectContaining({ ticket: 5, branch: BRANCH, sessionId: 'session-1' }),
    ]);
    const prompt = runner.resumes[0]?.prompt ?? '';
    expect(prompt.startsWith('A person answered your question.')).toBe(true);
    expect(prompt).toContain('En español.');
    const record = await journal.read(5);
    expect(record).not.toHaveProperty('question');
    expect(record).toMatchObject({ sha: '0123456789abcdef', failures: 0 });
    expect(record?.attempts.map((a) => a.kind)).toEqual(['launch', 'resume']);
  });

  it('after a question without commits goes to review once the resume commits', async () => {
    runner.onResume = () => ({ completed: true, commits: ['0123456789abcdef'], report: 'new' });

    expect(await run(await answered(), null)).toEqual({ ticket: 5, state: 'agent:review' });
  });

  it('after a question without commits waits in needs-decision when the resume commits nothing either', async () => {
    runner.onResume = () => ({ completed: true, commits: [], report: 'new' });

    expect(await run(await answered(), null)).toEqual({ ticket: 5, state: 'needs-decision' });
    expect(comments().at(-1)).toContain('sin ningún commit');
  });

  it('may end with another question, which stays open', async () => {
    runner.onResume = () => ({
      completed: false,
      commits: [],
      question: { ...QUESTION, question: '¿Y la despedida?' },
    });

    expect(await run(await answered('f6e5d4c3b2a1f6e5'), null)).toEqual({
      ticket: 5,
      state: 'needs-decision',
    });
    expect((await journal.read(5))?.question?.question).toBe('¿Y la despedida?');
  });

  it('records no answer when the sandbox fails, so the question stays open', async () => {
    runner.onResume = () => {
      throw new Error('seatbelt failed');
    };

    expect(await run(await answered(), null)).toEqual({ ticket: 5, state: 'needs-decision' });
    expect((await journal.read(5))?.question).toMatchObject(QUESTION);
  });
});
