// The cleanup of the clones of tickets a person closed (jhancarlosmj/conductor#87),
// through tick() and the dry run. The tracker is in memory and the sandbox is
// scripted; origin, the project's clone, the trusted clone and each ticket's
// own clone are real git repositories in a temporary directory, so what the
// cleanup removes, and what it keeps, is checked where it happens.
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expectMentionsOnlyWhenNeeded } from '../test/comment-mentions.ts';
import { GitFixture } from '../test/git-fixture.ts';
import { ScriptedRunner } from '../test/scripted-runner.ts';
import { testProject } from '../test/project-config.ts';
import { PAUSE_LABEL } from './brake.ts';
import {
  describeSize,
  HostClosedCloneReads,
  HostClosedClones,
  readKeptClones,
  type ClosedClones,
} from './closed-clones.ts';
import type { ProjectConfig } from './config.ts';
import { describeDryRun, dryRun, readOnlyJournal } from './dry-run.ts';
import { journalDir, keptClonesDir, runDir, runExposedDir, walksDir } from './host-files.ts';
import { hostGit, ownClone } from './host-git.ts';
import { FileJournal } from './journal.ts';
import { MemoryLocks, ticketLock } from './lock.ts';
import { GitRepository } from './repository.ts';
import { tick } from './tick.ts';
import { tickSummary } from './tick-summary.ts';
import { MemoryTracker } from './trackers/memory.ts';
import { trustedClone, type TrustedClone } from './trusted-clone.ts';

const PINNED = 99;

let git: GitFixture;
let tracker: MemoryTracker;
let journal: FileJournal;
let locks: MemoryLocks;
let trusted: TrustedClone;
let config: ProjectConfig;
let runner: ScriptedRunner;

afterEach(() => expectMentionsOnlyWhenNeeded(tracker));

beforeEach(async () => {
  git = await GitFixture.create({
    '.conductor/policy.json': JSON.stringify({
      protectedPaths: ['.conductor/**'],
      verdictReviewer: { prompt: '.claude/agents/release-reviewer.md', model: 'claude-test' },
    }),
    '.claude/agents/release-reviewer.md': 'You are the release reviewer.',
    'README.md': 'demo\n',
  });
  config = testProject({
    name: 'demo',
    tracker: { kind: 'github', repo: 'owner/demo' },
    clonePath: git.clone,
    baseBranch: git.base,
    branchPrefix: 'agent/',
    readyLabel: 'ready-for-agent',
    trustedAuthors: ['conductor'],
    policyPath: '.conductor/policy.json',
    pinnedIssue: PINNED,
    agent: { model: 'claude-test' },
  });
  tracker = new MemoryTracker('conductor');
  tracker.add({ number: PINNED });
  journal = new FileJournal(journalDir(git.clone));
  locks = new MemoryLocks();
  trusted = trustedClone(config, locks);
  runner = new ScriptedRunner(
    async ({ ticket, branch }) => {
      const clone = await git.runClone(ticket);
      const sha = await clone.commitOnBranch(branch, {
        'src/hello.ts': 'export const hola = 1;\n',
      });
      return { completed: true, commits: [sha], sessionId: 'session-1', report: { proofs: [] } };
    },
    async () => ({ completed: true, commits: [] }),
    () => ({}),
  );
});

/** The tick of a project whose cleanup works on the host, as main.ts builds it. */
const run = (clones: ClosedClones = new HostClosedClones({ ...config, trusted })) =>
  tick({
    config,
    tracker,
    runner,
    repository: new GitRepository({ ...config, locks, trusted }),
    journal,
    locks,
    closedClones: clones,
  });

/**
 * `ticket`'s own clone as an agent leaves it: its branch checked out with a
 * work tree, from the base origin has now.
 */
const agentClone = async (ticket: number): Promise<GitFixture> => {
  const clone = await git.runClone(ticket);
  await clone.git('checkout', '--quiet', '-B', `agent/${ticket}`, `origin/${git.base}`);
  return clone;
};

/** Commit `files` in `clone`'s checkout, as an agent does; the new sha. */
const commitIn = async (clone: GitFixture, files: Record<string, string>): Promise<string> => {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(clone.clone, path, '..'), { recursive: true });
    await writeFile(join(clone.clone, path), content);
    await clone.git('add', path);
  }
  await clone.git('commit', '--quiet', '--no-verify', '-m', 'Change');
  return clone.git('rev-parse', 'HEAD');
};

/** A ticket a person closed, still in agent:review, as closing it leaves the labels. */
const closedByPerson = (ticket: number, labels: string[] = ['ready-for-agent', 'agent:review']) =>
  tracker.add({ number: ticket, open: false, labels });

/** The results of a walk of `ticket`'s screens, as the screen walk leaves them. */
const walkOf = async (ticket: number) => {
  const folder = join(walksDir(git.clone), String(ticket), 'abc123');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'summary.md'), '| AC-1 | passed |\n');
};

/** The refs the trusted clone keeps for the tickets' commits. */
const keptRefs = async () =>
  (
    await hostGit(ownClone(join(git.clone, '.sandcastle', 'trusted')), [
      'for-each-ref',
      '--format=%(refname)',
      'refs/conductor',
    ])
  ).trim();

/** Merge `sha` into the base on origin with a merge commit, as a person does on GitHub. */
const mergeOnOrigin = async (from: GitFixture, sha: string) => {
  await from.git('push', '--quiet', 'origin', `${sha}:refs/heads/merge-me`);
  await git.git('fetch', '--quiet', 'origin');
  const base = await git.git('rev-parse', `origin/${git.base}`);
  const tree = await git.git('merge-tree', '--write-tree', base, sha);
  const merge = await git.git(
    'commit-tree',
    '--no-gpg-sign',
    tree,
    '-p',
    base,
    '-p',
    sha,
    '-m',
    'Merge',
  );
  await git.git('push', '--quiet', 'origin', `${merge}:refs/heads/${git.base}`);
  await git.git('push', '--quiet', 'origin', ':refs/heads/merge-me');
};

/** Put `sha`'s change on the base as a new commit on top of it, as a person's rebase does. */
const rebaseOnOrigin = async (files: Record<string, string>) => {
  await git.commitOnBase({ 'other.md': 'another change\n' });
  const rebased = await git.commit(`origin/${git.base}`, files, { message: 'Change' });
  await git.git('push', '--quiet', 'origin', `${rebased}:refs/heads/${git.base}`);
};

describe('the cleanup of a ticket a person closed (#87)', () => {
  it('removes its clone, its walks and its ref once its work was merged, and keeps the journal and the branch on origin', async () => {
    const clone = await agentClone(5);
    const sha = await commitIn(clone, { 'src/a.ts': 'export const a = 1;\n' });
    await clone.git('push', '--quiet', 'origin', `agent/5:refs/heads/agent/5`);
    await trusted.receive(5, sha, clone.clone);
    await walkOf(5);
    await journal.record(5, {
      type: 'attempt',
      kind: 'launch',
      branch: 'agent/5',
      sessionId: 'session-1',
      sha,
      completed: true,
    });
    const journalBefore = await readFile(join(journalDir(git.clone), '5.json'), 'utf8');
    await mergeOnOrigin(clone, sha);
    closedByPerson(5);
    expect(await keptRefs()).toBe('refs/conductor/tickets/5');

    const report = await run();

    expect(report.cleanup).toEqual({ removed: [5], kept: [], failed: [] });
    expect(existsSync(runDir(git.clone, 5))).toBe(false);
    expect(existsSync(join(walksDir(git.clone), '5'))).toBe(false);
    expect(await keptRefs()).toBe('');
    expect(await readFile(join(journalDir(git.clone), '5.json'), 'utf8')).toBe(journalBefore);
    expect(await git.originTip('agent/5')).toBe(sha);
    // Nothing of it is written on the ticket: the person who closed it has it.
    expect(tracker.issue(5).comments).toEqual([]);
    expect(tracker.issue(5).labels).toEqual(['ready-for-agent', 'agent:review']);
    expect(
      tickSummary({ project: 'demo', pinnedIssue: PINNED, report, failed: false, at: new Date() }),
    ).toContain('demo: #5 clone removed: closed by a person, its work on the base');
  });

  it('removes the clone of a ticket whose work a person rebased onto the base, and of one merged after the base moved on', async () => {
    const rebased = await agentClone(5);
    await commitIn(rebased, { 'src/a.ts': 'export const a = 1;\n' });
    await rebaseOnOrigin({ 'src/a.ts': 'export const a = 1;\n' });
    closedByPerson(5);
    const forwarded = await agentClone(6);
    const sha = await commitIn(forwarded, { 'src/b.ts': 'export const b = 1;\n' });
    await git.git('fetch', '--quiet', 'origin');
    closedByPerson(6, ['ready-for-agent', 'needs-decision']);
    await mergeOnOrigin(forwarded, sha);

    expect((await run()).cleanup).toEqual({ removed: [5, 6], kept: [], failed: [] });
    expect(existsSync(runDir(git.clone, 5))).toBe(false);
    expect(existsSync(runDir(git.clone, 6))).toBe(false);
  });

  it('removes a clone whose agent made no commit, the one a tick that died left where its sandbox ran', async () => {
    await agentClone(7);
    closedByPerson(7, ['ready-for-agent', 'needs-decision']);
    await rename(join(runDir(git.clone, 7), 'clone'), runExposedDir(git.clone, 7));

    expect((await run()).cleanup).toEqual({ removed: [7], kept: [], failed: [] });
    expect(existsSync(runDir(git.clone, 7))).toBe(false);
  });
});

describe('a clone the cleanup keeps (#87)', () => {
  it('keeps a clone with a change left uncommitted, with an untracked file, with a stash, or with a commit off the base on any branch, and records why', async () => {
    const dirty = await agentClone(11);
    await writeFile(join(dirty.clone, 'README.md'), 'changed\n');
    const untracked = await agentClone(12);
    await writeFile(join(untracked.clone, 'notes.md'), 'mine\n');
    const stashed = await agentClone(13);
    await writeFile(join(stashed.clone, 'README.md'), 'stashed\n');
    await stashed.git('stash', '--quiet');
    const offBase = await agentClone(14);
    await commitIn(offBase, { 'src/c.ts': 'export const c = 1;\n' });
    // On another branch than the one checked out, which is on the base.
    const otherBranch = await agentClone(15);
    await otherBranch.git('checkout', '--quiet', '-b', 'trial');
    await commitIn(otherBranch, { 'src/d.ts': 'export const d = 1;\n' });
    await otherBranch.git('checkout', '--quiet', 'agent/15');
    for (const ticket of [11, 12, 13, 14, 15]) closedByPerson(ticket);

    const report = await run();

    expect(report.cleanup).toEqual({
      removed: [],
      kept: [
        { ticket: 11, why: 'tiene cambios sin commit' },
        { ticket: 12, why: 'tiene cambios sin commit' },
        { ticket: 13, why: 'tiene un stash' },
        { ticket: 14, why: `la rama \`agent/14\` tiene commits que no están en \`${git.base}\`` },
        { ticket: 15, why: `la rama \`trial\` tiene commits que no están en \`${git.base}\`` },
      ],
      failed: [],
    });
    for (const ticket of [11, 12, 13, 14, 15])
      expect(existsSync(runDir(git.clone, ticket))).toBe(true);
    expect((await readKeptClones(git.clone)).map(({ ticket, why }) => ({ ticket, why }))).toEqual(
      report.cleanup?.kept,
    );
  });

  it('keeps a clone whose detached HEAD holds a commit off the base', async () => {
    const clone = await agentClone(16);
    const sha = await commitIn(clone, { 'src/e.ts': 'export const e = 1;\n' });
    await clone.git('checkout', '--quiet', '--detach', sha);
    await clone.git('branch', '--quiet', '-f', 'agent/16', `origin/${git.base}`);
    closedByPerson(16);

    expect((await run()).cleanup?.kept).toEqual([
      { ticket: 16, why: `su \`HEAD\` tiene commits que no están en \`${git.base}\`` },
    ]);
  });

  it('runs no git in a clone whose git dir holds a link, and keeps it (ADR 0005)', async () => {
    await agentClone(17);
    await symlink('/tmp', join(runDir(git.clone, 17), 'clone', '.git', 'refs', 'heads', 'evil'));
    closedByPerson(17);

    const kept = (await run()).cleanup?.kept ?? [];

    expect(kept.map(({ ticket }) => ticket)).toEqual([17]);
    expect(kept[0]?.why).toMatch(/^no pude comprobar su trabajo: .*evil/u);
    expect(existsSync(runDir(git.clone, 17))).toBe(true);
  });

  it('keeps a clone whose merge commit holds work of its own, which git cherry leaves out', async () => {
    const clone = await agentClone(19);
    await commitIn(clone, { 'src/h.ts': 'export const h = 1;\n' });
    await git.commitOnBase({ 'next.md': 'next\n' });
    await clone.git('fetch', '--quiet', 'origin');
    await clone.git('merge', '--quiet', '--no-ff', '--no-commit', `origin/${git.base}`);
    await commitIn(clone, { 'src/only-in-merge.ts': 'export const i = 1;\n' });
    expect(await clone.git('rev-list', '--merges', '--count', 'HEAD')).toBe('1');
    // The only other commit of the branch reaches the base by its patch.
    await rebaseOnOrigin({ 'src/h.ts': 'export const h = 1;\n' });
    closedByPerson(19);

    expect((await run()).cleanup?.kept).toEqual([
      { ticket: 19, why: `la rama \`agent/19\` tiene commits que no están en \`${git.base}\`` },
    ]);
    expect(existsSync(runDir(git.clone, 19))).toBe(true);
  });

  it('keeps a clone a squash merge of several commits left: git cherry cannot tell', async () => {
    const clone = await agentClone(18);
    await commitIn(clone, { 'src/f.ts': 'export const f = 1;\n' });
    await commitIn(clone, { 'src/g.ts': 'export const g = 1;\n' });
    await rebaseOnOrigin({
      'src/f.ts': 'export const f = 1;\n',
      'src/g.ts': 'export const g = 1;\n',
    });
    closedByPerson(18);

    expect((await run()).cleanup?.kept.map(({ ticket }) => ticket)).toEqual([18]);
  });

  it('says a clone is kept when it first keeps it and when the reason changes, not on every tick', async () => {
    const clone = await agentClone(20);
    await writeFile(join(clone.clone, 'README.md'), 'changed\n');
    closedByPerson(20);
    const dirty = { ticket: 20, why: 'tiene cambios sin commit' };
    expect((await run()).cleanup?.kept).toEqual([dirty]);

    expect((await run()).cleanup).toBeUndefined();
    // The doctor still names it.
    expect(await readKeptClones(git.clone)).toMatchObject([dirty]);

    await clone.git('stash', '--quiet');
    const stashed = { ticket: 20, why: 'tiene un stash' };
    expect((await run()).cleanup?.kept).toEqual([stashed]);
    expect(await readKeptClones(git.clone)).toMatchObject([stashed]);
  });

  it('forgets the record once the clone is clean on the base, or its ticket open again', async () => {
    const clone = await agentClone(19);
    await writeFile(join(clone.clone, 'README.md'), 'changed\n');
    closedByPerson(19);
    await run();
    expect((await readKeptClones(git.clone)).map(({ ticket }) => ticket)).toEqual([19]);

    tracker.issue(19).open = true;
    await run();
    expect(await readKeptClones(git.clone)).toEqual([]);
    expect(existsSync(runDir(git.clone, 19))).toBe(true);

    tracker.issue(19).open = false;
    await run();
    await clone.git('checkout', '--quiet', 'README.md');
    expect((await run()).cleanup?.removed).toEqual([19]);
    expect(existsSync(join(keptClonesDir(git.clone), '19.json'))).toBe(false);
  });
});

describe('a clone the cleanup does not touch (#87)', () => {
  it('leaves the clone of an open ticket, of one another tick holds, of one it cannot read, and of one whose closing is unfinished', async () => {
    for (const ticket of [21, 22, 23, 24]) await agentClone(ticket);
    tracker.add({ number: 21, labels: ['ready-for-agent', 'needs-decision'] });
    closedByPerson(22);
    closedByPerson(23);
    closedByPerson(24, ['ready-for-agent', 'agent:done']);
    const release = await locks.take(ticketLock(22));
    const unreadable = Object.assign(Object.create(tracker) as MemoryTracker, {
      get: (number: number) =>
        number === 23 ? Promise.reject(new Error('HTTP 502')) : tracker.get(number),
    });
    for (const event of [
      {
        type: 'attempt',
        kind: 'launch',
        branch: 'agent/24',
        sessionId: 's',
        sha: 'd4'.repeat(20),
        completed: true,
      },
      { type: 'verdict', sha: 'd4'.repeat(20), verdict: 'GO', reasons: [] },
      { type: 'pull-request', number: 41, sha: 'd4'.repeat(20) },
      { type: 'merged', sha: 'd4'.repeat(20) },
    ] as const) {
      await journal.record(24, event);
    }
    const reads: number[] = [];
    const counting = Object.assign(Object.create(unreadable) as MemoryTracker, {
      get: (number: number) => {
        reads.push(number);
        return unreadable.get(number);
      },
    });

    const report = await tick({
      config,
      tracker: counting,
      runner,
      repository: new GitRepository({ ...config, locks, trusted }),
      journal,
      locks,
      closedClones: new HostClosedClones({ ...config, trusted }),
    });
    await release?.();

    expect(report.cleanup).toBeUndefined();
    for (const ticket of [21, 22, 23, 24]) expect(existsSync(runDir(git.clone, ticket))).toBe(true);
    // Another tick's ticket is not even read; nor is one the journal says is merged.
    expect(reads).not.toContain(22);
    expect(await readKeptClones(git.clone)).toEqual([]);
  });

  it('leaves every clone with the global brake on, and the clone of a ticket under its own brake', async () => {
    await agentClone(25);
    closedByPerson(25, ['ready-for-agent', 'agent:review', PAUSE_LABEL]);
    await agentClone(26);
    closedByPerson(26);
    tracker.issue(PINNED).labels.push(PAUSE_LABEL);

    expect(await run()).toEqual({ moved: [], paused: true });
    expect(existsSync(runDir(git.clone, 26))).toBe(true);

    tracker.issue(PINNED).labels.length = 0;
    expect((await run()).cleanup).toEqual({ removed: [26], kept: [], failed: [] });
    expect(existsSync(runDir(git.clone, 25))).toBe(true);
  });

  it('leaves a clone when the brake comes on before its removal', async () => {
    await agentClone(27);
    closedByPerson(27);
    const clones = new HostClosedClones({ ...config, trusted });
    const judge = clones.work.bind(clones);
    clones.work = async (ticket, base) => {
      const work = await judge(ticket, base);
      tracker.issue(27).labels.push(PAUSE_LABEL);
      return work;
    };

    expect((await run(clones)).cleanup).toBeUndefined();
    expect(existsSync(runDir(git.clone, 27))).toBe(true);
  });
});

describe('a clone that fails to clean (#87)', () => {
  it('fails neither the tick nor the cleanup of the others, and the next tick tries again', async () => {
    for (const ticket of [31, 32]) {
      await agentClone(ticket);
      closedByPerson(ticket);
    }
    tracker.add({ number: 33, labels: ['ready-for-agent'] });
    const clones = new HostClosedClones({ ...config, trusted });
    const remove = clones.remove.bind(clones);
    clones.remove = async (ticket) => {
      if (ticket === 31) throw new Error('the disk is full');
      return remove(ticket);
    };

    const report = await run(clones);

    expect(report.cleanup).toEqual({
      removed: [32],
      kept: [],
      failed: [{ ticket: 31, why: 'the disk is full' }],
    });
    // The tick went on: the ready ticket was launched.
    expect(report.moved).toEqual([{ ticket: 33, state: 'agent:review' }]);
    expect(
      tickSummary({ project: 'demo', pinnedIssue: PINNED, report, failed: false, at: new Date() }),
    ).toContain('demo: #31 clone not cleaned, the next tick tries again: the disk is full');

    expect((await run()).cleanup?.removed).toEqual([31]);
  });

  it('fails no tick when the base cannot be fetched: every clone is kept for the next', async () => {
    await agentClone(34);
    closedByPerson(34);
    const clones = new HostClosedClones({ ...config, trusted });
    clones.base = () => Promise.reject(new Error('origin did not answer'));

    expect((await run(clones)).cleanup?.failed).toEqual([
      { ticket: 34, why: 'origin did not answer' },
    ]);
    expect(existsSync(runDir(git.clone, 34))).toBe(true);
  });
});

describe('a ticket reopened after the cleanup (#87)', () => {
  it('is launched again, in a clone made anew from the base', async () => {
    await agentClone(41);
    closedByPerson(41, ['ready-for-agent', 'needs-decision']);
    expect((await run()).cleanup?.removed).toEqual([41]);

    // A person reopens it and hands it back.
    tracker.issue(41).open = true;
    tracker.issue(41).labels = ['ready-for-agent'];
    const report = await run();

    expect(report.moved).toEqual([{ ticket: 41, state: 'agent:review' }]);
    expect(runner.runs.map(({ ticket }) => ticket)).toEqual([41]);
    expect(existsSync(runDir(git.clone, 41))).toBe(true);
    expect(report.cleanup).toBeUndefined();
  });
});

describe('the dry run of the cleanup (#87)', () => {
  it('says which clones a tick would remove and keep, and removes, moves and records nothing', async () => {
    const merged = await agentClone(51);
    const sha = await commitIn(merged, { 'src/a.ts': 'export const a = 1;\n' });
    await mergeOnOrigin(merged, sha);
    closedByPerson(51);
    const kept = await agentClone(52);
    await commitIn(kept, { 'src/b.ts': 'export const b = 1;\n' });
    closedByPerson(52);
    await agentClone(53);
    closedByPerson(53);
    const release = await locks.take(ticketLock(53));
    await trusted.fetchBase();
    const held = async (name: string) => {
      const taken = await locks.take(name);
      if (!taken) return true;
      await taken();
      return false;
    };

    const report = await dryRun({
      config,
      tracker,
      journal: readOnlyJournal(journalDir(git.clone)),
      held,
      branchTip: async () => null,
      closedClones: new HostClosedCloneReads({ ...config, trusted }),
    });
    await release?.();

    expect(report.cleanup).toEqual([
      { ticket: 51, does: 'remove' },
      {
        ticket: 52,
        does: 'keep',
        why: `la rama \`agent/52\` tiene commits que no están en \`${git.base}\``,
      },
      { ticket: 53, does: 'held' },
    ]);
    for (const ticket of [51, 52, 53]) expect(existsSync(runDir(git.clone, ticket))).toBe(true);
    expect(existsSync(keptClonesDir(git.clone))).toBe(false);
    expect(describeDryRun(config, report)).toEqual(
      expect.arrayContaining([
        '- #51 (limpieza): está cerrado y todo su trabajo está en la base: borraría su clon, sus recorridos y su ref en el clon de confianza, no su rama en origin.',
        `- #52 (limpieza): está cerrado, pero conservaría su clon: la rama \`agent/52\` tiene commits que no están en \`${git.base}\`.`,
        '- #53 (limpieza): otro tick lo está trabajando: no tocaría su clon.',
      ]),
    );
  });

  it('says of each clone what the next tick then does with it', async () => {
    const merged = await agentClone(55);
    const sha = await commitIn(merged, { 'src/a.ts': 'export const a = 1;\n' });
    await mergeOnOrigin(merged, sha);
    closedByPerson(55);
    const dirty = await agentClone(56);
    await writeFile(join(dirty.clone, 'README.md'), 'changed\n');
    closedByPerson(56);
    await agentClone(57);
    tracker.add({ number: 57, labels: ['needs-decision'] });
    await agentClone(58);
    closedByPerson(58, ['agent:review', PAUSE_LABEL]);
    await trusted.fetchBase();

    const dry = await dryRun({
      config,
      tracker,
      journal: readOnlyJournal(journalDir(git.clone)),
      held: async () => false,
      branchTip: async () => null,
      closedClones: new HostClosedCloneReads({ ...config, trusted }),
    });
    const ticked = (await run()).cleanup;

    expect(dry.cleanup).toEqual([
      { ticket: 55, does: 'remove' },
      { ticket: 56, does: 'keep', why: 'tiene cambios sin commit' },
      { ticket: 58, does: 'braked' },
    ]);
    expect(ticked).toEqual({
      removed: [55],
      kept: [{ ticket: 56, why: 'tiene cambios sin commit' }],
      failed: [],
    });
  });

  it('says what it could not judge when the trusted clone has no base yet, and fetches none', async () => {
    await agentClone(54);
    closedByPerson(54);

    const report = await dryRun({
      config,
      tracker,
      journal: readOnlyJournal(journalDir(git.clone)),
      held: async () => false,
      branchTip: async () => null,
      closedClones: new HostClosedCloneReads({ ...config, trusted }),
    });

    expect(report.cleanup).toEqual([
      { ticket: 54, does: 'failed', why: 'el clon de confianza aún no tiene la base' },
    ]);
    expect(existsSync(join(git.clone, '.sandcastle', 'trusted'))).toBe(false);
  });
});

describe('the size the doctor names (#87)', () => {
  it('reads as a person does', () => {
    expect(describeSize(18)).toBe('18 KB');
    expect(describeSize(1536)).toBe('1,5 MB');
    expect(describeSize(12 * 1024 * 1024)).toBe('12 GB');
  });
});
