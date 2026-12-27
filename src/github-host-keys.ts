// github.com's SSH host keys, for a Mac that has never connected to it
// (jhancarlosmj/conductor#77). A git command of the Conductor has no terminal,
// so ssh cannot ask whether to trust the host, and fails. The keys come from
// GitHub's API, over the TLS and the login of the person's `gh`, never from
// the unverified connection itself, as ssh-keyscan would take them.
import { existsSync } from 'node:fs';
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

/** What git lacks to get into a repository with nobody at a terminal. */
export type MissingLogin = 'ssh-key' | 'https-login';

/**
 * What git lacked on `url`, when a login is why it failed. By SSH, GitHub took
 * no key of this Mac: it does not know it, or the key has a passphrase, which
 * a git with no terminal cannot ask. By HTTPS, git has no login that works, as
 * when the person's `gh` was not set as its credential helper.
 */
export const missingLogin = (url: string, error: unknown): MissingLogin | undefined => {
  const said = error instanceof Error ? error.message : '';
  if (GITHUB_SSH.test(url) && said.includes('Permission denied (publickey')) return 'ssh-key';
  if (
    url.startsWith('https://') &&
    /could not read (?:Username|Password)|Authentication failed|Invalid username or/.test(said)
  ) {
    return 'https-login';
  }
  return undefined;
};

/** The command that has git take its HTTPS login from the person's `gh`. */
export const HTTPS_LOGIN_COMMAND = 'gh auth setup-git';

/**
 * The commands that let ssh use this Mac's key with nobody to type its
 * passphrase: the keychain keeps it, and ssh's config says to read it there.
 */
export const keychainCommands = (home = homedir()): string => {
  const name =
    ['id_ed25519', 'id_ecdsa', 'id_rsa'].find((key) => existsSync(join(home, '.ssh', key))) ??
    'id_ed25519';
  const key = `~/.ssh/${name}`;
  return `printf '\\nHost github.com\\n  UseKeychain yes\\n  IdentityFile ${key}\\n' >> ~/.ssh/config && ssh-add --apple-use-keychain ${key}`;
};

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
