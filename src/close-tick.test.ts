// tick() after the merge: the closing and the cleanup. The tracker is
// in memory and the sandbox is scripted; the project's clone, its origin and
// the wiki are real git repositories in a temporary directory, so the cleanup
// and the wiki commit are checked where they happen.
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expectMentionsOnlyWhenNeeded, mentionsIn } from '../test/comment-mentions.ts';
import { ENV, GitFixture } from '../test/git-fixture.ts';
import { ScriptedRunner } from '../test/scripted-runner.ts';
import type { AgentOutcome, ReviewRun } from './agent-runner.ts';
import { PAUSE_LABEL } from './brake.ts';
import type { ProjectConfig } from './config.ts';
import { FileJournal } from './journal.ts';
import { runCloneDir } from './host-files.ts';
import { GitRepository } from './repository.ts';
import { tick } from './tick.ts';
import { MemoryTracker } from './trackers/memory.ts';
import { GitWiki } from './wiki.ts';
import { MemoryLocks } from './lock.ts';
import { testProject } from '../test/project-config.ts';

const BRANCH = 'agent/5-anadir-el-saludo';
const BODY = `## Qué construir

Un saludo.

## Criterios de aceptación

- [ ] Saluda en español.
- [ ] Sin parte e2e: no hay pantallas.

## Bloqueado por

- #4
`;
const PROOFS = ['`src/hello.test.ts` › saluda en español', 'No hay pantallas que probar.'];
const NEW_PAGE = `diff --git a/demo/saludo.md b/demo/saludo.md
new file mode 100644
--- /dev/null
+++ b/demo/saludo.md
@@ -0,0 +1 @@
+# Saludo
`;

/** The project's pinned issue, which carries the global brake. */
const PINNED = 99;

let git: GitFixture;
let wikiGit: GitFixture;
let tracker: MemoryTracker;
let journal: FileJournal;
let runner: ScriptedRunner;
let config: ProjectConfig;

const go = (review: ReviewRun) => ({
  ticket: review.ticket,
  commit: review.sha,
  verdict: 'GO',
  reasons: ['Cumple los criterios.'],
});

/** The tip of `branch` in ticket 5's own clone (ADR 0006), where its agent commits. */
const tipOf = async (branch: string) => (await git.runClone(5)).tip(branch);

/** An agent that commits on its branch in its own clone and ends with `report` and the completion signal. */
const agentReports =
  (report: unknown) =>
  async ({ ticket, branch }: { ticket: number; branch: string }): Promise<AgentOutcome> => {
    const clone = await git.runClone(ticket);
    const sha = await clone.commitOnBranch(branch, { 'src/hello.ts': 'export const hola = 1;\n' });
    return { completed: true, commits: [sha], sessionId: 'session-1', report };
  };

const run = () =>
  tick({
    config,
    tracker,
    runner,
    repository: new GitRepository({ ...config, locks: new MemoryLocks() }),
    journal,
    ...(config.wiki ? { wiki: new GitWiki(config.wiki, ENV) } : {}),
  });

const lastComment = () => tracker.issue(5).comments.at(-1)?.body ?? '';

/** Launch the ticket, give the verdict, then read its green checks: the tick that merges and closes. */
const launchAndMerge = async () => {
  await run();
  expect(await run()).toEqual({ moved: [] });
  return run();
};

// Every path a test takes is held to who its comments mention (jhancarlosmj/conductor#64).
afterEach(() => expectMentionsOnlyWhenNeeded(tracker));

beforeEach(async () => {
  git = await GitFixture.create({
    '.conductor/policy.json': JSON.stringify({
      protectedPaths: ['.conductor/**'],
      verdictReviewer: { prompt: '.claude/agents/release-reviewer.md', model: 'claude-test' },
    }),
    '.claude/agents/release-reviewer.md': 'You are the release reviewer.',
  });
  wikiGit = await GitFixture.create({ 'demo/index.md': '# Demo\n' }, 'main');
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
    wiki: { clonePath: wikiGit.clone, branch: 'main', paths: ['demo/**'], commitScope: 'demo' },
  });
  tracker = new MemoryTracker('conductor');
  tracker.add({ number: PINNED });
  // Five minutes later on every reading: by the next tick, a pull request with
  // no checks is past its grace (NO_CHECKS_GRACE_MINUTES).
  let now = Date.parse('2026-12-13T09:00:00Z');
  journal = new FileJournal(join(git.clone, '.sandcastle', 'journal'), () =>
    new Date((now += 5 * 60_000)).toISOString(),
  );
  runner = new ScriptedRunner(
    agentReports({ proofs: PROOFS, wiki: { patch: NEW_PAGE, subject: 'record the greeting' } }),
    agentReports({ proofs: PROOFS, wiki: { unchanged: 'nada cambia' } }),
    go,
  );
  tracker.add({ number: 5, title: 'Añadir el saludo', body: BODY, labels: ['ready-for-agent'] });
});

describe('the closing of a merged ticket', () => {
  it('commits the wiki patch citing the ticket, ticks the criteria and closes it', async () => {
    const wikiBefore = await wikiGit.originTip('main');

    expect(await launchAndMerge()).toEqual({ moved: [{ ticket: 5, state: 'agent:done' }] });

    const wikiCommit = await wikiGit.originTip('main');
    expect(await wikiGit.git('rev-parse', `${wikiCommit}^`)).toBe(wikiBefore);
    expect(await wikiGit.git('log', '-1', '--format=%s', wikiCommit ?? '')).toBe(
      'docs(demo): record the greeting (#5)',
    );
    expect(await wikiGit.git('show', `${wikiCommit}:demo/saludo.md`)).toBe('# Saludo');

    const issue = tracker.issue(5);
    expect(issue.open).toBe(false);
    expect(issue.body).toBe(
      BODY.replace('- [ ] Saluda', '- [x] Saluda').replace('- [ ] Sin parte', '- [x] Sin parte'),
    );
    expect(tracker.movedTo(5).at(-1)).toBe('agent:done');
    // A closed ticket no longer says it is ready for an agent.
    expect(issue.labels).toEqual(['agent:done']);
    const comment = lastComment();
    expect(comment).toContain(`PR #${tracker.pullRequests[0]?.number}`);
    expect(comment).toContain(`- [x] Saluda en español. Prueba: ${PROOFS[0]}`);
    expect(comment).toContain(`- [x] Sin parte e2e: no hay pantallas. Prueba: ${PROOFS[1]}`);
    expect(comment).toContain(`Wiki: commit \`${wikiCommit?.slice(0, 12)}\` en \`main\``);
  });

  it('puts the line "Wiki: sin cambios" in the closing comment and leaves the wiki alone', async () => {
    runner.onRun = agentReports({
      proofs: PROOFS,
      wiki: { unchanged: 'el cambio no toca nada que la wiki recoja.' },
    });
    const wikiBefore = await wikiGit.originTip('main');

    expect(await launchAndMerge()).toEqual({ moved: [{ ticket: 5, state: 'agent:done' }] });

    expect(await wikiGit.originTip('main')).toBe(wikiBefore);
    expect(tracker.issue(5).open).toBe(false);
    expect(lastComment()).toContain(
      'Wiki: sin cambios, porque el cambio no toca nada que la wiki recoja.',
    );
  });

  it.each([
    [
      'does not apply',
      'diff --git a/demo/index.md b/demo/index.md\n--- a/demo/index.md\n+++ b/demo/index.md\n@@ -1 +1 @@\n-# Otra cosa\n+# Nuevo\n',
      'no aplica',
    ],
    ['changes a path outside the wiki paths', NEW_PAGE.replaceAll('demo/', 'other/'), 'other/'],
  ])('leaves the ticket open in needs-decision when the wiki patch %s', async (_, patch, why) => {
    runner.onRun = agentReports({ proofs: PROOFS, wiki: { patch, subject: 'record it' } });
    const wikiBefore = await wikiGit.originTip('main');

    expect(await launchAndMerge()).toEqual({ moved: [{ ticket: 5, state: 'needs-decision' }] });

    expect(tracker.pullRequests[0]?.mergedSha).toBeDefined();
    expect(tracker.issue(5).open).toBe(true);
    expect(tracker.issue(5).body).toBe(BODY);
    expect(lastComment()).toContain(why);
    expect(lastComment()).toContain('no cierro el ticket');
    // A person decides there: the ready label stays for them to hand it back.
    expect(tracker.issue(5).labels).toEqual(['ready-for-agent', 'needs-decision']);
    expect(await wikiGit.originTip('main')).toBe(wikiBefore);
    expect(await run()).toEqual({ moved: [] });
  });

  it.each([
    ['with a patch', { patch: NEW_PAGE, subject: 'credit @octo' }],
    ['with no change', { unchanged: 'lo dijo @octo.' }],
  ])('mentions nobody in the comment of a merge %s', async (_, wiki) => {
    tracker.issue(5).body = BODY.replace('en español', 'a @octo');
    runner.onRun = agentReports({ proofs: ['Lo vio @octo', PROOFS[1]], wiki });

    expect(await launchAndMerge()).toEqual({ moved: [{ ticket: 5, state: 'agent:done' }] });

    expect(lastComment()).toContain('- [x] Saluda a ');
    expect(mentionsIn(lastComment())).toEqual([]);
  });

  it('closes a ticket of a project without a wiki, with no wiki line', async () => {
    config = { ...config };
    delete (config as { wiki?: unknown }).wiki;
    runner.onRun = agentReports({ proofs: PROOFS });

    expect(await launchAndMerge()).toEqual({ moved: [{ ticket: 5, state: 'agent:done' }] });

    expect(tracker.issue(5).open).toBe(false);
    expect(lastComment()).not.toContain('Wiki');
  });

  it('moves the ticket it closed, the one move a closed ticket allows (jhancarlosmj/conductor#30)', async () => {
    expect(await launchAndMerge()).toEqual({ moved: [{ ticket: 5, state: 'agent:done' }] });

    expect(tracker.issue(5).open).toBe(false);
    expect(tracker.stateOf(5)).toBe('agent:done');
    expect(tracker.moves.at(-1)).toMatchObject({ from: 'agent:review', to: 'agent:done' });
  });

  it('moves the ticket to needs-decision when the tracker refuses to close it', async () => {
    tracker.close = () => Promise.reject(new Error('issue is locked'));

    expect(await launchAndMerge()).toEqual({ moved: [{ ticket: 5, state: 'needs-decision' }] });
    expect(lastComment()).toContain('no pude cerrar el ticket: issue is locked');
    expect(await tipOf(BRANCH)).not.toBeNull();
  });

  it('keeps the proofs and the wiki line when the cleanup fails after the closing', async () => {
    const repository = new GitRepository({ ...config, locks: new MemoryLocks() });
    repository.removeTicket = () => Promise.reject(new Error('worktree is busy'));
    await run();
    expect(await run()).toEqual({ moved: [] });

    expect(
      await tick({
        config,
        tracker,
        runner,
        repository,
        journal,
        ...(config.wiki ? { wiki: new GitWiki(config.wiki, ENV) } : {}),
      }),
    ).toEqual({ moved: [{ ticket: 5, state: 'needs-decision' }] });

    expect(tracker.issue(5).open).toBe(false);
    expect(lastComment()).toContain('no pude limpiar su rama ni su clon: worktree is busy');
    expect(lastComment()).toContain(`Prueba: ${PROOFS[0]}`);
    expect(lastComment()).toContain('Wiki: commit');
    expect((await journal.read(5))?.closedAt).toEqual(expect.any(String));
  });

  it('does not commit a wiki subject that credits a tool, and leaves the ticket open', async () => {
    runner.onRun = agentReports({
      proofs: PROOFS,
      wiki: { patch: NEW_PAGE, subject: 'Generated with Claude Code' },
    });
    const wikiBefore = await wikiGit.originTip('main');

    expect(await launchAndMerge()).toEqual({ moved: [{ ticket: 5, state: 'needs-decision' }] });

    expect(lastComment()).toContain('el commit de la wiki tendría atribución');
    expect(tracker.issue(5).open).toBe(true);
    expect(await wikiGit.originTip('main')).toBe(wikiBefore);
  });

  it('finishes the closing of a ticket whose tick died after the merge, without a second review', async () => {
    const close = tracker.close.bind(tracker);
    tracker.close = () => Promise.reject(new Error('the tick died'));
    await launchAndMerge();
    // A tick that died leaves the ticket in review; the journal knows it merged.
    tracker.issue(5).labels = ['ready-for-agent', 'agent:review'];
    tracker.close = close;

    expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'agent:done' }] });

    expect(runner.reviews).toHaveLength(1);
    expect(tracker.pullRequests).toHaveLength(1);
    expect(tracker.issue(5).open).toBe(false);
    expect(tracker.issue(5).labels).toEqual(['agent:done']);
    // The wiki commit is not made twice.
    await wikiGit.git('fetch', '--quiet', 'origin');
    expect(await wikiGit.git('rev-list', '--count', 'origin/main')).toBe('2');
  });
});

describe('a merged ticket', () => {
  it('is not closed when a person moved it during the merge: no wiki patch, no close, no cleanup', async () => {
    const wikiBefore = await wikiGit.originTip('main');
    const merge = tracker.merge.bind(tracker);
    tracker.merge = async (pullRequest, sha) => {
      await merge(pullRequest, sha);
      tracker.issue(5).labels = ['ready-for-agent', 'needs-decision'];
    };

    expect(await launchAndMerge()).toEqual({
      moved: [],
      untouched: [{ ticket: 5, expected: 'agent:review', found: 'needs-decision' }],
    });

    expect(tracker.pullRequests[0]?.mergedSha).toBeDefined();
    expect(await wikiGit.originTip('main')).toBe(wikiBefore);
    expect(tracker.issue(5).open).toBe(true);
    expect(tracker.issue(5).labels).toEqual(['ready-for-agent', 'needs-decision']);
    expect(await tipOf(BRANCH)).not.toBeNull();
    expect(await git.originTip(BRANCH)).not.toBeNull();
  });

  it('is not closed while the brake is on, and is closed once it is lifted', async () => {
    const wikiBefore = await wikiGit.originTip('main');
    const merge = tracker.merge.bind(tracker);
    tracker.merge = async (pullRequest, sha) => {
      await merge(pullRequest, sha);
      tracker.issue(PINNED).labels = [PAUSE_LABEL];
    };
    await run();
    expect(await run()).toEqual({ moved: [] });
    const comments = tracker.issue(5).comments.length;

    expect(await run()).toEqual({ moved: [], braked: [5] });

    expect(tracker.pullRequests[0]?.mergedSha).toBeDefined();
    expect(await wikiGit.originTip('main')).toBe(wikiBefore);
    expect(tracker.issue(5).open).toBe(true);
    expect(tracker.stateOf(5)).toBe('agent:review');
    expect(tracker.issue(5).comments).toHaveLength(comments);
    expect(await git.originTip(BRANCH)).not.toBeNull();

    tracker.issue(PINNED).labels = [];
    expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'agent:done' }] });
    expect(tracker.issue(5).open).toBe(false);
    expect(runner.reviews).toHaveLength(1);
  });

  it('is closed and never launched again when a person hands it back as ready', async () => {
    tracker.close = () => Promise.reject(new Error('issue is locked'));
    expect(await launchAndMerge()).toEqual({ moved: [{ ticket: 5, state: 'needs-decision' }] });
    tracker.close = MemoryTracker.prototype.close.bind(tracker);
    // A person hands it back by removing the state label.
    tracker.issue(5).labels = ['ready-for-agent'];

    expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'agent:done' }] });

    expect(runner.runs).toHaveLength(1);
    expect(runner.reviews).toHaveLength(1);
    expect(tracker.issue(5).open).toBe(false);
    expect(tracker.issue(5).labels).toEqual(['agent:done']);
    expect((await journal.read(5))?.attempts).toHaveLength(1);
  });

  it('is closed when a person hands it back as ready and closes it after the listing (jhancarlosmj/conductor#54)', async () => {
    tracker.close = () => Promise.reject(new Error('issue is locked'));
    expect(await launchAndMerge()).toEqual({ moved: [{ ticket: 5, state: 'needs-decision' }] });
    tracker.close = MemoryTracker.prototype.close.bind(tracker);
    // A person hands it back by removing the state label, then closes it once the tick listed it.
    tracker.issue(5).labels = ['ready-for-agent'];
    const list = tracker.listLabelled.bind(tracker);
    tracker.listLabelled = async (label) => {
      const listed = await list(label);
      tracker.issue(5).open = false;
      return listed;
    };

    // The journal holds the merge: the closing goes on whoever closed the issue (ADR 0012).
    expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'agent:done' }] });

    expect(runner.runs).toHaveLength(1);
    expect(tracker.issue(5).open).toBe(false);
    expect(tracker.issue(5).labels).toEqual(['agent:done']);
    expect((await journal.read(5))?.finished).toBe('done');
  });

  it('is not closed when its acceptance criteria changed since the attempt', async () => {
    tracker.close = () => Promise.reject(new Error('the tick died'));
    await launchAndMerge();
    tracker.close = MemoryTracker.prototype.close.bind(tracker);
    tracker.issue(5).body = BODY.replace('- [ ] Saluda en español.\n', '');
    tracker.issue(5).labels = ['ready-for-agent', 'agent:review'];

    expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'needs-decision' }] });

    expect(lastComment()).toContain('los criterios de aceptación cambiaron');
    expect(tracker.issue(5).open).toBe(true);
    expect((await journal.read(5))?.closedAt).toBeUndefined();
  });
});

describe('the closing report', () => {
  it.each([
    ['missing', undefined, 'no closing report'],
    ['short of a proof', { proofs: [PROOFS[0]], wiki: { unchanged: 'x' } }, '1 proof(s) for 2'],
    ['silent about the wiki', { proofs: PROOFS }, 'nothing about the wiki'],
  ])('when %s, resumes the agent before any reviewer runs', async (_, report, problem) => {
    runner.onRun = agentReports(report);
    await run();

    expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'agent:review' }] });

    expect(runner.reviews).toEqual([]);
    expect(tracker.issue(5).comments.at(-3)?.body).toContain('informe de cierre');
    expect(runner.resumes[0]?.prompt).toContain(problem);
    expect(runner.resumes[0]?.prompt).toContain('<closing-report>');

    // The resumed agent's report is the one the closing uses.
    expect(await run()).toEqual({ moved: [] });
    expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'agent:done' }] });
    expect(lastComment()).toContain('Wiki: sin cambios, porque nada cambia');
  });
});

describe('the cleanup', () => {
  it("deletes the ticket's branch on origin and leaves the project's clone as it was (jhancarlosmj/conductor#15)", async () => {
    await run();
    const sha = await git.git('rev-parse', `origin/${git.base}`);
    // A worktree and a branch in the project's clone, as only a person makes now.
    const folder = join(git.clone, '.sandcastle', 'worktrees', 'agent-6-otro');
    await git.git('worktree', 'add', '--quiet', '-b', 'agent/6-otro', folder, sha);
    const look = async () => [
      await git.git('worktree', 'list', '--porcelain'),
      await git.git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/'),
    ];
    const before = await look();

    expect(await run()).toEqual({ moved: [] });
    expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'agent:done' }] });

    expect(await git.originTip(BRANCH)).toBeNull();
    expect(existsSync(runCloneDir(git.clone, 5))).toBe(false);
    expect(await look()).toEqual(before);
  });
});

describe('a closing that did not end', () => {
  it('is finished by the next tick once the brake that stopped its cleanup is lifted', async () => {
    tracker.close = async (number, body) => {
      await MemoryTracker.prototype.close.call(tracker, number, body);
      tracker.issue(PINNED).labels = [PAUSE_LABEL];
    };
    expect(await launchAndMerge()).toEqual({ moved: [], braked: [5] });
    expect(tracker.issue(5).open).toBe(false);
    expect(tracker.stateOf(5)).toBe('agent:review');
    tracker.close = () => Promise.reject(new Error('closed twice'));
    tracker.issue(PINNED).labels = [];

    expect(await run()).toEqual({ moved: [] });

    expect(tracker.stateOf(5)).toBe('agent:done');
    expect(tracker.issue(5).labels).toEqual(['agent:done']);
    expect(lastComment()).toContain('Ticket cerrado; su rama y su clon, borrados.');
    expect(await git.originTip(BRANCH)).toBeNull();
    expect((await journal.read(5))?.finished).toBe('done');
    expect(await journal.unfinished()).toEqual([]);
  });

  it('is finished by the next tick when one died right after closing the ticket', async () => {
    // The tick dies after closing the ticket, before the journal hears of it.
    const record = journal.record.bind(journal);
    journal.record = async (number, event) => {
      if (event.type === 'closed') throw new Error('the tick died');
      return record(number, event);
    };
    await expect(launchAndMerge()).rejects.toThrow('the tick died');
    journal.record = record;
    expect(tracker.issue(5).open).toBe(false);
    expect((await journal.read(5))?.closedAt).toBeUndefined();

    expect(await run()).toEqual({ moved: [] });

    expect(tracker.stateOf(5)).toBe('agent:done');
    expect(tracker.issue(5).labels).toEqual(['agent:done']);
    expect(tracker.issue(5).open).toBe(false);
    expect(await git.originTip(BRANCH)).toBeNull();
    expect((await journal.read(5))?.finished).toBe('done');
  });

  it('is handed over, untouched, when a person moved the closed ticket', async () => {
    tracker.close = async (number, body) => {
      await MemoryTracker.prototype.close.call(tracker, number, body);
      tracker.issue(PINNED).labels = [PAUSE_LABEL];
    };
    await launchAndMerge();
    tracker.issue(PINNED).labels = [];
    tracker.issue(5).labels = ['ready-for-agent', 'needs-decision'];
    const comments = tracker.issue(5).comments.length;

    expect(await run()).toEqual({ moved: [] });

    expect(tracker.issue(5).labels).toEqual(['ready-for-agent', 'needs-decision']);
    expect(tracker.issue(5).comments).toHaveLength(comments);
    expect(await git.originTip(BRANCH)).not.toBeNull();
    expect((await journal.read(5))?.finished).toBe('handed-over');
    expect(await journal.unfinished()).toEqual([]);
  });

  it('waits while the closed ticket carries its own brake', async () => {
    tracker.close = async (number, body) => {
      await MemoryTracker.prototype.close.call(tracker, number, body);
      tracker.issue(5).labels.push(PAUSE_LABEL);
    };
    await launchAndMerge();

    expect(await run()).toEqual({ moved: [] });

    expect(tracker.stateOf(5)).toBe('agent:review');
    expect(await journal.unfinished()).toEqual([5]);
  });

  it('is only recorded as done for a ticket a tick before the end event left in agent:done', async () => {
    expect(await launchAndMerge()).toEqual({ moved: [{ ticket: 5, state: 'agent:done' }] });
    // As the journal of a tick before the brake would hold it: closed, with no end.
    const file = join(git.clone, '.sandcastle', 'journal', '5.json');
    const log = JSON.parse(await readFile(file, 'utf8')) as { events: { type: string }[] };
    await writeFile(
      file,
      JSON.stringify({ ...log, events: log.events.filter((event) => event.type !== 'done') }),
    );
    expect(await journal.unfinished()).toEqual([5]);
    const moves = tracker.moves.length;

    expect(await run()).toEqual({ moved: [] });

    expect(tracker.moves).toHaveLength(moves);
    expect((await journal.read(5))?.finished).toBe('done');
  });

  it('records nothing more for a closing another tick finished after this one listed it', async () => {
    expect(await launchAndMerge()).toEqual({ moved: [{ ticket: 5, state: 'agent:done' }] });
    const file = join(git.clone, '.sandcastle', 'journal', '5.json');
    const log = JSON.parse(await readFile(file, 'utf8')) as { events: { type: string }[] };
    await writeFile(
      file,
      JSON.stringify({ ...log, events: log.events.filter((event) => event.type !== 'done') }),
    );
    // Another tick records the end between this tick's listing and its lock on the ticket.
    const unfinished = journal.unfinished.bind(journal);
    journal.unfinished = async () => {
      const listed = await unfinished();
      await journal.record(5, { type: 'done' });
      return listed;
    };

    expect(await run()).toEqual({ moved: [] });

    const events = (JSON.parse(await readFile(file, 'utf8')) as typeof log).events;
    expect(events.filter((event) => event.type === 'done')).toHaveLength(1);
  });
});

describe('the journal', () => {
  it('can be read after the closing, with the session, the shas, the attempts and the verdicts', async () => {
    runner.onReview = (review) =>
      runner.reviews.length === 1
        ? { ...go(review), verdict: 'STOP', reasons: ['Falta un test.'] }
        : go(review);
    runner.onResume = runner.onRun;
    await run();
    const first = await tipOf(BRANCH);
    await run();
    const second = await tipOf(BRANCH);
    expect(await run()).toEqual({ moved: [] });
    expect(await run()).toEqual({ moved: [{ ticket: 5, state: 'agent:done' }] });

    const record = await new FileJournal(join(git.clone, '.sandcastle', 'journal')).read(5);
    expect(record).toMatchObject({
      branch: BRANCH,
      sessionId: 'session-1',
      sha: second,
      failures: 1,
      verdicts: [
        { sha: first, verdict: 'STOP', reasons: ['Falta un test.'] },
        { sha: second, verdict: 'GO' },
      ],
      attempts: [
        { kind: 'launch', sessionId: 'session-1', sha: first, completed: true },
        { kind: 'resume', sessionId: 'session-1', sha: second, completed: true },
      ],
      pullRequest: tracker.pullRequests[0]?.number,
      mergedSha: second,
      wikiCommit: await wikiGit.originTip('main'),
      closedAt: expect.any(String),
    });
  });
});
