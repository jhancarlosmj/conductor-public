// What `conductor doctor <name>` checks of a project of the Conductor
// (jhancarlosmj/conductor#49), in order: its JSON loads; its clone and its
// trusted clone are there; git reaches its origin with nobody to type a
// passphrase, as a tick must (#77); its clone holds a Claude token, mode 0600; the
// folders of its toolchains are there, on the clone's volume (#82); its
// repository has the labels of the Conductor's list and the pinned issue,
// pinned, and one it has under other capitals is a note that names it (#65);
// the GitHub App's key is a file of the host's user alone, mode
// 0600, outside every clone, and gets an installation token of the
// repository with ADR 0019's permissions and no `workflows`, and
// trustedAuthors does not name the App (#62); its base holds a policy that loads, and while it does not, the
// pull request of the starter policy that init opened is named (#70);
// each clone of a closed ticket the ticks keep, since its work is not all on
// the base, is a note with its size and why (#87);
// Docker answers, for a project with run services, the only part
// that needs it; the launchd job is written, and whether it is loaded; a
// dry run ends. Each check that fails says the command that fixes it. A
// job written but not loaded is a note, never a failure: init writes it and
// leaves the loading to the person. A JSON that does not load stops the rest,
// which need it. A JSON still in projects/ of a checkout of the Conductor,
// or a job that runs a checkout's src/main.ts, fails with the commands that
// move the one and rewrite the other (ADR 0021): nothing here migrates them.
// It only reads: GitHub through `gh`, launchd through
// `launchctl print`, and the dry run writes nothing either (dry-run.ts). The
// App's installation token is the one thing it asks of GitHub, and it gives
// the token back at once. Neither token nor the App's key is ever said.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, delimiter, dirname, join, normalize, sep } from 'node:path';
import { tokenIn } from './agent-token.ts';
import { isObject, loadConfig, projectConfigPath, type ProjectConfig } from './config.ts';
import { MISSING_CONFIG_FIX, unloadableConfigFix } from './broken-config.ts';
import {
  appLogin,
  fetchApi,
  FORBIDDEN_PERMISSION,
  GitHubAppError,
  installationToken,
  missingPermissions,
  readKeyFile,
  repoName,
  revokeToken,
  type AppIdentity,
  type GitHubApi,
} from './github-app.ts';
import { describeSize, folderKib, readKeptClones } from './closed-clones.ts';
import { appKeyPath, hostFolder, isOldJob, runDir, tokenFile } from './host-files.ts';
import {
  HTTPS_LOGIN_COMMAND,
  keychainCommands,
  missingLogin,
  type MissingLogin,
} from './github-host-keys.ts';
import { hostGit, sharedClone } from './host-git.ts';
import { cliPath } from './install.ts';
import {
  AWAITING_MERGE_EXIT,
  gh,
  launchdLabel,
  launchdPlist,
  PINNED_TITLE,
  planGitHub,
  policyOnBase,
  runnable,
  starterPullRequest,
  type Gh,
  type OtherCaseLabel,
} from './project-setup.ts';
import { parsePolicy } from './policy.ts';
import { toolchainProblems, type ToolchainProblem } from './toolchains.ts';
import { hasTrustedClone } from './trusted-clone.ts';

/** What the project's launchd job runs, and with which variables, as its plist says. */
export interface LaunchdJob {
  /** ProgramArguments: the installed conductor, `tick` and the JSON, as init writes them. */
  readonly program: readonly string[];
  /** EnvironmentVariables. */
  readonly env: Readonly<Record<string, string>>;
  /** WorkingDirectory: the checkout, in a job init wrote before ADR 0021; none since. */
  readonly workingDirectory?: string;
}

/** Whether git reached origin, and what it said when it did not. */
export type OriginAnswer =
  | { readonly reached: true }
  | { readonly reached: false; readonly why: string; readonly missing?: MissingLogin | undefined };

/** What the doctor asks of the world outside the project's files. */
export interface DoctorProbes {
  readonly gh: Gh;
  /** GitHub's REST API, which the App's key is tried on. */
  readonly api: GitHubApi;
  /** The id of the user the Conductor runs as, whose alone the App's key must be. */
  uid(): number;
  /**
   * Reads origin of the clone at `clonePath` with git, as a tick does, with
   * the keys the ssh agent holds or, without `agent`, with none of them.
   */
  origin(clonePath: string, agent: boolean): Promise<OriginAnswer>;
  /** Null when Docker answers; otherwise why it does not. */
  docker(): Promise<string | null>;
  /** Whether launchd has the job `label` loaded. */
  launchd(label: string): Promise<boolean>;
  /** The job the plist at `path` describes; null when there is none or it cannot be read. */
  job(path: string): Promise<LaunchdJob | null>;
  /**
   * Run a dry run of the project at `configPath`, with the environment of
   * `job` when there is one, as launchd would run it: whether it ended well,
   * and what it said.
   */
  dryTick(
    configPath: string,
    job: LaunchdJob | null,
  ): Promise<{ readonly ok: boolean; readonly output: string }>;
}

export interface DoctorOptions {
  /** The project's name, as in ~/.conductor/projects/<name>.json, or the path of its JSON. */
  readonly target: string;
  /** Where the projects' JSON files live: ~/.conductor/projects/ outside the tests. */
  readonly projectsDir: string;
  readonly launchAgentsDir: string;
  /**
   * The Conductor's own folder, the checkout or dist/ of the package. In a
   * checkout, its projects/ is where a project lived before ADR 0021.
   */
  readonly checkout: string;
  /** The folder the doctor runs in, which a relative path is read from, as the tick reads it. */
  readonly cwd: string;
  /** The user's home, whose ~/.conductor/ holds the App's key. */
  readonly home: string;
}

export type DoctorCheckId =
  | 'config'
  | 'clones'
  | 'kept-clones'
  | 'origin'
  | 'token'
  | 'toolchains'
  | 'github'
  | 'github-app-key'
  | 'github-app'
  | 'trusted-authors'
  | 'policy'
  | 'docker'
  | 'launchd'
  | 'dry-tick';

/** One check: it passed, it failed, or it says something that is no failure. */
export interface DoctorCheck {
  readonly id: DoctorCheckId;
  readonly status: 'ok' | 'fail' | 'note';
  readonly says: string;
  /** The command that fixes it. */
  readonly fix?: string;
  /** Lines of output that go with it, such as the dry run's. */
  readonly detail?: readonly string[];
  /**
   * The open pull request this failure waits on, when merging it is all
   * that fixes it: the starter policy's (#70).
   */
  readonly awaiting?: string;
}

const ok = (id: DoctorCheckId, says: string, detail?: readonly string[]): DoctorCheck => ({
  id,
  status: 'ok',
  says,
  ...(detail ? { detail } : {}),
});

const fail = (
  id: DoctorCheckId,
  says: string,
  fix: string,
  detail?: readonly string[],
): DoctorCheck => ({ id, status: 'fail', says, ...(detail ? { detail } : {}), fix });

/**
 * Whether `path` is in projects/ of a checkout of the Conductor, where a
 * project lived before ADR 0021: a folder named projects beside src/main.ts.
 */
const inCheckout = (path: string) =>
  basename(dirname(path)) === 'projects' &&
  existsSync(join(dirname(dirname(path)), 'src', 'main.ts'));

/**
 * The checkout an old job runs src/main.ts of, as init wrote it before ADR
 * 0021: the folder of its src/main.ts, named whole or from its WorkingDirectory.
 */
const checkoutOfJob = (job: LaunchdJob | null): string | undefined => {
  for (const arg of job?.program ?? []) {
    if (arg.endsWith('/src/main.ts') && arg.startsWith('/')) return dirname(dirname(arg));
    if (arg === 'src/main.ts' && job?.workingDirectory) return job.workingDirectory;
  }
  return undefined;
};

/**
 * The path of the JSON `target` names: a path as it is, a name in
 * `projectsDir`, or, when it is not there, in projects/ of the Conductor's
 * own checkout or of the one the project's old job runs (#68), where it was
 * before ADR 0021, so the doctor can say to move it.
 */
const configPathOf = (target: string, options: DoctorOptions, job: LaunchdJob | null) => {
  const path = projectConfigPath(target, options.projectsDir, options.cwd);
  if (dirname(path) !== options.projectsDir || existsSync(path)) return path;
  const checkouts = [options.checkout, checkoutOfJob(job)].filter(
    (dir): dir is string => dir !== undefined,
  );
  const old = checkouts
    .map((checkout) => join(checkout, 'projects', basename(path)))
    .find((candidate) => existsSync(candidate));
  return old ?? path;
};

/** The init that finishes the project, with its name when it is not the repository's. */
const initCommand = (config: ProjectConfig) => {
  const repoName = config.tracker.repo.split('/')[1];
  return `conductor init ${config.tracker.repo}${config.name === repoName ? '' : ` --name ${config.name}`}`;
};

const checkClones = (config: ProjectConfig): DoctorCheck => {
  const clone = existsSync(join(config.clonePath, '.git'));
  const trusted = hasTrustedClone(config);
  if (clone && trusted) {
    return ok('clones', `El clon y el clon de confianza están en ${config.clonePath}.`);
  }
  if (clone) {
    // Made by the first fetch of a tick, as init makes it (trusted-clone.ts).
    return {
      id: 'clones',
      status: 'note',
      says: `El clon está en ${config.clonePath}, pero aún no el clon de confianza: lo hará el primer fetch de un tick.`,
      fix: initCommand(config),
    };
  }
  const says = `No hay clon en ${config.clonePath}${trusted ? '.' : ', ni clon de confianza.'}`;
  return fail('clones', says, initCommand(config));
};

/**
 * The clones of closed tickets the ticks keep, since their work is not all on
 * the base (closed-clones.ts, #87): a note naming each ticket, with the size
 * of its folder and why. No tick removes them, so a person decides; the doctor
 * removes nothing and gives no command that would.
 */
const checkKeptClones = async (config: ProjectConfig): Promise<DoctorCheck[]> => {
  const kept = await readKeptClones(config.clonePath);
  if (!kept.length) return [];
  const detail: string[] = [];
  for (const { ticket, why } of kept) {
    const folder = runDir(config.clonePath, ticket);
    const kib = await folderKib(folder);
    const size = kib === null ? 'tamaño desconocido' : describeSize(kib);
    detail.push(`#${ticket} (${size}, ${folder}): ${why.replace(/\.$/u, '')}.`);
  }
  const clones =
    kept.length === 1
      ? 'el clon de 1 ticket cerrado'
      : `los clones de ${kept.length} tickets cerrados`;
  return [
    {
      id: 'kept-clones',
      status: 'note',
      says: `Los ticks conservan ${clones}, porque su trabajo no está todo en \`${config.baseBranch}\`: decide tú si sobran.`,
      detail,
    },
  ];
};

/**
 * Whether git reaches origin with no one at a terminal, as in a tick. A key
 * only the ssh agent holds is a note: the agent forgets it when the Mac restarts.
 */
const checkOrigin = async (
  config: ProjectConfig,
  options: DoctorOptions,
  probes: DoctorProbes,
): Promise<DoctorCheck[]> => {
  // With no clone there is no origin to read, and checkClones says so.
  if (!existsSync(join(config.clonePath, '.git'))) return [];
  const alone = await probes.origin(config.clonePath, false);
  if (alone.reached) return [ok('origin', 'git llega a origin sin pedir contraseña.')];
  const fix = keychainCommands(options.home);
  if (alone.missing === 'ssh-key' && (await probes.origin(config.clonePath, true)).reached) {
    return [
      {
        id: 'origin',
        status: 'note',
        says: 'git llega a origin solo con la clave SSH que guarda el agente de SSH, que puede olvidarla al reiniciar el Mac: entonces fallarían los ticks.',
        fix,
      },
    ];
  }
  if (alone.missing === 'ssh-key') {
    return [
      fail(
        'origin',
        'GitHub no acepta la clave SSH de este Mac, o la clave tiene contraseña y un tick no puede escribirla.',
        fix,
      ),
    ];
  }
  if (alone.missing === 'https-login') {
    return [
      fail(
        'origin',
        'git no tiene un login que valga para llegar a origin por HTTPS.',
        HTTPS_LOGIN_COMMAND,
      ),
    ];
  }
  return [
    fail(
      'origin',
      `git no llega a origin: ${alone.why}`,
      `git -C ${sh(config.clonePath)} ls-remote origin HEAD`,
    ),
  ];
};

const checkToken = async (config: ProjectConfig): Promise<DoctorCheck> => {
  const path = tokenFile(config.clonePath);
  const found = await lstat(path).catch(() => null);
  if (!found) return fail('token', `No hay token de Claude en ${path}.`, initCommand(config));
  if (!found.isFile()) {
    return fail('token', `${path} no es un archivo.`, `rm ${sh(path)} && ${initCommand(config)}`);
  }
  if (!tokenIn(await readFile(path, 'utf8'))) {
    return fail('token', `${path} no tiene token de Claude.`, initCommand(config));
  }
  const mode = found.mode & 0o777;
  if (mode !== 0o600) {
    return fail(
      'token',
      `${path} tiene permisos ${mode.toString(8)}, no 600.`,
      `chmod 600 ${sh(path)}`,
    );
  }
  return ok('token', `El token de Claude está en ${path}, con permisos 600.`);
};

/** What the doctor says of a toolchain that cannot be copied for a run (#82). */
const toolchainSays = (problem: ToolchainProblem): string => {
  switch (problem.kind) {
    case 'missing':
      return `La carpeta ${problem.folder} no existe.`;
    case 'not-a-folder':
      return `${problem.folder} no es una carpeta.`;
    case 'missing-path':
      return `La carpeta ${problem.folder} no tiene la subcarpeta ${problem.path} que nombra su path.`;
    case 'other-volume':
      return `La carpeta ${problem.folder} está en otro volumen que el clon, ${problem.clonePath}: clonefile(2) no puede copiarla.`;
  }
};

/**
 * Whether each run that gets the project's toolchains can have its copy
 * (#82): each folder and each folder of its path is there, on the clone's
 * volume. A project that names none has no such check, as before.
 */
const checkToolchains = async (
  config: ProjectConfig,
  configPath: string,
): Promise<DoctorCheck[]> => {
  if (!config.toolchains?.length) return [];
  const problems = await toolchainProblems(config.toolchains, config.clonePath);
  const folders = config.toolchains.map((toolchain) => toolchain.folder).join(', ');
  if (!problems.length) {
    return [ok('toolchains', `Cada ejecución tendrá su copia de ${folders}.`)];
  }
  return [
    fail(
      'toolchains',
      'No se pueden copiar las herramientas de toolchains: ni el agente ni un revisor arrancan.',
      `instala lo que falta, o corrige toolchains en ${configPath}, con carpetas en el volumen de ${config.clonePath}`,
      problems.map(toolchainSays),
    ),
  ];
};

/**
 * `word` as a shell reads it back whole: as it is when it holds nothing a
 * shell treats apart, otherwise in single quotes, so a fix runs as pasted.
 */
const sh = (word: string): string =>
  /^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

/** The wizard a person runs to create the App and lay its key down (#62). */
const wizardCommand = (options: DoctorOptions) =>
  `bash ${sh(join(options.checkout, 'scripts', 'create-github-app.sh'))}`;

/** Whether `path` is `root` or lies inside it. */
const isWithin = (path: string, root: string): boolean =>
  path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/** `path` with every link resolved, as far as it exists. */
const resolved = async (path: string): Promise<string> => {
  const real = await realpath(path).catch(() => undefined);
  if (real !== undefined) return real;
  const parent = dirname(path);
  return parent === path ? path : join(await resolved(parent), basename(path));
};

/**
 * Every clone the Conductor works in on this host: this project's and its
 * wiki's, and those of each project in `projectsDir` whose JSON names them,
 * though it may not load.
 */
const clonesOfHost = async (config: ProjectConfig, projectsDir: string): Promise<string[]> => {
  const clones = [config.clonePath, ...(config.wiki ? [config.wiki.clonePath] : [])];
  for (const file of (await readdir(projectsDir).catch(() => [])).sort()) {
    if (!file.endsWith('.json')) continue;
    try {
      const raw: unknown = JSON.parse(await readFile(join(projectsDir, file), 'utf8'));
      if (!isObject(raw)) continue;
      const wiki = raw['wiki'];
      for (const path of [raw['clonePath'], isObject(wiki) ? wiki['clonePath'] : undefined]) {
        if (typeof path === 'string' && path.startsWith('/') && !clones.includes(path)) {
          clones.push(path);
        }
      }
    } catch {
      // A JSON that does not read names no clone.
    }
  }
  return clones;
};

/**
 * The App's key (ADR 0019): a file, not a link, of the user the Conductor
 * runs as, mode 0600, under ~/.conductor/ wherever its links lead, and
 * outside every clone, that no sandbox mounts.
 */
const checkAppKey = async (
  config: ProjectConfig,
  configPath: string,
  options: DoctorOptions,
  probes: DoctorProbes,
): Promise<DoctorCheck> => {
  const path = config.githubApp.privateKeyPath;
  const found = await lstat(path).catch(() => null);
  if (!found) {
    return fail(
      'github-app-key',
      `No hay clave de la GitHub App en ${path}.`,
      wizardCommand(options),
    );
  }
  if (found.isSymbolicLink()) {
    return fail(
      'github-app-key',
      `${path} es un enlace, no un fichero.`,
      `install -m 600 ${sh(path)} ${sh(`${path}.copy`)} && mv ${sh(`${path}.copy`)} ${sh(path)}`,
    );
  }
  if (!found.isFile()) {
    return fail('github-app-key', `${path} no es un fichero.`, wizardCommand(options));
  }
  const problems: string[] = [];
  const fixes: string[] = [];
  const uid = probes.uid();
  if (found.uid !== uid) {
    problems.push(`${path} es del usuario ${found.uid}, no del que ejecuta el Conductor (${uid}).`);
    fixes.push(`sudo chown $(id -u) ${sh(path)}`);
  }
  const mode = found.mode & 0o777;
  if (mode !== 0o600) {
    problems.push(`${path} tiene permisos ${mode.toString(8)}, no 600.`);
    fixes.push(`chmod 600 ${sh(path)}`);
  }
  const real = await resolved(path);
  const folder = hostFolder(options.home);
  const moved = `mv ${sh(path)} ${sh(appKeyPath(options.home, config.tracker.repo))}`;
  const inFolder = await resolved(folder);
  if (!(real !== inFolder && isWithin(real, inFolder))) {
    problems.push(
      `${path} no está dentro de ${folder}, como pide el ADR 0019: lleva a ${real}. Muévela allí y pon su nueva ruta en githubApp.privateKeyPath de ${configPath}.`,
    );
    fixes.push(moved);
  }
  for (const clone of await clonesOfHost(config, options.projectsDir)) {
    if (isWithin(real, await resolved(normalize(clone)))) {
      problems.push(
        `${path} está dentro del clon ${clone}, que un sandbox monta. Muévela y pon su nueva ruta en githubApp.privateKeyPath de ${configPath}.`,
      );
      if (!fixes.includes(moved)) fixes.push(moved);
      break;
    }
  }
  if (problems.length) return fail('github-app-key', problems.join(' '), fixes.join(' && '));
  return ok(
    'github-app-key',
    `La clave de la GitHub App está en ${path}: un fichero tuyo, con permisos 600, fuera de todo clon.`,
  );
};

/** Where the App's permissions are changed: its owner's settings, a person's or an organization's. */
const appSettingsUrl = ({ slug, owner }: AppIdentity) =>
  owner.type === 'Organization'
    ? `https://github.com/organizations/${owner.login}/settings/apps/${slug}/permissions`
    : `https://github.com/settings/apps/${slug}/permissions`;

/**
 * Whether the App's key gets an installation token of the repository, with
 * the permissions of ADR 0019 and no `workflows`; the token is given back at
 * once. The App GitHub named, for the check of trustedAuthors.
 */
const checkApp = async (
  config: ProjectConfig,
  configPath: string,
  options: DoctorOptions,
  probes: DoctorProbes,
  keyCheck: DoctorCheck,
): Promise<{ readonly check: DoctorCheck; readonly app: AppIdentity | undefined }> => {
  const { appId, privateKeyPath } = config.githubApp;
  const { repo } = config.tracker;
  if (keyCheck.status === 'fail') {
    // A key others may read, or a link, is neither read nor signed with.
    return {
      check: fail(
        'github-app',
        'No pruebo la App con una clave que no pasa la comprobación de arriba.',
        keyCheck.fix ?? wizardCommand(options),
      ),
      app: undefined,
    };
  }
  const key = await readKeyFile(privateKeyPath).catch(() => undefined);
  if (key === undefined) {
    return {
      check: fail(
        'github-app',
        `No puedo leer la clave de la GitHub App (${privateKeyPath}): sin ella no hay token.`,
        wizardCommand(options),
      ),
      app: undefined,
    };
  }
  let grant;
  try {
    grant = await installationToken(probes.api, { appId, privateKey: key }, repoName(repo));
  } catch (error) {
    if (!(error instanceof GitHubAppError)) throw error;
    const app = error.app;
    const failure = {
      key: () =>
        fail(
          'github-app',
          `${privateKeyPath} no es una clave privada RSA en PEM.`,
          wizardCommand(options),
        ),
      refused: () =>
        fail(
          'github-app',
          `GitHub no acepta la clave de la App ${appId}: ${error.message}. El id y la clave deben ser de la misma App, instalada en ${repo}.`,
          `revisa githubApp.appId en ${configPath}, o genera otra clave con ${wizardCommand(options)}`,
        ),
      'not-installed': () =>
        fail(
          'github-app',
          `La App ${appLogin(app?.slug ?? String(appId))} no está instalada en ${repo}.`,
          `open https://github.com/apps/${app?.slug ?? ''}/installations/new`,
        ),
      unreachable: () =>
        fail(
          'github-app',
          `No puedo preguntar a GitHub por la App ${appId}: ${error.message}`,
          'curl -sI https://api.github.com',
        ),
    }[error.kind];
    return { check: failure(), app };
  }
  await revokeToken(probes.api, grant.token);
  const login = appLogin(grant.slug);
  const problems: string[] = [];
  if (grant.permissions[FORBIDDEN_PERMISSION] !== undefined) {
    problems.push(
      `La App ${login} tiene el permiso ${FORBIDDEN_PERMISSION} en ${repo}: con él podría cambiar .github/workflows/. Quítalo y acepta el cambio en la instalación.`,
    );
  }
  const missing = missingPermissions(grant.permissions);
  if (missing.length) {
    problems.push(
      `A la App ${login} le faltan en ${repo} los permisos ${missing.join(', ')}. Dáselos y acepta el cambio en la instalación.`,
    );
  }
  if (problems.length) {
    return {
      check: fail('github-app', problems.join(' '), `open ${appSettingsUrl(grant)}`),
      app: grant,
    };
  }
  return {
    check: ok(
      'github-app',
      `La App ${login} (id ${appId}) obtiene un token de ${repo}, con los permisos del ADR 0019 y sin workflows.`,
    ),
    app: grant,
  };
};

/**
 * trustedAuthors must not name the App, as GitHub's REST API, its GraphQL
 * API or gh write its login: the Conductor's comments would count as a
 * person's answer (ADR 0019).
 */
const checkTrustedAuthors = (
  config: ProjectConfig,
  configPath: string,
  app: AppIdentity | undefined,
): DoctorCheck => {
  if (!app) {
    return {
      id: 'trusted-authors',
      status: 'note',
      says: 'No sé el login de la App mientras GitHub no acepte su clave: trustedAuthors no se comprueba.',
    };
  }
  const login = appLogin(app.slug);
  const names = new Set([app.slug, login, `app/${app.slug}`].map((name) => name.toLowerCase()));
  const named = config.trustedAuthors.find((author) => names.has(author.toLowerCase()));
  if (named !== undefined) {
    return fail(
      'trusted-authors',
      `trustedAuthors de ${configPath} nombra a la App ${login}: sus comentarios contarían como la respuesta de una persona.`,
      `quita ${named} de trustedAuthors en ${configPath}`,
    );
  }
  return ok('trusted-authors', `trustedAuthors no nombra a la App ${login}.`);
};

/** Whether the issue `number` of `repo` exists and is closed, or does not exist at all. */
const closedOrMissing = async (
  run: Gh,
  repo: string,
  number: number,
): Promise<'closed' | 'missing'> => {
  try {
    await run(['issue', 'view', String(number), '-R', repo, '--json', 'state']);
    return 'closed';
  } catch (error) {
    if (error instanceof Error && error.message.includes('Could not resolve')) return 'missing';
    throw error;
  }
};

const checkGitHub = async (
  config: ProjectConfig,
  configPath: string,
  run: Gh,
): Promise<DoctorCheck> => {
  const { repo } = config.tracker;
  let plan;
  let pinned: 'closed' | 'missing' | undefined;
  try {
    plan = await planGitHub(run, repo, config.readyLabel, config.pinnedIssue);
    if (plan.closed !== undefined) pinned = await closedOrMissing(run, repo, plan.closed);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    // Whether the login or the repository is wrong, these two say which.
    return fail(
      'github',
      `No puedo leer ${repo} en GitHub: ${why}`,
      `gh auth status && gh repo view ${repo}`,
    );
  }
  const problems: string[] = [];
  const fixes: string[] = [];
  if (plan.closed !== undefined && pinned === 'closed') {
    problems.push(`El issue fijado #${plan.closed} de ${repo} está cerrado: el freno no se lee.`);
    fixes.push(`gh issue reopen ${plan.closed} -R ${repo}`);
  } else if (plan.closed !== undefined) {
    problems.push(
      `El issue fijado #${plan.closed} no existe en ${repo}: el freno no se lee. Crea uno, fíjalo y pon su número en pinnedIssue de ${configPath}.`,
    );
    fixes.push(
      `gh issue create -R ${repo} --title '${PINNED_TITLE}' --body 'Freno del Conductor.'`,
    );
  }
  if (plan.labels.length) {
    problems.push(
      `Faltan en ${repo} las etiquetas ${plan.labels.map((label) => label.name).join(', ')}.`,
    );
    fixes.push(initCommand(config));
  } else if (plan.issue && 'pin' in plan.issue) {
    problems.push(`El issue #${plan.issue.pin} de ${repo} no está fijado.`);
    fixes.push(`gh issue pin ${plan.issue.pin} -R ${repo}`);
  }
  const otherCase = otherCaseNote(plan.otherCase);
  if (problems.length) {
    return fail('github', [...problems, ...otherCase].join(' '), fixes.join(' && '));
  }
  const has = `${repo} tiene las etiquetas del Conductor y el issue fijado #${config.pinnedIssue}.`;
  if (!otherCase.length) return ok('github', has);
  return {
    id: 'github',
    status: 'note',
    says: [has, ...otherCase].join(' '),
    fix: plan.otherCase
      .map(({ name, found }) => `gh label edit ${sh(found)} -R ${repo} --name ${sh(name)}`)
      .join(' && '),
  };
};

/**
 * What the doctor says of the project's labels GitHub has with other capitals
 * (jhancarlosmj/conductor#65): no failure, since the Conductor compares names
 * as GitHub does, but the board and the comments say the configuration's.
 */
const otherCaseNote = (otherCase: readonly OtherCaseLabel[]): string[] => {
  if (!otherCase.length) return [];
  const named = otherCase.map(({ name, found }) => `${name} se llama ${found}`);
  const list = named.length > 1 ? `${named.slice(0, -1).join(', ')} y ${named.at(-1)}` : named[0];
  return [
    `En GitHub, ${list}: el Conductor las lee igual, porque GitHub no distingue mayúsculas, pero el tablero y los comentarios dicen el nombre de la configuración.`,
  ];
};

/**
 * The policy on the base, read from GitHub as the next tick's fetch would
 * find it. Until the starter policy's pull request is merged the project has
 * none, and the doctor names that pull request.
 */
const checkPolicy = async (config: ProjectConfig, run: Gh): Promise<DoctorCheck> => {
  const { repo } = config.tracker;
  const where = `${config.policyPath} en ${config.baseBranch}`;
  try {
    const text = await policyOnBase(run, repo, config.baseBranch, config.policyPath);
    if (text !== undefined) {
      try {
        parsePolicy(text);
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        return fail(
          'policy',
          `La política de ${repo} (${where}) no carga: ${why}`,
          `corrige ${config.policyPath} en ${config.baseBranch} de ${repo}`,
        );
      }
      return ok('policy', `origin/${config.baseBranch} tiene la política ${config.policyPath}.`);
    }
    const missing = `${repo} no tiene política: falta ${where}, y sin ella ningún ticket se revisa.`;
    const pull = await starterPullRequest(run, repo);
    return pull
      ? {
          ...fail(
            'policy',
            `${missing} La propone la PR de la política inicial, ${pull.url}: revísala, adáptala y mézclala.`,
            `gh pr view ${pull.number} -R ${repo} --web`,
          ),
          awaiting: pull.url,
        }
      : fail('policy', missing, initCommand(config));
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return fail(
      'policy',
      `No puedo leer la política de ${repo} (${where}) en GitHub: ${why}`,
      `gh auth status && gh repo view ${repo}`,
    );
  }
};

const checkDocker = async (config: ProjectConfig, probes: DoctorProbes): Promise<DoctorCheck> => {
  if (!config.services?.length) {
    return ok('docker', 'El proyecto no declara servicios: no necesita Docker.');
  }
  const problem = await probes.docker();
  return problem === null
    ? ok('docker', 'Docker responde.')
    : fail('docker', `Docker no responde: ${problem}`, 'open -a Docker');
};

/**
 * The commands a tick runs that the job lacks: conductor where
 * ProgramArguments names it, and node, which runs it, gh, git, claude and,
 * for a project with services, docker on the job's PATH, as launchd gives it
 * to the tick.
 */
const missingFromJob = (config: ProjectConfig, job: LaunchdJob): string[] => {
  const dirs = (job.env['PATH'] ?? '').split(delimiter).filter(Boolean);
  const onPath = (command: string) => dirs.some((dir) => runnable(join(dir, command)));
  const conductor = job.program[0];
  return [
    ...(conductor && runnable(conductor) ? [] : ['conductor']),
    ...['node', 'gh', 'git', 'claude', ...(config.services?.length ? ['docker'] : [])].filter(
      (command) => !onPath(command),
    ),
  ];
};

/** Whether `job` runs the tick of `configPath` with an installed conductor, as init writes it. */
const ticksWithConductor = (job: LaunchdJob, configPath: string) =>
  job.program.length === 3 && job.program[1] === 'tick' && job.program[2] === configPath;

/**
 * The failure of a job that runs a checkout's src/main.ts, or another JSON,
 * with the commands that rewrite it; `init` is the init that writes the new one.
 */
const rewriteJob = async (
  name: string,
  plist: string,
  job: LaunchdJob,
  configPath: string,
  init: string,
  probes: DoctorProbes,
): Promise<DoctorCheck> => {
  const label = launchdLabel(name);
  // init writes a plist only where there is none; launchd must let go of the old one first.
  const loaded = await probes.launchd(label);
  return fail(
    'launchd',
    isOldJob(job.program)
      ? `El job de launchd (${plist}) ejecuta src/main.ts de un checkout, no el ejecutable conductor.`
      : `El job de launchd (${plist}) no ejecuta conductor tick ${configPath}.`,
    `${loaded ? `launchctl bootout gui/$(id -u)/${label} && ` : ''}rm ${sh(plist)} && ${init}`,
  );
};

const checkLaunchd = async (
  config: ProjectConfig,
  configPath: string,
  options: DoctorOptions,
  probes: DoctorProbes,
  job: LaunchdJob | null,
): Promise<DoctorCheck> => {
  const label = launchdLabel(config.name);
  const plist = launchdPlist(options.launchAgentsDir, config.name);
  if (!existsSync(plist)) {
    return fail('launchd', `No hay job de launchd en ${plist}.`, initCommand(config));
  }
  if (!job) {
    return fail(
      'launchd',
      `No puedo leer el job de launchd de ${plist}.`,
      `rm ${sh(plist)} && ${initCommand(config)}`,
    );
  }
  if (!ticksWithConductor(job, configPath)) {
    return rewriteJob(config.name, plist, job, configPath, initCommand(config), probes);
  }
  const missing = missingFromJob(config, job);
  if (missing.length) {
    // init writes a plist only where there is none, with the PATH it finds then.
    return fail(
      'launchd',
      `El PATH del job de launchd (${plist}) no tiene ${missing.join(', ')}.`,
      `rm ${sh(plist)} && ${initCommand(config)}`,
    );
  }
  if (await probes.launchd(label)) {
    return ok('launchd', `El job de launchd ${label} está escrito y cargado.`);
  }
  return {
    id: 'launchd',
    status: 'note',
    says: `El job de launchd está escrito en ${plist}, pero no está cargado.`,
    fix: `launchctl bootstrap gui/$(id -u) ${sh(plist)}`,
  };
};

const lines = (output: string) => output.split('\n').filter((line) => line.trim() !== '');

const checkDryTick = async (
  configPath: string,
  probes: DoctorProbes,
  job: LaunchdJob | null,
): Promise<DoctorCheck> => {
  const { ok: ended, output } = await probes.dryTick(configPath, job);
  return ended
    ? ok('dry-tick', 'Un tick en seco termina.', lines(output))
    : fail(
        'dry-tick',
        'Un tick en seco no terminó bien.',
        `conductor tick ${sh(configPath)} --dry-run`,
        lines(output).slice(-10),
      );
};

/** The job of project `name`'s plist, and that plist; a null job when there is none. */
const jobOf = async (options: DoctorOptions, probes: DoctorProbes, name: string) => {
  const plist = launchdPlist(options.launchAgentsDir, name);
  return { plist, job: existsSync(plist) ? await probes.job(plist) : null };
};

/**
 * Every check of the project, in order. A JSON that is missing or does not
 * load stops them, but for an old job of a checkout, which is named all the same.
 */
export const doctorProject = async (
  options: DoctorOptions,
  probes: DoctorProbes,
): Promise<DoctorCheck[]> => {
  // The job of the name the target gives, read first: an old one says where the JSON was.
  const name = basename(
    projectConfigPath(options.target, options.projectsDir, options.cwd),
    '.json',
  );
  const named = await jobOf(options, probes, name);
  const configPath = configPathOf(options.target, options, named.job);
  const oldJob = async (): Promise<DoctorCheck[]> =>
    named.job && isOldJob(named.job.program)
      ? [
          await rewriteJob(
            name,
            named.plist,
            named.job,
            configPath,
            'conductor init <owner/repo>',
            probes,
          ),
        ]
      : [];
  if (!existsSync(configPath)) {
    return [fail('config', `No existe ${configPath}.`, MISSING_CONFIG_FIX), ...(await oldJob())];
  }
  let config: ProjectConfig;
  try {
    config = await loadConfig(configPath, options.home);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return [
      fail(
        'config',
        `${configPath} no carga: ${why}`,
        unloadableConfigFix(configPath, options.target),
      ),
      ...(await oldJob()),
    ];
  }
  const { job } = config.name === name ? named : await jobOf(options, probes, config.name);
  const moved = join(options.projectsDir, `${config.name}.json`);
  const keyCheck = await checkAppKey(config, configPath, options, probes);
  const app = await checkApp(config, configPath, options, probes, keyCheck);
  return [
    inCheckout(configPath)
      ? fail(
          'config',
          `${configPath} sigue en projects/ de un checkout del Conductor: los proyectos viven en ${options.projectsDir}.`,
          `mkdir -p ${sh(options.projectsDir)} && mv ${sh(configPath)} ${sh(moved)}`,
        )
      : ok('config', `${configPath} carga.`),
    checkClones(config),
    ...(await checkKeptClones(config)),
    ...(await checkOrigin(config, options, probes)),
    await checkToken(config),
    ...(await checkToolchains(config, configPath)),
    await checkGitHub(config, configPath, probes.gh),
    keyCheck,
    app.check,
    checkTrustedAuthors(config, configPath, app.app),
    await checkPolicy(config, probes.gh),
    await checkDocker(config, probes),
    await checkLaunchd(config, configPath, options, probes, job),
    await checkDryTick(configPath, probes, job),
  ];
};

/**
 * How the doctor exits: 0 when nothing fails; AWAITING_MERGE_EXIT, still a
 * failure, when every failure waits only on its open pull request, so init
 * can tell a project that lacks nothing but that merge; 1 otherwise.
 */
export const doctorExitCode = (checks: readonly DoctorCheck[]): number => {
  const failures = checks.filter((check) => check.status === 'fail');
  if (!failures.length) return 0;
  return failures.every((check) => check.awaiting !== undefined) ? AWAITING_MERGE_EXIT : 1;
};

const MARK = { ok: '✓', fail: '✗', note: '·' } as const;

/** The checks in words a person reads, ending with how many failed. */
export const describeDoctor = (checks: readonly DoctorCheck[]): string[] => {
  const out: string[] = [];
  for (const check of checks) {
    out.push(`${MARK[check.status]} ${check.says}`);
    for (const line of check.detail ?? []) out.push(`    ${line}`);
    if (check.fix)
      out.push(`  ${check.status === 'fail' ? 'Arreglo' : 'Para hacerlo'}: ${check.fix}`);
  }
  const failures = checks.filter((check) => check.status === 'fail').length;
  out.push(
    failures === 0
      ? 'Todo en orden.'
      : `✗ ${failures} ${failures === 1 ? 'comprobación falla' : 'comprobaciones fallan'}.`,
  );
  return out;
};

/** How long Docker and launchctl have to answer. */
const PROBE_TIMEOUT_MS = 20_000;
/** How long a dry run has: it reads every open issue and the journal. */
const DRY_TICK_TIMEOUT_MS = 5 * 60_000;

/** The variables launchd gives every job of the user's session, from this process's own. */
const launchdBase = (): Record<string, string> =>
  Object.fromEntries(
    ['HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR']
      .map((key) => [key, process.env[key]] as const)
      .filter((entry): entry is readonly [string, string] => entry[1] !== undefined),
  );

/** The probes of the host: `gh`, `docker info`, `launchctl print` and the job's `conductor tick --dry-run`. */
export const hostProbes = (checkout: string): DoctorProbes => ({
  gh,
  api: fetchApi(),
  uid: () => process.getuid?.() ?? 0,
  origin: async (clonePath, agent) => {
    let url = '';
    try {
      url = (await hostGit(sharedClone(clonePath), ['remote', 'get-url', 'origin'])).trim();
      await hostGit(null, ['ls-remote', '--quiet', url, 'HEAD'], {
        timeoutMs: PROBE_TIMEOUT_MS,
        env: { GIT_TERMINAL_PROMPT: '0', ...(agent ? {} : { SSH_AUTH_SOCK: undefined }) },
      });
      return { reached: true };
    } catch (error) {
      return {
        reached: false,
        why: error instanceof Error ? error.message : String(error),
        missing: missingLogin(url, error),
      };
    }
  },
  docker: () =>
    new Promise((resolve) => {
      execFile(
        'docker',
        ['info', '--format', '{{.ServerVersion}}'],
        { timeout: PROBE_TIMEOUT_MS },
        (error, _stdout, stderr) =>
          resolve(error ? (stderr.trim().split('\n')[0] ?? '') || error.message : null),
      );
    }),
  launchd: (label) =>
    new Promise((resolve) => {
      execFile(
        'launchctl',
        ['print', `gui/${process.getuid?.() ?? 0}/${label}`],
        { timeout: PROBE_TIMEOUT_MS },
        (error) => resolve(!error),
      );
    }),
  job: (path) =>
    new Promise((resolve) => {
      // plutil reads any plist launchd reads, whatever its format.
      execFile(
        'plutil',
        ['-convert', 'json', '-o', '-', path],
        { timeout: PROBE_TIMEOUT_MS },
        (error, stdout) => {
          if (error) return resolve(null);
          try {
            const plist = JSON.parse(stdout) as {
              ProgramArguments?: unknown;
              EnvironmentVariables?: unknown;
              WorkingDirectory?: unknown;
            };
            const program = Array.isArray(plist.ProgramArguments)
              ? plist.ProgramArguments.filter((arg): arg is string => typeof arg === 'string')
              : [];
            const env = Object.fromEntries(
              Object.entries((plist.EnvironmentVariables ?? {}) as Record<string, unknown>).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string',
              ),
            );
            const dir = plist.WorkingDirectory;
            resolve({
              program,
              env,
              ...(typeof dir === 'string' ? { workingDirectory: dir } : {}),
            });
          } catch {
            resolve(null);
          }
        },
      );
    }),
  dryTick: (configPath, job) =>
    new Promise((resolve) => {
      // As launchd runs the job: its conductor, and its variables over the few
      // a job of the user's session gets. A job init did not write, such as
      // one of a checkout, is run as this install's own tick, with its variables.
      const [command, args] =
        job && ticksWithConductor(job, configPath)
          ? [job.program[0] ?? '', ['tick', configPath, '--dry-run']]
          : [process.execPath, [cliPath, 'tick', configPath, '--dry-run']];
      const env = job ? { ...launchdBase(), ...job.env } : process.env;
      const child = spawn(command, args, {
        cwd: checkout,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: DRY_TICK_TIMEOUT_MS,
      });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
      child.on('error', (error) => resolve({ ok: false, output: `${output}${error.message}\n` }));
      child.on('close', (code, signal) =>
        resolve({
          ok: code === 0,
          output: signal ? `${output}Se paró con ${signal}.\n` : output,
        }),
      );
    }),
});
