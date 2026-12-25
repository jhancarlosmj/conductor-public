// What arrives at the public repository comes back to the private one by hand
// (ADR 0023): a pull request as commits on a branch, an issue as an issue.
//
//   node scripts/public-import.ts pr <n> [--close]
//   node scripts/public-import.ts issue <n> [--close]
//
// `pr` applies the pull request's commits, with their authors, on a branch
// public/pr-<n> from main, by a three-way `git am` against the version the
// pull request starts from, and stops naming the files that clash when they
// do not apply cleanly. `issue` opens a private issue with the public one's
// title, body and link, unless one with that link is there already. Neither
// writes on the public repository but with --close, which comments there and
// closes the pull request or the issue.
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  gh,
  git,
  PRIVATE_REPO,
  PUBLIC_REPO,
  publicRepoUrl,
  run,
  runMain,
  ScriptError,
} from './public-repo.ts';

const USAGE = 'Uso: node scripts/public-import.ts pr|issue <número> [--close]';

/** The base the imported commits go on, in the private repository. */
const BASE = 'main';
/** The public repository's branch the releases go to. */
const PUBLIC_BRANCH = 'main';

export const importBranch = (number: number): string => `public/pr-${number}`;

export const pullRequestComment = (repo: string): string =>
  `Thank you. This change is now applied in the repository where the Conductor is developed, and it will ship in the next release: https://github.com/${repo}/tags. This repository receives each release as a single commit, so the pull request is closed rather than merged.`;

export const issueComment = (privateUrl: string): string =>
  `Thank you. This issue is now tracked in the repository where the Conductor is developed: ${privateUrl}. Its fix will ship in a release of this repository.`;

export const importedBody = (body: string, url: string): string =>
  `${body.trim()}\n\n---\n\nImported from ${url}`;

/** Whether `text` holds `url` itself, not a longer URL that begins with it. */
export const holdsUrl = (text: string, url: string): boolean =>
  new RegExp(`${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w/-])`).test(text);

interface PullRequest {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: string;
}

interface Issue extends PullRequest {
  readonly body: string;
}

const importPullRequest = async (number: number, close: boolean): Promise<void> => {
  const root = await git(process.cwd(), ['rev-parse', '--show-toplevel']);
  const branch = importBranch(number);
  if (await git(root, ['branch', '--list', branch])) {
    throw new ScriptError(
      `Ya hay una rama ${branch}: bórrala o cámbiale el nombre antes de importar.`,
    );
  }
  const pr = JSON.parse(
    await gh(['pr', 'view', String(number), '-R', PUBLIC_REPO, '--json', 'number,title,url,state']),
  ) as PullRequest;
  if (pr.state !== 'OPEN') throw new ScriptError(`${pr.url} no está abierta (${pr.state}).`);

  // The public history lives in a clone of its own, so none of it enters the
  // private repository but the patches.
  const work = await mkdtemp(join(tmpdir(), 'conductor-import-'));
  const clone = join(work, 'public');
  await run('git', ['clone', '--quiet', '--no-checkout', await publicRepoUrl(), clone]);
  await git(clone, ['fetch', '--quiet', 'origin', `refs/pull/${number}/head:refs/pull/${number}`]);
  const head = `refs/pull/${number}`;
  const from = await git(clone, ['merge-base', head, `refs/remotes/origin/${PUBLIC_BRANCH}`]).catch(
    () => {
      throw new ScriptError(`${pr.url} no parte de ninguna versión de ${PUBLIC_REPO}.`);
    },
  );
  const version = await git(clone, ['log', '-1', '--format=%s', from]);
  const patches = join(work, 'pr.mbox');
  await writeFile(
    patches,
    await run('git', ['format-patch', '--stdout', '--no-signature', `${from}..${head}`], {
      cwd: clone,
    }),
  );
  const count = Number(
    await git(clone, ['rev-list', '--count', '--no-merges', `${from}..${head}`]),
  );
  if (count === 0) throw new ScriptError(`${pr.url} no trae ningún commit sobre «${version}».`);

  // The branch is applied in a worktree of its own, so the person's checkout
  // stays as it was, whatever happens.
  const tree = join(work, 'private');
  await git(root, ['worktree', 'add', '--quiet', '-b', branch, tree, BASE]);
  try {
    await git(tree, ['am', '--quiet', '--3way', '--keep-cr', patches]);
  } catch {
    const clashing = (await git(tree, ['diff', '--name-only', '--diff-filter=U']).catch(() => ''))
      .split('\n')
      .filter(Boolean);
    const touched = clashing.length
      ? clashing
      : (await git(tree, ['am', '--show-current-patch=diff']).catch(() => ''))
          .split('\n')
          .filter((line) => line.startsWith('+++ b/'))
          .map((line) => line.slice('+++ b/'.length));
    await git(tree, ['am', '--abort']).catch(() => '');
    await git(root, ['worktree', 'remove', '--force', tree]);
    await git(root, ['branch', '-D', branch]);
    throw new ScriptError(
      `${pr.url} no aplica limpio sobre ${BASE}; no dejo rama ni comento nada. Chocan:\n${touched.map((file) => `  ${file}`).join('\n')}`,
    );
  }
  await git(root, ['worktree', 'remove', tree]);
  console.log(
    `${count} commit${count === 1 ? '' : 's'} de ${pr.url} («${pr.title}», sobre «${version}») en ${branch}, con sus autores.`,
  );
  if (!close) {
    console.log(`No comento ni cierro nada en ${PUBLIC_REPO}: con --close lo hago.`);
    return;
  }
  await gh([
    'pr',
    'close',
    String(number),
    '-R',
    PUBLIC_REPO,
    '--comment',
    pullRequestComment(PUBLIC_REPO),
  ]);
  console.log(`Comentada y cerrada ${pr.url}.`);
};

const importIssue = async (number: number, close: boolean): Promise<void> => {
  const issue = JSON.parse(
    await gh([
      'issue',
      'view',
      String(number),
      '-R',
      PUBLIC_REPO,
      '--json',
      'number,title,body,url,state',
    ]),
  ) as Issue;
  const found = JSON.parse(
    await gh([
      'issue',
      'list',
      '-R',
      PRIVATE_REPO,
      '--state',
      'all',
      '--search',
      `"${issue.url}" in:body`,
      '--json',
      'number,url,body',
      '--limit',
      '100',
    ]),
  ) as { number: number; url: string; body: string }[];
  const already = found.find((candidate) => holdsUrl(candidate.body, issue.url));
  let privateUrl: string;
  if (already) {
    privateUrl = already.url;
    console.log(`${issue.url} ya está en ${privateUrl}: no abro otra.`);
  } else {
    privateUrl = (
      await gh([
        'issue',
        'create',
        '-R',
        PRIVATE_REPO,
        '--title',
        issue.title,
        '--body',
        importedBody(issue.body, issue.url),
      ])
    ).trim();
    console.log(`Abierta ${privateUrl}, de ${issue.url}.`);
  }
  if (!close) {
    console.log(`No comento ni cierro nada en ${PUBLIC_REPO}: con --close lo hago.`);
    return;
  }
  if (issue.state !== 'OPEN') {
    console.log(`${issue.url} ya está cerrada: no la toco.`);
    return;
  }
  await gh([
    'issue',
    'close',
    String(number),
    '-R',
    PUBLIC_REPO,
    '--comment',
    issueComment(privateUrl),
  ]);
  console.log(`Comentada y cerrada ${issue.url}.`);
};

const main = async (): Promise<void> => {
  const [kind, numberText, ...rest] = process.argv.slice(2);
  const unknown = rest.filter((arg) => arg !== '--close');
  if ((kind !== 'pr' && kind !== 'issue') || !numberText || unknown.length > 0) {
    throw new ScriptError(USAGE);
  }
  if (!/^[1-9]\d*$/.test(numberText))
    throw new ScriptError(`${numberText} no es un número. ${USAGE}`);
  const number = Number(numberText);
  const close = rest.includes('--close');
  await (kind === 'pr' ? importPullRequest(number, close) : importIssue(number, close));
};

runMain(main);
