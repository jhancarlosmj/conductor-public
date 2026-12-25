// The Conductor's writes on GitHub, made as its GitHub App and never as a person
// (ADR 0019, CONTEXT.md «Conductor identity», jhancarlosmj/conductor#63). A tick
// gets an installation token for each repository it writes on before anything
// runs: the tracker's, where the project's pushes go too, and the wiki's. With no key, or a token
// GitHub refuses, it does not tick, and nothing falls back to the person's `gh`
// or key. Each token goes only to the one command that uses it: to `gh` as
// GH_TOKEN, with no config folder where a person's login could be found, and to
// a `git push` over HTTPS as a header in a setting of that command alone, never
// written to a clone's config. The panel's writes, the push of a protected change
// a person runs and the reading of the Actions minutes stay the person's.
import { homedir } from 'node:os';
import { conductorAuthors, recordApp } from './app-record.ts';
import type { GitHubAppConfig, ProjectConfig } from './config.ts';
import {
  appLogin,
  fetchApi,
  GitHubAppError,
  installationToken,
  readKeyFile,
  repoName,
  revokeToken,
  type GitHubApi,
  type InstallationGrant,
} from './github-app.ts';
import { hostFolder } from './host-files.ts';
import { hostGit, ownClone, sharedClone, type PushTo, type PushTarget } from './host-git.ts';
import type { ConductorAuthors } from './trackers/github-issues.ts';
import { execGh, type Gh } from './trackers/github.ts';

/** EX_NOPERM of sysexits(3): the tick did not run, as its App has no token. */
export const NO_APP_TOKEN_EXIT = 77;

/** Why the Conductor has no token of its App, so the tick does not run. */
export class AppCredentialError extends Error {
  override name = 'AppCredentialError';
}

/** The App's installation tokens, one a repository, as a tick holds them. */
export interface AppTokens {
  /** The App's login, `<slug>[bot]`, the author of its comments. */
  readonly login: string;
  /** A token of `repo` with more than RENEW_BEFORE_MS left, granted again when needed. */
  token(repo: string): Promise<string>;
  /** Give back every token granted; nothing is granted after. */
  revoke(): Promise<void>;
}

/** How long before its hour is up a token is replaced: a tick's agent may run longer than one. */
export const RENEW_BEFORE_MS = 10 * 60_000;

export interface AppTokenOptions {
  readonly api?: GitHubApi;
  readonly readKey?: (path: string) => Promise<string>;
  readonly now?: () => number;
}

/**
 * The App's tokens for `repos`, each granted now, so a key that cannot be read or
 * that GitHub refuses stops the tick before it runs anything. The key is read
 * once and kept in memory, never said.
 */
export const appTokens = async (
  { appId, privateKeyPath }: GitHubAppConfig,
  repos: readonly string[],
  { api = fetchApi(), readKey = readKeyFile, now = Date.now }: AppTokenOptions = {},
): Promise<AppTokens> => {
  let privateKey: string;
  try {
    privateKey = await readKey(privateKeyPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new AppCredentialError(
      `the App's key at ${privateKeyPath} cannot be read${code ? ` (${code})` : ''}`,
    );
  }
  /** The grant of each repository, as asked; a grant that failed is not kept. */
  const grants = new Map<string, Promise<InstallationGrant>>();
  const grant = (repo: string): Promise<InstallationGrant> => {
    const granted = installationToken(api, { appId, privateKey }, repoName(repo), now()).catch(
      (error: unknown) => {
        grants.delete(repo);
        if (!(error instanceof GitHubAppError)) throw error;
        throw new AppCredentialError(`App ${appId} gets no token for ${repo}: ${error.message}`, {
          cause: error,
        });
      },
    );
    grants.set(repo, granted);
    return granted;
  };
  const fresh = (got: InstallationGrant) => {
    const ends = Date.parse(got.expiresAt);
    return Number.isFinite(ends) && ends - now() > RENEW_BEFORE_MS;
  };
  let slug = '';
  for (const repo of new Set(repos)) slug = (await grant(repo)).slug;
  let revoked = false;
  return {
    login: appLogin(slug),
    token: async (repo) => {
      if (revoked) throw new AppCredentialError("the App's tokens were given back");
      const current = await grants.get(repo);
      if (current && fresh(current)) return current.token;
      const next = await grant(repo);
      if (current) await revokeToken(api, current.token);
      return next.token;
    },
    revoke: async () => {
      revoked = true;
      const held = await Promise.all(
        [...grants.values()].map((granted) => granted.catch(() => null)),
      );
      grants.clear();
      for (const got of held) if (got) await revokeToken(api, got.token);
    },
  };
};

/**
 * Where `gh` run as the App looks for a login: a folder root owns and nobody can
 * write, always empty, so a token refused is never replaced by a person's login.
 */
export const APP_GH_CONFIG_DIR = '/var/empty';

/** The variables through which `gh` could find a credential other than the App's. */
const OTHER_GH_CREDENTIALS = [
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GH_HOST',
] as const;

/**
 * `gh` at `bin` as the App on `repo`: each call gets a token of `repo` as
 * GH_TOKEN in its own environment, and no other credential. A call whose token
 * cannot be had runs nothing.
 */
export const appGh = (tokens: Pick<AppTokens, 'token'>, repo: string, bin = 'gh'): Gh =>
  execGh(bin, async () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GH_TOKEN: await tokens.token(repo),
      GH_CONFIG_DIR: APP_GH_CONFIG_DIR,
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
    };
    for (const name of OTHER_GH_CREDENTIALS) delete env[name];
    return env;
  });

/**
 * Where a push to `repo` goes as the App: `<host>/<repo>.git` over HTTPS, with
 * the token as GitHub takes it, Basic auth as `x-access-token`, in a header set
 * for that URL in this one command's settings. No credential helper and no
 * prompt can stand in for a token refused, and no hook of the clone runs with
 * the token in its environment. A test gives `host` a git server of its own.
 */
export const appPush =
  (tokens: Pick<AppTokens, 'token'>, repo: string, host = 'https://github.com'): PushTo =>
  async (): Promise<PushTarget> => {
    const token = await tokens.token(repo);
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    return {
      url: `${host}/${repo}.git`,
      config: {
        [`http.${host}/.extraHeader`]: `Authorization: Basic ${basic}`,
        'credential.helper': '',
        'core.hooksPath': '/dev/null',
      },
      env: { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' },
    };
  };

const GITHUB_REMOTE =
  /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;

/** The `owner/name` of a remote URL on GitHub, over SSH or HTTPS; null for any other place. */
export const githubRepoOf = (url: string): string | null => {
  const found = GITHUB_REMOTE.exec(url.trim());
  return found ? `${found[1]}/${found[2]}` : null;
};

/**
 * Throw unless the project's clone has `repo` on GitHub as its origin. That
 * clone's git dir is one a sandbox can write (host-git.ts), so its origin only
 * stops a tick: the App pushes to the tracker's repository whatever it says.
 */
const checkOrigin = async (clonePath: string, repo: string): Promise<void> => {
  const url = await hostGit(sharedClone(clonePath), ['remote', 'get-url', 'origin']);
  // The URL itself is not said: it may carry a credential of its own.
  if (githubRepoOf(url) !== repo) {
    throw new AppCredentialError(
      `origin of ${clonePath} is not ${repo} on GitHub, the tracker's repository, where alone the App pushes the project`,
    );
  }
};

/**
 * The repository on GitHub of the wiki's clone. No sandbox mounts it: it lies
 * outside the project's clone (config.ts), and only the person writes its config.
 */
const wikiRepo = async (clonePath: string): Promise<string> => {
  const url = await hostGit(ownClone(clonePath), ['remote', 'get-url', 'origin']);
  const repo = githubRepoOf(url);
  if (!repo) {
    throw new AppCredentialError(
      `origin of ${clonePath} is not a repository on GitHub, where alone the App pushes the wiki`,
    );
  }
  return repo;
};

/** What a tick writes on GitHub with, all of it as the App. */
export interface AppWrites {
  readonly tokens: AppTokens;
  /** The tracker's `gh`, reads and writes alike. */
  readonly trackerGh: Gh;
  /** Who the Conductor's comments are by: the App, and before it the trusted authors. */
  readonly authors: ConductorAuthors;
  /** Where the trusted clone pushes: an agent's branch and the base, on the tracker's repository. */
  readonly pushTo: PushTo;
  /** Where the wiki pushes, when the project keeps one. */
  readonly wikiPushTo?: PushTo;
}

export interface AppWritesOptions extends AppTokenOptions {
  /** The host's folder, where the record of the App's writes is kept; ~/.conductor by default. */
  readonly hostDir?: string;
}

/**
 * The App's writes for a tick of `config`, every token granted before it runs:
 * the tracker's repository first, so a key that cannot be read or that GitHub
 * refuses stops it before any git runs, then the wiki's. The project's clone
 * must have the tracker's repository as its origin. The first tick to get here
 * records the change on the host (app-record.ts).
 */
export const appWrites = async (
  config: Pick<
    ProjectConfig,
    'name' | 'githubApp' | 'tracker' | 'clonePath' | 'wiki' | 'trustedAuthors'
  >,
  { hostDir = hostFolder(homedir()), ...options }: AppWritesOptions = {},
): Promise<AppWrites> => {
  const { repo } = config.tracker;
  const tokens = await appTokens(config.githubApp, [repo], options);
  try {
    await checkOrigin(config.clonePath, repo);
    const wiki = config.wiki ? await wikiRepo(config.wiki.clonePath) : undefined;
    if (wiki) await tokens.token(wiki);
    const now = options.now ?? Date.now;
    const record = await recordApp(hostDir, config.name, tokens.login, new Date(now()));
    return {
      tokens,
      trackerGh: appGh(tokens, repo),
      authors: conductorAuthors(record, config.trustedAuthors),
      pushTo: appPush(tokens, repo),
      ...(wiki ? { wikiPushTo: appPush(tokens, wiki) } : {}),
    };
  } catch (error) {
    await tokens.revoke();
    throw error;
  }
};
