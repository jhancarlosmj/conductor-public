// The containers a project's services left on the host's Docker, for the
// suites that start real services. Each such suite names its project after
// its own pid, so no later run's DockerServices.sweep() looks at what one cut
// short left: sweepDeadTestContainers does, as each of them begins
// (jhancarlosmj/conductor#85).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isLive } from '../src/lock.ts';

const run = promisify(execFile);

/** The suites that start real services, by the word in their project's name. */
export type TestSuite = 'test' | 'parallel' | 'seatbelt';

/**
 * A test project's name: one of the suites, the pid of the process that runs
 * it, and anything a test adds after a dash, as `conductor-test-123-other`.
 */
const TEST_PROJECT = /^conductor-(?:test|parallel|seatbelt)-(\d+)(?:-[\w.-]+)?$/;

/** The project of `suite` in this process. */
export const testProject = (suite: TestSuite): string => `conductor-${suite}-${process.pid}`;

/** The ids of every container the project `name` started, running or not. */
export const containersOf = async (name: string): Promise<string[]> =>
  (
    await run('docker', ['ps', '--all', '--quiet', '--filter', `label=conductor.project=${name}`])
  ).stdout
    .split('\n')
    .filter(Boolean);

/**
 * Remove, with its volumes, every container of a test project whose owner
 * (its `conductor.owner` label) no longer runs. One of a real project is
 * left, whoever owned it: its own tick sweeps it. So is one whose project's
 * pid still runs, even with a dead owner: a suite going on now may have
 * started it so on purpose, to test the sweep. Returns the ids removed.
 */
export const sweepDeadTestContainers = async (): Promise<string[]> => {
  const { stdout } = await run('docker', [
    'ps',
    '--all',
    '--filter',
    'label=conductor.project',
    '--format',
    '{{.ID}}\t{{.Label "conductor.project"}}\t{{.Label "conductor.owner"}}',
  ]);
  const dead = await Promise.all(
    stdout
      .split('\n')
      .filter(Boolean)
      .map(async (line) => {
        const [id = '', project = '', owner = ''] = line.split('\t');
        const pid = TEST_PROJECT.exec(project)?.[1];
        // A pid alone is live while a process has it (lock.ts).
        if (pid === undefined || (await isLive(pid))) return [];
        return owner && (await isLive(owner)) ? [] : [id];
      }),
  );
  const ids = dead.flat();
  await removeAll(ids);
  return ids;
};

/** How long another suite's removal of the same container may take. */
const REMOVAL_TIMEOUT_MS = 60_000;

/**
 * Remove `ids` with their volumes. Suites that begin at once sweep the same
 * containers, and Docker refuses to remove one whose removal has begun: that
 * is no failure once the container is gone.
 */
const removeAll = async (ids: readonly string[]): Promise<void> => {
  if (!ids.length) return;
  try {
    await run('docker', ['rm', '--force', '--volumes', ...ids]);
  } catch (error) {
    const deadline = Date.now() + REMOVAL_TIMEOUT_MS;
    const others = /removal of container \S+ is already in progress|No such container/;
    if (!others.test(String((error as { stderr?: unknown }).stderr))) throw error;
    for (;;) {
      const there = (await run('docker', ['ps', '--all', '--quiet'])).stdout.split('\n');
      if (!ids.some((id) => there.includes(id))) return;
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
};
