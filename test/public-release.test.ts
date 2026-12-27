// scripts/public-release.ts (ADR 0023), run as a person runs it, from a
// private repository of its own: a stand-in `gh` that names a bare repository
// on disk as the public one, a stand-in `pnpm`, and git isolated from the
// user's configuration. Nothing reaches GitHub or npm.
import { execFile, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { ENV } from './git-fixture.ts';

const SCRIPT = fileURLToPath(new URL('../scripts/public-release.ts', import.meta.url));
const NOREPLY = 'Jhan Carlos Marte Jiménez <9062272+jhancarlosmj@users.noreply.github.com>';
const exec = promisify(execFile);

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await exec('git', args, { cwd, env: ENV, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();

const PACKAGE = (version: string) =>
  `${JSON.stringify(
    {
      name: '@owner/tool',
      version,
      repository: { type: 'git', url: 'git+https://github.com/owner/tool.git' },
      type: 'module',
    },
    null,
    2,
  )}\n`;

/** What `main` of the private repository holds at first. */
const MAIN: Record<string, string> = {
  'package.json': PACKAGE('1.2.3'),
  'README.md': '# Tool\n',
  'src/a.ts': 'export const a = 1;\n',
  'old.md': 'gone in the next version\n',
  '.gitignore': 'node_modules/\n.private-names\n',
  'projects/example.json': '{}\n',
  '.claude/skills/x/SKILL.md': 'private skill\n',
  '.conductor/policy.json': '{}\n',
  'docs/agents/issue-tracker.md': 'private tracker\n',
  'CLAUDE.md': 'private rules\n',
  'test/own-config.test.ts': 'private config test\n',
};

interface Place {
  readonly root: string;
  readonly repo: string;
  readonly bare: string;
  readonly bin: string;
  readonly calls: string;
}

const writeAll = async (root: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  }
};

/**
 * A private repository whose `main` holds MAIN, with its `.private-names`, a
 * bare public repository with no commit yet, and stand-ins for gh and pnpm.
 * `gh repo view` names the bare repository, or fails when `missing` is there.
 */
const place = async (): Promise<Place> => {
  const root = await mkdtemp(join(tmpdir(), 'conductor-release-'));
  made.push(root);
  const repo = join(root, 'private');
  const bare = join(root, 'public.git');
  const bin = join(root, 'bin');
  const calls = join(root, 'calls');
  await mkdir(repo);
  await mkdir(bin);
  await git(root, 'init', '--quiet', '--initial-branch=main', repo);
  await writeAll(repo, MAIN);
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '--quiet', '-m', 'first');
  await writeFile(join(repo, '.private-names'), 'globex\n');
  await git(root, 'init', '--quiet', '--bare', '--initial-branch=main', bare);
  await writeFile(
    join(bin, 'gh'),
    `#!/bin/sh
printf 'gh %s\\n' "$*" >> '${calls}'
case "$1 $2" in
  "repo view")
    if [ -f '${root}/missing' ]; then echo 'GraphQL: Could not resolve to a Repository' >&2; exit 1; fi
    echo '{"name":"tool-public","defaultBranchRef":null,"url":"${bare}","sshUrl":"${bare}"}' ;;
  "config get") echo '' ;;
  *) echo "unexpected gh $*" >&2; exit 1 ;;
esac
`,
  );
  await writeFile(
    join(bin, 'pnpm'),
    `#!/bin/sh\nprintf 'pnpm %s in %s\\n' "$*" "$(pwd)" >> '${calls}'\n`,
  );
  await chmod(join(bin, 'gh'), 0o755);
  await chmod(join(bin, 'pnpm'), 0o755);
  return { root, repo, bare, bin, calls };
};

interface Ran {
  readonly code: number | null;
  readonly output: string;
}

const release = (at: Place, ...args: string[]): Promise<Ran> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: at.repo,
      env: {
        ...ENV,
        PATH: `${at.bin}:${process.env['PATH'] ?? ''}`,
        PUBLIC_REPO: 'owner/tool-public',
      },
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });

const commitOnMain = async (at: Place, files: Record<string, string>, remove: string[] = []) => {
  await writeAll(at.repo, files);
  for (const path of remove) await git(at.repo, 'rm', '--quiet', path);
  await git(at.repo, 'add', '-A');
  await git(at.repo, 'commit', '--quiet', '-m', 'change');
};

const publicFiles = async (at: Place, ref = 'main'): Promise<string[]> =>
  (await git(at.bare, 'ls-tree', '-r', '--name-only', ref)).split('\n').filter(Boolean);

const refsOf = async (at: Place): Promise<string> =>
  git(at.bare, 'for-each-ref', '--format=%(refname)');

const calls = async (at: Place): Promise<string[]> =>
  (await readFile(at.calls, 'utf8').catch(() => '')).split('\n').filter(Boolean);

describe('public-release', () => {
  it('by default makes the commit and the tag only in a local clone, and says what it would push', async () => {
    const at = await place();
    const ran = await release(at);
    expect(ran.code, ran.output).toBe(0);
    expect(await refsOf(at)).toBe('');
    expect(ran.output).toContain('release: v1.2.3');
    expect(ran.output).toMatch(
      /git -C \S+ push --atomic origin refs\/heads\/main refs\/tags\/v1\.2\.3/,
    );
    expect(await calls(at)).not.toContainEqual(expect.stringMatching(/^pnpm /));
  });

  it("with --push, publishes main's tree, but what serves only the private repository, as one commit", async () => {
    const at = await place();
    // Neither a change left uncommitted nor another branch is exported.
    await writeFile(join(at.repo, 'README.md'), '# Tool, unsaved\n');
    await git(at.repo, 'switch', '--quiet', '-c', 'other');
    await commitOnMain(at, { 'other.md': 'not on main\n' });
    await git(at.repo, 'switch', '--quiet', 'main');

    const ran = await release(at, '--push');
    expect(ran.code, ran.output).toBe(0);
    expect(await publicFiles(at)).toEqual([
      '.gitignore',
      'README.md',
      'old.md',
      'package.json',
      'projects/example.json',
      'src/a.ts',
    ]);
    expect(await git(at.bare, 'show', 'main:README.md')).toBe('# Tool');
    expect(await git(at.bare, 'log', '--format=%s|%P|%an <%ae>|%cn <%ce>', 'main')).toBe(
      `release: v1.2.3||${NOREPLY}|${NOREPLY}`,
    );
    expect(await git(at.bare, 'rev-parse', 'v1.2.3^{commit}')).toBe(
      await git(at.bare, 'rev-parse', 'main'),
    );
    expect(
      await git(at.bare, 'for-each-ref', '--format=%(taggername) %(taggeremail)', 'refs/tags'),
    ).toBe(NOREPLY);
  });

  it('points repository, homepage and bugs of the published package.json at the public repository', async () => {
    const at = await place();
    expect((await release(at, '--push')).code).toBe(0);
    const text = await git(at.bare, 'show', 'main:package.json');
    const published = JSON.parse(text) as Record<string, unknown>;
    expect(published['repository']).toEqual({
      type: 'git',
      url: 'git+https://github.com/owner/tool-public.git',
    });
    expect(published['homepage']).toBe('https://github.com/owner/tool-public#readme');
    expect(published['bugs']).toEqual({ url: 'https://github.com/owner/tool-public/issues' });
    expect(Object.keys(published)).toEqual([
      'name',
      'version',
      'repository',
      'homepage',
      'bugs',
      'type',
    ]);
    // The private repository's own package.json is left as it was.
    expect(await readFile(join(at.repo, 'package.json'), 'utf8')).toBe(PACKAGE('1.2.3'));
  });

  it('makes the next version one commit on top of the last, with the files main no longer has gone', async () => {
    const at = await place();
    expect((await release(at, '--push')).code).toBe(0);
    await commitOnMain(at, { 'package.json': PACKAGE('1.3.0'), 'new.md': 'new\n' }, ['old.md']);

    const ran = await release(at, '--push');
    expect(ran.code, ran.output).toBe(0);
    expect(await git(at.bare, 'log', '--format=%s', 'main')).toBe(
      'release: v1.3.0\nrelease: v1.2.3',
    );
    expect(await publicFiles(at)).toContain('new.md');
    expect(await publicFiles(at)).not.toContain('old.md');
    expect(await git(at.bare, 'tag', '--list')).toBe('v1.2.3\nv1.3.0');
  });

  it('exports main when git archive ends after the tar that reads it', async () => {
    const at = await place();
    const real = (await exec('sh', ['-c', 'command -v git'])).stdout.trim();
    // Its output closes, so tar ends, half a second before git does.
    await writeFile(
      join(at.bin, 'git'),
      `#!/bin/sh\n'${real}' "$@" || exit\nif [ "$1" = archive ]; then exec >&- 2>&-; sleep 0.5; fi\n`,
    );
    await chmod(join(at.bin, 'git'), 0o755);
    const ran = await release(at);
    expect(ran.code, ran.output).toBe(0);
  });

  it('refuses a version the public repository already has', async () => {
    const at = await place();
    expect((await release(at, '--push')).code).toBe(0);
    const before = await git(at.bare, 'rev-parse', 'main');
    const ran = await release(at, '--push');
    expect(ran.code).not.toBe(0);
    expect(ran.output).toContain('v1.2.3');
    expect(await git(at.bare, 'rev-parse', 'main')).toBe(before);
  });

  it('fails on a private name in a file or a path of main, naming where, and pushes nothing', async () => {
    const at = await place();
    await commitOnMain(at, {
      'docs/notes.md': 'one\nfirst used on GloBex\n',
      'docs/globex-plan.md': 'clean\n',
    });
    const ran = await release(at, '--push');
    expect(ran.code).not.toBe(0);
    expect(ran.output).toContain('docs/notes.md:2');
    expect(ran.output).toContain('docs/globex-plan.md (en el nombre del fichero)');
    expect(await refsOf(at)).toBe('');
  });

  it('ignores a private name inside a folder it leaves out', async () => {
    const at = await place();
    await commitOnMain(at, { '.claude/notes.md': 'globex\n', 'docs/agents/x.md': 'globex\n' });
    expect((await release(at, '--push')).code).toBe(0);
  });

  it('fails when the private repository has no .private-names', async () => {
    const at = await place();
    await rm(join(at.repo, '.private-names'));
    const ran = await release(at, '--push');
    expect(ran.code).not.toBe(0);
    expect(ran.output).toContain('.private-names');
    expect(await refsOf(at)).toBe('');
  });

  it('never creates the public repository: it gives the gh command that does', async () => {
    const at = await place();
    await writeFile(join(at.root, 'missing'), '');
    const ran = await release(at, '--push');
    expect(ran.code).not.toBe(0);
    expect(ran.output).toContain('gh repo create owner/tool-public --public');
    expect(await calls(at)).not.toContainEqual(expect.stringMatching(/^gh repo create/));
  });

  it('with --npm, publishes the package from a checkout of the public commit, after the push', async () => {
    const at = await place();
    const ran = await release(at, '--push', '--npm');
    expect(ran.code, ran.output).toBe(0);
    const pnpm = (await calls(at)).filter((line) => line.startsWith('pnpm '));
    expect(pnpm.map((line) => line.replace(/ in .*/, ''))).toEqual([
      'pnpm install --frozen-lockfile',
      'pnpm publish --access public',
    ]);
    const checkout = /in (.*)$/.exec(pnpm[1] ?? '')?.[1] ?? '';
    expect(await git(checkout, 'rev-parse', 'HEAD')).toBe(await git(at.bare, 'rev-parse', 'main'));
    expect(await git(checkout, 'status', '--porcelain')).toBe('');
  });

  it('with --npm, publishes again a version pushed whose publish failed, pushing nothing', async () => {
    const at = await place();
    expect((await release(at, '--push')).code).toBe(0);
    const before = await refsOf(at);
    const ran = await release(at, '--push', '--npm');
    expect(ran.code, ran.output).toBe(0);
    expect(await refsOf(at)).toBe(before);
    const pnpm = (await calls(at)).filter((line) => line.startsWith('pnpm '));
    expect(pnpm.map((line) => line.replace(/ in .*/, ''))).toEqual([
      'pnpm install --frozen-lockfile',
      'pnpm publish --access public',
    ]);
    const checkout = /in (.*)$/.exec(pnpm[1] ?? '')?.[1] ?? '';
    expect(await git(checkout, 'rev-parse', 'HEAD')).toBe(
      await git(at.bare, 'rev-parse', 'v1.2.3^{commit}'),
    );
    // pnpm publishes from main or master only, never from a detached HEAD.
    expect(await git(checkout, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
  });

  it('with --npm, refuses a version the public repository has with another tree', async () => {
    const at = await place();
    expect((await release(at, '--push')).code).toBe(0);
    await commitOnMain(at, { 'docs/later.md': 'later\n' });
    const ran = await release(at, '--push', '--npm');
    expect(ran.code).not.toBe(0);
    expect(ran.output).toContain('ya tiene v1.2.3');
    expect((await calls(at)).filter((line) => line.startsWith('pnpm '))).toEqual([]);
  });

  it('refuses --npm without --push', async () => {
    const at = await place();
    const ran = await release(at, '--npm');
    expect(ran.code).not.toBe(0);
    expect(ran.output).toContain('--push');
    expect(await calls(at)).toEqual([]);
  });
});
