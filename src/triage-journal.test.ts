import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FileTriageJournal,
  issueDigest,
  MemoryTriageJournal,
  readTriageProposal,
  type TriageJournal,
} from './triage-journal.ts';

const clock = () => {
  let minute = 0;
  return () => new Date(Date.UTC(2026, 11, 23, 9, minute++)).toISOString();
};

const proposal = (digest: string) =>
  ({
    type: 'proposal',
    label: 'spec',
    reason: 'Describe una pieza entera de trabajo.',
    title: 'Pagos',
    digest,
  }) as const;

const invalid = (digest: string) =>
  ({ type: 'invalid', problem: 'the proposal has no label', digest }) as const;

const journals: [string, () => Promise<TriageJournal>][] = [
  ['in memory', async () => new MemoryTriageJournal(clock())],
  ['on disk', async () => new FileTriageJournal(await mkdtemp(join(tmpdir(), 'triage-')), clock())],
];

describe.each(journals)('the triage journal, %s (jhancarlosmj/conductor#57)', (_, make) => {
  it('has no proposal and no invalid answer for an issue it never saw', async () => {
    expect(await (await make()).read(7)).toEqual({ invalidInARow: 0 });
  });

  it('keeps the last proposal, with the title and the digest it was made on', async () => {
    const journal = await make();
    await journal.record(7, proposal('d1'));

    expect(await journal.read(7)).toEqual({
      invalidInARow: 0,
      proposal: {
        at: '2026-12-23T09:00:00.000Z',
        label: 'spec',
        reason: 'Describe una pieza entera de trabajo.',
        title: 'Pagos',
        digest: 'd1',
        labelled: false,
      },
    });
  });

  it('counts the answers outside the schema in a row, until a proposal', async () => {
    const journal = await make();
    await journal.record(7, invalid('d1'));
    expect((await journal.record(7, invalid('d1'))).invalidInARow).toBe(2);

    await journal.record(7, proposal('d1'));
    expect((await journal.read(7)).invalidInARow).toBe(0);
    expect((await journal.record(7, invalid('d2'))).invalidInARow).toBe(1);
    expect((await journal.read(7)).proposal?.digest).toBe('d1');
  });

  it('counts the answers outside the schema again from one once the title or body changes', async () => {
    const journal = await make();
    await journal.record(7, invalid('d1'));
    await journal.record(7, invalid('d1'));

    expect((await journal.record(7, invalid('d2'))).invalidInARow).toBe(1);
  });

  it('says whether needs-triage was added after the last proposal', async () => {
    const journal = await make();
    await journal.record(7, proposal('d1'));
    expect((await journal.read(7)).proposal?.labelled).toBe(false);

    await journal.record(7, { type: 'labelled', digest: 'd1' });
    expect((await journal.read(7)).proposal?.labelled).toBe(true);

    await journal.record(7, proposal('d2'));
    expect((await journal.read(7)).proposal?.labelled).toBe(false);
  });

  it('keeps each issue apart', async () => {
    const journal = await make();
    await journal.record(7, invalid('d1'));

    expect(await journal.read(8)).toEqual({ invalidInARow: 0 });
  });

  it('refuses an issue that is not a whole number', async () => {
    const journal = await make();

    await expect(journal.record(-1, invalid('d1'))).rejects.toThrow(RangeError);
  });
});

describe('the triage journal on disk', () => {
  it('writes one file per issue, holding its events', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'triage-'));
    await new FileTriageJournal(dir, clock()).record(7, invalid('d1'));

    expect(JSON.parse(await readFile(join(dir, '7.json'), 'utf8'))).toEqual({
      issue: 7,
      events: [{ ...invalid('d1'), at: '2026-12-23T09:00:00.000Z' }],
    });
  });
});

describe('readTriageProposal, the panel’s read of the journal (ADR 0017, jhancarlosmj/conductor#59)', () => {
  it('gives the latest proposal as the journal replays it, and null for an issue with none', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'triage-'));
    const journal = new FileTriageJournal(dir, clock());
    await journal.record(7, proposal('d1'));
    await journal.record(7, { type: 'labelled', digest: 'd1' });
    await journal.record(8, invalid('d1'));

    expect(await readTriageProposal(dir, 7)).toEqual((await journal.read(7)).proposal);
    expect(await readTriageProposal(dir, 7)).toMatchObject({ label: 'spec', labelled: true });
    expect(await readTriageProposal(dir, 8)).toBeNull();
    expect(await readTriageProposal(dir, 9)).toBeNull();
  });

  it('refuses an issue that is not a whole number, as the journal does', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'triage-'));

    await expect(readTriageProposal(dir, -1)).rejects.toThrow(RangeError);
  });
});

describe('issueDigest', () => {
  it('changes with the title or the body, and only with them', () => {
    const digest = issueDigest('Pagos', 'El cuerpo.');

    expect(issueDigest('Pagos', 'El cuerpo.')).toBe(digest);
    expect(issueDigest('Pagos!', 'El cuerpo.')).not.toBe(digest);
    expect(issueDigest('Pagos', 'El cuerpo cambió.')).not.toBe(digest);
    // The two fields are kept apart: text moved from one to the other is a change.
    expect(issueDigest('Pagos El', 'cuerpo.')).not.toBe(issueDigest('Pagos', 'El cuerpo.'));
  });
});
