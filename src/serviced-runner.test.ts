// The runner that gives each run of the agent or the reviewer services of its
// own: it starts them, hands their URLs to the sandbox as variables and
// removes them when the run ends, whatever happens. Before the first run it
// sweeps what a tick that died left behind. The services are recorded and the
// sandbox is scripted.
import { beforeEach, describe, expect, it } from 'vitest';
import { RecordingServices } from '../test/recording-services.ts';
import { ScriptedRunner } from '../test/scripted-runner.ts';
import type { AgentOutcome, AgentResume, AgentRun, ReviewRun } from './agent-runner.ts';
import { ServicedRunner, ServiceStartError } from './serviced-runner.ts';
import { verdictSchema } from './verdict.ts';

const outcome: AgentOutcome = { completed: true, commits: ['a1b2c3'], sessionId: 'session-1' };
const VERDICT = { verdict: 'GO' };

const RUN: AgentRun = { ticket: 5, branch: 'agent/5-saludo', prompt: 'Run.' };
const RESUME: AgentResume = { ...RUN, sessionId: 'session-1', prompt: 'Resume.' };
const REVIEW: ReviewRun = {
  ticket: 5,
  sha: 'a1b2c3',
  name: 'release-reviewer',
  prompt: 'Review.',
  reviewer: { model: 'claude-test' },
  output: { tag: 'verdict', schema: verdictSchema({ ticket: 5, sha: 'a1b2c3' }) },
};

let services: RecordingServices;
let inner: ScriptedRunner;
let runner: ServicedRunner;
/** The tickets whose services were running while the inner runner ran. */
let runningInside: number[];

beforeEach(() => {
  services = new RecordingServices();
  runningInside = [];
  const observe = <T>(value: T) => {
    runningInside = [...services.running];
    return value;
  };
  inner = new ScriptedRunner(
    () => observe(outcome),
    () => observe(outcome),
    () => observe(VERDICT),
  );
  runner = new ServicedRunner(inner, services);
});

const kinds = [
  {
    kind: 'run',
    call: () => runner.run(RUN),
    given: () => inner.runs,
    fail: (error: Error) => {
      inner.onRun = () => Promise.reject(error);
    },
    returns: outcome,
  },
  {
    kind: 'resume',
    call: () => runner.resume(RESUME),
    given: () => inner.resumes,
    fail: (error: Error) => {
      inner.onResume = () => Promise.reject(error);
    },
    returns: outcome,
  },
  {
    kind: 'review',
    call: () => runner.review(REVIEW),
    given: () => inner.reviews,
    fail: (error: Error) => {
      inner.onReview = () => Promise.reject(error);
    },
    returns: VERDICT,
  },
] as const;

describe.each(kinds)('a $kind', ({ call, given, fail, returns }) => {
  it('runs with services of its own, hands their URLs to the sandbox and removes them after', async () => {
    expect(await call()).toEqual(returns);

    expect(services.starts).toEqual([{ ticket: 5, variables: expect.any(Object) }]);
    expect(given()).toHaveLength(1);
    expect(given()[0]?.variables).toEqual(services.starts[0]?.variables);
    expect(runningInside).toEqual([5]);
    expect(services.running).toEqual([]);
  });

  it('starts new services each time', async () => {
    await call();
    await call();

    const [first, second] = services.starts.map((start) => start.variables['TEST_POSTGRES_URL']);
    expect(first).not.toEqual(second);
    expect(services.running).toEqual([]);
  });

  it('removes its services when the sandbox fails, and lets the failure through', async () => {
    const failure = new Error('seatbelt failed');
    fail(failure);

    await expect(call()).rejects.toBe(failure);
    expect(services.running).toEqual([]);
  });

  it('never reaches the sandbox when a service cannot start', async () => {
    const cause = new Error('postgres was not ready in 120 s');
    services.failStart = cause;

    const error = await call().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ServiceStartError);
    expect(error).toMatchObject({ message: 'postgres was not ready in 120 s', cause });
    expect(given()).toEqual([]);
  });

  it('keeps the outcome when its services cannot be removed: the next sweep removes them', async () => {
    services.failStop = new Error('docker is gone');

    expect(await call()).toEqual(returns);
    expect(services.running).toEqual([5]);
  });
});

describe('a runner made once the sweep is done', () => {
  it('first removes the services a tick that died left running', async () => {
    services.running.push(9);

    await ServicedRunner.swept(inner, services);

    expect(services.sweeps).toBe(1);
    expect(services.running).toEqual([]);
    expect(services.starts).toEqual([]);
  });

  it('is made even when the sweep fails: work that needs no service can go on', async () => {
    services.failSweep = new Error('docker is gone');

    const swept = await ServicedRunner.swept(inner, services);

    expect(await swept.run(RUN)).toEqual(outcome);
  });
});
