// The containers a project's services left on the host's Docker, for the
// suites that start real services.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** The ids of every container the project `name` started, running or not. */
export const containersOf = async (name: string): Promise<string[]> =>
  (
    await run('docker', ['ps', '--all', '--quiet', '--filter', `label=conductor.project=${name}`])
  ).stdout
    .split('\n')
    .filter(Boolean);
