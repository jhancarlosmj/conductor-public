// One version of the Conductor in the public repository (ADR 0023): `main` of
// this private repository, exported with `git archive` but for what serves
// only the private repository, becomes one commit `release: vX.Y.Z` on top of
// the public repository's last, with its tag. Nothing of the private history
// travels: the public commit's only parent is the previous release.
//
//   node scripts/public-release.ts            the commit and the tag in a local clone
//   node scripts/public-release.ts --push     and push the branch and the tag
//   node scripts/public-release.ts --push --npm   and publish the package to npm
//
// When the public repository already has the version with main's same tree,
// --push --npm publishes it to npm again: a publish that failed after the push.
//
// It fails, naming file and line, when the exported tree carries a name of
// `.private-names`. It never creates the public repository.
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { describeHit, findPrivateNames, readPrivateNames } from './private-names.ts';
import {
  git,
  PUBLIC_REPO,
  publicRepoUrl,
  RELEASE_IDENTITY,
  run,
  runMain,
  runShown,
  ScriptError,
} from './public-repo.ts';

/** The private branch each version comes from, and the public branch it goes to. */
const SOURCE = 'main';
const PUBLIC_BRANCH = 'main';

/**
 * What serves only the private repository and stays out of every version:
 * the list of private names; the agents' skills and the verdict reviewer of
 * the Conductor that runs on this repository (`.claude/`); that Conductor's
 * policy (`.conductor/`) and the test that checks it; the agents' notes on
 * the private tracker (`docs/agents/`) and the instructions that point at
 * them (`CLAUDE.md`).
 */
export const EXCLUDED = [
  '.private-names',
  '.claude',
  '.conductor',
  'docs/agents',
  'CLAUDE.md',
  'test/own-config.test.ts',
] as const;

/** `package.json`'s text with repository, homepage and bugs pointing at `repo`, its other keys kept in order. */
export const pointPackageAt = (text: string, repo: string): string => {
  const pkg = JSON.parse(text) as Record<string, unknown>;
  const links = {
    repository: { type: 'git', url: `git+https://github.com/${repo}.git` },
    homepage: `https://github.com/${repo}#readme`,
    bugs: { url: `https://github.com/${repo}/issues` },
  };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(pkg)) {
    if (key === 'homepage' || key === 'bugs') continue;
    if (key === 'repository') Object.assign(out, links);
    else out[key] = value;
  }
  if (!('repository' in pkg)) Object.assign(out, links);
  return `${JSON.stringify(out, null, 2)}\n`;
};

/** `main`'s tree, but EXCLUDED, written into `into`. */
const exportSource = (root: string, into: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const pathspec = ['.', ...EXCLUDED.map((path) => `:(exclude)${path}`)];
    const archive = spawn('git', ['archive', '--format=tar', SOURCE, '--', ...pathspec], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const tar = spawn('tar', ['-x', '-f', '-', '-C', into], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    archive.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    tar.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    archive.stdout.pipe(tar.stdin);
    // Either may end first, so the result waits for both.
    const codes: (number | null)[] = [];
    const ended = (code: number | null): void => {
      codes.push(code);
      if (codes.length < 2) return;
      if (codes.every((each) => each === 0)) resolve();
      else reject(new ScriptError(`git archive ${SOURCE} falló: ${err.trim()}`));
    };
    archive.on('error', reject);
    tar.on('error', reject);
    archive.on('close', ended);
    tar.on('close', ended);
  });

const identityEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_AUTHOR_NAME: RELEASE_IDENTITY.name,
  GIT_AUTHOR_EMAIL: RELEASE_IDENTITY.email,
  GIT_COMMITTER_NAME: RELEASE_IDENTITY.name,
  GIT_COMMITTER_EMAIL: RELEASE_IDENTITY.email,
});

/**
 * Publishes to npm the package of `tag`, checked out in `clone` as its
 * PUBLIC_BRANCH: pnpm publishes from no detached HEAD.
 */
const publish = async (clone: string, tag: string): Promise<void> => {
  await git(clone, ['checkout', '--quiet', '--force', '-B', PUBLIC_BRANCH, `${tag}^{commit}`]);
  await runShown('pnpm', ['install', '--frozen-lockfile'], clone);
  await runShown('pnpm', ['publish', '--access', 'public'], clone);
  console.log(`Publicado ${tag} en npm desde ${clone}.`);
};

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => arg !== '--push' && arg !== '--npm');
  if (unknown.length > 0)
    throw new ScriptError(`No conozco ${unknown.join(' ')}: uso [--push] [--npm]`);
  const push = args.includes('--push');
  const npm = args.includes('--npm');
  if (npm && !push) {
    throw new ScriptError('--npm publica la versión que sube --push: pásalos juntos.');
  }

  const root = await git(process.cwd(), ['rev-parse', '--show-toplevel']);
  const names = await readPrivateNames(root);
  if (names === null || names.length === 0) {
    throw new ScriptError(
      `Falta ${join(root, '.private-names')}, o está vacío: escribe en él un nombre privado por línea antes de sacar una versión.`,
    );
  }

  const work = await mkdtemp(join(tmpdir(), 'conductor-public-'));
  const tree = join(work, 'tree');
  await mkdir(tree);
  await exportSource(root, tree);
  const packagePath = join(tree, 'package.json');
  await writeFile(packagePath, pointPackageAt(await readFile(packagePath, 'utf8'), PUBLIC_REPO));
  const version = (JSON.parse(await readFile(packagePath, 'utf8')) as { version?: string }).version;
  if (!version) throw new ScriptError(`El package.json de ${SOURCE} no tiene version.`);
  const tag = `v${version}`;

  const hits = await findPrivateNames(tree, names);
  if (hits.length > 0) {
    throw new ScriptError(
      `El árbol de ${SOURCE} lleva nombres privados; no saco la versión:\n${hits.map((hit) => `  ${describeHit(hit)}`).join('\n')}`,
    );
  }

  const url = await publicRepoUrl();
  const clone = join(work, 'public');
  await run('git', ['clone', '--quiet', '--no-checkout', url, clone]);
  const tagged = Boolean(await git(clone, ['tag', '--list', tag]));
  const parent = await git(clone, [
    'rev-parse',
    '--quiet',
    '--verify',
    `refs/remotes/origin/${PUBLIC_BRANCH}`,
  ]).catch(() => '');

  // The tree goes in through an index of its own, so nothing of the clone's
  // checkout counts, and every file the export holds goes in, an ignored one too.
  const env = { ...identityEnv(), GIT_INDEX_FILE: join(work, 'index') };
  await git(
    tree,
    ['--git-dir', join(clone, '.git'), '--work-tree', tree, 'add', '--all', '--force', '.'],
    env,
  );
  const treeId = await git(clone, ['write-tree'], env);
  if (tagged) {
    // A version pushed whose npm publish failed: --npm publishes it again,
    // as long as main's tree is still the tree the tag holds.
    const taggedTree = await git(clone, ['rev-parse', `${tag}^{tree}`]);
    if (!npm || taggedTree !== treeId) {
      throw new ScriptError(
        `${PUBLIC_REPO} ya tiene ${tag}: sube la versión de package.json en ${SOURCE}.`,
      );
    }
    console.log(`${PUBLIC_REPO} ya tiene ${tag} con este mismo árbol: solo lo publico en npm.`);
    await publish(clone, tag);
    return;
  }
  const commit = await git(
    clone,
    ['commit-tree', treeId, ...(parent ? ['-p', parent] : []), '-m', `release: ${tag}`],
    env,
  );
  await git(clone, ['update-ref', `refs/heads/${PUBLIC_BRANCH}`, commit]);
  await git(clone, ['symbolic-ref', 'HEAD', `refs/heads/${PUBLIC_BRANCH}`]);
  await git(clone, ['tag', '--annotate', tag, '--message', tag, commit], identityEnv());

  const refs = [`refs/heads/${PUBLIC_BRANCH}`, `refs/tags/${tag}`];
  console.log(
    `release: ${tag}, commit ${commit.slice(0, 12)}${parent ? ` sobre ${parent.slice(0, 12)}` : ', el primero'} en ${clone}`,
  );
  if (!push) {
    console.log(
      `No subo nada. Para subirlo:\n  git -C ${clone} push --atomic origin ${refs.join(' ')}`,
    );
    console.log('O vuelve a lanzar este script con --push (y --npm para publicar el paquete).');
    return;
  }
  await git(clone, ['push', '--quiet', '--atomic', 'origin', ...refs]);
  console.log(`Subidos ${PUBLIC_BRANCH} y ${tag} a ${PUBLIC_REPO}.`);
  if (!npm) return;

  await publish(clone, tag);
};

runMain(main);
