// The services a project declares, such as a PostgreSQL with its image
// pinned. Docker stays on the host, out of the sandbox's reach: ServicedRunner
// starts each service for one run of an agent or a reviewer, published only on
// 127.0.0.1, on a port Docker picks, and hands its URLs to the sandbox as
// variables. When the run ends it removes the containers and their volumes, so
// a ticket closed or abandoned leaves nothing. A tick that dies mid-run leaves
// them behind; main.ts sweeps them as each tick starts. Ticks may overlap
//, so each container carries the identity of the tick that started it,
// its pid and start (lock.ts), and the sweep removes only those whose tick is
// gone.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { ServiceVariables } from './agent-runner.ts';
import type { ProjectConfig, ServiceConfig } from './config.ts';
import { isLive, processIdentity } from './lock.ts';

/** The services started for one run. */
export interface RunningServices {
  /** Sandbox variable to URL, for every service of the project. */
  readonly variables: ServiceVariables;
  /** Remove the containers and their volumes. */
  stop(): Promise<void>;
}

export interface Services {
  /** Start every service of the project for one run on `ticket`. */
  start(ticket: number): Promise<RunningServices>;
  /**
   * Remove every container, with its volumes, that this project's services
   * left from a tick that is no longer running.
   */
  sweep(): Promise<void>;
}

/** Sweep without letting a failure stop the tick: work that needs no service can go on. */
export const sweepServices = async (services: Services): Promise<void> => {
  await services.sweep().catch((error: unknown) => {
    console.error(`services left by an earlier tick were not removed: ${error}`);
  });
};

/** The first line of an error, as the cause in a longer message. */
const firstLine = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';

const LOCALHOST = '127.0.0.1';
const PROJECT_LABEL = 'conductor.project';
const OWNER_LABEL = 'conductor.owner';
/** Long enough for `docker run` to pull a pinned image the host lacks. */
const RUN_TIMEOUT_MS = 10 * 60_000;
/** Every other docker command answers in seconds, or Docker is stuck. */
const COMMAND_TIMEOUT_MS = 60_000;

export interface DockerServicesOptions {
  /** How long a service may take to pass its readiness command. */
  readonly readyTimeoutMs?: number;
  /**
   * The identity of the tick the containers belong to (lock.ts): this process
   * unless a test says otherwise.
   */
  readonly owner?: string;
}

export class DockerServices implements Services {
  private readonly project: string;
  private readonly services: readonly ServiceConfig[];
  private readonly readyTimeoutMs: number;
  private readonly owner: string | undefined;

  constructor(
    { name, services }: Pick<ProjectConfig, 'name' | 'services'>,
    { readyTimeoutMs = 120_000, owner }: DockerServicesOptions = {},
  ) {
    this.project = name;
    this.services = services ?? [];
    this.readyTimeoutMs = readyTimeoutMs;
    this.owner = owner;
  }

  async start(ticket: number): Promise<RunningServices> {
    const containers: string[] = [];
    const stop = () => this.remove(containers);
    try {
      const variables: Record<string, string> = {};
      for (const service of this.services) {
        const container = await this.run(ticket, service);
        containers.push(container);
        const port = await this.hostPort(container, service.port);
        await this.waitReady(container, service);
        for (const [variable, url] of Object.entries(service.urls)) {
          variables[variable] = url.replaceAll('{port}', String(port));
        }
      }
      return { variables, stop };
    } catch (error) {
      await stop().catch(() => undefined);
      throw error;
    }
  }

  /**
   * A container whose owner still runs belongs to a run still going, in this
   * tick or another; an owner whose pid another process got since is gone.
   * One with no owner label predates the label: no tick that started it runs
   * now.
   */
  async sweep(): Promise<void> {
    const out = await docker(
      'ps',
      '--all',
      '--filter',
      `label=${PROJECT_LABEL}=${this.project}`,
      '--format',
      `{{.ID}}\t{{.Label "${OWNER_LABEL}"}}`,
    );
    const left = out
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t'));
    const gone = await Promise.all(
      left.map(async ([, owner = '']) => !owner || !(await isLive(owner))),
    );
    await this.remove(left.flatMap(([container = ''], index) => (gone[index] ? [container] : [])));
  }

  /**
   * Start the container detached, published only on 127.0.0.1, and return its
   * id. Its name is the run's own, so a container an earlier run failed to
   * remove never blocks the next. A run that fails after Docker created the
   * container removes it by that name.
   */
  private async run(ticket: number, service: ServiceConfig): Promise<string> {
    const name = `conductor-${this.project}-${ticket}-${service.name}-${randomBytes(4).toString('hex')}`;
    const out = await dockerWithin(
      RUN_TIMEOUT_MS,
      'run',
      '--detach',
      '--name',
      name,
      '--label',
      `${PROJECT_LABEL}=${this.project}`,
      '--label',
      `${OWNER_LABEL}=${this.owner ?? (await processIdentity())}`,
      '--label',
      `conductor.ticket=${ticket}`,
      '--label',
      `conductor.service=${service.name}`,
      '--publish',
      `${LOCALHOST}::${service.port}`,
      ...Object.entries(service.environment).flatMap(([key, value]) => [
        '--env',
        `${key}=${value}`,
      ]),
      service.image,
    ).catch(async (error: unknown) => {
      await docker('rm', '--force', '--volumes', name).catch(() => undefined);
      throw error;
    });
    return out.trim();
  }

  /** The host port Docker picked for the container's port, refusing anything not on 127.0.0.1. */
  private async hostPort(container: string, port: number): Promise<number> {
    const bindings = (await docker('port', container, `${port}/tcp`)).split('\n').filter(Boolean);
    const match = bindings.length === 1 ? /^127\.0\.0\.1:(\d+)$/.exec(bindings[0] ?? '') : null;
    if (!match?.[1]) {
      throw new Error(
        `port ${port} is published as ${bindings.join(', ') || 'nothing'}, not only on ${LOCALHOST}`,
      );
    }
    return Number(match[1]);
  }

  private async waitReady(container: string, service: ServiceConfig): Promise<void> {
    const deadline = Date.now() + this.readyTimeoutMs;
    for (;;) {
      try {
        // A readiness command that hangs counts as a failed attempt at the deadline.
        await dockerWithin(
          Math.max(deadline - Date.now(), 1000),
          'exec',
          container,
          ...service.ready,
        );
        return;
      } catch (error) {
        const state = (await docker('inspect', '--format', '{{.State.Status}}', container)).trim();
        if (state !== 'running') {
          throw new Error(
            `${service.name} stopped (${state}) before it was ready: ${await logTail(container)}`,
            { cause: error },
          );
        }
        if (Date.now() > deadline) {
          throw new Error(
            `${service.name} was not ready in ${Math.round(this.readyTimeoutMs / 1000)} s: ${firstLine(error)}`,
            { cause: error },
          );
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  /** Remove containers with their anonymous volumes, whatever their state. */
  private async remove(containers: readonly string[]): Promise<void> {
    if (containers.length) await docker('rm', '--force', '--volumes', ...containers);
  }
}

/** The container's last log line, from stdout or stderr, where most services log. */
const logTail = (container: string): Promise<string> =>
  new Promise((resolve) => {
    const options = { timeout: COMMAND_TIMEOUT_MS };
    execFile('docker', ['logs', '--tail', '5', container], options, (_, stdout, stderr) => {
      resolve(`${stdout}\n${stderr}`.trim().split('\n').at(-1) ?? '');
    });
  });

/**
 * A docker command that fails when it takes longer than `timeoutMs`. The
 * Conductor keeps the clock itself and kills with SIGKILL: `docker exec`
 * forwards SIGTERM to its command and can then exit 0, as if it had passed.
 */
const dockerWithin = (timeoutMs: number, ...args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    let timedOut = false;
    const child = execFile('docker', args, (error, stdout, stderr) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(
          new Error(`docker ${args[0]} failed: no answer in ${Math.round(timeoutMs / 1000)} s`),
        );
      } else if (error) {
        const detail = stderr.trim().split('\n').at(-1) || error.message;
        reject(new Error(`docker ${args[0]} failed: ${detail}`));
      } else resolve(stdout);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
  });

const docker = (...args: string[]) => dockerWithin(COMMAND_TIMEOUT_MS, ...args);
