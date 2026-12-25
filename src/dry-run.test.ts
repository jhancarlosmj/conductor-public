// The dry run (jhancarlosmj/conductor#49): it lists the tickets, reads
// the journal and says what a tick would do, and writes nothing, neither on
// the tracker nor in the journal nor in the locks.
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { QUESTION } from '../test/question-fixture.ts';
import type { ActionsUsage } from './actions-minutes.ts';
import { PAUSE_LABEL } from './brake.ts';
import type { ProjectConfig } from './config.ts';
import {
  describeDryRun,
  dryRun,
  heldLocks,
  readOnlyJournal,
  readOnlyTriageJournal,
  type DryRunDeps,
} from './dry-run.ts';
import { FileJournal, MemoryJournal, type Journal, type NewJournalEvent } from './journal.ts';
import { FileLocks, hostSlotLock, slotLock, ticketLock } from './lock.ts';
import { MemoryTracker } from './trackers/memory.ts';
import { FileTriageJournal, issueDigest, MemoryTriageJournal } from './triage-journal.ts';
import { testProject } from '../test/project-config.ts';

const PINNED = 99;

const config: ProjectConfig = testProject({
  name: 'demo',
  tracker: { kind: 'github', repo: 'owner/demo' },
  clonePath: '/clones/demo',
  baseBranch: 'main',
  branchPrefix: 'agent/',
  readyLabel: 'ready-for-agent',
  trustedAuthors: ['jhancarlosmj'],
  policyPath: '.conductor/policy.json',
  pinnedIssue: PINNED,
  maxParallelTickets: 3,
  agent: { model: 'claude-test' },
});

const launch = (sha?: string): Extract<NewJournalEvent, { type: 'attempt' }> => ({
  type: 'attempt',
  kind: 'launch',
  branch: 'agent/5-x',
  sessionId: 'session-1',
  ...(sha ? { sha } : {}),
  completed: true,
});

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const tempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-dry-run-'));
  made.push(dir);
  return dir;
};

/** Every file under `dir`, with its bytes and its time, so a write of any kind shows. */
const snapshot = async (dir: string): Promise<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true }).catch(
    () => [],
  )) {
    const path = join(entry.parentPath, entry.name);
    const info = await stat(path);
    out[path] = entry.isFile()
      ? `${info.mtimeMs}:${await readFile(path, 'utf8')}`
      : `${info.mtimeMs}:dir`;
  }
  return out;
};

const setup = (
  project: ProjectConfig = config,
  held: readonly string[] = [],
  host?: { readonly cap: number; readonly held: readonly string[] },
) => {
  const tracker = new MemoryTracker('conductor');
  tracker.add({ number: PINNED });
  const journal: Journal = new MemoryJournal();
  /** The tip of each ticket's branch, as its run clone holds it. */
  const tips = new Map<number, string>();
  return {
    tracker,
    journal,
    tips,
    plan: (reads: Pick<DryRunDeps, 'tracker' | 'actionsUsage'> = { tracker }) =>
      dryRun({
        config: project,
        ...reads,
        journal,
        held: async (name) => held.includes(name),
        branchTip: async (ticket) => tips.get(ticket) ?? null,
        ...(host
          ? { host: { cap: host.cap, held: async (name) => host.held.includes(name) } }
          : {}),
      }),
  };
};

/** A ticket in agent:review whose agent ended on `sha`, its branch at that sha. */
const inReview = async (
  { tracker, journal, tips }: ReturnType<typeof setup>,
  number: number,
  sha: string,
) => {
  tracker.add({ number, labels: ['ready-for-agent', 'agent:review'] });
  await journal.record(number, { ...launch(sha), closingRequest: { criteria: [] } });
  tips.set(number, sha);
};

describe('dry run (#49)', () => {
  it('says what a tick would do with each ticket listed, in the order a tick takes them', async () => {
    const at = setup(config, [ticketLock(5)]);
    const { tracker, journal, plan } = at;
    tracker.add({ number: 3, labels: ['ready-for-agent', 'agent:queued', 'agent:review'] });
    tracker.add({ number: 4, labels: ['ready-for-agent', 'agent:running'] });
    tracker.add({ number: 5, labels: ['ready-for-agent', 'agent:running'] });
    await inReview(at, 6, 'f6');
    tracker.add({ number: 7, labels: ['ready-for-agent'] });
    tracker.add({ number: 8, labels: ['ready-for-agent'], blockedBy: [7] });
    tracker.add({ number: 9, labels: ['ready-for-agent', PAUSE_LABEL] });
    tracker.add({ number: 10, labels: ['ready-for-agent', 'needs-decision'] });

    const report = await plan();

    expect(report.paused).toBe(false);
    expect(report.tickets).toEqual([
      { ticket: 3, does: 'conflict' },
      { ticket: 4, does: 'orphan' },
      { ticket: 5, does: 'held' },
      { ticket: 6, does: 'verdict' },
      { ticket: 7, does: 'launch' },
      { ticket: 8, does: 'blocked', blockers: [7] },
      { ticket: 9, does: 'braked' },
      { ticket: 10, does: 'waits-for-person', state: 'needs-decision' },
    ]);
    expect(await journal.unfinished()).toEqual([]);
  });

  it('reads the journal: an answer resumes, a hand-back with comments resumes, a merge closes', async () => {
    const { tracker, journal, plan } = setup({ ...config, maxParallelTickets: 5 });
    for (const number of [11, 12, 13, 14, 15]) {
      tracker.add({ number, labels: ['ready-for-agent'] });
    }
    await journal.record(11, launch());
    await journal.record(11, { type: 'question', ...QUESTION });
    tracker.issue(11).comments.push({
      author: 'jhancarlosmj',
      body: 'En español.',
      createdAt: '2999-01-01T00:00:00Z',
    });
    await journal.record(12, launch());
    await journal.record(12, { type: 'question', ...QUESTION });
    await journal.record(13, launch('a1'));
    tracker.issue(13).comments.push({
      author: 'jhancarlosmj',
      body: 'Usa el otro nombre.',
      createdAt: '2999-01-01T00:00:00Z',
    });
    await journal.record(14, launch('b2'));
    await journal.record(15, launch('c3'));
    await journal.record(15, { type: 'verdict', sha: 'c3', verdict: 'GO', reasons: [] });
    await journal.record(15, { type: 'pull-request', number: 40, sha: 'c3' });
    await journal.record(15, { type: 'merged', sha: 'c3' });

    const { tickets } = await plan();

    expect(tickets).toEqual([
      { ticket: 11, does: 'answer' },
      { ticket: 12, does: 'no-answer' },
      { ticket: 13, does: 'hand-back' },
      { ticket: 14, does: 'no-hand-back-comments' },
      { ticket: 15, does: 'closing' },
    ]);
  });

  it('takes up a closing left unfinished on a closed ticket, as a tick would', async () => {
    const { tracker, journal, plan } = setup();
    tracker.add({ number: 20, labels: ['agent:review'], open: false });
    tracker.add({ number: 21, labels: ['needs-decision'], open: false });
    for (const number of [20, 21]) {
      await journal.record(number, launch('d4'));
      await journal.record(number, { type: 'verdict', sha: 'd4', verdict: 'GO', reasons: [] });
      await journal.record(number, { type: 'pull-request', number: 41, sha: 'd4' });
      await journal.record(number, { type: 'merged', sha: 'd4' });
    }

    const { tickets } = await plan();

    expect(tickets).toEqual([
      { ticket: 20, does: 'finish-closing' },
      { ticket: 21, does: 'handed-over' },
    ]);
  });

  it('a ticket in agent:review whose checks are pending has them read, not reviewed again', async () => {
    const at = setup();
    await inReview(at, 6, 'e5');
    await at.journal.record(6, { type: 'verdict', sha: 'e5', verdict: 'GO', reasons: [] });
    await at.journal.record(6, { type: 'pull-request', number: 42, sha: 'e5' });
    await at.journal.record(6, { type: 'checks-pending', sha: 'e5' });

    expect((await at.plan()).tickets).toEqual([{ ticket: 6, does: 'checks', pullRequest: 42 }]);
  });

  it('decides a ticket in agent:review as the review does, from its record and its branch tip', async () => {
    const at = setup({ ...config, maxParallelTickets: 6 });
    // No commit in the journal.
    at.tracker.add({ number: 30, labels: ['ready-for-agent', 'agent:review'] });
    // Its branch moved off the agent's commit.
    await inReview(at, 31, 'a1');
    at.tips.set(31, 'b2');
    // A GO that stands, its pull request not open yet.
    await inReview(at, 32, 'c3');
    await at.journal.record(32, { type: 'verdict', sha: 'c3', verdict: 'GO', reasons: [] });
    // Criteria changed since the attempt.
    await inReview(at, 33, 'd4');
    at.tracker.issue(33).body = '## Criterios de aceptación\n\n- [ ] Saluda.\n';
    // Checks pending on the agent's commit, but its branch is somewhere else.
    await inReview(at, 34, 'e5');
    await at.journal.record(34, { type: 'verdict', sha: 'e5', verdict: 'GO', reasons: [] });
    await at.journal.record(34, { type: 'pull-request', number: 43, sha: 'e5' });
    await at.journal.record(34, { type: 'checks-pending', sha: 'e5' });
    at.tips.set(34, 'f6');
    // Merged by a tick that died before the closing.
    await inReview(at, 35, 'a7');
    await at.journal.record(35, { type: 'verdict', sha: 'a7', verdict: 'GO', reasons: [] });
    await at.journal.record(35, { type: 'pull-request', number: 44, sha: 'a7' });
    await at.journal.record(35, { type: 'merged', sha: 'a7' });

    expect((await at.plan()).tickets).toEqual([
      { ticket: 30, does: 'no-sha' },
      { ticket: 31, does: 'tip-moved' },
      { ticket: 32, does: 'open-for-checks' },
      { ticket: 33, does: 'criteria-changed' },
      { ticket: 34, does: 'tip-moved' },
      { ticket: 35, does: 'closing' },
    ]);
  });

  it('says per ticket which GO would wait for Actions minutes, and on what (jhancarlosmj/conductor#55)', async () => {
    const budgeted = { ...config, actionsMinutes: { budget: 100, reserve: 10 } };
    const plannedWith = async (used: number) => {
      const at = setup(budgeted);
      // A GO that stands, its pull request not open yet.
      await inReview(at, 5, 'c3');
      await at.journal.record(5, { type: 'verdict', sha: 'c3', verdict: 'GO', reasons: [] });
      // A commit not reviewed yet.
      await inReview(at, 6, 'f6');
      const actionsUsage: ActionsUsage = {
        minutesUsed: async () => ({ minutes: used, unknownSkus: [] }),
      };
      const report = await at.plan({ tracker: at.tracker, actionsUsage });
      return { report, lines: describeDryRun(budgeted, report) };
    };

    // 95 of 100 used leaves 5, fewer than the reserve of 10.
    const short = await plannedWith(95);
    expect(short.report.tickets).toEqual([
      { ticket: 5, does: 'open-for-checks', waitsForMinutes: true },
      { ticket: 6, does: 'verdict', waitsForMinutes: true },
    ]);
    expect(short.lines).toContain(
      '- #5: su GO sigue en pie: si su commit sigue encima de la base, esperaría minutos de Actions sin abrir la pull request.',
    );
    expect(short.lines).toContain(
      '- #6: revisaría el commit del agente; un GO esperaría minutos de Actions sin abrir la pull request.',
    );

    // 50 of 100 used leaves 50: as with no budget at all.
    const enough = await plannedWith(50);
    expect(enough.report.tickets).toEqual([
      { ticket: 5, does: 'open-for-checks' },
      { ticket: 6, does: 'verdict' },
    ]);
    expect(enough.lines).toContain(
      '- #5: su GO sigue en pie: subiría la rama y abriría la pull request, sin revisar de nuevo.',
    );
    expect(enough.lines).toContain('- #6: revisaría el commit del agente y daría el veredicto.');
  });

  it('reads each ticket again, as the tick does, and leaves one no longer where the listing saw it', async () => {
    const at = setup();
    await inReview(at, 6, 'e5');
    at.tracker.add({ number: 7, labels: ['ready-for-agent'] });
    // The listing saw both; by the time each is read again, a person moved them.
    const reads: DryRunDeps['tracker'] = {
      listLabelled: (label) => at.tracker.listLabelled(label),
      get: async (number) => {
        const ticket = await at.tracker.get(number);
        if (number === 6 || number === 7) {
          return {
            ...ticket,
            labels: ['ready-for-agent', 'needs-decision'],
            state: 'needs-decision',
          };
        }
        return ticket;
      },
    };

    expect((await at.plan({ tracker: reads })).tickets).toEqual([
      { ticket: 6, does: 'gone' },
      { ticket: 7, does: 'gone' },
    ]);
  });

  it('leaves a ready ticket a person closed after the listing, and launches the next (jhancarlosmj/conductor#54)', async () => {
    const at = setup();
    at.tracker.add({ number: 7, labels: ['ready-for-agent'] });
    at.tracker.add({ number: 8, labels: ['ready-for-agent'] });
    // The listing saw it open; by the time it is read again, a person closed it.
    const reads: DryRunDeps['tracker'] = {
      listLabelled: (label) => at.tracker.listLabelled(label),
      get: async (number) => {
        const ticket = await at.tracker.get(number);
        return number === 7 ? { ...ticket, open: false } : ticket;
      },
    };

    expect((await at.plan({ tracker: reads })).tickets).toEqual([
      { ticket: 7, does: 'gone' },
      { ticket: 8, does: 'launch' },
    ]);
  });

  it('still closes a merged ticket a person closed after the listing (jhancarlosmj/conductor#54)', async () => {
    const at = setup();
    at.tracker.add({ number: 15, labels: ['ready-for-agent'] });
    await at.journal.record(15, launch('c3'));
    await at.journal.record(15, { type: 'verdict', sha: 'c3', verdict: 'GO', reasons: [] });
    await at.journal.record(15, { type: 'pull-request', number: 40, sha: 'c3' });
    await at.journal.record(15, { type: 'merged', sha: 'c3' });
    const reads: DryRunDeps['tracker'] = {
      listLabelled: (label) => at.tracker.listLabelled(label),
      get: async (number) => {
        const ticket = await at.tracker.get(number);
        return number === 15 ? { ...ticket, open: false } : ticket;
      },
    };

    expect((await at.plan({ tracker: reads })).tickets).toEqual([{ ticket: 15, does: 'closing' }]);
  });

  it('moves conflicts and orphans in the order of the listing, as the tick does', async () => {
    const { tracker, plan } = setup();
    tracker.add({ number: 9, labels: ['ready-for-agent', 'agent:running'] });
    tracker.add({ number: 4, labels: ['ready-for-agent', 'agent:queued', 'agent:review'] });
    tracker.add({ number: 8, labels: ['ready-for-agent', 'agent:queued'] });
    tracker.add({ number: 3, labels: ['ready-for-agent', 'agent:running', 'agent:review'] });

    expect((await plan()).tickets).toEqual([
      { ticket: 4, does: 'conflict' },
      { ticket: 3, does: 'conflict' },
      { ticket: 9, does: 'orphan' },
      { ticket: 8, does: 'orphan' },
    ]);
  });

  it('starts only as many as the free slots allow; the rest wait for one', async () => {
    const { tracker, plan } = setup({ ...config, maxParallelTickets: 2 }, [slotLock(0)]);
    for (const number of [7, 8, 9]) tracker.add({ number, labels: ['ready-for-agent'] });

    const report = await plan();

    expect(report.slots).toEqual({ cap: 2, free: 1 });
    expect(report.tickets).toEqual([
      { ticket: 7, does: 'launch' },
      { ticket: 8, does: 'waits-for-slot' },
      { ticket: 9, does: 'waits-for-slot' },
    ]);
    // A tick fills a slot as a step frees it (jhancarlosmj/conductor#45).
    expect(describeDryRun(config, report)).toContain(
      '- #8: lo tomaría este tick si se libera un hueco mientras trabaja; si no, el siguiente.',
    );
  });

  it('counts the host slots too: a ticket waits for one when the host is full (#51)', async () => {
    // Another project holds one of the host's two slots.
    const { tracker, plan } = setup(config, [], { cap: 2, held: [hostSlotLock(0)] });
    for (const number of [7, 8, 9]) tracker.add({ number, labels: ['ready-for-agent'] });

    const report = await plan();

    expect(report.slots).toEqual({ cap: 3, free: 3, host: { cap: 2, free: 1 } });
    expect(report.tickets).toEqual([
      { ticket: 7, does: 'launch' },
      { ticket: 8, does: 'waits-for-host-slot' },
      { ticket: 9, does: 'waits-for-host-slot' },
    ]);
    const lines = describeDryRun(config, report);
    expect(lines).toContain('- Huecos libres de la máquina: 1 de 2.');
    expect(lines).toContain(
      '- #8: esperaría un hueco de la máquina, que comparten todos sus proyectos: lo tomaría este tick si se libera uno mientras trabaja; si no, el siguiente.',
    );
  });

  it('a ticket the project has no slot for waits for the project, whatever the host has free', async () => {
    const { tracker, plan } = setup({ ...config, maxParallelTickets: 1 }, [slotLock(0)], {
      cap: 4,
      held: [],
    });
    tracker.add({ number: 7, labels: ['ready-for-agent'] });

    const report = await plan();

    expect(report.slots).toEqual({ cap: 1, free: 0, host: { cap: 4, free: 4 } });
    expect(report.tickets).toEqual([{ ticket: 7, does: 'waits-for-slot' }]);
  });

  it('with the global brake on, it says so and plans nothing', async () => {
    const { tracker, plan } = setup();
    tracker.issue(PINNED).labels.push(PAUSE_LABEL);
    tracker.add({ number: 7, labels: ['ready-for-agent'] });

    const report = await plan();

    expect(report).toMatchObject({ paused: true, tickets: [] });
    expect(describeDryRun(config, report).join('\n')).toContain('freno');
  });

  it('says each plan in words a person reads, with the ticket and what would happen', async () => {
    const at = setup();
    await inReview(at, 6, 'f6');
    at.tracker.add({ number: 7, labels: ['ready-for-agent'] });

    const lines = describeDryRun(config, await at.plan());

    expect(lines[0]).toBe('demo (owner/demo): tick en seco, no escribe nada.');
    expect(lines).toContain('- #6: revisaría el commit del agente y daría el veredicto.');
    expect(lines).toContain('- #7: lo lanzaría: un agente nuevo en su rama.');
  });

  it('writes nothing: not the tracker, not the journal, not the triage journal, not the locks', async () => {
    const root = await tempDir();
    const journalDir = join(root, 'journal');
    const triageDir = join(journalDir, 'triage');
    const locksDir = join(root, 'locks');
    const tracker = new MemoryTracker('conductor');
    tracker.add({ number: PINNED });
    // Every kind of ticket a tick would write on.
    tracker.add({ number: 3, labels: ['ready-for-agent', 'agent:queued', 'agent:review'] });
    tracker.add({ number: 4, labels: ['ready-for-agent', 'agent:running'] });
    tracker.add({ number: 6, labels: ['ready-for-agent', 'agent:review'] });
    tracker.add({ number: 7, labels: ['ready-for-agent'] });
    tracker.add({ number: 12, labels: ['ready-for-agent'] });
    tracker.add({ number: 20, labels: ['needs-decision'], open: false });
    // Issues the triage would propose on, and one it would only label.
    tracker.add({ number: 30 });
    tracker.add({ number: 31, labels: ['bug'] });
    tracker.add({ number: 32 });
    await new FileTriageJournal(triageDir).record(32, proposalOn(32));
    const writer = new FileJournal(journalDir);
    await writer.record(12, launch());
    await writer.record(12, { type: 'question', ...QUESTION });
    await writer.record(20, launch('d4'));
    await writer.record(20, { type: 'verdict', sha: 'd4', verdict: 'GO', reasons: [] });
    await writer.record(20, { type: 'pull-request', number: 41, sha: 'd4' });
    await writer.record(20, { type: 'merged', sha: 'd4' });
    // A lock another tick left, and nothing else in the folder.
    const otherTick = await new FileLocks(locksDir).take(slotLock(2));
    const issuesBefore = JSON.stringify([...tracker.issues.values()]);
    const before = await snapshot(root);

    const report = await dryRun({
      config: { ...config, maxParallelTickets: 4 },
      tracker,
      journal: readOnlyJournal(journalDir),
      held: heldLocks(locksDir),
      branchTip: async () => null,
      triage: { tracker, journal: readOnlyTriageJournal(triageDir) },
    });

    expect(report.triage?.taken).toEqual([
      { issue: 30, does: 'propose' },
      { issue: 31, does: 'propose' },
      { issue: 32, does: 'label' },
    ]);
    expect(tracker.labelsAdded).toEqual([]);
    expect(report.tickets.map((ticket) => ticket.does)).toEqual([
      'conflict',
      'orphan',
      'handed-over',
      'no-sha',
      'launch',
      'no-answer',
    ]);
    expect(tracker.moves).toEqual([]);
    expect(tracker.pullRequests).toEqual([]);
    expect(JSON.stringify([...tracker.issues.values()])).toBe(issuesBefore);
    expect(await snapshot(root)).toEqual(before);
    await otherTick?.();
  });

  it('a journal read for a dry run refuses any write', async () => {
    const root = await tempDir();
    await expect(readOnlyJournal(root).record(5, launch())).rejects.toThrow(/en seco/);
    expect(await readdir(root)).toEqual([]);
  });

  it('a triage journal read for a dry run only reads, and makes no folder for an issue it has not seen', async () => {
    const root = await tempDir();
    const triageDir = join(root, 'triage');
    const journal = readOnlyTriageJournal(triageDir);
    expect(Object.keys(journal)).toEqual(['read']);
    expect(await journal.read(5)).toEqual({ invalidInARow: 0 });
    expect(await readdir(root)).toEqual([]);
    await new FileTriageJournal(triageDir).record(5, proposalOn(5));
    expect((await journal.read(5)).proposal).toMatchObject({ label: 'ready-for-agent' });
  });

  it('a lock is held only while a live process holds it; a missing folder is made by no one', async () => {
    const root = await tempDir();
    const locksDir = join(root, 'locks');
    const held = heldLocks(locksDir);
    expect(await held(ticketLock(1))).toBe(false);
    expect(await readdir(root)).toEqual([]);
    const release = await new FileLocks(locksDir).take(ticketLock(1));
    expect(await held(ticketLock(1))).toBe(true);
    await release?.();
    expect(await held(ticketLock(1))).toBe(false);
  });
});

/** A proposal posted on `number`, made on its title and body as the memory tracker holds them. */
const proposalOn = (number: number) =>
  ({
    type: 'proposal',
    label: 'ready-for-agent',
    reason: 'Tiene criterios que un agente puede comprobar.',
    title: `Ticket ${number}`,
    digest: issueDigest(`Ticket ${number}`, ''),
  }) as const;

describe('the dry run says which issues a tick would triage (jhancarlosmj/conductor#58)', () => {
  /** Untriaged, already proposed, braked and past the limit, beside issues no triage sees. */
  const triageSetup = async () => {
    const tracker = new MemoryTracker('conductor');
    // The brake issue carries no label, and is never an untriaged issue.
    tracker.add({ number: PINNED });
    const journal = new MemoryTriageJournal();
    tracker.add({ number: 1 });
    tracker.add({ number: 2, labels: ['bug'] });
    // Its proposal stands and needs-triage was added for it; a person took the label off.
    tracker.add({ number: 3 });
    await journal.record(3, proposalOn(3));
    await journal.record(3, { type: 'labelled', digest: proposalOn(3).digest });
    // Its proposal is posted, and the tracker refused needs-triage.
    tracker.add({ number: 4 });
    await journal.record(4, proposalOn(4));
    tracker.add({ number: 5, labels: [PAUSE_LABEL] });
    tracker.add({ number: 6, labels: ['needs-triage'] });
    tracker.add({ number: 7, labels: ['ready-for-agent', 'agent:review'] });
    for (let number = 11; number <= 18; number++) tracker.add({ number });
    return { tracker, journal };
  };

  it('names exactly the issues the tick would triage, and why it leaves the others', async () => {
    const { tracker, journal } = await triageSetup();
    const issuesBefore = JSON.stringify([...tracker.issues.values()]);

    const report = await dryRun({
      config,
      tracker,
      journal: new MemoryJournal(),
      held: async () => false,
      branchTip: async () => null,
      triage: { tracker, journal },
    });

    expect(report.triage).toEqual({
      taken: [
        { issue: 1, does: 'propose' },
        { issue: 2, does: 'propose' },
        { issue: 4, does: 'label' },
        { issue: 5, does: 'braked' },
        ...[11, 12, 13, 14, 15, 16].map((issue) => ({ issue, does: 'propose' })),
      ],
      unchanged: [3],
      waiting: [17, 18],
    });
    const lines = describeDryRun(config, report);
    expect(lines).toEqual(
      expect.arrayContaining([
        '- #1 (triaje): la triaría: el modelo propondría una etiqueta y le pondría `needs-triage`.',
        '- #4 (triaje): su propuesta ya está publicada: solo le pondría `needs-triage`.',
        `- #5 (triaje): tiene su propio freno: no la triaría.`,
        '- Triaje: #3 conserva su propuesta: su título y su cuerpo no cambiaron.',
        '- Triaje: #17, #18 esperan al siguiente tick, pasado el límite de 10 de este.',
      ]),
    );
    expect(lines.filter((line) => line.includes('(triaje)'))).toHaveLength(10);
    // Nothing written: no comment, no label, no journal event.
    expect(JSON.stringify([...tracker.issues.values()])).toBe(issuesBefore);
    expect(tracker.labelsAdded).toEqual([]);
    expect(await journal.read(1)).toEqual({ invalidInARow: 0 });
  });

  it('would propose again on an issue whose title or body changed since its proposal', async () => {
    const tracker = new MemoryTracker('conductor');
    tracker.add({ number: PINNED });
    const journal = new MemoryTriageJournal();
    // Each was proposed and labelled, and a person took needs-triage off.
    for (const number of [1, 2, 3]) {
      tracker.add({ number });
      await journal.record(number, proposalOn(number));
      await journal.record(number, { type: 'labelled', digest: proposalOn(number).digest });
    }
    tracker.issue(1).title = 'Pagos con tarjeta';
    tracker.issue(2).body = 'Ahora con criterios de aceptación.';

    const report = await dryRun({
      config,
      tracker,
      journal: new MemoryJournal(),
      held: async () => false,
      branchTip: async () => null,
      triage: { tracker, journal },
    });

    expect(report.triage).toEqual({
      taken: [
        { issue: 1, does: 'propose' },
        { issue: 2, does: 'propose' },
      ],
      unchanged: [3],
      waiting: [],
    });
  });

  it('says why it could not list the issues, as the tick would, and still says what it does with the tickets', async () => {
    const tracker = new MemoryTracker('conductor');
    tracker.add({ number: PINNED });
    tracker.add({ number: 7, labels: ['ready-for-agent'] });

    const report = await dryRun({
      config,
      tracker,
      journal: new MemoryJournal(),
      held: async () => false,
      branchTip: async () => null,
      triage: {
        tracker: {
          listOpenIssues: async () => {
            throw new Error('HTTP 502');
          },
        },
        journal: new MemoryTriageJournal(),
      },
    });

    expect(report.tickets).toEqual([{ ticket: 7, does: 'launch' }]);
    expect(report.triage).toEqual({
      taken: [],
      unchanged: [],
      waiting: [],
      unplanned: { cause: 'listing', why: 'HTTP 502' },
    });
    expect(describeDryRun(config, report)).toContain(
      '- Triaje: no pude listar las issues, el siguiente tick lo intentaría de nuevo: HTTP 502.',
    );
  });

  it('says the triage journal could not be read, not that the issues could not be listed', async () => {
    const triageDir = join(await tempDir(), 'triage');
    await new FileTriageJournal(triageDir).record(1, proposalOn(1));
    const [file] = await readdir(triageDir);
    await writeFile(join(triageDir, file ?? ''), '{"issue": 1, "events": [');
    const tracker = new MemoryTracker('conductor');
    tracker.add({ number: PINNED });
    tracker.add({ number: 1 });

    const report = await dryRun({
      config,
      tracker,
      journal: new MemoryJournal(),
      held: async () => false,
      branchTip: async () => null,
      triage: { tracker, journal: readOnlyTriageJournal(triageDir) },
    });

    expect(report.triage?.unplanned?.cause).toBe('journal');
    expect(describeDryRun(config, report)).toContain(
      `- Triaje: no pude leer el diario de triaje, el siguiente tick lo intentaría de nuevo: ${report.triage?.unplanned?.why ?? ''}.`,
    );
  });

  it('with no issue to triage, says it would triage nothing', async () => {
    const tracker = new MemoryTracker('conductor');
    tracker.add({ number: PINNED });

    const report = await dryRun({
      config,
      tracker,
      journal: new MemoryJournal(),
      held: async () => false,
      branchTip: async () => null,
      triage: { tracker, journal: new MemoryTriageJournal() },
    });

    const lines = describeDryRun(config, report);
    expect(lines).toContain('- Ningún ticket: no trabajaría ninguno.');
    expect(lines).toContain('- Triaje: ninguna issue que triar.');
  });

  it('with the global brake on, says it would triage nothing, and lists no issue', async () => {
    const { tracker, journal } = await triageSetup();
    tracker.issue(PINNED).labels.push(PAUSE_LABEL);
    let listed = false;

    const report = await dryRun({
      config,
      tracker,
      journal: new MemoryJournal(),
      held: async () => false,
      branchTip: async () => null,
      triage: {
        tracker: {
          listOpenIssues: async () => {
            listed = true;
            return tracker.listOpenIssues();
          },
        },
        journal,
      },
    });

    expect(report).toMatchObject({ paused: true, tickets: [] });
    expect(report.triage).toBeUndefined();
    expect(listed).toBe(false);
    expect(describeDryRun(config, report)).toContain(
      `- El freno global está puesto en el issue fijado #${PINNED}: un tick no haría nada ni triaría ninguna issue.`,
    );
  });
});
