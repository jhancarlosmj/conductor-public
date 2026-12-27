// A project's configuration: everything the Conductor needs to work one
// repository. Read from a JSON file on the host, never from an agent's branch.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, normalize, resolve, sep } from 'node:path';
import type { ActionsMinutesConfig } from './actions-minutes.ts';
import { parseAgentSettings, type AgentSettings } from './agent-settings.ts';
import { hostFolder } from './host-files.ts';
import { isReservedVariable } from './sandbox-variables.ts';

/** What a ticket's branch may be named with. */
const BRANCH_NAMINGS = ['number', 'title'] as const;
export type BranchNaming = (typeof BRANCH_NAMINGS)[number];

export interface ProjectConfig {
  readonly name: string;
  readonly tracker: { readonly kind: 'github'; readonly repo: string };
  /** The project's dedicated clone. The Conductor trusts only its `origin`. */
  readonly clonePath: string;
  /** The branch each ticket's branch starts from, taken from `origin`. */
  readonly baseBranch: string;
  readonly branchPrefix: string;
  /**
   * What names a ticket's branch after the prefix: its number alone, the
   * default, or its number and a slug of its title.
   */
  readonly branchName?: BranchNaming;
  readonly readyLabel: string;
  /**
   * How many tickets the Conductor works at once; 1 when left out. A
   * ticket in needs-decision holds no slot.
   */
  readonly maxParallelTickets?: number;
  /** The pinned issue whose pause label stops the whole Conductor. */
  readonly pinnedIssue: number;
  /** Tracker logins whose comments reach the agent. */
  readonly trustedAuthors: readonly string[];
  /** The GitHub App the Conductor writes as (ADR 0019, CONTEXT.md «Conductor identity»). */
  readonly githubApp: GitHubAppConfig;
  /**
   * The GitHub login the Conductor mentions when it needs a person (ADR
   * 0019, CONTEXT.md «Notified person»), apart from trustedAuthors.
   */
  readonly notify: string;
  /**
   * The policy file (protected paths, the verdict's reviewer), always read
   * from `origin/<baseBranch>`, so a change on an agent's branch has no effect.
   */
  readonly policyPath: string;
  readonly agent: AgentSettings;
  /**
   * The model the triage runs with (jhancarlosmj/conductor#57); left out, the
   * policy's verdict reviewer's settings.
   */
  readonly triage?: AgentSettings;
  /** The wiki the agents' closing reports patch, when the project keeps one. */
  readonly wiki?: WikiConfig;
  /** What each run of an agent or reviewer gets started on the host for it alone. */
  readonly services?: readonly ServiceConfig[];
  /**
   * The command, run from the repository's root, that writes the project's
   * git hooks into the clone and writes nothing when they are in place. A
   * person runs it in the clone on the host; the Conductor runs it in a
   * sandbox, where it cannot write, to say when the clone's hooks are not the
   * base's (jhancarlosmj/conductor#5, ADR 0004).
   */
  readonly gitHooksInstall?: readonly string[];
  /**
   * Paths git ignores that every run's clone gets a copy of before its sandbox
   * starts, the agent's and each reviewer's, such as a prototype the
   * repository does not version (jhancarlosmj/conductor#4). Relative to the
   * repository, each a file or a folder, none inside another.
   */
  readonly ignoredFiles?: readonly string[];
  /**
   * The folder of the host the ignored files are copied from, laid out as the
   * repository, outside the clone: it is read on the host and no sandbox
   * mounts it.
   */
  readonly ignoredFilesFrom?: string;
  /**
   * Folders of tools on the host whose commands write inside their own
   * installation, such as Flutter's (jhancarlosmj/conductor#82, CONTEXT.md
   * «Toolchain»): the agent, each reviewer and the walk's stack get a copy of
   * their own, writable and first on their PATH, removed when the run ends.
   */
  readonly toolchains?: readonly ToolchainConfig[];
  /**
   * How the project proves its screens: a walk file the agent commits, which
   * the Conductor runs with the base's harness before any reviewer
   * (jhancarlosmj/conductor#8, ADR 0008).
   */
  readonly screenWalk?: ScreenWalkConfig;
  /**
   * The owner's Actions minutes a month and the reserve kept back: with fewer left, the
   * Conductor pushes no branch and opens no pull request, which would start CI
   * (jhancarlosmj/conductor#47). Left out, it never reads the minutes.
   */
  readonly actionsMinutes?: ActionsMinutesConfig;
}

/** A folder of tools on the host that each run gets a copy of (jhancarlosmj/conductor#82). */
export interface ToolchainConfig {
  /** The folder on the host, absolute, on the same volume as the clone. */
  readonly folder: string;
  /** Its folders that go first on the run's PATH, in order, relative to `folder`. */
  readonly path: readonly string[];
}

/**
 * The project's walk of its screens (ADR 0008). Each command is a list of
 * words, run from the configuration on the host, never from a commit, with
 * its placeholders filled in by the host.
 */
export interface ScreenWalkConfig {
  /** The walk file's path in the repository, with `{ticket}`. */
  readonly file: string;
  /** Run in the stack's copy and in the harness's before anything else. */
  readonly install?: readonly string[];
  /**
   * Run in the stack's copy; ends once the stack serves `{origin}`. What the
   * stack writes in `{stackLog}` the harness may read (jhancarlosmj/conductor#34).
   */
  readonly start: readonly string[];
  /** Run in the harness's copy; writes the result into `{results}`. */
  readonly walk: readonly string[];
  /** The walk file's own process, started by the host with no write and no network. */
  readonly child: readonly string[];
  /** Run in the stack's copy once the walk ended. */
  readonly stop?: readonly string[];
  /** How long the whole walk may take, from the first copy to the stop. */
  readonly timeoutMinutes: number;
}

/** The commands of a walk, and the placeholders each may use. */
/**
 * The walk file of `ticket`, as the project names it. Here, with no import,
 * since the Orca panel loads review.ts from a checkout with no node_modules.
 */
export const walkFileOf = (config: Pick<ScreenWalkConfig, 'file'>, ticket: number): string =>
  config.file.replaceAll('{ticket}', String(ticket));

export const SCREEN_WALK_PLACEHOLDERS = {
  file: ['ticket'],
  install: ['ticket', 'sha', 'base'],
  start: ['ticket', 'sha', 'base', 'checkout', 'harness', 'port', 'origin', 'stackLog'],
  stop: ['ticket', 'sha', 'base', 'checkout', 'harness', 'port', 'origin', 'stackLog'],
  // The stack's log, never its checkout: the harness reads that one file of
  // the stack, which the host makes outside both copies (jhancarlosmj/conductor#34).
  walk: [
    'ticket',
    'sha',
    'base',
    'harness',
    'walk',
    'results',
    'port',
    'origin',
    'fromChild',
    'toChild',
    'stackLog',
  ],
  child: ['ticket', 'harness', 'walk'],
} as const;

export type ScreenWalkPlaceholder =
  (typeof SCREEN_WALK_PLACEHOLDERS)[keyof typeof SCREEN_WALK_PLACEHOLDERS][number];

export const DEFAULT_SCREEN_WALK_TIMEOUT_MINUTES = 30;

/**
 * A container the Conductor starts on the host for one run, published only on
 * 127.0.0.1, whose URLs the sandbox receives as variables.
 */
export interface ServiceConfig {
  /** Part of the container's name, and how comments and errors refer to it. */
  readonly name: string;
  /** The image, pinned by digest, so a moved tag cannot change it. */
  readonly image: string;
  /** The port the service listens on inside the container. */
  readonly port: number;
  /** The container's own variables, such as a database password for tests. */
  readonly environment: Readonly<Record<string, string>>;
  /** A command run inside the container that succeeds once the service takes connections. */
  readonly ready: readonly string[];
  /** Sandbox variable to URL, where `{port}` becomes the port on 127.0.0.1. */
  readonly urls: Readonly<Record<string, string>>;
}

/** Where the Conductor finds its GitHub App: the App's id and its private key on the host. */
export interface GitHubAppConfig {
  readonly appId: number;
  /** An absolute path, outside every clone, mode 0600: the doctor checks it. */
  readonly privateKeyPath: string;
}

export interface WikiConfig {
  /** A clone of the wiki used only by this project's Conductor. */
  readonly clonePath: string;
  /** The branch the Conductor commits to and pushes, on `origin`. */
  readonly branch: string;
  /** Globs of the wiki paths an agent's patch may change. */
  readonly paths: readonly string[];
  /** The scope of the wiki commit's `docs(<scope>): ...` message. */
  readonly commitScope: string;
}

/** How many tickets the Conductor works at once: `maxParallelTickets`, 1 when left out. */
export const slotsOf = (config: Pick<ProjectConfig, 'maxParallelTickets'>): number =>
  config.maxParallelTickets ?? 1;

export const DEFAULT_POLICY_PATH = '.conductor/policy.json';

/**
 * A relative path that stays inside the repository, written as git names it:
 * no `.` or empty segment, so it compares equal to what git lists.
 */
export const isRepoPath = (path: string): boolean =>
  !isAbsolute(path) &&
  !path.split('/').some((part) => part === '..' || part === '.' || part === '');

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export type Json = Record<string, unknown>;

export const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (from: Json, key: string, where: string): string => {
  const value = from[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new ConfigError(`${where}${key} must be a non-empty string`);
  }
  return value;
};

const object = (from: Json, key: string): Json => {
  const value = from[key];
  if (!isObject(value)) throw new ConfigError(`${key} must be an object`);
  return value;
};

/** Whether `path` is `root` or lies inside it. */
const isWithin = (path: string, root: string): boolean =>
  path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/** Validate parsed JSON as a project configuration. */
/**
 * Validate parsed JSON as a project configuration, whose App's key lies
 * under ~/.conductor/ of `home`: the user's home outside the tests.
 */
export const parseConfig = (raw: unknown, home: string = homedir()): ProjectConfig => {
  if (!isObject(raw)) throw new ConfigError('the configuration must be a JSON object');

  const tracker = object(raw, 'tracker');
  if (tracker['kind'] !== 'github') throw new ConfigError('tracker.kind must be "github"');
  const repo = text(tracker, 'repo', 'tracker.');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new ConfigError('tracker.repo must be owner/name');

  const clonePath = text(raw, 'clonePath', '');
  if (!isAbsolute(clonePath)) throw new ConfigError('clonePath must be an absolute path');

  const authors = raw['trustedAuthors'];
  if (
    !Array.isArray(authors) ||
    authors.length === 0 ||
    !authors.every((a) => typeof a === 'string' && a.trim())
  ) {
    throw new ConfigError('trustedAuthors must be a non-empty list of logins');
  }

  const githubApp = parseGitHubApp(raw, home);
  const notify = raw['notify'];
  if (notify === undefined) {
    throw new ConfigError(
      'notify is missing: the GitHub login the Conductor mentions when it needs a person (ADR 0019)',
    );
  }
  if (typeof notify !== 'string' || !GITHUB_LOGIN.test(notify)) {
    throw new ConfigError('notify must be a GitHub login, with no @');
  }

  const policyPath =
    raw['policyPath'] === undefined ? DEFAULT_POLICY_PATH : text(raw, 'policyPath', '');
  if (!isRepoPath(policyPath)) {
    throw new ConfigError('policyPath must be a path inside the repository');
  }

  const pinnedIssue = raw['pinnedIssue'];
  if (!(Number.isInteger(pinnedIssue) && (pinnedIssue as number) > 0)) {
    throw new ConfigError('pinnedIssue must be an issue number');
  }

  const maxParallelTickets = raw['maxParallelTickets'];
  if (
    maxParallelTickets !== undefined &&
    !(Number.isInteger(maxParallelTickets) && (maxParallelTickets as number) >= 1)
  ) {
    throw new ConfigError('maxParallelTickets must be a whole number of at least 1');
  }

  const branchName = BRANCH_NAMINGS.find((naming) => naming === raw['branchName']);
  if (raw['branchName'] !== undefined && !branchName) {
    throw new ConfigError('branchName must be "number" or "title"');
  }

  const gitHooksInstall = raw['gitHooksInstall'];
  if (
    gitHooksInstall !== undefined &&
    !(
      Array.isArray(gitHooksInstall) &&
      gitHooksInstall.length > 0 &&
      gitHooksInstall.every((arg) => typeof arg === 'string' && arg !== '')
    )
  ) {
    throw new ConfigError('gitHooksInstall must be a command: a non-empty list of words');
  }

  const ignored = parseIgnoredFiles(raw, clonePath);
  const toolchains =
    raw['toolchains'] === undefined ? undefined : parseToolchains(raw['toolchains'], clonePath);
  const screenWalk =
    raw['screenWalk'] === undefined ? undefined : parseScreenWalk(object(raw, 'screenWalk'));

  const actionsMinutes =
    raw['actionsMinutes'] === undefined
      ? undefined
      : parseActionsMinutes(object(raw, 'actionsMinutes'));

  const agent = parseAgentSettings(object(raw, 'agent'));
  if (!agent.valid) throw new ConfigError(`agent.${agent.problem}`);
  const triage =
    raw['triage'] === undefined ? undefined : parseAgentSettings(object(raw, 'triage'));
  if (triage && !triage.valid) throw new ConfigError(`triage.${triage.problem}`);

  const wiki = raw['wiki'] === undefined ? undefined : parseWiki(object(raw, 'wiki'));
  const name = text(raw, 'name', '');
  const services = raw['services'] === undefined ? undefined : parseServices(raw['services']);
  if (wiki && isWithin(normalize(wiki.clonePath), normalize(clonePath))) {
    // A sandbox writes the project's clone; the wiki's would be its to write too.
    throw new ConfigError('wiki.clonePath must be a clone of its own, outside clonePath');
  }
  if (services && !DOCKER_NAME.test(name)) {
    throw new ConfigError('name must be a valid container name part when the project has services');
  }

  return {
    name,
    tracker: { kind: 'github', repo },
    clonePath,
    baseBranch: text(raw, 'baseBranch', ''),
    branchPrefix: text(raw, 'branchPrefix', ''),
    ...(branchName ? { branchName } : {}),
    readyLabel: raw['readyLabel'] === undefined ? 'ready-for-agent' : text(raw, 'readyLabel', ''),
    ...(maxParallelTickets === undefined
      ? {}
      : { maxParallelTickets: maxParallelTickets as number }),
    pinnedIssue: pinnedIssue as number,
    trustedAuthors: authors as string[],
    githubApp,
    notify,
    policyPath,
    agent: agent.settings,
    ...(triage?.valid ? { triage: triage.settings } : {}),
    ...(wiki ? { wiki } : {}),
    ...(services ? { services } : {}),
    ...(gitHooksInstall === undefined ? {} : { gitHooksInstall: gitHooksInstall as string[] }),
    ...ignored,
    ...(toolchains ? { toolchains } : {}),
    ...(screenWalk ? { screenWalk } : {}),
    ...(actionsMinutes ? { actionsMinutes } : {}),
  };
};

/** What GitHub takes as a person's login: letters, digits and single dashes, at most 39. */
export const GITHUB_LOGIN = /^[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}$/;

/** Whether `path`, as written, lies inside ~/.conductor/ of `home`, and is not that folder. */
export const isUnderHostFolder = (path: string, home: string): boolean => {
  const folder = normalize(hostFolder(home));
  const written = normalize(path);
  return written !== folder && isWithin(written, folder);
};

/** The App's id and the path of its key, both required (ADR 0019). */
const parseGitHubApp = (raw: Json, home: string): GitHubAppConfig => {
  if (raw['githubApp'] === undefined) {
    throw new ConfigError(
      'githubApp is missing: the GitHub App the Conductor writes as, { "appId", "privateKeyPath" } (ADR 0019)',
    );
  }
  const app = object(raw, 'githubApp');
  const appId = app['appId'];
  if (!(Number.isInteger(appId) && (appId as number) > 0)) {
    throw new ConfigError("githubApp.appId must be the App's id, a whole number");
  }
  const privateKeyPath = text(app, 'privateKeyPath', 'githubApp.');
  if (!isAbsolute(privateKeyPath)) {
    throw new ConfigError('githubApp.privateKeyPath must be an absolute path');
  }
  if (!isUnderHostFolder(privateKeyPath, home)) {
    throw new ConfigError('githubApp.privateKeyPath must be a file under ~/.conductor/ (ADR 0019)');
  }
  return { appId: appId as number, privateKeyPath };
};

/** The budget of Actions minutes and its reserve, 0 when left out. */
const parseActionsMinutes = (minutes: Json): ActionsMinutesConfig => {
  const { budget, reserve = 0 } = minutes;
  if (!(Number.isInteger(budget) && (budget as number) >= 1)) {
    throw new ConfigError('actionsMinutes.budget must be a whole number of at least 1');
  }
  if (!(Number.isInteger(reserve) && (reserve as number) >= 0)) {
    throw new ConfigError('actionsMinutes.reserve must be a whole number of at least 0');
  }
  if ((reserve as number) > (budget as number)) {
    throw new ConfigError('actionsMinutes.reserve must not be more than the budget');
  }
  return { budget: budget as number, reserve: reserve as number };
};

/** Every `{name}` in `word`. */
const placeholdersIn = (word: string): string[] =>
  [...word.matchAll(/\{([^{}]*)\}/g)].map((match) => match[1] ?? '');

/** Throw unless every placeholder of `words` is one `key` may use. */
const checkPlaceholders = (
  key: keyof typeof SCREEN_WALK_PLACEHOLDERS,
  words: readonly string[],
): void => {
  const allowed: readonly string[] = SCREEN_WALK_PLACEHOLDERS[key];
  for (const name of words.flatMap(placeholdersIn)) {
    if (!allowed.includes(name)) throw new ConfigError(`screenWalk.${key} may not use {${name}}`);
  }
};

const isCommand = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((word) => typeof word === 'string' && word !== '');

/** The walk's file and commands, each placeholder one its command may use (ADR 0008). */
const parseScreenWalk = (walk: Json): ScreenWalkConfig => {
  const file = text(walk, 'file', 'screenWalk.');
  checkPlaceholders('file', [file]);
  if (!file.includes('{ticket}')) {
    throw new ConfigError('screenWalk.file must name the ticket with {ticket}');
  }
  if (!isRepoPath(file.replaceAll('{ticket}', '1'))) {
    throw new ConfigError('screenWalk.file must be a path inside the repository');
  }
  const command = (key: 'install' | 'start' | 'walk' | 'child' | 'stop', optional: boolean) => {
    const value = walk[key];
    if (value === undefined && optional) return undefined;
    if (!isCommand(value)) {
      throw new ConfigError(`screenWalk.${key} must be a command: a non-empty list of words`);
    }
    checkPlaceholders(key, value);
    return value;
  };
  const install = command('install', true);
  const start = command('start', false) as string[];
  const walkCommand = command('walk', false) as string[];
  const child = command('child', false) as string[];
  const stop = command('stop', true);
  const timeout = walk['timeoutMinutes'];
  if (timeout !== undefined && !(Number.isInteger(timeout) && (timeout as number) >= 1)) {
    throw new ConfigError('screenWalk.timeoutMinutes must be a whole number of at least 1');
  }
  return {
    file,
    ...(install ? { install } : {}),
    start,
    walk: walkCommand,
    child,
    ...(stop ? { stop } : {}),
    timeoutMinutes: (timeout as number | undefined) ?? DEFAULT_SCREEN_WALK_TIMEOUT_MINUTES,
  };
};

/**
 * Where a project keeps, in its repository, a copy of its walk's block, as
 * `{"screenWalk": {...}}` (jhancarlosmj/conductor#41). The agents see only the
 * repository, so the copy tells them how they are walked; the Conductor reads
 * it from the base only to compare it with the host's block, and never runs it
 * (ADR 0008).
 */
export const WALK_BLOCK_COPY = 'docs/conductor-screen-walk.json';

/** The keys of a walk's block, in the order a comparison names them. */
export const SCREEN_WALK_KEYS = [
  'file',
  'install',
  'start',
  'walk',
  'child',
  'stop',
  'timeoutMinutes',
] as const;

export type ScreenWalkKey = (typeof SCREEN_WALK_KEYS)[number];

/** One key whose value the repository's copy and the host's block do not share. */
export interface WalkBlockDifference {
  readonly key: ScreenWalkKey;
  /** The host's value; absent when the host's block leaves the key out. */
  readonly host?: string | readonly string[] | number;
  /** The copy's value; absent when the copy leaves the key out. */
  readonly repository?: string | readonly string[] | number;
  /** The words of a command that only the host's has, as many times as it has them more. */
  readonly onlyHost: readonly string[];
  /** And those that only the copy has. */
  readonly onlyRepository: readonly string[];
}

/** How the repository's copy of the walk's block stands against the host's. */
export type WalkBlockMismatch =
  | { readonly kind: 'invalid'; readonly problem: string }
  | { readonly kind: 'different'; readonly differences: readonly WalkBlockDifference[] };

/** The words of `words` that `other` lacks, each as many times as `words` has it more. */
const wordsBeyond = (words: readonly string[], other: readonly string[]): string[] => {
  const left = [...other];
  return words.filter((word) => {
    const at = left.indexOf(word);
    if (at === -1) return true;
    left.splice(at, 1);
    return false;
  });
};

const asWords = (value: string | readonly string[] | number | undefined): readonly string[] =>
  Array.isArray(value) ? value : [];

/**
 * Compare `text`, the repository's copy of the walk's block, with the host's
 * block: undefined when they are the same, otherwise why the copy is not
 * valid, with the same checks as the configuration, or each key that differs
 * (jhancarlosmj/conductor#41). Only data is read from `text`: nothing here
 * runs what it says.
 */
export const compareWalkBlock = (
  host: ScreenWalkConfig,
  text: string,
): WalkBlockMismatch | undefined => {
  let copy: ScreenWalkConfig;
  try {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new ConfigError(`the file is not JSON: ${(error as Error).message}`);
    }
    if (!isObject(raw)) throw new ConfigError('the file must be a JSON object');
    copy = parseScreenWalk(object(raw, 'screenWalk'));
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return { kind: 'invalid', problem: error.message };
  }
  const differences = SCREEN_WALK_KEYS.flatMap((key): WalkBlockDifference[] => {
    const ours = host[key];
    const theirs = copy[key];
    if (JSON.stringify(ours) === JSON.stringify(theirs)) return [];
    return [
      {
        key,
        ...(ours === undefined ? {} : { host: ours }),
        ...(theirs === undefined ? {} : { repository: theirs }),
        onlyHost: wordsBeyond(asWords(ours), asWords(theirs)),
        onlyRepository: wordsBeyond(asWords(theirs), asWords(ours)),
      },
    ];
  });
  return differences.length ? { kind: 'different', differences } : undefined;
};

/** What Docker accepts in a container's name. */
const DOCKER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const SERVICE_NAME = /^[a-z][a-z0-9-]*$/;
const IMAGE_DIGEST = /@sha256:[0-9a-f]{64}$/;
const VARIABLE = /^[A-Z_][A-Z0-9_]*$/;

const textRecord = (from: Json, key: string, where: string): Record<string, string> => {
  const value = from[key];
  if (!isObject(value) || !Object.values(value).every((v) => typeof v === 'string')) {
    throw new ConfigError(`${where}${key} must map names to strings`);
  }
  return value as Record<string, string>;
};

const parseServices = (raw: unknown): ServiceConfig[] => {
  if (!Array.isArray(raw)) throw new ConfigError('services must be a list');
  const names = new Set<string>();
  const variables = new Set<string>();
  return raw.map((entry, index) => {
    if (!isObject(entry)) throw new ConfigError(`services[${index}] must be an object`);
    const where = `services[${index}].`;

    const name = text(entry, 'name', where);
    if (!SERVICE_NAME.test(name)) {
      throw new ConfigError(
        `${where}name must start with a lowercase letter, then letters, digits and dashes`,
      );
    }
    if (names.has(name)) throw new ConfigError(`${where}name ${name} is used twice`);
    names.add(name);

    const image = text(entry, 'image', where);
    if (!IMAGE_DIGEST.test(image)) {
      throw new ConfigError(`${where}image must be pinned by digest (@sha256:...)`);
    }
    const port = entry['port'];
    if (!(Number.isInteger(port) && (port as number) > 0 && (port as number) < 65536)) {
      throw new ConfigError(`${where}port must be a port number`);
    }
    const environment =
      entry['environment'] === undefined ? {} : textRecord(entry, 'environment', where);

    const ready = entry['ready'];
    if (
      !Array.isArray(ready) ||
      ready.length === 0 ||
      !ready.every((arg) => typeof arg === 'string' && arg)
    ) {
      throw new ConfigError(`${where}ready must be a non-empty command, one argument per item`);
    }

    const urls = textRecord(entry, 'urls', where);
    if (Object.keys(urls).length === 0) throw new ConfigError(`${where}urls must name a URL`);
    for (const [variable, url] of Object.entries(urls)) {
      if (!VARIABLE.test(variable) || isReservedVariable(variable)) {
        throw new ConfigError(`${where}urls: ${variable} cannot be a sandbox variable`);
      }
      if (variables.has(variable)) throw new ConfigError(`${where}urls: ${variable} is used twice`);
      variables.add(variable);
      if (!url.includes('{port}')) throw new ConfigError(`${where}urls: ${variable} has no {port}`);
    }

    return { name, image, port: port as number, environment, ready: ready as string[], urls };
  });
};

/**
 * `ignoredFiles` and `ignoredFilesFrom`, both or neither. A path is one git
 * names, inside the repository and outside its git dir, and none lies inside
 * another, so no file is copied twice. The folder is outside the clone, which
 * a sandbox writes, so no agent puts there what the next run gets.
 */
const parseIgnoredFiles = (
  raw: Json,
  clonePath: string,
): Pick<ProjectConfig, 'ignoredFiles' | 'ignoredFilesFrom'> => {
  const paths = raw['ignoredFiles'];
  if (paths === undefined) return {};
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new ConfigError('ignoredFiles must be a non-empty list of paths');
  }
  for (const path of paths) {
    if (typeof path !== 'string' || !isRepoPath(path) || path.split('/')[0] === '.git') {
      throw new ConfigError(
        `ignoredFiles: ${JSON.stringify(path)} must be a path inside the repository`,
      );
    }
  }
  const inside = (path: string, other: string) => path === other || path.startsWith(`${other}/`);
  paths.forEach((path: string, at) => {
    if (paths.some((other: string, where) => where !== at && inside(path, other))) {
      throw new ConfigError(`ignoredFiles: ${path} is inside another of its paths, or given twice`);
    }
  });
  if (raw['ignoredFilesFrom'] === undefined) {
    throw new ConfigError('ignoredFiles needs ignoredFilesFrom, the folder they are copied from');
  }
  const from = text(raw, 'ignoredFilesFrom', '');
  if (!isAbsolute(from)) throw new ConfigError('ignoredFilesFrom must be an absolute path');
  if (
    isWithin(normalize(from), normalize(clonePath)) ||
    isWithin(normalize(clonePath), normalize(from))
  ) {
    // A sandbox writes the project's clone; what it puts there would reach the next run.
    throw new ConfigError('ignoredFilesFrom must be a folder of its own, outside clonePath');
  }
  return { ignoredFiles: paths as string[], ignoredFilesFrom: from };
};

/**
 * `toolchains`: each a folder of the host, absolute, outside the clone and
 * holding none of it, since a sandbox writes the clone and the copies live
 * under it, and the folders of it that go first on the PATH. No path holds a
 * colon, which would split the PATH. Whether each folder is there, and on
 * the clone's volume, is for the doctor and the copy to check (toolchains.ts):
 * the host may change after the JSON loads.
 */
const parseToolchains = (raw: unknown, clonePath: string): ToolchainConfig[] => {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ConfigError('toolchains must be a non-empty list of { "folder", "path" }');
  }
  const folders = new Set<string>();
  return raw.map((entry: unknown, index) => {
    const where = `toolchains[${index}].`;
    if (!isObject(entry)) throw new ConfigError(`toolchains[${index}] must be an object`);
    const folder = text(entry, 'folder', where);
    if (!isAbsolute(folder)) throw new ConfigError(`${where}folder must be an absolute path`);
    if (folder.includes(':')) throw new ConfigError(`${where}folder may not hold a colon`);
    const own = resolve(folder);
    if (isWithin(own, resolve(clonePath)) || isWithin(resolve(clonePath), own)) {
      throw new ConfigError(`${where}folder must be a folder of its own, outside clonePath`);
    }
    if (folders.has(own)) throw new ConfigError(`${where}folder ${folder} is given twice`);
    folders.add(own);
    const path = entry['path'];
    if (
      !Array.isArray(path) ||
      path.length === 0 ||
      !path.every((dir) => typeof dir === 'string' && isRepoPath(dir) && !dir.includes(':'))
    ) {
      throw new ConfigError(
        `${where}path must be a non-empty list of folders inside folder, such as "bin"`,
      );
    }
    return { folder, path: path as string[] };
  });
};

const parseWiki = (wiki: Json): WikiConfig => {
  const clonePath = text(wiki, 'clonePath', 'wiki.');
  if (!isAbsolute(clonePath)) throw new ConfigError('wiki.clonePath must be an absolute path');
  const paths = wiki['paths'];
  if (
    !Array.isArray(paths) ||
    paths.length === 0 ||
    !paths.every((glob) => typeof glob === 'string' && isRepoPath(glob))
  ) {
    throw new ConfigError('wiki.paths must be a non-empty list of globs inside the wiki');
  }
  return {
    clonePath,
    branch: wiki['branch'] === undefined ? 'main' : text(wiki, 'branch', 'wiki.'),
    paths: paths as string[],
    commitScope: text(wiki, 'commitScope', 'wiki.'),
  };
};

/**
 * The path of the JSON `target` names (jhancarlosmj/conductor#69): a path as
 * it is, a relative one read from `base`; a name, its file in `projectsDir`,
 * which is ~/.conductor/projects/ outside the tests.
 */
export const projectConfigPath = (target: string, projectsDir: string, base: string): string =>
  target.endsWith('.json') || target.includes('/')
    ? resolve(base, target)
    : join(projectsDir, `${target}.json`);

export const loadConfig = async (path: string, home?: string): Promise<ProjectConfig> => {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new ConfigError(`cannot read ${path}: ${(error as Error).message}`);
  }
  return parseConfig(raw, home);
};
