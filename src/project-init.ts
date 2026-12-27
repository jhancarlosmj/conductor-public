// What `conductor init <owner/repo>` does to make a repository a project of
// the Conductor (jhancarlosmj/conductor#50): the project's clone, its trusted
// clone, its Claude token, its labels and pinned issue on GitHub, its JSON in
// ~/.conductor/projects/ with the GitHub App the Conductor writes as and
// the person it mentions (#62), the pull request of the starter policy when its
// base has no policy (#70), and its launchd plist, which runs the installed
// `conductor` (ADR 0021) and which it writes and never loads. Each step
// first looks at whether it is done, so a run cut midway is run again and
// does only what was left. Every write on GitHub waits for a person's «sí»,
// and the JSON is written right after, before any step on the host, so a
// later run reads the values of the first. The token never reaches the
// output: init never reads it from claude's output, which goes to the
// person's terminal, and whatever init itself says passes through the
// person's Io, which redacts it (redact.ts).
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { TOKEN_KEY, tokenIn } from './agent-token.ts';
import type { AgentSettings } from './agent-settings.ts';
import {
  DEFAULT_POLICY_PATH,
  GITHUB_LOGIN,
  isObject,
  isUnderHostFolder,
  loadConfig,
  parseConfig,
  type GitHubAppConfig,
  type ProjectConfig,
} from './config.ts';
import { appKeyPath, conductorDir, locksDir, tickLogPath, tokenFile } from './host-files.ts';
import {
  HTTPS_LOGIN_COMMAND,
  isUnknownGitHubHost,
  keychainCommands,
  missingLogin,
  knownHostsPath,
  trustGitHubHost,
} from './github-host-keys.ts';
import { hostGit, sharedClone } from './host-git.ts';
import { cliPath } from './install.ts';
import { DEFAULT_READY_LABEL } from './labels.ts';
import { FileLocks } from './lock.ts';
import { parsePolicy } from './policy.ts';
import {
  gh,
  launchdLabel,
  launchdPlist,
  AWAITING_MERGE_EXIT,
  PINNED_TITLE,
  planGitHub,
  policyOnBase,
  runnable,
  STARTER_BRANCH,
  starterPullRequest,
  type Gh,
  type GitHubPlan,
} from './project-setup.ts';
import { trustedClone, type TrustedClone } from './trusted-clone.ts';

/** The values init deduces, each of which a flag may set instead. */
export interface InitValues {
  readonly name: string;
  readonly baseBranch: string;
  readonly clonePath: string;
  readonly readyLabel: string;
  readonly branchPrefix: string;
  readonly maxParallelTickets: number;
}

/** The GitHub App the Conductor writes as, and the person it mentions (ADR 0019). */
export interface AppValues {
  readonly appId: number;
  readonly privateKeyPath: string;
  readonly notify: string;
}

export interface InitOptions {
  readonly repo: string;
  readonly flags: Partial<InitValues>;
  /** The App's id, its key's path and the notified person, from flags: init asks for each one missing. */
  readonly app: Partial<AppValues>;
  /** Where the projects' JSON files are: ~/.conductor/projects/ outside the tests. */
  readonly projectsDir: string;
  /** Where the plist goes; launchd's own folder unless a test names another. */
  readonly launchAgentsDir: string;
  /** The Conductor's own folder, the checkout or dist/ of the package, where the doctor runs. */
  readonly conductorRoot: string;
  /** The absolute path of the installed `conductor`, which the launchd job runs. */
  readonly conductor: string;
  /** Answer «sí» to the questions of GitHub, the labels' and the starter policy's, and to no other. */
  readonly yes: boolean;
  /** The project whose token to copy, without asking. */
  readonly copyTokenFrom?: string;
}

/** How init speaks to the person: every word out is redacted. */
export interface Io {
  say(text: string): void;
  /** Whether the person answers «sí»; no answer is a no. */
  ask(question: string): Promise<boolean>;
  /** What the person types after `question`; '' when nothing comes. */
  answer(question: string): Promise<string>;
  /** What the person types after `question`, never echoed; '' when nothing comes. */
  askSecret(question: string): Promise<string>;
  /** Take `secret` out of every word said from now on. */
  hide(secret: string): void;
  /** Run `claude setup-token` on the person's terminal, and return its exit code. */
  setupToken(): Promise<number | null>;
}

const PINNED_BODY = `Este issue fijado es el freno del Conductor para este repositorio.

Con la etiqueta \`conductor:paused\` puesta aquí, el Conductor no hace nada en ningún ticket. Puesta en un ticket, frena solo ese ticket. Quita la etiqueta para que siga.

No cierres este issue: el Conductor lo lee en cada tick.`;

/** What may name a project: its JSON file and its launchd job carry the name. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
/**
 * What a pasted Claude token must look like: whole, on one line, with no
 * space. One is about 108 characters, so one cut at a terminal's 80 columns
 * is too short.
 */
const TOKEN_SHAPE = /^sk-ant-[A-Za-z0-9_-]{93,400}$/;

export class InitError extends Error {
  override name = 'InitError';
}

export interface RepoInfo {
  readonly name: string;
  readonly defaultBranch: string;
  /** The URLs a clone of it may have as origin; the first is the one init clones from. */
  readonly urls: readonly string[];
}

/** The host of a repository's URL, or none when it is not a URL (a test's bare repository). */
const hostOf = (url: string): string | undefined => {
  try {
    return new URL(url).host || undefined;
  } catch {
    return undefined;
  }
};

/**
 * The repository as init clones it. The protocol is the one gh uses for the
 * repository's host: `gh auth login` sets it per host, so the global value
 * alone can say https while git reaches the host only by SSH.
 */
export const readRepo = async (run: Gh, repo: string): Promise<RepoInfo> => {
  const info = JSON.parse(
    await run(['repo', 'view', repo, '--json', 'name,defaultBranchRef,url,sshUrl']),
  ) as { name: string; defaultBranchRef: { name: string } | null; url: string; sshUrl: string };
  const host = hostOf(info.url);
  const protocol = (
    await run(['config', 'get', 'git_protocol', ...(host ? ['-h', host] : [])]).catch(() => '')
  ).trim();
  const https = [info.url, `${info.url}.git`];
  return {
    name: info.name,
    defaultBranch: info.defaultBranchRef?.name ?? '',
    urls: protocol === 'ssh' ? [info.sshUrl, ...https] : [...https, info.sshUrl],
  };
};

/** The values of a project init has not written yet: each flag, or what init deduces. */
const deduced = (flags: Partial<InitValues>, info: RepoInfo): InitValues => ({
  name: flags.name ?? info.name,
  baseBranch: flags.baseBranch ?? info.defaultBranch,
  clonePath: flags.clonePath ?? join(homedir(), '.conductor', 'clones', info.name),
  readyLabel: flags.readyLabel ?? DEFAULT_READY_LABEL,
  branchPrefix: flags.branchPrefix ?? 'agent/',
  maxParallelTickets: flags.maxParallelTickets ?? 1,
});

/** The values a project's JSON already holds; a flag that says otherwise is refused. */
const written = (config: ProjectConfig, flags: Partial<InitValues>, path: string): InitValues => {
  const values: InitValues = {
    name: config.name,
    baseBranch: config.baseBranch,
    clonePath: config.clonePath,
    readyLabel: config.readyLabel,
    branchPrefix: config.branchPrefix,
    maxParallelTickets: config.maxParallelTickets ?? 1,
  };
  for (const [key, value] of Object.entries(flags) as [keyof InitValues, unknown][]) {
    if (values[key] !== value) {
      throw new InitError(
        `${path} ya tiene ${key} = ${JSON.stringify(values[key])}: cámbialo en ese archivo, no con la orden`,
      );
    }
  }
  return values;
};

/**
 * The App's values the flags do not give, asked of the person: the App's
 * id, which has no default; its key's path, the wizard's by default; and
 * the login to mention, the person's own by default. `~/` is the home.
 */
const askApp = async (
  io: Io,
  flags: Partial<AppValues>,
  login: string,
  repo: string,
): Promise<AppValues> => {
  let appId = flags.appId;
  if (appId === undefined) {
    const answer = (
      await io.answer(
        'Id de la GitHub App del Conductor (lo da la página de la App, en General; el asistente scripts/create-github-app.sh te lleva allí):',
      )
    ).trim();
    appId = /^\d+$/.test(answer) ? Number(answer) : undefined;
  }
  if (appId === undefined || !Number.isInteger(appId) || appId < 1) {
    throw new InitError(
      'el id de la GitHub App debe ser un número entero; lo da la página de la App, en General',
    );
  }
  const offered = appKeyPath(homedir(), repo);
  const keyAnswer =
    flags.privateKeyPath ??
    ((await io.answer(`Ruta de la clave privada de la App [${offered}]:`)).trim() || offered);
  const privateKeyPath = keyAnswer.startsWith('~/')
    ? join(homedir(), keyAnswer.slice(2))
    : keyAnswer;
  if (!privateKeyPath.startsWith('/')) {
    throw new InitError(`la clave de la App debe ser una ruta absoluta, no ${privateKeyPath}`);
  }
  if (!isUnderHostFolder(privateKeyPath, homedir())) {
    throw new InitError(
      `la clave de la App va en ~/.conductor/, que ningún sandbox monta (ADR 0019), no en ${privateKeyPath}`,
    );
  }
  const notify =
    flags.notify ??
    ((
      await io.answer(`Login de GitHub al que menciono cuando el Conductor te necesite [${login}]:`)
    ).trim() ||
      login);
  if (!GITHUB_LOGIN.test(notify)) {
    throw new InitError(`${notify} no es un login de GitHub: escríbelo sin @`);
  }
  return { appId, privateKeyPath, notify };
};

/** Refuse an App flag that says otherwise than the JSON at `path`. */
const sameApp = (config: ProjectConfig, flags: Partial<AppValues>, path: string): void => {
  const pairs: Record<string, [unknown, unknown]> = {
    'githubApp.appId': [config.githubApp.appId, flags.appId],
    'githubApp.privateKeyPath': [config.githubApp.privateKeyPath, flags.privateKeyPath],
    notify: [config.notify, flags.notify],
  };
  for (const [key, [value, flag]] of Object.entries(pairs)) {
    if (flag !== undefined && flag !== value) {
      throw new InitError(
        `${path} ya tiene ${key} = ${JSON.stringify(value)}: cámbialo en ese archivo, no con la orden`,
      );
    }
  }
};

/**
 * The project's JSON at `path`. One written before #62, with no githubApp or
 * no notify, gets what it lacks, asked as for a new project, and is written
 * again whole, with the rest as it was, through a file beside it.
 */
const existingConfig = async (
  io: Io,
  login: () => Promise<string>,
  options: InitOptions,
  path: string,
): Promise<ProjectConfig> => {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new InitError(`no puedo leer ${path}: ${(error as Error).message}`);
  }
  if (!isObject(raw) || (raw['githubApp'] !== undefined && raw['notify'] !== undefined)) {
    const config = await loadConfig(path);
    sameApp(config, options.app, path);
    return config;
  }
  const tracker = raw['tracker'];
  if (isObject(tracker) && tracker['repo'] !== options.repo) {
    throw new InitError(`${path} es del repositorio ${String(tracker['repo'])}`);
  }
  const app = await askApp(io, options.app, await login(), options.repo);
  const githubApp: GitHubAppConfig = { appId: app.appId, privateKeyPath: app.privateKeyPath };
  const json = {
    ...raw,
    ...(raw['githubApp'] === undefined ? { githubApp } : {}),
    ...(raw['notify'] === undefined ? { notify: app.notify } : {}),
  };
  const config = parseConfig(json);
  sameApp(config, options.app, path);
  const next = `${path}.new`;
  await writeFile(next, `${JSON.stringify(json, null, 2)}\n`);
  await rename(next, path);
  const added = ['githubApp', 'notify'].filter((key) => raw[key] === undefined);
  io.say(`- ${path}: le añado ${added.join(' y ')}.`);
  return config;
};

/**
 * `git clone` of `url` at `path`. When this Mac does not know github.com's SSH
 * key, it adds GitHub's published ones after a «sí», and clones again.
 */
const cloneFrom = async (io: Io, run: Gh, url: string, path: string): Promise<void> => {
  const clone = async () => {
    try {
      await hostGit(null, ['clone', '--quiet', url, path], { timeoutMs: 60 * 60_000 });
    } catch (error) {
      const missing = missingLogin(url, error);
      if (missing === undefined) throw error;
      if (missing === 'https-login') {
        throw new InitError(
          `git no tiene un login que valga para clonar por HTTPS. Haz que use el de gh:\n  ${HTTPS_LOGIN_COMMAND}\nDespués vuelve a ejecutar la orden`,
        );
      }
      throw new InitError(
        `GitHub no acepta la clave SSH de este Mac, o la clave tiene contraseña y el Conductor no puede escribirla.\nSi tiene contraseña, guárdala en el llavero:\n  ${keychainCommands()}\nSi GitHub no conoce la clave, súbela con «gh auth login», que también deja elegir HTTPS.\nDespués vuelve a ejecutar la orden`,
      );
    }
  };
  try {
    await clone();
  } catch (error) {
    if (!isUnknownGitHubHost(url, error)) throw error;
    io.say('Este Mac no conoce la clave SSH de github.com, y sin ella git no puede clonar.');
    if (
      !(await io.ask(
        `¿Añado a ${knownHostsPath()} las claves que publica GitHub? Escribe «sí» para seguir.`,
      ))
    ) {
      throw new InitError(
        'sin la clave de github.com no puedo clonar: ejecuta «ssh -T git@github.com», comprueba la huella y acéptala, y vuelve a ejecutar la orden',
      );
    }
    await trustGitHubHost(run);
    io.say(`- Claves de github.com añadidas a ${knownHostsPath()}.`);
    await clone();
  }
};

/** The project's clone: made from origin when missing, and `.sandcastle/` ignored there. */
const ensureClone = async (io: Io, run: Gh, clonePath: string, info: RepoInfo): Promise<void> => {
  if (existsSync(join(clonePath, '.git'))) {
    const origin = (await hostGit(sharedClone(clonePath), ['remote', 'get-url', 'origin'])).trim();
    if (!info.urls.includes(origin)) {
      throw new InitError(`${clonePath} es un clon de ${origin}, no de este repositorio`);
    }
    io.say(`- El clon ya está en ${clonePath}.`);
  } else if (existsSync(clonePath)) {
    throw new InitError(`${clonePath} existe y no es un clon: muévelo o pasa --clone-path`);
  } else {
    // Made beside it first, so a run cut midway leaves no half a clone; one
    // that a killed run left there goes first.
    const made = `${clonePath}.new`;
    await mkdir(dirname(clonePath), { recursive: true });
    await rm(made, { recursive: true, force: true });
    try {
      await cloneFrom(io, run, info.urls[0] ?? '', made);
      await rename(made, clonePath);
    } finally {
      await rm(made, { recursive: true, force: true });
    }
    io.say(`- Clon hecho en ${clonePath}.`);
  }
  // The token lives in .sandcastle/, which nothing may commit.
  const exclude = join(clonePath, '.git', 'info', 'exclude');
  const content = await readFile(exclude, 'utf8').catch(() => '');
  if (!content.split('\n').includes('/.sandcastle/')) {
    await mkdir(dirname(exclude), { recursive: true });
    await appendFile(exclude, `${content && !content.endsWith('\n') ? '\n' : ''}/.sandcastle/\n`);
  }
};

/**
 * The trusted clone, made as a tick makes it: by the first fetch of the base
 * (ADR 0005); and the sha of the base it fetched.
 */
const ensureTrustedClone = async (
  io: Io,
  values: InitValues,
): Promise<{ readonly trusted: TrustedClone; readonly base: string }> => {
  // Only trusted-clone.ts knows where it lives (#14): the fetch makes it when missing.
  const locks = new FileLocks(locksDir(values.clonePath));
  const trusted = trustedClone(values, locks);
  const base = await trusted.fetchBase();
  io.say(`- Clon de confianza al día: origin/${values.baseBranch} en ${base.slice(0, 12)}.`);
  return { trusted, base };
};

/** Where this install keeps the starter policy's templates: in the checkout, and in dist/ of the package. */
const STARTER_TEMPLATES = ['templates', 'starter-policy'] as const;

/** The starter policy's files, and the path of its reviewer's prompt among them. */
export interface StarterFiles {
  /** Path in the repository to content: the policy and the verdict reviewer's prompt. */
  readonly files: Readonly<Record<string, string>>;
  readonly prompt: string;
}

/**
 * The files of the starter policy (#70), from the templates of the install at
 * `conductorRoot`: the policy at `policyPath`, and the verdict reviewer's
 * prompt at the path the policy names.
 */
export const starterFiles = async (
  conductorRoot: string,
  policyPath: string,
): Promise<StarterFiles> => {
  const dir = join(conductorRoot, ...STARTER_TEMPLATES);
  const policy = await readFile(join(dir, 'policy.json'), 'utf8');
  const prompt = parsePolicy(policy).verdictReviewer.prompt;
  const reviewer = await readFile(join(dir, 'release-reviewer.md'), 'utf8');
  return { files: { [policyPath]: policy, [prompt]: reviewer }, prompt };
};

const STARTER_TITLE = 'Conductor: política inicial';
const STARTER_MESSAGE = `chore(conductor): add the starter policy

- Protect .conductor/**, .claude/** and .github/**, so only a person merges them
- Give the verdict with a generic release reviewer, to adapt to this repository`;

const starterBody = (
  policyPath: string,
  prompt: string,
) => `\`conductor init\` propone la política inicial del Conductor para este repositorio.

- \`${policyPath}\`: las rutas que solo una persona puede mezclar (\`.conductor/**\`, \`.claude/**\` y \`.github/**\`) y el revisor que da el veredicto.
- \`${prompt}\`: las instrucciones de ese revisor, genéricas. Adáptalas a este repositorio antes de mezclar.

Hasta que esta PR se mezcle en la rama base, el proyecto no tiene política y el Conductor no revisa ningún ticket. Como toca rutas protegidas, la revisa y la mezcla una persona.`;

/** Where the starter policy goes: the repository, its base and the policy's path there. */
interface StarterTarget {
  readonly repo: string;
  readonly baseBranch: string;
  readonly policyPath: string;
}

/**
 * The pull request of the starter policy, when the base has no policy and no
 * such pull request is open: a commit of the two files on top of the base,
 * pushed to STARTER_BRANCH, and the pull request from it, with the person's
 * `gh`, once they say «sí». It writes nothing on GitHub without that «sí».
 * The URL of the pull request that is open once it is done; undefined when
 * the base has a policy or the person said no.
 */
const ensureStarterPolicy = async (
  io: Io,
  run: Gh,
  options: InitOptions,
  { repo, baseBranch, policyPath }: StarterTarget,
  { trusted, base }: { readonly trusted: TrustedClone; readonly base: string },
): Promise<string | undefined> => {
  if ((await policyOnBase(run, repo, baseBranch, policyPath)) !== undefined) {
    io.say(`- origin/${baseBranch} ya tiene la política ${policyPath}.`);
    return undefined;
  }
  const open = await starterPullRequest(run, repo);
  if (open) {
    io.say(`- La PR de la política inicial ya está abierta: ${open.url}`);
    return open.url;
  }
  // Its push replaces the branch, which would move a base of that name with no review.
  if (baseBranch === STARTER_BRANCH) {
    throw new InitError(
      `la rama base es ${STARTER_BRANCH}, la rama de la PR de la política inicial: no la propongo. Pasa otra con --base-branch`,
    );
  }
  const { files, prompt } = await starterFiles(options.conductorRoot, policyPath);
  io.say(
    `${repo} no tiene política en ${baseBranch}. En GitHub voy a abrir la PR de la política inicial, desde la rama ${STARTER_BRANCH}, con:`,
  );
  for (const path of Object.keys(files)) io.say(`  - ${path}`);
  if (
    !options.yes &&
    !(await io.ask('¿Abro la PR de la política inicial? Escribe «sí» para seguir.'))
  ) {
    io.say(
      'No abro la PR de la política inicial: sin política el Conductor no revisa ningún ticket. Vuelve a ejecutar la orden cuando quieras abrirla.',
    );
    return undefined;
  }
  const sha = await trusted.commitFiles(base, files, STARTER_MESSAGE);
  await trusted.push(STARTER_BRANCH, sha);
  const url = (
    await run(
      [
        'pr',
        'create',
        '-R',
        repo,
        '--base',
        baseBranch,
        '--head',
        STARTER_BRANCH,
        '--title',
        STARTER_TITLE,
        '--body-file',
        '-',
      ],
      starterBody(policyPath, prompt),
    )
  ).trim();
  io.say(`- PR de la política inicial abierta: ${url}`);
  return url;
};

/** The token of the project in `path`, if its clone holds one. */
const tokenOfProject = async (
  path: string,
): Promise<{ readonly project: string; readonly token: string } | undefined> => {
  try {
    const config = await loadConfig(path);
    const token = tokenIn(await readFile(tokenFile(config.clonePath), 'utf8'));
    return token ? { project: config.name, token } : undefined;
  } catch {
    // An example or a project with no token yet has none to offer.
    return undefined;
  }
};

/** The first other project whose clone holds a token, and that token. */
const tokenOfAnotherProject = async (projectsDir: string, ownPath: string) => {
  const files = (await readdir(projectsDir).catch(() => []))
    .filter((file) => file.endsWith('.json') && join(projectsDir, file) !== ownPath)
    .sort();
  for (const file of files) {
    const found = await tokenOfProject(join(projectsDir, file));
    if (found) return found;
  }
  return undefined;
};

/** Write the token, only for this user, into a file that must not exist yet. */
const writeToken = async (clonePath: string, token: string): Promise<void> => {
  await mkdir(conductorDir(clonePath), { recursive: true, mode: 0o700 });
  await writeFile(tokenFile(clonePath), `${TOKEN_KEY}=${token}\n`, { flag: 'wx', mode: 0o600 });
};

/**
 * Whether the clone holds its token already: put back to 0600 when others
 * could read it, and taken away when a cut left it with none.
 */
const keptToken = async (io: Io, path: string): Promise<boolean> => {
  const found = await lstat(path).catch(() => null);
  if (!found) return false;
  if (!found.isFile()) throw new InitError(`${path} no es un archivo: quítalo y vuelve a empezar`);
  const token = tokenIn(await readFile(path, 'utf8'));
  if (!token) {
    io.say(`- ${path} no tiene token, como lo deja un corte: lo escribo de nuevo.`);
    await rm(path);
    return false;
  }
  io.hide(token);
  if ((found.mode & 0o777) !== 0o600) {
    await chmod(path, 0o600);
    io.say(
      `- El token de Claude ya está en ${path}; tenía permisos ${(found.mode & 0o777).toString(8)} y ahora 0600.`,
    );
  } else {
    io.say(`- El token de Claude ya está en ${path}.`);
  }
  return true;
};

const ensureToken = async (io: Io, options: InitOptions, clonePath: string, configPath: string) => {
  const path = tokenFile(clonePath);
  if (await keptToken(io, path)) return;
  let other;
  if (options.copyTokenFrom !== undefined) {
    other = await tokenOfProject(join(options.projectsDir, `${options.copyTokenFrom}.json`));
    if (!other) {
      throw new InitError(`el proyecto ${options.copyTokenFrom} no tiene token que copiar`);
    }
  } else {
    // --yes answers only the questions of GitHub: copying a token waits for its own «sí».
    const found = await tokenOfAnotherProject(options.projectsDir, configPath);
    if (found && (await io.ask(`¿Copio el token de Claude del proyecto ${found.project}?`))) {
      other = found;
    }
  }
  if (other) {
    io.hide(other.token);
    await writeToken(clonePath, other.token);
    io.say(
      `- Token de Claude copiado del proyecto ${other.project} en ${path}, con permisos 0600.`,
    );
    return;
  }
  io.say('- Ejecuto `claude setup-token`: te enseñará el token en esta terminal.');
  const code = await io.setupToken();
  if (code !== 0) {
    throw new InitError(`claude setup-token terminó con ${code}; no guardo ningún token`);
  }
  const token = (await io.askSecret('Pega el token entero (no se verá al escribirlo):')).trim();
  io.hide(token);
  if (!TOKEN_SHAPE.test(token)) {
    throw new InitError(
      'lo pegado no tiene la forma de un token de Claude (sk-ant-…, entero, en una línea y sin espacios): no guardo nada',
    );
  }
  await writeToken(clonePath, token);
  io.say(`- Token de Claude guardado en ${path}, con permisos 0600.`);
};

/** The pinned issue's number, once every write of the plan the person agreed to is done. */
const applyGitHub = async (run: Gh, repo: string, plan: GitHubPlan): Promise<number> => {
  for (const label of plan.labels) {
    await run([
      'label',
      'create',
      label.name,
      '-R',
      repo,
      '--color',
      label.color,
      '--description',
      label.description,
    ]).catch((error: unknown) => {
      // Someone made it since the listing: it is there, as needed.
      if (!(error instanceof Error && error.message.includes('already exists'))) throw error;
    });
  }
  let number = plan.pinned;
  if (plan.issue && 'create' in plan.issue) {
    const url = (
      await run(
        ['issue', 'create', '-R', repo, '--title', PINNED_TITLE, '--body-file', '-'],
        PINNED_BODY,
      )
    ).trim();
    number = Number(url.split('/').at(-1));
    if (!Number.isInteger(number)) throw new InitError(`gh issue create no dio un issue: ${url}`);
  }
  if (plan.issue && number !== undefined) {
    await run(['issue', 'pin', String(number), '-R', repo]);
  }
  if (number === undefined) throw new InitError('no hay issue fijado');
  return number;
};

const ensureGitHub = async (
  io: Io,
  run: Gh,
  options: InitOptions,
  values: InitValues,
  configured: number | undefined,
): Promise<number | undefined> => {
  const plan = await planGitHub(run, options.repo, values.readyLabel, configured);
  if (plan.closed !== undefined) {
    io.say(
      `- El issue fijado #${plan.closed} está cerrado, o ya no está: reábrelo, o cambia pinnedIssue, para que el freno siga leyéndose.`,
    );
  }
  if (!plan.labels.length && !plan.issue) {
    io.say(`- GitHub ya tiene las etiquetas y el issue fijado #${plan.pinned}.`);
    return plan.pinned;
  }
  io.say(`En GitHub (${options.repo}) voy a crear:`);
  for (const label of plan.labels) {
    io.say(`  - la etiqueta ${label.name} (#${label.color}): ${label.description}`);
  }
  if (plan.issue && 'create' in plan.issue) {
    io.say(`  - el issue fijado «${PINNED_TITLE}», y fijarlo en el repositorio`);
  } else if (plan.issue) {
    io.say(`  - fijar en el repositorio el issue fijado #${plan.issue.pin}, que no lo está`);
  }
  if (!options.yes && !(await io.ask('¿Lo creo en GitHub? Escribe «sí» para seguir.'))) {
    io.say('No escribo nada en GitHub. Vuelve a ejecutar la orden cuando quieras seguir.');
    return undefined;
  }
  const number = await applyGitHub(run, options.repo, plan);
  io.say(`- GitHub listo: etiquetas e issue fijado #${number}.`);
  return number;
};

/** The project's JSON as init writes it: no services, walk or hooks, which a person adds. */
const projectJson = (
  repo: string,
  values: InitValues,
  pinnedIssue: number,
  login: string,
  app: AppValues,
  agent: AgentSettings,
) => ({
  name: values.name,
  tracker: { kind: 'github', repo },
  clonePath: values.clonePath,
  baseBranch: values.baseBranch,
  branchPrefix: values.branchPrefix,
  readyLabel: values.readyLabel,
  maxParallelTickets: values.maxParallelTickets,
  pinnedIssue,
  trustedAuthors: [login],
  notify: app.notify,
  githubApp: { appId: app.appId, privateKeyPath: app.privateKeyPath },
  agent,
});

/**
 * The agent a new project starts with. projects/example.json shows the same
 * one, and a test keeps the two equal; the package carries no projects/ (#68).
 */
export const STARTER_AGENT: AgentSettings = { model: 'claude-opus-5-5', effort: 'high' };

const xml = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** The first folder of `path` that holds `command`, if one does. */
const folderOf = (command: string, path: string): string | undefined =>
  path.split(delimiter).find((dir) => dir && existsSync(join(dir, command)));

/** Where npx keeps what it runs: a cache under npm's own folder, which npm clears. */
const NPX_CACHE = /\/_npx\//u;

/** The conductor the launchd job runs, or one in npx's cache, which it must not run. */
export type FoundConductor = { readonly path: string } | { readonly npx: string };

/**
 * The `conductor` for the launchd job: the first one on `path` (a PATH) that
 * this user may run, as a shell finds it, else `fallback`, the checkout's own
 * (#68). Every link is resolved, so the job names the file itself, never a
 * link into a folder that goes. One in npx's cache is refused. Undefined
 * when there is none.
 */
export const findConductor = (path: string, fallback?: string): FoundConductor | undefined => {
  const dir = path.split(delimiter).find((dir) => dir && runnable(join(dir, 'conductor')));
  const found = dir === undefined ? fallback : join(dir, 'conductor');
  if (found === undefined) return undefined;
  const real = realpathSync(found);
  return NPX_CACHE.test(found) || NPX_CACHE.test(real) ? { npx: found } : { path: real };
};

/** The folders of PATH launchd's job needs: node's, gh's and claude's as found now, then the system's. */
const jobPath = (): string => {
  const found = (command: string) => folderOf(command, process.env['PATH'] ?? '');
  const dirs = [
    dirname(process.execPath),
    found('gh'),
    found('claude'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ].filter((dir): dir is string => Boolean(dir));
  return [...new Set(dirs)].join(':');
};

/**
 * The job that runs a tick of the project every five minutes, with the
 * installed `conductor` on the JSON at `configPath`, its output on the tick log.
 */
export const plistOf = (name: string, configPath: string, conductor: string, log: string) => {
  const string = (value: string) => `<string>${xml(value)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${string(launchdLabel(name))}
  <key>ProgramArguments</key>
  <array>
    ${string(conductor)}
    ${string('tick')}
    ${string(configPath)}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    ${string(jobPath())}
    <key>HOME</key>
    ${string(homedir())}
  </dict>
  <key>StartInterval</key>
  <integer>300</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  ${string(log)}
  <key>StandardErrorPath</key>
  ${string(log)}
</dict>
</plist>
`;
};

const ensurePlist = async (io: Io, options: InitOptions, name: string, configPath: string) => {
  const log = tickLogPath(name);
  const logs = dirname(log);
  // launchd makes no folder for the log it writes.
  await mkdir(logs, { recursive: true });
  const path = launchdPlist(options.launchAgentsDir, name);
  const plist = plistOf(name, configPath, options.conductor, log);
  if (existsSync(path)) {
    const same = (await readFile(path, 'utf8')) === plist;
    io.say(
      `- El plist ya está en ${path}${same ? '' : ', distinto del que escribiría: lo dejo como está'}.`,
    );
  } else {
    await mkdir(options.launchAgentsDir, { recursive: true });
    await writeFile(path, plist, { flag: 'wx' });
    io.say(`- Plist escrito en ${path}, sin cargar.`);
  }
  io.say(`Para que launchd arranque los ticks: launchctl bootstrap gui/$(id -u) ${path}`);
};

/**
 * Run the doctor (jhancarlosmj/conductor#49) on the project, which says what
 * it still lacks; its exit code, 0 when nothing fails. What it prints goes
 * out through `io`, line by line, so the redaction covers it as it covers init.
 */
const runDoctor = async (io: Io, options: InitOptions, configPath: string): Promise<number> => {
  io.say('- Ejecuto el doctor.');
  return new Promise((resolve, reject) => {
    // This install's own conductor, whichever the job names.
    const child = spawn(
      process.execPath,
      [
        cliPath,
        'doctor',
        configPath,
        '--projects-dir',
        options.projectsDir,
        '--launch-agents',
        options.launchAgentsDir,
      ],
      { cwd: options.conductorRoot, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let pending = '';
    const said = (chunk: Buffer) => {
      const parts = (pending + chunk.toString()).split('\n');
      pending = parts.pop() ?? '';
      for (const line of parts) io.say(line);
    };
    child.stdout.on('data', said);
    child.stderr.on('data', said);
    child.on('error', reject);
    child.on('close', (code) => {
      if (pending) io.say(pending);
      resolve(code ?? 1);
    });
  });
};

/**
 * Make `options.repo` a project of the Conductor, or finish what an earlier
 * run left. True once every step is done; false when the person said no.
 */
export const initProject = async (options: InitOptions, io: Io, run: Gh = gh): Promise<boolean> => {
  if (!REPO.test(options.repo)) throw new InitError(`${options.repo} no es owner/repo`);
  const info = await readRepo(run, options.repo);
  const name = options.flags.name ?? info.name;
  if (!NAME.test(name)) {
    throw new InitError(`${name} no sirve de nombre: usa letras, cifras, puntos, guiones y _`);
  }
  const configPath = join(options.projectsDir, `${name}.json`);
  // The host's gh login, read once, when a step first needs it.
  let asked: Promise<string> | undefined;
  const login = () => (asked ??= run(['api', 'user', '--jq', '.login']).then((out) => out.trim()));
  const existing = existsSync(configPath)
    ? await existingConfig(io, login, options, configPath)
    : undefined;
  if (existing && existing.tracker.repo !== options.repo) {
    throw new InitError(`${configPath} es del repositorio ${existing.tracker.repo}`);
  }
  const values = existing
    ? written(existing, options.flags, configPath)
    : deduced(options.flags, info);
  if (!values.baseBranch)
    throw new InitError('el repositorio no tiene rama por defecto: pasa --base-branch');
  io.say(`Proyecto ${name} (${options.repo}), rama base ${values.baseBranch}.`);

  // Asked before any write, so a wrong answer leaves nothing behind.
  const app = existing ? undefined : await askApp(io, options.app, await login(), options.repo);

  const pinnedIssue = await ensureGitHub(io, run, options, values, existing?.pinnedIssue);
  if (pinnedIssue === undefined) return false;

  if (existing) {
    io.say(`- ${configPath} ya está.`);
  } else if (app !== undefined) {
    const json = projectJson(options.repo, values, pinnedIssue, await login(), app, STARTER_AGENT);
    parseConfig(json);
    await mkdir(options.projectsDir, { recursive: true });
    await writeFile(configPath, `${JSON.stringify(json, null, 2)}\n`, { flag: 'wx' });
    io.say(`- ${configPath} escrito.`);
  }

  await ensureClone(io, run, values.clonePath, info);
  const fetched = await ensureTrustedClone(io, values);
  const policyPath = existing?.policyPath ?? DEFAULT_POLICY_PATH;
  const starterPull = await ensureStarterPolicy(
    io,
    run,
    options,
    { repo: options.repo, baseBranch: values.baseBranch, policyPath },
    fetched,
  );
  await ensureToken(io, options, values.clonePath, configPath);
  await ensurePlist(io, options, name, configPath);
  const code = await runDoctor(io, options, configPath);
  // The doctor still fails on the policy: only the person's merge of its pull request is left.
  if (code === AWAITING_MERGE_EXIT && starterPull !== undefined) {
    io.say(`Falta mezclar la PR de la política inicial: ${starterPull}`);
    return true;
  }
  return code === 0;
};
