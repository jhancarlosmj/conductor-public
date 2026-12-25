// The PostgreSQL the services suites start, and the ping that proves one
// answers at a URL.
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ServiceConfig } from '../src/config.ts';

const run = promisify(execFile);

export const POSTGRES: ServiceConfig = {
  name: 'postgres',
  image:
    'postgres:18.6-alpine@sha256:10a5c69a83035ab5239f5620d708520e8b28f5aa1f2b20143e6024532edadfb5',
  port: 5432,
  environment: { POSTGRES_PASSWORD: 'postgres' },
  ready: ['pg_isready', '--host', '127.0.0.1', '--username', 'postgres'],
  urls: { TEST_POSTGRES_URL: 'postgres://postgres:postgres@127.0.0.1:{port}/postgres' },
};

/** The script the sandbox tests check out and run inside seatbelt(). */
export const PING_SCRIPT = join(import.meta.dirname, 'sandbox-repo', 'postgres-ping.mjs');

/** What the PostgreSQL at `url` answers, "S" or "N", run from the host. */
export const ping = async (url: string): Promise<string> => {
  const { stdout } = await run('node', [PING_SCRIPT], {
    env: { ...process.env, TEST_POSTGRES_URL: url },
  });
  return stdout.trim();
};
