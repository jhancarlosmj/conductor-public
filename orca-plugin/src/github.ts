// The tracker as the Conductor panel (jhancarlosmj/conductor#3) reads it: GitHub Issues through the host's `gh`, which holds a
// person's credentials. Every call goes through readOnly(), which refuses any command
// but a listing, a view, a GraphQL query or a read of an issue's comments, so no bug of
// the panel can write on the tracker with them. The issues themselves come from the
// core's GitHubIssues, through panel-reads.ts, given a readOnly() `gh`
// (jhancarlosmj/conductor#20); what is left here
// is when each ticket's state last changed, which only the panel shows, and the memory
// that keeps the panel from asking it again of an issue whose labels stayed.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

/** Runs `gh` with `args` and returns its standard output. */
export type Gh = (args: readonly string[]) => Promise<string>;

/** A command readOnly() refused: the panel never writes on the tracker. */
export class WriteRefusedError extends Error {
  override name = 'WriteRefusedError';
}

const GRAPHQL_QUERY = /^\s*(query\b|\{)/;

/**
 * The one REST path the panel reads, an issue's comments (jhancarlosmj/conductor#63): only
 * `owner/name`, a number and the page size, so no other endpoint or parameter gets through.
 */
const COMMENTS_PATH =
  /^repos\/(?!\.\.?\/)[\w.-]+\/(?!\.\.?\/)[\w.-]+\/issues\/\d+\/comments(\?per_page=\d+)?$/;

/**
 * Whether `args` only read: `gh issue list`, `gh issue view`, `gh api graphql` with
 * one query, no mutation, and no option that changes the method or sends a body, or a
 * GET of an issue's comments, every page, with no other option at all.
 */
export const isReadCommand = (args: readonly string[]): boolean => {
  const [group, command, ...rest] = args;
  if (group === 'issue') return command === 'list' || command === 'view';
  if (group !== 'api') return false;
  if (command !== undefined && COMMENTS_PATH.test(command)) {
    // With no field, no --input and no --method, gh sends a GET.
    return rest.every((arg) => arg === '--paginate' || arg === '--slurp');
  }
  if (command !== 'graphql') return false;
  let queries = 0;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index] ?? '';
    if (arg === '-f' || arg === '-F' || arg === '--raw-field' || arg === '--field') {
      const field = rest[++index] ?? '';
      if (field.startsWith('query=')) {
        // A document may hold several operations; any mutation in it is refused.
        const query = field.slice('query='.length);
        if (!GRAPHQL_QUERY.test(query) || /\b(mutation|subscription)\b/.test(query)) return false;
        queries++;
      } else if (field.startsWith('operationName=') || !/^[A-Za-z_]\w*=[^@]/.test(field)) {
        // A variable read from a file (`name=@path`) could carry anything.
        return false;
      }
    } else if (arg !== '--paginate' && arg !== '--slurp') {
      // --method, --input, -X and every other option that could write are refused.
      return false;
    }
  }
  return queries === 1;
};

/** `gh` that runs only the commands isReadCommand() accepts. */
export const readOnly =
  (gh: Gh): Gh =>
  (args) => {
    if (!isReadCommand(args)) {
      return Promise.reject(new WriteRefusedError(`refused: gh ${args.join(' ')}`));
    }
    return gh(args);
  };

/** Where `gh` is: `path` when given, else the first of the usual places, else the PATH's. */
export const ghPath = (path: string): string =>
  path ||
  ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'].find((candidate) =>
    existsSync(candidate),
  ) ||
  'gh';

/** The `gh` at `path`, run as a child process. */
export const execGh =
  (path: string): Gh =>
  (args) =>
    new Promise((resolve, reject) => {
      execFile(path, [...args], { maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${stderr.trim() || error.message}`),
          );
        } else resolve(stdout);
      });
    });

/** How many issues one GraphQL query asks about. */
const TIMELINE_BATCH = 40;

interface LabelEvents {
  /** A node of another type comes back empty. */
  timelineItems: { nodes: ({ createdAt?: string; label?: { name: string } } | null)[] };
}

/** Whether two label names name one label, as the Conductor's `sameLabel` says. */
export type SameLabel = (a: string, b: string) => boolean;

export class GitHubReader {
  readonly repo: string;
  private readonly gh: Gh;
  private readonly sameLabel: SameLabel;

  /**
   * `gh` must refuse writes: the worker gives every reader of the tracker a readOnly() one.
   * `sameLabel` is the Conductor's, so a label event in other case counts (#65).
   */
  constructor(repo: string, gh: Gh, sameLabel: SameLabel) {
    this.repo = repo;
    this.gh = gh;
    this.sameLabel = sameLabel;
  }

  /**
   * For each of `numbers`, when one of `labels` was last added or removed, in ms since
   * the epoch: the moment the ticket entered the state its labels say now.
   */
  async lastLabelChange(
    numbers: readonly number[],
    labels: readonly string[],
  ): Promise<Map<number, number>> {
    const [owner, name] = this.repo.split('/');
    const changes = new Map<number, number>();
    for (let start = 0; start < numbers.length; start += TIMELINE_BATCH) {
      const batch = numbers.slice(start, start + TIMELINE_BATCH);
      const fields = batch
        .map(
          (number) =>
            `i${number}: issue(number: ${number}) { timelineItems(last: 50, itemTypes: [LABELED_EVENT, UNLABELED_EVENT]) { nodes { ... on LabeledEvent { createdAt label { name } } ... on UnlabeledEvent { createdAt label { name } } } } }`,
        )
        .join(' ');
      const out = await this.gh([
        'api',
        'graphql',
        '-f',
        `query=query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`,
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
      ]);
      const repository = (
        JSON.parse(out) as { data: { repository: Record<string, LabelEvents | null> } }
      ).data.repository;
      for (const number of batch) {
        const times = (repository[`i${number}`]?.timelineItems.nodes ?? []).flatMap((node) => {
          const name = node?.label?.name;
          return node?.createdAt &&
            name !== undefined &&
            labels.some((label) => this.sameLabel(label, name))
            ? [Date.parse(node.createdAt)]
            : [];
        });
        if (times.length) changes.set(number, Math.max(...times));
      }
    }
    return changes;
  }
}

/** An issue as LabelChanges needs it: its number and the labels the listing gave. */
export interface LabeledIssue {
  readonly number: number;
  readonly labels: readonly string[];
  /** When anything of it last changed; null when the listing gave no time. */
  readonly updatedAt?: string | null;
}

interface KnownIssue {
  /** Its sorted labels and its last change, as the last read that asked GitHub found them. */
  readonly seen: string;
  /** When one of the state labels last changed then; null when GitHub gave no change. */
  readonly since: number | null;
}

const labelsKey = (labels: readonly string[]) => JSON.stringify([...labels].sort());

/** What must stay equal for the remembered time to hold: the labels and the issue's last change. */
const seenOf = (issue: LabeledIssue) =>
  JSON.stringify([labelsKey(issue.labels), issue.updatedAt ?? null]);

/**
 * What the worker remembers, for as long as it lives, of each issue's labels and of when
 * its state last changed (jhancarlosmj/conductor#35). The listing already gives every
 * issue's labels on each read of the board, and the time can only move when they do, so
 * only an issue whose labels changed since the last read, or one never read, costs a
 * query of its label timeline. A label taken off and put back between two reads leaves
 * the labels as they were but moves the issue's last change, so it is asked about again.
 * An issue that leaves the board is forgotten. A worker that restarts starts with nothing
 * and asks about every issue once.
 */
export class LabelChanges {
  /** By repository and state labels, so another project, or another ready label, starts afresh. */
  private readonly known = new Map<string, Map<number, KnownIssue>>();

  /** lastLabelChange() of `issues`, asking `reader` only about those whose labels changed. */
  async since(
    reader: GitHubReader,
    issues: readonly LabeledIssue[],
    labels: readonly string[],
  ): Promise<Map<number, number>> {
    const key = JSON.stringify([reader.repo, labelsKey(labels)]);
    const before = this.known.get(key) ?? new Map<number, KnownIssue>();
    // Only the issues of this read stay remembered, so one that left the board is forgotten.
    const known = new Map<number, KnownIssue>();
    for (const issue of issues) {
      const was = before.get(issue.number);
      if (was && was.seen === seenOf(issue)) known.set(issue.number, was);
    }
    const changed = issues.filter((issue) => !known.has(issue.number));
    if (changed.length) {
      // Remembered only once GitHub answered, so a failed read is asked again next time.
      const asked = await reader.lastLabelChange(
        changed.map((issue) => issue.number),
        labels,
      );
      for (const issue of changed) {
        known.set(issue.number, {
          seen: seenOf(issue),
          since: asked.get(issue.number) ?? null,
        });
      }
    }
    this.known.set(key, known);
    const changes = new Map<number, number>();
    for (const issue of issues) {
      const since = known.get(issue.number)?.since;
      if (since !== undefined && since !== null) changes.set(issue.number, since);
    }
    return changes;
  }
}
