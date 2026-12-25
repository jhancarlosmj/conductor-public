// What every tracker adapter must do with state labels and moves: the
// same tests run against the tracker in memory and against GitHub.
import { describe, expect, it } from 'vitest';
import { ClosedTicketError, StaleMoveError, type Tracker } from '../src/tracker.ts';
import { isConflict, type LabelledState } from '../src/ticket.ts';

export interface ContractSubject {
  readonly tracker: Tracker;
  /** A new open ticket carrying exactly `labels`. */
  ticket(labels: readonly string[]): Promise<number>;
  labels(number: number): Promise<string[]>;
  /** The bodies of the ticket's comments, oldest first. */
  comments(number: number): Promise<string[]>;
}

const READY = 'ready-for-agent';

const MAPPING: [string, readonly string[], LabelledState][] = [
  ['no label', [], null],
  ['no state label', [READY], null],
  ['one state label', [READY, 'agent:running'], 'agent:running'],
  [
    'two state labels',
    [READY, 'agent:review', 'needs-decision'],
    { conflict: ['agent:review', 'needs-decision'] },
  ],
];

const sorted = (labels: readonly string[]) => [...labels].sort();

export const trackerContract = (subject: () => ContractSubject) => {
  describe('the state as the labels say', () => {
    it.each(MAPPING)('reads a ticket with %s', async (_, labels, state) => {
      const { tracker, ticket } = subject();
      const number = await ticket(labels);
      const read = (await tracker.get(number)).state;
      expect(isConflict(read) ? { conflict: sorted(read.conflict) } : read).toEqual(state);
    });
  });

  describe('comment (jhancarlosmj/conductor#47)', () => {
    it("comments without a move, read back as the Conductor's, the labels left as they were", async () => {
      const { tracker, ticket, labels, comments } = subject();
      const number = await ticket([READY, 'agent:review']);

      await tracker.comment(number, 'agent:review', 'Sin PR por ahora.');

      expect(sorted(await labels(number))).toEqual(['agent:review', READY]);
      expect(await comments(number)).toEqual(['Sin PR por ahora.']);
      expect((await tracker.get(number)).comments.at(-1)).toMatchObject({
        body: 'Sin PR por ahora.',
        fromConductor: true,
      });
    });

    it('writes nothing when a person changed the state since it was read', async () => {
      const { tracker, ticket, comments } = subject();
      const number = await ticket([READY, 'needs-decision']);

      const comment = tracker.comment(number, 'agent:review', 'Sin PR por ahora.');

      await expect(comment).rejects.toBeInstanceOf(StaleMoveError);
      expect(await comments(number)).toEqual([]);
    });

    it('writes nothing on a ticket a person closed', async () => {
      const { tracker, ticket, comments } = subject();
      const number = await ticket([READY, 'agent:review']);
      await tracker.close(number, 'Cerrado a mano.');

      const comment = tracker.comment(number, 'agent:review', 'Sin PR por ahora.');

      await expect(comment).rejects.toBeInstanceOf(ClosedTicketError);
      expect(await comments(number)).toEqual([]);
    });
  });

  describe('move', () => {
    it('replaces the state label, keeps the others and then comments', async () => {
      const { tracker, ticket, labels, comments } = subject();
      const number = await ticket([READY, 'agent:queued']);

      await tracker.move(number, 'agent:queued', 'agent:running', 'Lanzo el agente.');

      expect(sorted(await labels(number))).toEqual(['agent:running', READY]);
      expect(await comments(number)).toEqual(['Lanzo el agente.']);
    });

    it("reads the move's comment back as the Conductor's, as it was written", async () => {
      const { tracker, ticket } = subject();
      const number = await ticket([READY, 'agent:queued']);

      await tracker.move(number, 'agent:queued', 'agent:running', 'Lanzo el agente.');

      expect((await tracker.get(number)).comments.at(-1)).toMatchObject({
        body: 'Lanzo el agente.',
        fromConductor: true,
      });
    });

    it('moves a ticket with no state from null', async () => {
      const { tracker, ticket, labels } = subject();
      const number = await ticket([READY]);

      await tracker.move(number, null, 'agent:queued', 'En cola.');

      expect(sorted(await labels(number))).toEqual(['agent:queued', READY]);
    });

    it('writes nothing when a person changed the state since it was read', async () => {
      const { tracker, ticket, labels, comments } = subject();
      const number = await ticket([READY, 'needs-decision']);

      const move = tracker.move(number, 'agent:running', 'agent:review', 'Terminó.');

      await expect(move).rejects.toBeInstanceOf(StaleMoveError);
      await expect(move).rejects.toMatchObject({
        ticket: number,
        expected: 'agent:running',
        found: 'needs-decision',
      });
      expect(sorted(await labels(number))).toEqual(['needs-decision', READY]);
      expect(await comments(number)).toEqual([]);
    });

    it('also removes the labels it is told to drop, where the ticket carries them', async () => {
      const { tracker, ticket, labels, comments } = subject();
      const number = await ticket([READY, 'agent:review']);

      await tracker.move(number, 'agent:review', 'agent:done', 'Cerrado.', {
        drop: [READY, 'not-there'],
      });

      expect(await labels(number)).toEqual(['agent:done']);
      expect(await comments(number)).toEqual(['Cerrado.']);
    });

    it('writes nothing on a ticket that was closed, even in the state it was read in (jhancarlosmj/conductor#30)', async () => {
      const { tracker, ticket, labels, comments } = subject();
      const number = await ticket([READY, 'agent:review']);
      await tracker.close(number, 'Cerrado a mano.');

      const move = tracker.move(number, 'agent:review', 'agent:queued', 'Reanudo.');

      await expect(move).rejects.toBeInstanceOf(ClosedTicketError);
      await expect(move).rejects.toMatchObject({ ticket: number });
      expect(sorted(await labels(number))).toEqual(['agent:review', READY]);
      expect(await comments(number)).toEqual([]);
      expect((await tracker.get(number)).open).toBe(false);
    });

    it("moves a closed ticket when the move is the Conductor's own closing (jhancarlosmj/conductor#30)", async () => {
      const { tracker, ticket, labels, comments } = subject();
      const number = await ticket([READY, 'agent:review']);
      await tracker.close(number, 'Cerrado.');

      await tracker.move(number, 'agent:review', 'agent:done', 'Hecho.', {
        drop: [READY],
        closing: true,
      });

      expect(await labels(number)).toEqual(['agent:done']);
      expect(await comments(number)).toEqual(['Hecho.']);
    });

    it('takes a conflict to one state label, removing every other', async () => {
      const { tracker, ticket, labels } = subject();
      const number = await ticket([READY, 'agent:running', 'agent:review']);

      await tracker.move(
        number,
        { conflict: ['agent:review', 'agent:running'] },
        'needs-decision',
        'Conflicto.',
      );

      expect(sorted(await labels(number))).toEqual(['needs-decision', READY]);
    });
  });
};
