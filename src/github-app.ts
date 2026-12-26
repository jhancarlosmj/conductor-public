// The GitHub App the Conductor writes as (ADR 0019, CONTEXT.md «Conductor
// identity»). The host signs a token with the App's private key, RS256 with
// node:crypto and nothing else, and trades it for an installation token of
// the project's repository, found through the API. Neither the key nor a
// token is ever said: an error names what went wrong, never what was read.
import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

/**
 * Where the App's token goes: GitHub's API and no other, whatever the
 * environment says, since the token it signs lives nine minutes. A test
 * gives the doctor an API of its own through its probes.
 */
const GITHUB_API = 'https://api.github.com';

/** A repository as GitHub names it, split once. */
export interface RepoName {
  readonly owner: string;
  readonly name: string;
}

/** `owner/name` split once; config.ts has checked its shape. */
export const repoName = (repo: string): RepoName => {
  const at = repo.indexOf('/');
  return { owner: repo.slice(0, at), name: repo.slice(at + 1) };
};

/** The text of the App's key, read without following a link, so a link swapped in after a check is refused. */
export const readKeyFile = async (path: string): Promise<string> => {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
};

/**
 * What the App may do on a repository (ADR 0019): read and write on issues,
 * pull requests and contents; read on metadata, checks, commit statuses and
 * actions. A pull request's checks are its check runs, which `checks` reads,
 * and its commit statuses, which only `statuses` does (#81). Never
 * `workflows`, so GitHub itself refuses a push of the App that changes
 * `.github/workflows/`.
 */
export const APP_PERMISSIONS = {
  issues: 'write',
  pull_requests: 'write',
  contents: 'write',
  metadata: 'read',
  checks: 'read',
  statuses: 'read',
  actions: 'read',
} as const satisfies Readonly<Record<string, 'read' | 'write'>>;

/** The permission the App must not have. */
export const FORBIDDEN_PERMISSION = 'workflows';

/** One answer of GitHub's REST API: its status and its JSON, null when it has none. */
export interface ApiResponse {
  readonly status: number;
  readonly body: unknown;
}

/** A call to GitHub's REST API with `token` as the bearer; it throws only when GitHub does not answer. */
export type GitHubApi = (
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  token: string,
  body?: unknown,
) => Promise<ApiResponse>;

/** GitHub's REST API, through fetch. */
export const fetchApi = (): GitHubApi => async (method, path, token, body) => {
  const response = await fetch(`${GITHUB_API}${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'conductor',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  const parsed = (): unknown => {
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  };
  return { status: response.status, body: parsed() };
};

/**
 * Why the App got no token: its key does not load, GitHub refuses its key
 * or its token, the App is not installed on the repository, or GitHub does
 * not answer.
 */
export type GitHubAppErrorKind = 'key' | 'refused' | 'not-installed' | 'unreachable';

export class GitHubAppError extends Error {
  override name = 'GitHubAppError';
  readonly kind: GitHubAppErrorKind;
  /** The App, once GitHub has said which it is. */
  readonly app: AppIdentity | undefined;
  constructor(kind: GitHubAppErrorKind, message: string, app?: AppIdentity) {
    super(message);
    this.kind = kind;
    this.app = app;
  }
}

const loadKey = (privateKey: string): KeyObject => {
  try {
    const key = createPrivateKey(privateKey);
    if (key.asymmetricKeyType !== 'rsa') throw new Error('not RSA');
    return key;
  } catch {
    // The text read is the key, or something in its place: never said.
    throw new GitHubAppError('key', 'the file is not an RSA private key in PEM');
  }
};

const base64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/**
 * The token the App signs for itself, as GitHub asks for it: RS256, issued
 * by the App's id, dated a minute back for a clock of GitHub's that runs
 * behind, and expiring ten minutes after that date, nine from `now`.
 */
export const appJwt = (appId: number, privateKey: string, now: number = Date.now()): string => {
  const key = loadKey(privateKey);
  const seconds = Math.floor(now / 1000);
  const iat = seconds - 60;
  const signing = `${base64url({ alg: 'RS256', typ: 'JWT' })}.${base64url({
    iat,
    exp: iat + 600,
    iss: String(appId),
  })}`;
  return `${signing}.${sign('sha256', Buffer.from(signing), key).toString('base64url')}`;
};

/** Who owns the App: a person's account or an organization. */
export interface AppOwner {
  readonly login: string;
  readonly type: string;
}

/** Which App GitHub says the key is of. */
export interface AppIdentity {
  /** The App's slug: its login on GitHub is `<slug>[bot]`. */
  readonly slug: string;
  readonly owner: AppOwner;
}

/** The installation token of a repository, and what GitHub says of the App that got it. */
export interface InstallationGrant extends AppIdentity {
  readonly token: string;
  readonly expiresAt: string;
  /** What the token may do, as GitHub granted it. */
  readonly permissions: Readonly<Record<string, string>>;
}

/** The App's login on GitHub, as its comments and pushes show it. */
export const appLogin = (slug: string) => `${slug}[bot]`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const messageOf = (response: ApiResponse) =>
  isRecord(response.body) && typeof response.body['message'] === 'string'
    ? `: ${response.body['message']}`
    : '';

const call = async (api: GitHubApi, ...args: Parameters<GitHubApi>): Promise<ApiResponse> => {
  try {
    return await api(...args);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw new GitHubAppError('unreachable', `GitHub does not answer ${args[0]} ${args[1]}: ${why}`);
  }
};

const refused = (what: string, response: ApiResponse) =>
  new GitHubAppError(
    response.status === 404 ? 'not-installed' : 'refused',
    `GitHub answers ${what} with ${response.status}${messageOf(response)}`,
  );

/** Whether `value` is an id GitHub gives: a whole number above 0. */
const isId = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0;

/**
 * An installation token of `repo` for the App `appId`, signed
 * with `privateKey`: the App's installation on the repository is found
 * through the API, and the token is asked for that repository alone.
 */
export const installationToken = async (
  api: GitHubApi,
  app: { readonly appId: number; readonly privateKey: string },
  { owner, name }: RepoName,
  now: number = Date.now(),
): Promise<InstallationGrant> => {
  const repo = `${owner}/${name}`;
  const jwt = appJwt(app.appId, app.privateKey, now);
  const self = await call(api, 'GET', '/app', jwt);
  if (self.status !== 200 || !isRecord(self.body) || typeof self.body['slug'] !== 'string') {
    throw new GitHubAppError(
      'refused',
      `GitHub does not take the key of App ${app.appId}: ${self.status}${messageOf(self)}`,
    );
  }
  const slug = self.body['slug'];
  const ownerOf = isRecord(self.body['owner']) ? self.body['owner'] : {};
  const appOwner: AppOwner = {
    login: typeof ownerOf['login'] === 'string' ? ownerOf['login'] : '',
    type: typeof ownerOf['type'] === 'string' ? ownerOf['type'] : '',
  };
  const identity: AppIdentity = { slug, owner: appOwner };
  const installation = await call(api, 'GET', `/repos/${repo}/installation`, jwt);
  if (installation.status !== 200 || !isRecord(installation.body)) {
    const error = refused(`the installation on ${repo}`, installation);
    throw error.kind === 'not-installed'
      ? new GitHubAppError(
          'not-installed',
          `${appLogin(slug)} is not installed on ${repo}`,
          identity,
        )
      : new GitHubAppError(error.kind, error.message, identity);
  }
  const id = installation.body['id'];
  if (!isId(id)) {
    throw new GitHubAppError(
      'refused',
      `GitHub answers the installation on ${repo} with no id`,
      identity,
    );
  }
  const granted = await call(api, 'POST', `/app/installations/${String(id)}/access_tokens`, jwt, {
    repositories: [name],
  });
  if (
    granted.status !== 201 ||
    !isRecord(granted.body) ||
    typeof granted.body['token'] !== 'string'
  ) {
    const error = refused(`the token of ${repo}`, granted);
    throw new GitHubAppError('refused', error.message, identity);
  }
  const permissions = isRecord(granted.body['permissions']) ? granted.body['permissions'] : {};
  return {
    slug,
    owner: appOwner,
    token: granted.body['token'],
    expiresAt: typeof granted.body['expires_at'] === 'string' ? granted.body['expires_at'] : '',
    permissions: Object.fromEntries(
      Object.entries(permissions).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    ),
  };
};

/** Give back an installation token before its hour is up; whatever GitHub answers, nothing more is done. */
export const revokeToken = async (api: GitHubApi, token: string): Promise<void> => {
  await api('DELETE', '/installation/token', token).catch(() => undefined);
};

/**
 * What `granted` lacks of the App's permissions (ADR 0019), as `name: level`;
 * a write covers a read.
 */
export const missingPermissions = (granted: Readonly<Record<string, string>>): string[] =>
  Object.entries(APP_PERMISSIONS)
    .filter(([name, level]) => !(granted[name] === level || granted[name] === 'write'))
    .map(([name, level]) => `${name}: ${level}`);
