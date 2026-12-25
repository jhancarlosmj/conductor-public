// The runner of a project that declares services. It wraps the sandbox
// runner: each run of the agent, resume or review starts the project's services
// for that run alone, hands their URLs to the sandbox as variables and removes
// them when the run ends, whatever happens. Whoever calls it never sees the
// services.
import type {
  AgentOutcome,
  AgentResume,
  AgentRun,
  AgentRunner,
  ReviewRun,
  ScreenWalkRun,
  SandboxRunner,
  ServiceVariables,
} from './agent-runner.ts';
import type { ScreenWalkResult } from './screen-walk.ts';
import { sweepServices, type RunningServices, type Services } from './services.ts';

/** Why the services could not start, so the run never began. */
export class ServiceStartError extends Error {
  override name = 'ServiceStartError';

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export class ServicedRunner implements AgentRunner {
  private readonly inner: SandboxRunner;
  private readonly services: Services;

  constructor(inner: SandboxRunner, services: Services) {
    this.inner = inner;
    this.services = services;
  }

  /**
   * The runner, once the services a tick that died left behind are swept.
   * The sweep spares those of a run still going, in this tick or another.
   */
  static async swept(inner: SandboxRunner, services: Services): Promise<ServicedRunner> {
    await sweepServices(services);
    return new ServicedRunner(inner, services);
  }

  run(run: AgentRun): Promise<AgentOutcome> {
    return this.withServices(run.ticket, (variables) => this.inner.run({ ...run, variables }));
  }

  resume(resume: AgentResume): Promise<AgentOutcome> {
    return this.withServices(resume.ticket, (variables) =>
      this.inner.resume({ ...resume, variables }),
    );
  }

  review(review: ReviewRun): Promise<unknown> {
    return this.withServices(review.ticket, (variables) =>
      this.inner.review({ ...review, variables }),
    );
  }

  /** The commit's stack gets the run's services, as a reviewer's run does (ADR 0008). */
  screenWalk(walk: ScreenWalkRun): Promise<ScreenWalkResult> {
    return this.withServices(walk.ticket, (variables) =>
      this.inner.screenWalk({ ...walk, variables }),
    );
  }

  /**
   * Run `use` with the ticket's services running, and remove them whatever
   * happens. A stop that fails does not change the run's outcome: the next
   * tick's sweep removes what it left.
   */
  private async withServices<T>(
    ticket: number,
    use: (variables: ServiceVariables) => Promise<T>,
  ): Promise<T> {
    let running: RunningServices;
    try {
      running = await this.services.start(ticket);
    } catch (error) {
      throw new ServiceStartError(error);
    }
    try {
      return await use(running.variables);
    } finally {
      await running.stop().catch((error: unknown) => {
        console.error(`#${ticket}: services not removed, the next tick sweeps them: ${error}`);
      });
    }
  }
}
