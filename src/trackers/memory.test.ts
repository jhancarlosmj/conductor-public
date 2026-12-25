import { describe, expect, it } from 'vitest';
import { trackerContract } from '../../test/tracker-contract.ts';
import { MemoryTracker } from './memory.ts';

describe('MemoryTracker', () => {
  let tracker = new MemoryTracker();
  let next = 0;

  trackerContract(() => {
    tracker = new MemoryTracker();
    return {
      tracker,
      ticket: async (labels) => tracker.add({ number: ++next, labels: [...labels] }).number,
      labels: async (number) => [...tracker.issue(number).labels],
      comments: async (number) => tracker.issue(number).comments.map((comment) => comment.body),
    };
  });

  it('lists, moves and drops labels whatever their case, as GitHub does (jhancarlosmj/conductor#65)', async () => {
    tracker = new MemoryTracker('conductor');
    tracker.add({ number: 1, labels: ['Ready-For-Agent', 'bug'] });
    tracker.add({ number: 2, labels: ['ready-for-human'] });

    expect((await tracker.listLabelled('ready-for-agent')).map((ticket) => ticket.number)).toEqual([
      1,
    ]);

    await tracker.move(1, null, 'agent:queued', 'En cola.');
    tracker.issue(1).labels = ['Ready-For-Agent', 'Agent:Queued', 'bug'];
    await tracker.move(1, 'agent:queued', 'agent:done', 'Cerrado.', { drop: ['ready-for-agent'] });

    expect(tracker.issue(1).labels).toEqual(['bug', 'agent:done']);
  });

  it("reads a comment by any author other than its own as not the Conductor's", async () => {
    tracker = new MemoryTracker('conductor');
    tracker.add({
      number: 1,
      comments: [{ author: 'jhancarlosmj', body: 'Elige A.', createdAt: '2026-12-11T10:00:00Z' }],
    });

    expect((await tracker.get(1)).comments).toEqual([
      {
        author: 'jhancarlosmj',
        body: 'Elige A.',
        createdAt: '2026-12-11T10:00:00Z',
        fromConductor: false,
      },
    ]);
  });

  it('keeps the history of moves, and none that it refused', async () => {
    tracker = new MemoryTracker();
    tracker.add({ number: 1, labels: ['ready-for-agent'] });
    await tracker.move(1, null, 'agent:queued', 'En cola.');
    await tracker.move(1, 'agent:queued', 'agent:running', 'Lanzo.');
    await tracker.move(1, 'agent:queued', 'agent:running', 'Otra vez.').catch(() => undefined);

    expect(tracker.movedTo(1)).toEqual(['agent:queued', 'agent:running']);
    expect(tracker.moves).toEqual([
      { ticket: 1, from: null, to: 'agent:queued', message: 'En cola.' },
      { ticket: 1, from: 'agent:queued', to: 'agent:running', message: 'Lanzo.' },
    ]);
  });

  it('gives the scripted checks of a pull request on its sha alone, and none before the host sees its head', async () => {
    tracker = new MemoryTracker();
    const { number } = await tracker.openPullRequest({
      ticket: 1,
      branch: 'agent/1-x',
      base: 'develop',
      title: 't',
      body: 'b',
    });
    tracker.scriptedChecks.push(
      { pullRequest: number, sha: 'a1', name: 'test', state: 'failed', log: 'boom' },
      { pullRequest: number, sha: 'a0', name: 'lint', state: 'passed' },
      { pullRequest: number + 1, sha: 'a1', name: 'build', state: 'passed' },
    );

    expect(await tracker.checks(number, 'a1')).toEqual([
      { name: 'test', state: 'failed', log: 'boom' },
    ]);
    expect(await tracker.checks(number, 'b1')).toEqual([]);
    tracker.headUnseen = true;
    expect(await tracker.checks(number, 'a1')).toBeNull();
    await expect(tracker.checks(number + 5, 'a1')).rejects.toThrow('no pull request');
  });
});
