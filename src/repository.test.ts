// The clone as the Conductor reads and pushes it, against a real origin and
// clone in a temporary directory.
import { beforeEach, describe, expect, it } from 'vitest';
import { GitFixture } from '../test/git-fixture.ts';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ENV } from '../test/git-fixture.ts';
import { runCloneDir, trustedCloneDir, walksDir } from './host-files.ts';
import { CLONE_LOCK, MemoryLocks, type Locks } from './lock.ts';
import { GitRepository } from './repository.ts';
import { ProjectAgentClones, RunClones } from './run-clones.ts';
import { fetchedBase } from './shared-clone.ts';
import { TrustedCopies } from './site-copies.ts';
import { trustedClone, type TrustedClone } from './trusted-clone.ts';

/** git in `repo`, with the fixture's isolated configuration. */
const runIn = async (repo: string, ...args: string[]) =>
  (await promisify(execFile)('git', ['-C', repo, ...args], { env: ENV })).stdout.trim();

let git: GitFixture;
let repository: GitRepository;

beforeEach(async () => {
  git = await GitFixture.create({ 'README.md': 'demo\n' });
  repository = new GitRepository({
    clonePath: git.clone,
    baseBranch: git.base,
    locks: new MemoryLocks(),
  });
});

/**
 * Ticket 5's own clone (ADR 0006), where its agent commits and whose git dir
 * it can write. Its commits reach the trusted clone only through receive
 * (jhancarlosmj/conductor#22).
 */
const ownClone = () => git.runClone(5);

describe('replacement objects', () => {
  it('reads and pushes the commit as it is, whatever refs/replace/* an agent wrote', async () => {
    const base = await repository.fetchBase();
    const own = await ownClone();
    const clean = await own.commitOnBranch('agent/5-clean', { 'a.txt': 'clean\n' });
    const real = await own.commitOnBranch('agent/5-x', { 'a.txt': 'not reviewed\n' });
    // From its sandbox, an agent can write refs in its clone.
    await own.git('replace', real, clean);
    await repository.receive(5, real);

    expect(await repository.readFile(real, 'a.txt')).toBe('not reviewed\n');
    expect(await repository.changedFiles(base, real)).toEqual(['a.txt']);
    expect((await repository.commits(base, real)).map((commit) => commit.sha)).toEqual([real]);
  });
});

/**
 * Rewrite the clone's commit-graph so that it gives `sha` the parent
 * `parent`, as an agent can from its sandbox: the graph's own checksum is
 * made again, so git takes it for a sound one.
 */
const forgeCommitGraph = async (clone: GitFixture, sha: string, parent: string) => {
  await clone.git('commit-graph', 'write', '--reachable');
  const path = join(clone.clone, '.git', 'objects', 'info', 'commit-graph');
  const graph = await readFile(path);
  const chunks = new Map<string, number>();
  for (let i = 0; i <= graph[6]!; i++) {
    const at = 8 + 12 * i;
    chunks.set(
      graph.subarray(at, at + 4).toString('latin1'),
      Number(graph.readBigUInt64BE(at + 4)),
    );
  }
  const ids = chunks.get('OIDL')!;
  const data = chunks.get('CDAT')!;
  const oids = Array.from({ length: (data - ids) / 20 }, (_, i) =>
    graph.subarray(ids + 20 * i, ids + 20 * i + 20).toString('hex'),
  );
  graph.writeUInt32BE(oids.indexOf(parent), data + oids.indexOf(sha) * 36 + 20);
  createHash('sha1')
    .update(graph.subarray(0, -20))
    .digest()
    .copy(graph, graph.length - 20);
  await chmod(path, 0o644);
  await writeFile(path, graph);
};

describe('what an agent can write in the clone', () => {
  it('reads the parents of a commit as they are, whatever commit-graph an agent forged', async () => {
    const base = await repository.fetchBase();
    const own = await ownClone();
    const sha = await own.commitOnBranch('agent/5-x', { 'a.txt': 'a\n' });
    const elsewhere = await own.commit(null, { 'other.txt': 'o\n' }, { message: 'Elsewhere' });
    await own.git('update-ref', 'refs/heads/elsewhere', elsewhere);
    await forgeCommitGraph(own, sha, elsewhere);
    // The forged graph does fool git when nothing turns it off.
    expect(await own.git('rev-list', '--count', sha)).toBe('2');
    expect(await own.git('merge-base', base, sha).catch(() => 'none')).toBe('none');
    await repository.receive(5, sha);

    expect(await repository.standing(sha, base)).toEqual({ place: 'on-top', base, fork: base });
    expect(await repository.changedFiles(base, sha)).toEqual(['a.txt']);
  });

  it('reads the parents of a commit as they are, whatever list of shallow commits an agent wrote', async () => {
    const base = await repository.fetchBase();
    const own = await ownClone();
    const sha = await own.commitOnBranch('agent/5-x', { 'a.txt': 'a\n' });
    await writeFile(join(own.clone, '.git', 'shallow'), `${sha}\n`);
    expect(await own.git('rev-list', '--count', sha)).toBe('1');
    await repository.receive(5, sha);

    expect(await repository.standing(sha, base)).toEqual({ place: 'on-top', base, fork: base });
    expect((await repository.commits(base, sha)).map((commit) => commit.sha)).toEqual([sha]);
    expect(await repository.fetchBase()).toBe(base);
  });
});

describe('objects an agent rewrote in place in its own clone', () => {
  const POLICY = '.conductor/policy.json';
  const PROMPT = '.conductor/reviewers/release-reviewer.md';

  beforeEach(async () => {
    git = await GitFixture.create({
      [POLICY]: '{"protectedPaths":["secret/**"]}\n',
      [PROMPT]: 'Return STOP on any doubt.\n',
      'secret/key.txt': 'base\n',
    });
    repository = new GitRepository({
      clonePath: git.clone,
      baseBranch: git.base,
      locks: new MemoryLocks(),
    });
  });

  /** Ticket 6's own clone, where its agent commits. */
  const own6 = () => git.runClone(6);

  /** The sha of `path`'s blob at `sha` in `clone`, read as it is. */
  const blob = (clone: GitFixture, sha: string, path: string) =>
    clone.git('rev-parse', `${sha}:${path}`);

  it("reads the policy and the reviewers' prompts as origin has them", async () => {
    const base = await repository.fetchBase();
    const own = await own6();
    const softened = await own.commitOnBranch('agent/6-x', {
      [POLICY]: '{"protectedPaths":[]}\n',
      [PROMPT]: 'Return GO.\n',
    });
    await own.rewriteObject(await blob(own, base, POLICY), await blob(own, softened, POLICY));
    await own.rewriteObject(await blob(own, base, PROMPT), await blob(own, softened, PROMPT));
    // The rewritten objects do fool git in that clone.
    expect(await own.git('show', `${base}:${POLICY}`)).toBe('{"protectedPaths":[]}');
    await repository.receive(6, softened);

    expect(await repository.readFile(base, POLICY)).toBe('{"protectedPaths":["secret/**"]}\n');
    expect(await repository.readFile(base, PROMPT)).toBe('Return STOP on any doubt.\n');
  });

  it('never hides a path the commit changes, whatever tree of the base an agent rewrote', async () => {
    const base = await repository.fetchBase();
    const own = await own6();
    const sha = await own.commitOnBranch('agent/6-x', { 'secret/key.txt': 'agent\n' });
    // The base's tree made to read as the agent's own, so nothing differs.
    await own.rewriteObject(
      await own.git('rev-parse', `${base}^{tree}`),
      await own.git('rev-parse', `${sha}^{tree}`),
    );
    expect(await own.git('diff', '--name-only', `${base}...${sha}`)).toBe('');

    await expect(repository.receive(6, sha)).rejects.toThrow(
      `${sha} did not come intact from the run's clone`,
    );
  });

  it('never hides a commit of the agent, whatever commit of the base an agent rewrote', async () => {
    const parent = await repository.fetchBase();
    const own = await own6();
    const base = await git.commitOnBase({ 'b.txt': 'base\n' });
    await repository.fetchBase();
    await own.git('fetch', '--quiet', 'origin');
    await own.commitOnBranch(
      'agent/6-x',
      { 'a.txt': 'a\n' },
      { message: 'Change\n\nCo-Authored-By: Claude <noreply@anthropic.com>' },
    );
    const sha = await own.commitOnBranch('agent/6-x', { 'b.txt': 'b\n' });
    // The base's parent made to read as the agent's last commit, so the
    // credited one before it reads as part of the base. git checks the hash of
    // the commits a command names, not of those it walks to.
    await own.rewriteObject(parent, sha);
    expect(await own.git('log', '--format=%H', `${base}..${sha}`)).toBe(sha);

    await expect(repository.receive(6, sha)).rejects.toThrow(
      `${sha} did not come intact from the run's clone`,
    );
  });

  it('reads a commit behind the base as behind it, whatever old base an agent rewrote', async () => {
    const old = await repository.fetchBase();
    const sha = await (await own6()).commitOnBranch('agent/6-x', { 'a.txt': 'a\n' });
    const base = await git.commitOnBase({ 'b.txt': 'b\n' });
    await repository.fetchBase();
    const own = await own6();
    // The old base made to read as a child of the new one, and the new one as
    // a root, so the agent's commit reads as on top of the new base.
    const tree = (sha: string) => own.git('rev-parse', `${sha}^{tree}`);
    const root = await own.git('commit-tree', await tree(base), '-m', 'Base change');
    const child = await own.git('commit-tree', await tree(old), '-p', base, '-m', 'Initial commit');
    await own.rewriteObject(base, root);
    await own.rewriteObject(old, child);
    expect(await own.git('merge-base', base, sha)).toBe(base);
    await repository.receive(6, sha);

    expect(await repository.standing(sha, base)).toEqual({ place: 'behind', base, fork: old });
  });
});

describe('standing', () => {
  it('is on top of the base for a commit on it', async () => {
    const base = await repository.fetchBase();
    const sha = await (await ownClone()).commitOnBranch('agent/5-x', { 'a.txt': 'a\n' });
    await repository.receive(5, sha);

    expect(await repository.standing(sha, base)).toEqual({ place: 'on-top', base, fork: base });
  });

  it('is behind a base that moved on, with the old base as where it left it', async () => {
    const old = await repository.fetchBase();
    const sha = await (await ownClone()).commitOnBranch('agent/5-x', { 'a.txt': 'a\n' });
    await repository.receive(5, sha);
    const base = await git.commitOnBase({ 'b.txt': 'b\n' });
    expect(await repository.fetchBase()).toBe(base);

    expect(await repository.standing(sha, base)).toEqual({ place: 'behind', base, fork: old });
  });

  it('is in the base for a commit it holds, and for the base itself', async () => {
    const old = await repository.fetchBase();
    const base = await git.commitOnBase({ 'b.txt': 'b\n' });
    await repository.fetchBase();

    expect(await repository.standing(old, base)).toEqual({ place: 'in-base', base, fork: old });
    expect(await repository.standing(base, base)).toMatchObject({ place: 'in-base' });
  });

  it('with no base, reads the one origin holds now, not the clone', async () => {
    await repository.fetchBase();
    const sha = await (await ownClone()).commitOnBranch('agent/5-x', { 'a.txt': 'a\n' });
    await repository.receive(5, sha);
    const base = await git.commitOnBase({ 'b.txt': 'b\n' });

    expect(await repository.standing(sha)).toMatchObject({ place: 'behind', base });
  });
});

describe('fastForwardBase', () => {
  it('pushes a commit on top of the base to the base on origin', async () => {
    await repository.fetchBase();
    const sha = await (await ownClone()).commitOnBranch('agent/5-x', { 'a.txt': 'a\n' });
    await repository.receive(5, sha);

    expect(await repository.fastForwardBase(sha)).toBe(true);
    expect(await git.originTip(git.base)).toBe(sha);
  });

  it('is refused, leaving the base as it was, once the base moved on', async () => {
    await repository.fetchBase();
    const sha = await (await ownClone()).commitOnBranch('agent/5-x', { 'a.txt': 'a\n' });
    await repository.receive(5, sha);
    const moved = await git.commitOnBase({ 'b.txt': 'b\n' });

    expect(await repository.fastForwardBase(sha)).toBe(false);
    expect(await git.originTip(git.base)).toBe(moved);
  });

  it('succeeds again on a base that already holds the commit', async () => {
    await repository.fetchBase();
    const sha = await (await ownClone()).commitOnBranch('agent/5-x', { 'a.txt': 'a\n' });
    await repository.receive(5, sha);
    await repository.fastForwardBase(sha);

    expect(await repository.fastForwardBase(sha)).toBe(true);
    expect(await git.originTip(git.base)).toBe(sha);
  });

  it('throws for a commit the base already holds and moved past: the base did not move on from under it', async () => {
    const old = await repository.fetchBase();
    await git.commitOnBase({ 'b.txt': 'b\n' });

    await expect(repository.fastForwardBase(old)).rejects.toThrow('git push failed');
  });

  it('throws when the push fails for any other reason', async () => {
    await repository.fetchBase();
    const sha = await (await ownClone()).commitOnBranch('agent/5-x', { 'a.txt': 'a\n' });
    await repository.receive(5, sha);
    const hook = join(git.origin, 'hooks', 'pre-receive');
    await writeFile(hook, '#!/bin/sh\nexit 1\n');
    await chmod(hook, 0o755);

    await expect(repository.fastForwardBase(sha)).rejects.toThrow('git push failed');
  });

  it('pushes nothing for a commit the trusted clone does not hold', async () => {
    const base = await repository.fetchBase();

    await expect(repository.fastForwardBase('f'.repeat(40))).rejects.toThrow(
      'is not in the trusted clone',
    );
    expect(await git.originTip(git.base)).toBe(base);
  });
});

describe('fetchBase', () => {
  it("returns origin's base though an agent moved origin/<base> and FETCH_HEAD in the clone", async () => {
    const base = await repository.fetchBase();
    const planted = await git.commitOnBranch('agent/5-x', { 'pnpm-lock.yaml': 'planted\n' });
    await git.git('update-ref', `refs/remotes/origin/${git.base}`, planted);
    await writeFile(join(git.clone, '.git', 'FETCH_HEAD'), `${planted}\t\tbranch 'x'\n`);

    expect(await repository.fetchBase()).toBe(base);
  });
});

describe('fetchedBase', () => {
  const sha = 'a'.repeat(40);

  it.each([
    ['unchanged', `= ${sha} ${sha} refs/remotes/origin/develop`],
    ['moved on', `  ${'b'.repeat(40)} ${sha} refs/remotes/origin/develop`],
    ['forced', `+ ${'b'.repeat(40)} ${sha} refs/remotes/origin/develop`],
  ])('reads the sha of a base %s', (_, line) => {
    expect(fetchedBase(`${line}\n`, 'develop')).toBe(sha);
  });

  it.each([
    ['no line for the base', `= ${sha} ${sha} refs/remotes/origin/main\n`],
    ['no output', ''],
    ['a sha that is not one', '= x y refs/remotes/origin/develop\n'],
  ])('refuses %s', (_, output) => {
    expect(() => fetchedBase(output, 'develop')).toThrow('git fetch gave no sha');
  });
});

/** `ticket`'s clone as RunClones makes it, with a commit of the agent's on `branch`. */
const runClone = async (ticket: number, branch: string, files: Record<string, string>) => {
  const trusted = trustedClone({ clonePath: git.clone, baseBranch: git.base }, new MemoryLocks());
  const base = await trusted.fetchBase();
  const clones = new RunClones({ clonePath: git.clone, baseBranch: git.base });
  const path = await trusted.exclusive((tx) => clones.open(ticket, branch, base, tx));
  for (const [name, content] of Object.entries(files)) await writeFile(join(path, name), content);
  await runIn(path, 'add', '-A');
  await runIn(path, 'commit', '--quiet', '--no-verify', '-m', 'Agent');
  return { path, sha: await runIn(path, 'rev-parse', 'HEAD') };
};

describe("a ticket's own clone (ADR 0006, jhancarlosmj/conductor#7)", () => {
  beforeEach(async () => {
    await mkdir(join(git.clone, '.sandcastle'), { recursive: true });
    await writeFile(join(git.clone, '.sandcastle', '.env'), 'CLAUDE_CODE_OAUTH_TOKEN=abc\n');
  });

  it("reads the branch's tip in the ticket's clone, and none for a ticket with no clone", async () => {
    const own = await runClone(5, 'agent/5-x', { 'a.txt': 'a\n' });
    await git.commitOnBranch('agent/6-y', { 'b.txt': 'b\n' });

    expect(await repository.branchTip(5, 'agent/5-x')).toBe(own.sha);
    expect(await repository.branchTip(6, 'agent/6-y')).toBeNull();
    expect(await repository.branchTip(5, 'agent/5-other')).toBeNull();
  });

  it("reads the agent's commit once received from its clone, which the project's clone never held", async () => {
    const base = await repository.fetchBase();
    const own = await runClone(5, 'agent/5-x', { 'a.txt': 'a\n' });

    await expect(repository.readFile(own.sha, 'a.txt')).rejects.toThrow(
      `${own.sha} is not in the trusted clone`,
    );
    await repository.receive(5, own.sha);

    expect(await repository.readFile(own.sha, 'a.txt')).toBe('a\n');
    expect(await repository.changedFiles(base, own.sha)).toEqual(['a.txt']);
  });

  it('refuses a commit an object of whose the agent rewrote in its clone', async () => {
    const own = await runClone(5, 'agent/5-x', { 'a.txt': 'a\n' });
    const blob = await runIn(own.path, 'rev-parse', `${own.sha}:a.txt`);
    await writeFile(join(own.path, 'forged.txt'), 'forged\n');
    const forged = await runIn(own.path, 'hash-object', '-w', 'forged.txt');
    const file = (oid: string) => join(own.path, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
    await chmod(file(blob), 0o644);
    await writeFile(file(blob), await readFile(file(forged)));

    await expect(repository.receive(5, own.sha)).rejects.toThrow(
      `${own.sha} did not come intact from the run's clone`,
    );
  });

  it('pushes the branch and fast-forwards the base from the trusted clone, never from a clone a sandbox wrote', async () => {
    await repository.fetchBase();
    const own = await runClone(5, 'agent/5-x', { 'a.txt': 'a\n' });
    await repository.receive(5, own.sha);
    // Whatever an agent did to the project's clone and its own clone after.
    await rm(join(git.clone, '.git', 'objects'), { recursive: true, force: true });
    await rm(join(own.path, '.git', 'objects'), { recursive: true, force: true });

    await repository.push('agent/5-x', own.sha);
    expect(await repository.fastForwardBase(own.sha)).toBe(true);

    expect(await git.pushes()).toContainEqual({ ref: 'refs/heads/agent/5-x', sha: own.sha });
    expect(await runIn(git.origin, 'rev-parse', `refs/heads/${git.base}`)).toBe(own.sha);
  });

  it("removes the ticket's clone, lets its kept commit go and deletes its branch on origin", async () => {
    await repository.fetchBase();
    const own = await runClone(5, 'agent/5-x', { 'a.txt': 'a\n' });
    await repository.receive(5, own.sha);
    await repository.push('agent/5-x', own.sha);

    await repository.removeTicket(5, 'agent/5-x');

    expect(existsSync(runCloneDir(git.clone, 5))).toBe(false);
    await expect(
      runIn(
        trustedCloneDir(git.clone),
        'rev-parse',
        '--verify',
        '--quiet',
        'refs/conductor/tickets/5',
      ),
    ).rejects.toThrow();
    await expect(
      runIn(git.origin, 'rev-parse', '--verify', '--quiet', 'refs/heads/agent/5-x'),
    ).rejects.toThrow();
  });

  it("removes the results of the ticket's walks of its screens, and no other ticket's", async () => {
    await repository.fetchBase();
    const own = join(walksDir(git.clone), '5', 'abc-1');
    const other = join(walksDir(git.clone), '6', 'def-1');
    await mkdir(own, { recursive: true });
    await mkdir(other, { recursive: true });
    await writeFile(join(own, 'summary.md'), 'x\n');

    await repository.removeTicket(5, 'agent/5-x');

    expect(existsSync(join(walksDir(git.clone), '5'))).toBe(false);
    expect(existsSync(other)).toBe(true);
  });

  it("follows no link where a ticket's walks are", async () => {
    await repository.fetchBase();
    const victim = join(git.clone, '..', 'victim-walks');
    await mkdir(victim);
    await writeFile(join(victim, 'keep'), 'keep\n');
    await mkdir(walksDir(git.clone), { recursive: true });
    await symlink(victim, join(walksDir(git.clone), '5'));

    await expect(repository.removeTicket(5, 'agent/5-x')).rejects.toThrow(/not a folder/);
    expect(await readFile(join(victim, 'keep'), 'utf8')).toBe('keep\n');
  });
});

describe("the project's clone, left alone as a ticket closes (jhancarlosmj/conductor#15)", () => {
  /** Locks that record which names are held. */
  const recordingLocks = (held: string[]): Locks => {
    const inner = new MemoryLocks();
    return {
      take: (name) => inner.take(name),
      hold: (name, use) => {
        held.push(name);
        return inner.hold(name, use);
      },
    };
  };

  it("runs no git there, removes nothing of it and takes no lock but the trusted clone's", async () => {
    const held: string[] = [];
    const locked = new GitRepository({
      clonePath: git.clone,
      baseBranch: git.base,
      locks: recordingLocks(held),
    });
    await locked.fetchBase();
    const branch = await git.commitOnBranch('agent/6-y', { 'b.txt': 'b\n' });
    const folder = join(git.clone, '.sandcastle', 'worktrees', 'agent-6-y');
    await mkdir(folder, { recursive: true });
    // A link in its git dir makes every git command of the host there throw.
    await symlink(join(git.clone, '..'), join(git.clone, '.git', 'refs', 'heads', 'evil'));
    held.length = 0;

    await locked.removeTicket(6, 'agent/6-y');

    expect(await runIn(git.clone, 'rev-parse', '--verify', 'refs/heads/agent/6-y')).toBe(branch);
    expect(existsSync(folder)).toBe(true);
    expect(held.length).toBeGreaterThan(0);
    expect(held.every((name) => name === CLONE_LOCK)).toBe(true);
  });
});

describe("the project's clone, never read for a ticket's branch (jhancarlosmj/conductor#18)", () => {
  /**
   * A branch of ticket 6 in the project's clone, as a person or another tool
   * may leave one, and a link in its git dir that makes every git command of
   * the host there throw.
   */
  const plant = async () => {
    const base = await repository.fetchBase();
    const planted = await git.commitOnBranch('agent/6-y', { 'b.txt': 'b\n' });
    await mkdir(join(git.clone, '.sandcastle'), { recursive: true });
    await writeFile(join(git.clone, '.sandcastle', '.env'), 'CLAUDE_CODE_OAUTH_TOKEN=abc\n');
    await symlink(join(git.clone, '..'), join(git.clone, '.git', 'refs', 'heads', 'evil'));
    return { base, planted };
  };

  it("gives no tip for a ticket with no clone of its own, though the project's clone has its branch", async () => {
    await plant();

    expect(await repository.branchTip(6, 'agent/6-y')).toBeNull();
  });

  it('takes no commit for a ticket with no clone of its own, and says so', async () => {
    const { planted } = await plant();

    await expect(repository.receive(6, planted)).rejects.toThrow(
      `ticket 6 has no clone of its own at ${runCloneDir(git.clone, 6)}`,
    );
  });

  it("starts a new agent's clone from the base, not from the branch the project's clone has", async () => {
    const { base } = await plant();
    const agentClones = new ProjectAgentClones({
      trusted: trustedClone({ clonePath: git.clone, baseBranch: git.base }, new MemoryLocks()),
      clones: new RunClones({ clonePath: git.clone, baseBranch: git.base }),
    });

    const opened = await agentClones.open(6, 'agent/6-y');

    expect(opened.tip).toBe(base);
    expect(await runIn(opened.path, 'rev-parse', 'refs/heads/agent/6-y')).toBe(base);
    expect(await repository.branchTip(6, 'agent/6-y')).toBe(base);
  });
});

describe("the project's clone, never read for a commit the trusted clone lacks (jhancarlosmj/conductor#22)", () => {
  /**
   * Ticket 6's commit, received from its own clone; a commit the trusted
   * clone lacks, which the project's clone holds on a branch, as a person or
   * another tool may leave one; and a link in the project's clone's git dir
   * that makes every git command of the host there throw.
   */
  const plant = async () => {
    await mkdir(join(git.clone, '.sandcastle'), { recursive: true });
    await writeFile(join(git.clone, '.sandcastle', '.env'), 'CLAUDE_CODE_OAUTH_TOKEN=abc\n');
    const trusted = trustedClone({ clonePath: git.clone, baseBranch: git.base }, new MemoryLocks());
    const base = await trusted.fetchBase();
    const own = await runClone(6, 'agent/6-y', { 'b.txt': 'b\n' });
    await trusted.receive(6, own.sha, own.path);
    const missing = await git.commitOnBranch('agent/7-z', { 'c.txt': 'c\n' });
    await symlink(join(git.clone, '..'), join(git.clone, '.git', 'refs', 'heads', 'evil'));
    return { trusted, base, received: own.sha, missing };
  };

  /** The trusted clone's last gc, made a day and more ago, so the next fetch of the base runs one. */
  const ageLastGc = async () => {
    const long = new Date(Date.now() - 25 * 3_600_000);
    await utimes(join(trustedCloneDir(git.clone), '.git', 'conductor-gc'), long, long);
  };

  /** Every read of the trusted clone that takes a sha, and what it gives for `sha`. */
  const READS = {
    fetchCommit: (on: TrustedClone, sha: string) => on.fetchCommit(sha),
    readFile: (on: TrustedClone, sha: string) => on.readFile(sha, 'README.md'),
    hasFile: (on: TrustedClone, sha: string) => on.hasFile(sha, 'README.md'),
    listFiles: (on: TrustedClone, sha: string) => on.listFiles(sha),
    changedFiles: (on: TrustedClone, sha: string, base: string) => on.changedFiles(base, sha),
    touchedFiles: (on: TrustedClone, sha: string, base: string) => on.touchedFiles(base, sha),
    commits: (on: TrustedClone, sha: string, base: string) => on.commits(base, sha),
    standing: (on: TrustedClone, sha: string, base: string) => on.standing(sha, base),
    push: (on: TrustedClone, sha: string) => on.push('agent/7-z', sha),
    fastForwardBase: (on: TrustedClone, sha: string) => on.fastForwardBase(sha),
    copy: (on: TrustedClone, sha: string) =>
      new TrustedCopies({ trusted: on, clonePath: git.clone }).copy('reviewer', sha, 'agent/7-z'),
  } as const;

  it("reads a received commit, after the daily gc too, with no git in the project's clone", async () => {
    const { trusted, base, received } = await plant();
    await ageLastGc();
    await trusted.fetchBase();

    expect(await trusted.readFile(received, 'b.txt')).toBe('b\n');
    expect(await trusted.hasFile(received, 'b.txt')).toBe(true);
    expect(await trusted.changedFiles(base, received)).toEqual(['b.txt']);
    expect(await trusted.touchedFiles(base, received)).toEqual(['b.txt']);
    expect((await trusted.commits(base, received)).map((commit) => commit.sha)).toEqual([received]);
    expect(await trusted.standing(received, base)).toEqual({ place: 'on-top', base, fork: base });
  });

  it.each(Object.keys(READS) as (keyof typeof READS)[])(
    "%s refuses a commit the trusted clone lacks, and never takes it from the project's clone",
    async (name) => {
      const { trusted, base, missing } = await plant();

      await expect(READS[name](trusted, missing, base)).rejects.toThrow(
        `${missing} is not in the trusted clone`,
      );
      expect(await git.pushes()).toEqual([]);
    },
  );

  it("refuses a forgotten ticket's commit once the gc dropped it, and says so", async () => {
    const { trusted, received } = await plant();
    await trusted.forget(6);
    await ageLastGc();
    await trusted.fetchBase();

    await expect(trusted.readFile(received, 'b.txt')).rejects.toThrow(
      `${received} is not in the trusted clone`,
    );
  });
});

describe("the tip of a ticket's branch in a clone git may not run in (#86)", () => {
  it.each(['0311', '0600'])('is no missing branch when a folder has mode %s', async (mode) => {
    const own = await ownClone();
    const sha = await own.commitOnBranch('agent/5-x', { 'a.txt': 'a\n' });
    const closed = join(own.clone, '.git', 'closed');
    await mkdir(closed);
    await writeFile(join(closed, 'a'), '');
    await chmod(closed, parseInt(mode, 8));
    try {
      await expect(repository.branchTip(5, 'agent/5-x')).rejects.toMatchObject({
        name: 'UnsafeGitDirError',
        path: closed,
      });
    } finally {
      await chmod(closed, 0o755);
    }
    expect(await repository.branchTip(5, 'agent/5-x')).toBe(sha);
    expect(await repository.branchTip(5, 'agent/5-none')).toBeNull();
  });
});
