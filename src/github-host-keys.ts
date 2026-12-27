// github.com's SSH host keys, for a Mac that has never connected to it
// (jhancarlosmj/conductor#77). A git command of the Conductor has no terminal,
// so ssh cannot ask whether to trust the host, and fails. The keys come from
// GitHub's API, over the TLS and the login of the person's `gh`, never from
// the unverified connection itself, as ssh-keyscan would take them.
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Gh } from './project-setup.ts';

const GITHUB_SSH = /^(?:ssh:\/\/)?git@github\.com[:/]/;

/**
 * Whether git failed on `url` because this Mac does not know github.com's host
 * key. A key that differs from the known one is not that: ssh's first line is
 * then its warning's, and nobody but the person may settle it.
 */
export const isUnknownGitHubHost = (url: string, error: unknown): boolean =>
  GITHUB_SSH.test(url) &&
  error instanceof Error &&
  /^git \S+ failed: (?:No \S+ host key is known for github\.com|Host key verification failed\.)/.test(
    error.message,
  );

export const knownHostsPath = (): string => join(homedir(), '.ssh', 'known_hosts');

/** Add the host keys GitHub publishes for github.com to the person's known_hosts. */
export const trustGitHubHost = async (run: Gh, path = knownHostsPath()): Promise<void> => {
  const { ssh_keys: keys } = JSON.parse(await run(['api', 'meta', '--hostname', 'github.com'])) as {
    ssh_keys?: unknown;
  };
  if (
    !Array.isArray(keys) ||
    keys.length === 0 ||
    !keys.every((key) => typeof key === 'string' && /^[a-z0-9-]+ [A-Za-z0-9+/=]+$/.test(key))
  ) {
    throw new Error('GitHub no ha dado sus claves SSH');
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const before = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const lines = keys.map((key) => `github.com ${key}\n`).join('');
  await appendFile(path, `${before && !before.endsWith('\n') ? '\n' : ''}${lines}`, {
    mode: 0o600,
  });
};
