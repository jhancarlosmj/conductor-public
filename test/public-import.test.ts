// scripts/public-import.ts (ADR 0023), run as a person runs it, from a
// private repository of its own whose first version scripts/public-release.ts
// pushed to a bare repository on disk, the public one. A stand-in `gh` names
// that repository, answers for one pull request and one issue, and notes every
// call; git is isolated from the user's configuration. Nothing reaches GitHub.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { ENV } from './git-fixture.ts';

const RELEASE = fileURLToPath(new URL('../scripts/public-release.ts', import.meta.url));
const IMPORT = fileURLToPath(new URL('../scripts/public-import.ts', import.meta.url));
const PUBLIC = 'owner/tool-public';
const PRIVATE = 'owner/tool';
const PR_URL = `https://github.com/${PUBLIC}/pull/7`;
const ISSUE_URL = `https://github.com/${PUBLIC}/issues/9`;
const PRIVATE_ISSUE_URL = `https://github.com/${PRIVATE}/issues/31`;
const exec = promisify(execFile);

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await exec('git', args, { cwd, env: ENV, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();

const writeAll = async (root: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  }
};

interface Place {
  readonly root: string;
  readonly repo: string;
  readonly bare: string;
  readonly bin: string;
  readonly calls: string;
}

const GH = (root: string, bare: string, calls: string) => `#!/bin/sh
{ printf '%s\\t' "$@"; printf '\\036\\n'; } >> '${calls}'
case "$1 $2" in
  "repo view") echo '{"name":"tool-public","defaultBranchRef":{"name":"main"},"url":"${bare}","sshUrl":"${bare}"}' ;;
  "config get") echo '' ;;
  "pr view") echo '{"number":7,"title":"Fix the greeting","url":"${PR_URL}","state":"OPEN"}' ;;
  "pr close") ;;
  "issue view") printf '%s\\n' '{"number":9,"title":"The tick says nothing","body":"It prints no line.\\n\\nSteps: run it.","url":"${ISSUE_URL}","state":"OPEN"}' ;;
  "issue list") if [ -f '${root}/existing' ]; then cat '${root}/existing'; else echo '[]'; fi ;;
  "issue create") cat > /dev/null; echo '${PRIVATE_ISSUE_URL}' ;;
  "issue close") ;;
  *) echo "unexpected gh $*" >&2; exit 1 ;;
esac
`;

/**
 * A private repository whose `main` holds a small project, its first
 * version in the public bare repository, pushed by the release script, and
 * a pull request there, `refs/pull/7/head`: one commit of a contributor on
 * top of that version.
 */
const place = async (): Promise<Place> => {
  const root = await mkdtemp(join(tmpdir(), 'conductor-import-'));
  made.push(root);
  const repo = join(root, 'private');
  const bare = join(root, 'public.git');
  const bin = join(root, 'bin');
  const calls = join(root, 'calls');
  await mkdir(repo);
  await mkdir(bin);
  await git(root, 'init', '--quiet', '--initial-branch=main', repo);
  await writeAll(repo, {
    'package.json': `${JSON.stringify({ name: '@owner/tool', version: '1.0.0' }, null, 2)}\n`,
    'src/greet.ts': "export const greet = () => 'hello';\n",
    'src/other.ts': 'export const other = 1;\n',
    '.gitignore': '.private-names\n',
    'CLAUDE.md': 'private\n',
  });
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '--quiet', '-m', 'first');
  await writeFile(join(repo, '.private-names'), 'globex\n');
  await git(root, 'init', '--quiet', '--bare', '--initial-branch=main', bare);
  await writeFile(join(bin, 'gh'), GH(root, bare, calls));
  await chmod(join(bin, 'gh'), 0o755);
  const at = { root, repo, bare, bin, calls };
  const released = await script(at, RELEASE, '--push');
  if (released.code !== 0) throw new Error(released.output);
  await rm(calls);

  const contributor = join(root, 'contributor');
  await git(root, 'clone', '--quiet', bare, contributor);
  await writeAll(contributor, {
    'src/greet.ts': "export const greet = () => 'hello, world';\n",
    'docs/greeting.md': 'How it greets.\n',
  });
  await git(contributor, 'add', '-A');
  await exec('git', ['commit', '--quiet', '-m', 'Fix the greeting', '-m', 'It says to whom.'], {
    cwd: contributor,
    env: {
      ...ENV,
      GIT_AUTHOR_NAME: 'Ada Contributor',
      GIT_AUTHOR_EMAIL: 'ada@example.com',
      GIT_AUTHOR_DATE: '2026-12-20T10:00:00Z',
    },
  });
  await git(contributor, 'push', '--quiet', 'origin', 'HEAD:refs/pull/7/head');
  return at;
};

interface Ran {
  readonly code: number | null;
  readonly output: string;
}

const script = (at: Place, path: string, ...args: string[]): Promise<Ran> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path, ...args], {
      cwd: at.repo,
      env: {
        ...ENV,
        PATH: `${at.bin}:${process.env['PATH'] ?? ''}`,
        PUBLIC_REPO: PUBLIC,
        PRIVATE_REPO: PRIVATE,
      },
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });

const importing = (at: Place, ...args: string[]) => script(at, IMPORT, ...args);

const ghCalls = async (at: Place): Promise<string[][]> =>
  (await readFile(at.calls, 'utf8').catch(() => ''))
    .split('\x1e\n')
    .filter(Boolean)
    .map((record) => record.split('\t').slice(0, -1));

/** The calls that write: any gh command but a read. */
const writes = async (at: Place): Promise<string[][]> =>
  (await ghCalls(at)).filter(
    ([group, verb]) => !['view', 'list', 'get'].includes(verb ?? '') && group !== 'auth',
  );

const commitOnMain = async (at: Place, files: Record<string, string>) => {
  await writeAll(at.repo, files);
  await git(at.repo, 'add', '-A');
  await git(at.repo, 'commit', '--quiet', '-m', 'private change');
};

const worktrees = async (at: Place): Promise<number> =>
  (await git(at.repo, 'worktree', 'list', '--porcelain'))
    .split('\n')
    .filter((l) => l.startsWith('worktree ')).length;

describe('public-import pr', () => {
  it("applies the pull request's commits on public/pr-<n> from main, with their author, and writes nothing on GitHub", async () => {
    const at = await place();
    const ran = await importing(at, 'pr', '7');
    expect(ran.code, ran.output).toBe(0);
    expect(await git(at.repo, 'log', '--format=%s|%an <%ae>|%aI', 'main..public/pr-7')).toBe(
      'Fix the greeting|Ada Contributor <ada@example.com>|2026-12-20T10:00:00Z',
    );
    expect(await git(at.repo, 'log', '-1', '--format=%b', 'public/pr-7')).toBe('It says to whom.');
    expect(await git(at.repo, 'show', 'public/pr-7:src/greet.ts')).toContain('hello, world');
    expect(await git(at.repo, 'show', 'public/pr-7:docs/greeting.md')).toBe('How it greets.');
    // What the version left out is still there: only the change is applied.
    expect(await git(at.repo, 'show', 'public/pr-7:CLAUDE.md')).toBe('private');
    expect(await git(at.repo, 'show', 'public/pr-7:package.json')).not.toContain('tool-public');
    // The person's checkout is as it was.
    expect(await git(at.repo, 'branch', '--show-current')).toBe('main');
    expect(await worktrees(at)).toBe(1);
    expect(await writes(at)).toEqual([]);
    expect(ran.output).toContain('public/pr-7');
  });

  it('applies on a main that moved on since the version, by a three-way merge', async () => {
    const at = await place();
    await commitOnMain(at, { 'src/other.ts': 'export const other = 2;\n' });
    const ran = await importing(at, 'pr', '7');
    expect(ran.code, ran.output).toBe(0);
    expect(await git(at.repo, 'show', 'public/pr-7:src/other.ts')).toContain('= 2');
    expect(await git(at.repo, 'show', 'public/pr-7:src/greet.ts')).toContain('hello, world');
  });

  it('stops when the change does not apply cleanly, naming the files that clash, and leaves no branch', async () => {
    const at = await place();
    await commitOnMain(at, { 'src/greet.ts': "export const greet = () => 'hi';\n" });
    const ran = await importing(at, 'pr', '7', '--close');
    expect(ran.code).not.toBe(0);
    expect(ran.output).toContain('src/greet.ts');
    expect(ran.output).not.toContain('docs/greeting.md');
    expect(await git(at.repo, 'branch', '--list', 'public/pr-7')).toBe('');
    expect(await worktrees(at)).toBe(1);
    expect(await git(at.repo, 'status', '--porcelain')).toBe('');
    expect(await writes(at)).toEqual([]);
  });

  it('refuses a branch public/pr-<n> that is already there', async () => {
    const at = await place();
    await git(at.repo, 'branch', 'public/pr-7');
    const ran = await importing(at, 'pr', '7');
    expect(ran.code).not.toBe(0);
    expect(ran.output).toContain('public/pr-7');
  });

  it('with --close, says on the pull request that the change ships in the next version, and closes it', async () => {
    const at = await place();
    const ran = await importing(at, 'pr', '7', '--close');
    expect(ran.code, ran.output).toBe(0);
    const written = await writes(at);
    expect(written).toHaveLength(1);
    const [close] = written;
    expect(close?.slice(0, 5)).toEqual(['pr', 'close', '7', '-R', PUBLIC]);
    const comment = close?.[close.indexOf('--comment') + 1] ?? '';
    expect(comment).toContain('next release');
    expect(comment).toContain(`https://github.com/${PUBLIC}/tags`);
  });
});

describe('public-import issue', () => {
  it('opens a private issue with the title, the body and a link to the public one, and leaves that one open', async () => {
    const at = await place();
    const ran = await importing(at, 'issue', '9');
    expect(ran.code, ran.output).toBe(0);
    const written = await writes(at);
    expect(written).toHaveLength(1);
    const [create] = written;
    expect(create?.slice(0, 4)).toEqual(['issue', 'create', '-R', PRIVATE]);
    expect(create?.[create.indexOf('--title') + 1]).toBe('The tick says nothing');
    const body = create?.[create.indexOf('--body') + 1] ?? '';
    expect(body).toContain('It prints no line.\n\nSteps: run it.');
    expect(body).toContain(ISSUE_URL);
    expect(ran.output).toContain(PRIVATE_ISSUE_URL);
  });

  it('looks for a private issue with the link first, and opens none when there is one', async () => {
    const at = await place();
    await writeFile(
      join(at.root, 'existing'),
      JSON.stringify([
        { number: 30, url: `https://github.com/${PRIVATE}/issues/30`, body: `See ${ISSUE_URL}9` },
        { number: 31, url: PRIVATE_ISSUE_URL, body: `x\n\nImported from ${ISSUE_URL}` },
      ]),
    );
    const ran = await importing(at, 'issue', '9');
    expect(ran.code, ran.output).toBe(0);
    expect(await writes(at)).toEqual([]);
    expect(ran.output).toContain(PRIVATE_ISSUE_URL);
    const list = (await ghCalls(at)).find(([group, verb]) => group === 'issue' && verb === 'list');
    expect(list?.slice(0, 4)).toEqual(['issue', 'list', '-R', PRIVATE]);
  });

  it('opens one when the only issue that names the link names another issue', async () => {
    const at = await place();
    await writeFile(
      join(at.root, 'existing'),
      JSON.stringify([{ number: 30, url: 'u', body: `See ${ISSUE_URL}9` }]),
    );
    expect((await importing(at, 'issue', '9')).code).toBe(0);
    expect((await writes(at)).map(([group, verb]) => `${group} ${verb}`)).toEqual(['issue create']);
  });

  it('with --close, comments the private link on the public issue and closes it', async () => {
    const at = await place();
    const ran = await importing(at, 'issue', '9', '--close');
    expect(ran.code, ran.output).toBe(0);
    const written = await writes(at);
    expect(written.map(([group, verb]) => `${group} ${verb}`)).toEqual([
      'issue create',
      'issue close',
    ]);
    const close = written[1];
    expect(close?.slice(0, 5)).toEqual(['issue', 'close', '9', '-R', PUBLIC]);
    expect(close?.[close.indexOf('--comment') + 1]).toContain(PRIVATE_ISSUE_URL);
  });
});

describe('public-import', () => {
  it('refuses what it does not know, and a number that is not one', async () => {
    const at = await place();
    for (const args of [[], ['merge', '7'], ['pr'], ['pr', 'seven'], ['issue', '9', '--force']]) {
      const ran = await importing(at, ...args);
      expect(ran.code, args.join(' ')).not.toBe(0);
    }
    expect(existsSync(at.calls)).toBe(false);
  });
});
