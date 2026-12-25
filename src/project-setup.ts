// What `conductor init` writes and the doctor reads of a project
// (jhancarlosmj/conductor#49, #50): `gh` as both run it, what GitHub lacks of
// the project's labels and pinned issue, its policy on the base and the pull
// request of the starter policy (#70), and the name and place of its launchd
// job, and whether a command is one this user may run. Nothing here writes.
import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { join } from 'node:path';
import { launchdLabel } from './host-files.ts';
import { labelKey } from './label-names.ts';
import { projectLabels, type LabelSpec } from './labels.ts';

/** Runs `gh` with `args`, and `stdin` on its standard input. */
export type Gh = (args: readonly string[], stdin?: string) => Promise<string>;

export const PINNED_TITLE = 'Conductor: freno del proyecto';

/** `gh` itself, with no shell; its failure says the first line of what it printed. */
export const gh: Gh = (args, stdin) =>
  new Promise((resolve, reject) => {
    const child = spawn('gh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    child.stdin.on('error', () => undefined);
    child.stdin.end(stdin ?? '');
    child.on('error', (error) => reject(new Error(`no puedo ejecutar gh: ${error.message}`)));
    child.on('close', (code) => {
      if (code === 0) return resolve(out);
      const said = err.trim().split('\n')[0] || `terminó con ${code}`;
      reject(new Error(`gh ${args.slice(0, 2).join(' ')} falló: ${said}`));
    });
  });

/** A label of the project GitHub has under a name that differs only in case: `found`. */
export interface OtherCaseLabel {
  readonly name: string;
  readonly found: string;
}

/** What init will write on GitHub, once the person says «sí»; the doctor reads it too. */
export interface GitHubPlan {
  readonly labels: readonly LabelSpec[];
  /** The project's labels GitHub has under a name that differs only in case. */
  readonly otherCase: readonly OtherCaseLabel[];
  /** The pinned issue to create, or the number of the one to pin, or nothing. */
  readonly issue: { readonly create: true } | { readonly pin: number } | null;
  /** The pinned issue found already, when there is one. */
  readonly pinned?: number;
  /** The JSON's pinned issue, when it is not open. */
  readonly closed?: number;
}

/** What GitHub lacks of the project's labels and pinned issue; it only reads. */
export const planGitHub = async (
  run: Gh,
  repo: string,
  readyLabel: string,
  configured: number | undefined,
): Promise<GitHubPlan> => {
  // GitHub tells label names apart regardless of case: `Ready-For-Agent` is
  // the ready label `ready-for-agent`, there already (jhancarlosmj/conductor#65).
  const known = new Map(
    (
      JSON.parse(await run(['label', 'list', '-R', repo, '--limit', '1000', '--json', 'name'])) as {
        name: string;
      }[]
    ).map((label) => [labelKey(label.name), label.name]),
  );
  const wanted = projectLabels(readyLabel);
  const labels = wanted.filter((label) => !known.has(labelKey(label.name)));
  const otherCase = wanted.flatMap(({ name }): OtherCaseLabel[] => {
    const found = known.get(labelKey(name));
    return found !== undefined && found !== name ? [{ name, found }] : [];
  });
  // Listed, not searched: the search API lags behind an issue just created.
  const issues = JSON.parse(
    await run([
      'issue',
      'list',
      '-R',
      repo,
      '--state',
      'open',
      '--limit',
      '1000',
      '--json',
      'number,title,isPinned',
    ]),
  ) as { number: number; title: string; isPinned: boolean }[];
  const found =
    configured === undefined
      ? issues.find((issue) => issue.title === PINNED_TITLE)
      : issues.find((issue) => issue.number === configured);
  if (!found) {
    return configured === undefined
      ? { labels, otherCase, issue: { create: true } }
      : { labels, otherCase, issue: null, pinned: configured, closed: configured };
  }
  return {
    labels,
    otherCase,
    issue: found.isPinned ? null : { pin: found.number },
    pinned: found.number,
  };
};

// The name of the project's launchd job, which the panel reads too (host-files.ts).
export { launchdLabel };

/** Where the project's launchd job is, in the LaunchAgents folder `dir`. */
export const launchdPlist = (dir: string, name: string) => join(dir, `${launchdLabel(name)}.plist`);

/** Whether `path` is a file this user may run, as a shell looks for a command. */
export const runnable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * How the doctor exits, still failing, when every failure waits only on its
 * open pull request being merged: init ends well on it (#70).
 */
export const AWAITING_MERGE_EXIT = 3;

/** The branch the pull request of the starter policy comes from (#70). */
export const STARTER_BRANCH = 'conductor/starter-policy';

/**
 * The text of the policy at `path` on `base` of `repo`, as GitHub holds it
 * now, or undefined when the base has no such file. GitHub answers 404 alike
 * for a file that is not there, a branch that is not and a repository this
 * login may not read, so the branch is read first: only once it answers does
 * a 404 of the file mean the file is missing. Any other failure throws.
 */
export const policyOnBase = async (
  run: Gh,
  repo: string,
  base: string,
  path: string,
): Promise<string | undefined> => {
  const segments = (text: string) => text.split('/').map(encodeURIComponent).join('/');
  const file = segments(path);
  await run(['api', `repos/${repo}/branches/${segments(base)}`, '--jq', '.name']).catch(
    (error: unknown) => {
      const why = error instanceof Error ? error.message : String(error);
      throw new Error(`No puedo leer la rama ${base} de ${repo}: ${why}`);
    },
  );
  try {
    return await run([
      'api',
      `repos/${repo}/contents/${file}?ref=${encodeURIComponent(base)}`,
      '-H',
      'Accept: application/vnd.github.raw+json',
    ]);
  } catch (error) {
    if (error instanceof Error && error.message.includes('HTTP 404')) return undefined;
    throw error;
  }
};

/** An open pull request, as `gh pr list` names it. */
export interface PullRequestRef {
  readonly number: number;
  readonly url: string;
}

/** The open pull request of the starter policy, from STARTER_BRANCH, if there is one. */
export const starterPullRequest = async (
  run: Gh,
  repo: string,
): Promise<PullRequestRef | undefined> => {
  const [open] = JSON.parse(
    await run([
      'pr',
      'list',
      '-R',
      repo,
      '--head',
      STARTER_BRANCH,
      '--state',
      'open',
      '--json',
      'number,url',
    ]),
  ) as PullRequestRef[];
  return open;
};
