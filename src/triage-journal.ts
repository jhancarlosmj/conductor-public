// The triage journal (jhancarlosmj/conductor#57): per issue, the proposals the
// tick made, the needs-triage it added for them, and the answers outside the
// schema it got, in order, and the record replayed from them. It lives beside
// the tickets' journal on the host, outside every clone, so no issue's author
// can change it, and the Orca panel reads the proposal from it, never from the
// Conductor's comment (ADR 0017). A proposal
// keeps the issue's title and a digest of its title and body, so the tick
// proposes again only once either has changed (CONTEXT.md, «Triage»).
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { journalFile } from './journal.ts';
import type { TriageLabel } from './labels.ts';

/** A proposal posted on the issue, as the tick made it. */
interface ProposalEvent {
  readonly type: 'proposal';
  readonly label: TriageLabel;
  readonly reason: string;
  readonly title: string;
  /** issueDigest of the title and body the proposal was made on. */
  readonly digest: string;
}

/**
 * `needs-triage` added on the issue after the proposal made on `digest`. The
 * proposal is kept before the label is added, so a label the tracker refuses
 * leaves a proposal the next tick only labels, and never posts again.
 */
interface LabelledEvent {
  readonly type: 'labelled';
  readonly digest: string;
}

/** An answer of the model outside the schema: nothing was written on the issue. */
interface InvalidEvent {
  readonly type: 'invalid';
  readonly problem: string;
  readonly digest: string;
}

/** What a caller records; the journal stamps the time. */
export type NewTriageEvent = ProposalEvent | LabelledEvent | InvalidEvent;

export type TriageEvent = NewTriageEvent & { readonly at: string };

/** The latest proposal, as the panel shows it. */
export type ProposalEntry = Omit<ProposalEvent, 'type'> & {
  readonly at: string;
  /** Whether `needs-triage` was added on the issue for it. */
  readonly labelled: boolean;
};

/** What the journal knows of one issue's triage. */
export interface TriageRecord {
  readonly proposal?: ProposalEntry;
  /** The answers outside the schema in a row, on one title and body, since the last proposal. */
  readonly invalidInARow: number;
}

/** A digest of an issue's title and body, which changes when either does. */
export const issueDigest = (title: string, body: string): string =>
  createHash('sha256')
    .update(JSON.stringify([title, body]))
    .digest('hex');

const replay = (events: readonly TriageEvent[]): TriageRecord => {
  let proposal: ProposalEntry | undefined;
  let invalidInARow = 0;
  // The title and body the answers in a row were given: an edit starts the count again.
  let invalidDigest: string | undefined;
  for (const event of events) {
    if (event.type === 'invalid') {
      invalidInARow = event.digest === invalidDigest ? invalidInARow + 1 : 1;
      invalidDigest = event.digest;
    } else if (event.type === 'labelled') {
      if (proposal?.digest === event.digest) proposal = { ...proposal, labelled: true };
    } else {
      const { at, label, reason, title, digest } = event;
      proposal = { at, label, reason, title, digest, labelled: false };
      invalidInARow = 0;
      invalidDigest = undefined;
    }
  }
  return proposal ? { proposal, invalidInARow } : { invalidInARow };
};

/**
 * The latest proposal for `issue` in the triage journal at `dir`, or null when
 * it has none: the Orca panel's read of the journal, which only reads, so the
 * panel needs none of the journal's writers (ADR 0011, ADR 0017).
 */
export const readTriageProposal = async (
  dir: string,
  issue: number,
): Promise<ProposalEntry | null> =>
  replay((await new FileTriageStore(dir).read(issue)) ?? []).proposal ?? null;

/** Where the triage journal keeps each issue's events. */
export interface TriageStore {
  read(issue: number): Promise<readonly TriageEvent[] | null>;
  write(issue: number, events: readonly TriageEvent[]): Promise<void>;
}

export class TriageJournal {
  private readonly store: TriageStore;
  private readonly now: () => string;

  constructor(store: TriageStore, now: () => string = () => new Date().toISOString()) {
    this.store = store;
    this.now = now;
  }

  async read(issue: number): Promise<TriageRecord> {
    return replay((await this.store.read(issue)) ?? []);
  }

  /** Append `event` to the issue's events and return the new record. */
  async record(issue: number, event: NewTriageEvent): Promise<TriageRecord> {
    const events = [...((await this.store.read(issue)) ?? []), { ...event, at: this.now() }];
    await this.store.write(issue, events);
    return replay(events);
  }
}

class MemoryTriageStore implements TriageStore {
  private readonly events = new Map<number, readonly TriageEvent[]>();

  async read(issue: number): Promise<readonly TriageEvent[] | null> {
    // The same refusal as the file's, so a test meets what a tick would.
    journalFile('', issue);
    return this.events.get(issue) ?? null;
  }

  async write(issue: number, events: readonly TriageEvent[]): Promise<void> {
    journalFile('', issue);
    this.events.set(issue, events);
  }
}

export class MemoryTriageJournal extends TriageJournal {
  constructor(now?: () => string) {
    super(new MemoryTriageStore(), now);
  }
}

/** One JSON file per issue in `dir`, named as the tickets' journal names its files. */
class FileTriageStore implements TriageStore {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  async read(issue: number): Promise<readonly TriageEvent[] | null> {
    try {
      const file = JSON.parse(await readFile(journalFile(this.dir, issue), 'utf8')) as {
        readonly events: TriageEvent[];
      };
      return file.events;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async write(issue: number, events: readonly TriageEvent[]): Promise<void> {
    // The path first, so an issue it refuses leaves no folder behind.
    const path = journalFile(this.dir, issue);
    await mkdir(this.dir, { recursive: true });
    // Write then rename, so a tick that dies mid-write leaves the previous events.
    const temporary = `${path}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ issue, events }, null, 2)}\n`);
    await rename(temporary, path);
  }
}

/** The triage journal at `dir`, one JSON file per issue. */
export class FileTriageJournal extends TriageJournal {
  constructor(dir: string, now?: () => string) {
    super(new FileTriageStore(dir), now);
  }
}
