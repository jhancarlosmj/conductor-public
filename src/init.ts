// `conductor init <owner/repo> [flags]`: make a repository a project of the
// Conductor, or finish what an earlier run left (jhancarlosmj/conductor#50).
// Everything it says goes through the Conductor's Redaction (redact.ts), with
// every token it has read among the values taken out. It never reads the
// token from claude's output: `claude setup-token` speaks on the person's
// terminal, and the person pastes the token at a prompt that does not echo.
import { spawn } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import { Writable } from 'node:stream';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { refuseAsEntryPoint } from './entry-point.ts';
import { launchAgentsDirOf, projectsDirOf } from './host-files.ts';
import { guardedGitEnv, hostGitEnv } from './host-git.ts';
import { checkoutConductor, conductorRoot } from './install.ts';
import { findConductor, initProject, InitError, type InitValues, type Io } from './project-init.ts';
import { redact } from './redact.ts';
import { isYes } from './yes.ts';

const USAGE = `uso: conductor init <owner/repo> [--name <nombre>] [--base-branch <rama>]
       [--clone-path <ruta>] [--ready-label <etiqueta>] [--branch-prefix <prefijo>]
       [--max-parallel-tickets <n>] [--copy-token-from <proyecto>] [--yes]
       [--app-id <id>] [--private-key <ruta>] [--notify <login>]
       [--projects-dir <carpeta>] [--launch-agents <carpeta>]`;

/** The tokens init has read, which redact takes out of every word it says. */
const secrets: string[] = [];
const redacted = (text: string): string => redact(text, secrets);

/**
 * The person's answers, one line each, from one reader of the standard
 * input; none once it ends. On a terminal the reader echoes through `echo`,
 * which a secret's line silences; elsewhere nothing echoes. A terminal's
 * reader is closed while claude runs, so that claude gets the terminal as it
 * was, and opened again after.
 */
const answers = () => {
  const terminal = Boolean(process.stdin.isTTY);
  let silent = false;
  const echo = new Writable({
    write(chunk: Buffer, _encoding, done) {
      if (!silent) process.stdout.write(chunk);
      done();
    },
  });
  let reader: Interface | undefined;
  let lines: AsyncIterator<string> | undefined;
  /**
   * Open the reader, which on a terminal turns its own echo off, before the
   * question goes out: what the person types after it is never echoed by the
   * terminal itself.
   */
  const open = (): AsyncIterator<string> => {
    reader ??= createInterface({ input: process.stdin, output: echo, terminal });
    lines ??= reader[Symbol.asyncIterator]();
    return lines;
  };
  const next = async (question: string): Promise<string> => {
    const from = open();
    process.stdout.write(`${redacted(question)} `);
    const line = await from.next();
    return line.done ? '' : line.value;
  };
  const close = () => {
    reader?.close();
    reader = undefined;
    lines = undefined;
  };
  return {
    next,
    async secret(question: string): Promise<string> {
      silent = true;
      try {
        return await next(question);
      } finally {
        silent = false;
      }
    },
    /** Let a child have the terminal; a pipe's reader stays, for it holds lines read ahead. */
    release() {
      if (terminal) close();
    },
    close,
  };
};

const integer = (value: string | undefined, flag: string): number | undefined => {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    throw new InitError(`${flag} debe ser un número entero de al menos 1`);
  }
  return number;
};

export const main = async (args: readonly string[]): Promise<number> => {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        name: { type: 'string' },
        'base-branch': { type: 'string' },
        'clone-path': { type: 'string' },
        'ready-label': { type: 'string' },
        'branch-prefix': { type: 'string' },
        'max-parallel-tickets': { type: 'string' },
        'copy-token-from': { type: 'string' },
        'app-id': { type: 'string' },
        'private-key': { type: 'string' },
        notify: { type: 'string' },
        'projects-dir': { type: 'string' },
        'launch-agents': { type: 'string' },
        yes: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    console.error(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const [repo] = positionals;
  if (!repo || positionals.length > 1) {
    console.error(USAGE);
    return 2;
  }
  const clonePath = values['clone-path'];
  if (clonePath !== undefined && !clonePath.startsWith('/')) {
    console.error('--clone-path debe ser una ruta absoluta');
    return 2;
  }
  // The job runs the installed conductor (ADR 0021), found before any write;
  // a checkout with none installed runs its own bin/conductor (#68).
  const found = findConductor(process.env['PATH'] ?? '', checkoutConductor());
  if (found === undefined) {
    console.error(
      'init se paró: no encuentro conductor en el PATH; el job de launchd lo ejecuta. Instálalo con npm i -g @jhancarlosmj/conductor y vuelve a ejecutar la orden.',
    );
    return 1;
  }
  if ('npx' in found) {
    console.error(
      `init se paró: el conductor del PATH (${found.npx}) es el de la caché de npx, que npm borra, y el job de launchd lo ejecutaría en cada tick. Instálalo con npm i -g @jhancarlosmj/conductor y vuelve a ejecutar la orden.`,
    );
    return 1;
  }
  const conductor = found.path;
  // As a tick runs it: bin/git first, and every git command of the host guarded (ADR 0005).
  Object.assign(process.env, hostGitEnv(), guardedGitEnv());

  const input = answers();
  const io: Io = {
    say: (text) => process.stdout.write(`${redacted(text)}\n`),
    ask: async (question) => {
      const answer = await input.next(question);
      process.stdout.write('\n');
      return isYes(answer);
    },
    answer: async (question) => {
      const answer = await input.next(question);
      process.stdout.write('\n');
      return answer;
    },
    askSecret: async (question) => {
      const secret = await input.secret(question);
      if (secret.trim()) secrets.push(secret.trim());
      process.stdout.write('\n');
      return secret;
    },
    hide: (secret) => {
      if (secret) secrets.push(secret);
    },
    setupToken: () =>
      new Promise((resolve, reject) => {
        input.release();
        const child = spawn('claude', ['setup-token'], { stdio: 'inherit' });
        child.on('error', (error) =>
          reject(new InitError(`no puedo ejecutar claude setup-token: ${error.message}`)),
        );
        child.on('close', resolve);
      }),
  };
  try {
    const flags: Partial<InitValues> = Object.fromEntries(
      Object.entries({
        name: values.name,
        baseBranch: values['base-branch'],
        clonePath,
        readyLabel: values['ready-label'],
        branchPrefix: values['branch-prefix'],
        maxParallelTickets: integer(values['max-parallel-tickets'], '--max-parallel-tickets'),
      }).filter(([, value]) => value !== undefined),
    );
    const copyTokenFrom = values['copy-token-from'];
    const privateKey = values['private-key'];
    const app = {
      ...(values['app-id'] === undefined
        ? {}
        : { appId: integer(values['app-id'], '--app-id') as number }),
      ...(privateKey === undefined ? {} : { privateKeyPath: resolve(process.cwd(), privateKey) }),
      ...(values.notify === undefined ? {} : { notify: values.notify }),
    };
    const done = await initProject(
      {
        repo,
        flags,
        app,
        projectsDir: projectsDirOf(values['projects-dir'], process.cwd()),
        launchAgentsDir: launchAgentsDirOf(values['launch-agents'], process.cwd()),
        conductorRoot,
        conductor,
        yes: values.yes,
        ...(copyTokenFrom === undefined ? {} : { copyTokenFrom }),
      },
      io,
    );
    return done ? 0 : 1;
  } catch (error) {
    console.error(
      redacted(`init se paró: ${error instanceof Error ? error.message : String(error)}`),
    );
    return 1;
  } finally {
    input.close();
  }
};

refuseAsEntryPoint(import.meta.url, 'conductor init <owner/repo>');
