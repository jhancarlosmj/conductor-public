// Services that start nothing: each start hands out variables with a port of
// its own and records what is running, for the suites that run a
// ServicedRunner.
import type { ServiceConfig } from '../src/config.ts';
import type { RunningServices, Services } from '../src/services.ts';

/** A project's PostgreSQL as its configuration declares it, with the variable these services hand out. */
export const RECORDED_POSTGRES: ServiceConfig = {
  name: 'postgres',
  image: `postgres@sha256:${'a'.repeat(64)}`,
  port: 5432,
  environment: {},
  ready: ['pg_isready'],
  urls: { TEST_POSTGRES_URL: 'postgres://127.0.0.1:{port}/test' },
};

export class RecordingServices implements Services {
  /** Every start, in order, with the variables it handed out. */
  readonly starts: { ticket: number; variables: Record<string, string> }[] = [];
  /** The tickets whose services are running now, one entry per start. */
  readonly running: number[] = [];
  sweeps = 0;
  /** When set, the next start fails with it. */
  failStart: Error | null = null;
  /** When set, every stop fails with it, leaving the services running. */
  failStop: Error | null = null;
  /** When set, every sweep fails with it, leaving everything running. */
  failSweep: Error | null = null;
  private nextPort = 50000;

  async start(ticket: number): Promise<RunningServices> {
    if (this.failStart) throw this.failStart;
    const variables = { TEST_POSTGRES_URL: `postgres://127.0.0.1:${this.nextPort++}/test` };
    this.starts.push({ ticket, variables });
    this.running.push(ticket);
    return {
      variables,
      stop: async () => {
        if (this.failStop) throw this.failStop;
        this.running.splice(this.running.indexOf(ticket), 1);
      },
    };
  }

  async sweep(): Promise<void> {
    this.sweeps++;
    if (this.failSweep) throw this.failSweep;
    this.running.length = 0;
  }
}
