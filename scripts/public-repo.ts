// What scripts/public-release.ts and scripts/public-import.ts share (ADR
// 0023): which repository is the public one, the commands they run, and how
// they find the public repository's URL with gh.
import { spawn } from 'node:child_process';
import { readRepo } from '../src/project-init.ts';

/** The public repository, `owner/name`; PUBLIC_REPO in the environment takes its place. */
export const PUBLIC_REPO = process.env['PUBLIC_REPO'] || 'jhancarlosmj/conductor-public';

/** The private repository, where the work and its issues live; PRIVATE_REPO takes its place. */
export const PRIVATE_REPO = process.env['PRIVATE_REPO'] || 'jhancarlosmj/conductor';

/** The author and committer of every release commit and tag. */
export const RELEASE_IDENTITY = {
  name: 'Jhan Carlos Marte Jiménez',
  email: '9062272+jhancarlosmj@users.noreply.github.com',
};

/** A failure the script reports in its own words, with no stack. */
export class ScriptError extends Error {
  override name = 'ScriptError';
}

export interface RunOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly input?: string;
}

/** Runs `command` with no shell and gives its standard output; a failure says what it printed. */
export const run = (
  command: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
    child.on('error', (error) =>
      reject(new ScriptError(`no puedo ejecutar ${command}: ${error.message}`)),
    );
    child.on('close', (code) => {
      if (code === 0) return resolve(out);
      const said = (err.trim() || out.trim()).split('\n').slice(-5).join('\n');
      reject(
        new ScriptError(
          `${command} ${args.slice(0, 2).join(' ')} terminó con ${code}${said ? `:\n${said}` : ''}`,
        ),
      );
    });
  });

/** Runs `command` on the person's terminal, its output shown as it comes. */
export const runShown = (command: string, args: readonly string[], cwd: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit' });
    child.on('error', (error) =>
      reject(new ScriptError(`no puedo ejecutar ${command}: ${error.message}`)),
    );
    child.on('close', (code) =>
      code === 0
        ? resolve()
        : reject(new ScriptError(`${command} ${args.join(' ')} terminó con ${code}`)),
    );
  });

export const git = (cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv) =>
  run('git', args, { cwd, ...(env ? { env } : {}) }).then((out) => out.trim());

export const gh = (args: readonly string[], input?: string) =>
  run('gh', args, input === undefined ? {} : { input });

/**
 * The URL git clones the public repository from, with gh's protocol for its
 * host. A repository gh cannot see is one to create first: the error gives
 * the command, which this script never runs.
 */
export const publicRepoUrl = async (repo = PUBLIC_REPO): Promise<string> => {
  let urls: readonly string[];
  try {
    urls = (await readRepo((args) => gh(args), repo)).urls;
  } catch (error) {
    throw new ScriptError(
      `gh no encuentra ${repo}: ${(error as Error).message.split('\n').slice(-1)[0]}\n` +
        `Si aún no existe, créalo tú con:\n  gh repo create ${repo} --public --description "Runs coding agents on a GitHub repository's tickets inside macOS sandboxes."`,
    );
  }
  const url = urls[0];
  if (!url) throw new ScriptError(`gh no da la URL de ${repo}`);
  return url;
};

/** Runs `main` and turns a ScriptError into its message and exit code 1. */
export const runMain = (main: () => Promise<void>): void => {
  main().catch((error: unknown) => {
    console.error(error instanceof ScriptError ? error.message : error);
    process.exitCode = 1;
  });
};
