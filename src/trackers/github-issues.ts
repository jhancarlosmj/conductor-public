// GitHub issues read through `gh`, as tickets: the one place an issue as `gh` prints it
// becomes a TicketSummary. It only lists and views, so the Orca panel loads it as well
// as the ticks (ADR 0011), through `panel-reads.ts`, with a `gh` that refuses writes.
// GitHubTracker reads through it and writes on its own.
import { stateFromLabels, type TicketSummary } from '../ticket.ts';

/** Ends every comment of a move, so a read can tell the Conductor wrote it. */
export const CONDUCTOR_MARK = '<!-- conductor -->';

/**
 * Stands just before the mark, so a person reading the issue sees which
 * comments the Conductor wrote under their login (#33). It names no tool.
 */
export const CONDUCTOR_FOOTER = '*Comentario del Conductor*';

/**
 * The comment's body without the footer and the mark, and whether it carried
 * the mark. A comment written before the footer carries the mark alone; a
 * footer without the mark is a person's text and stays. It lives here, with
 * the reads, so the Orca panel can tell why a ticket waits for a decision
 * without loading the tracker that writes (jhancarlosmj/conductor#36).
 */
export const unmarked = (body: string): { body: string; fromConductor: boolean } => {
  const trimmed = body.trimEnd();
  if (!trimmed.endsWith(CONDUCTOR_MARK)) return { body, fromConductor: false };
  const message = trimmed.slice(0, -CONDUCTOR_MARK.length).trimEnd();
  const bare = message.endsWith(CONDUCTOR_FOOTER)
    ? message.slice(0, -CONDUCTOR_FOOTER.length).trimEnd()
    : message;
  return { body: bare, fromConductor: true };
};

/**
 * Who the Conductor's comments are by in a project (ADR 0019, jhancarlosmj/conductor#63):
 * its GitHub Apps, and, before `since`, the project's first tick as an App, its trusted
 * authors, whose login it wrote with until then. `since` is null before any such tick.
 * The host keeps it (app-record.ts), so the tick, its dry run and the panel read the same.
 */
export interface ConductorAuthors {
  readonly apps: readonly string[];
  readonly people: readonly string[];
  readonly since: string | null;
}

/**
 * `comment`'s body as the agent and the panel read it, and whether the Conductor wrote it:
 * an App's always, a trusted author's only with the mark and before the change, the mark
 * and footer then taken off. Any other comment is a person's, kept whole. With no
 * `authors`, as in a test of the reads alone, the mark tells (unmarked).
 */
export const conductorComment = (
  comment: { readonly author: string; readonly body: string; readonly createdAt: string | null },
  authors?: ConductorAuthors,
): { body: string; fromConductor: boolean } => {
  const read = unmarked(comment.body);
  if (!authors) return read;
  if (authors.apps.includes(comment.author)) return { body: read.body, fromConductor: true };
  const before =
    authors.since === null ||
    (comment.createdAt !== null && Date.parse(comment.createdAt) < Date.parse(authors.since));
  return read.fromConductor && before && authors.people.includes(comment.author)
    ? read
    : { body: comment.body, fromConductor: false };
};

/** Runs `gh` with `args` and returns its standard output; a read needs no input. */
type GhRead = (args: readonly string[]) => Promise<string>;

/** An issue as `gh --json` prints it, with the fields ISSUE_FIELDS names. */
export interface GhIssue {
  number: number;
  title: string;
  url: string;
  state: string;
  closedAt?: string | null;
  updatedAt?: string | null;
  labels: { name: string }[];
  blockedBy?: { nodes: { number: number; state: string }[]; totalCount: number };
}

/**
 * A comment of an issue: who wrote it, as GitHub's REST API names them, what it says and
 * when. An App's login is `<slug>[bot]`, as no person's can be, so it tells the Conductor's
 * comments apart exactly; `gh issue view --json comments` drops the `[bot]` and says nothing
 * of a bot, so a person with the slug as login would pass for the App (jhancarlosmj/conductor#63).
 */
interface GhComment {
  author: { login: string } | null;
  body: string;
  createdAt: string;
}

/** A comment as `gh api repos/OWNER/REPO/issues/N/comments` prints it, the fields read. */
interface RestComment {
  user: { login: string } | null;
  body?: string | null;
  created_at: string;
}

/** Every comment of issue `number` of `repo`, a hundred a page: the most REST gives. */
export const commentsPath = (repo: string, number: number) =>
  `repos/${repo}/issues/${number}/comments?per_page=100`;

/**
 * Who opened an issue as `gh issue view --json author` prints it, named as REST names
 * them: `gh` gives a bot as `app/<slug>` with `is_bot`, REST as `<slug>[bot]`. No person's
 * login holds a slash, so neither form can be a person's.
 */
const issueAuthor = (
  author: { login: string; is_bot?: boolean } | null | undefined,
): { login: string } | null => {
  if (!author) return null;
  const { login } = author;
  return author.is_bot === true && login.startsWith('app/')
    ? { login: `${login.slice('app/'.length)}[bot]` }
    : { login };
};

/** The fields every read asks of an issue: what a ticket and its link need. */
const ISSUE_FIELDS = 'number,title,url,state,closedAt,updatedAt,labels,blockedBy';

/**
 * ISSUE_FIELDS as GraphQL names them, each list cut where `gh issue list` cuts it, so an
 * issue reads the same from either listing.
 */
const ISSUE_NODE =
  'number title url state closedAt updatedAt labels(first: 100) { nodes { name } } blockedBy(first: 50) { totalCount nodes { number state } }';

/** An issue as GraphQL gives it with ISSUE_NODE: its labels under `nodes`. */
type GraphqlIssue = Omit<GhIssue, 'labels'> & { labels: { nodes: { name: string }[] } };

/** The most issues one listing asks for; a listing that reaches it may be cut. */
const LIST_LIMIT = 2000;

/** A ticket as GitHub holds it: its summary, its link, and whether and when it closed. */
export interface Issue extends TicketSummary {
  readonly url: string;
  readonly open: boolean;
  readonly closedAt: string | null;
  /** When anything of the issue last changed, a label taken off and put back included. */
  readonly updatedAt: string | null;
}

/** An issue with its body and its comments, as `gh` prints them, the comments by REST. */
export interface IssueThread extends Issue {
  /**
   * Who opened it and when: the start of its conversation, which the Orca panel shows
   * (jhancarlosmj/conductor#39). Null when `gh` gives neither.
   */
  readonly author: { login: string } | null;
  readonly createdAt: string | null;
  readonly body: string;
  readonly comments: readonly GhComment[];
}

/** The issue as `gh` prints it, as a ticket with its link and its closing. */
const issueOf = (issue: GhIssue): Issue => {
  const labels = issue.labels.map((label) => label.name);
  const nodes = issue.blockedBy?.nodes ?? [];
  return {
    number: issue.number,
    title: issue.title,
    labels,
    state: stateFromLabels(labels),
    blockers: nodes.map((node) => ({ number: node.number, open: node.state !== 'CLOSED' })),
    // GitHub gives only the first blockers; a list shorter than its count is cut.
    blockersComplete: nodes.length === (issue.blockedBy?.totalCount ?? 0),
    url: issue.url,
    open: issue.state === 'OPEN',
    closedAt: issue.closedAt ?? null,
    updatedAt: issue.updatedAt ?? null,
  };
};

/** Which issues a listing gives: the open ones, or every one. */
type ListedState = 'open' | 'all';

export class GitHubIssues {
  private readonly repo: string;
  private readonly gh: GhRead;

  constructor(repo: string, gh: GhRead) {
    this.repo = repo;
    this.gh = gh;
  }

  /** The issues the repository itself holds, open or all, never through the search API. */
  async list({ state }: { state: ListedState }): Promise<Issue[]> {
    const out = await this.gh([
      'issue',
      'list',
      '-R',
      this.repo,
      '--state',
      state,
      '--limit',
      String(LIST_LIMIT),
      '--json',
      ISSUE_FIELDS,
    ]);
    const issues = JSON.parse(out) as GhIssue[];
    if (issues.length >= LIST_LIMIT) {
      const which = state === 'open' ? 'open issues' : 'issues';
      throw new Error(`${this.repo} has ${LIST_LIMIT} or more ${which}; the listing may be cut`);
    }
    return issues.map(issueOf);
  }

  /**
   * The closed issues that carry any of `labels`. `gh issue list --label` wants every label
   * and asks the search API, which lags behind a label just added; GraphQL's filter on the
   * repository's issues takes any of them. The Orca panel lists the closed issues this way
   * so it reads only those a state label puts on its board (jhancarlosmj/conductor#42).
   */
  async listClosedWith(labels: readonly string[]): Promise<Issue[]> {
    const [owner, name] = this.repo.split('/');
    const out = await this.gh([
      'api',
      'graphql',
      '--paginate',
      '--slurp',
      '-f',
      `query=query($owner: String!, $name: String!, $endCursor: String) { repository(owner: $owner, name: $name) { issues(states: CLOSED, labels: ${JSON.stringify(labels)}, first: 100, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { ${ISSUE_NODE} } } } }`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
    ]);
    const pages = JSON.parse(out) as {
      data: { repository: { issues: { nodes: GraphqlIssue[] } } };
    }[];
    return pages
      .flatMap((page) => page.data.repository.issues.nodes)
      .map((issue) => issueOf({ ...issue, labels: issue.labels.nodes }));
  }

  async view(number: number): Promise<Issue> {
    return issueOf(await this.viewWith<GhIssue>(number, ISSUE_FIELDS));
  }

  /** The issue with its body and its comments. */
  async viewThread(number: number): Promise<IssueThread> {
    const issue = await this.viewWith<
      GhIssue & {
        author?: { login: string; is_bot?: boolean } | null;
        createdAt?: string | null;
        body?: string | null;
      }
    >(number, `${ISSUE_FIELDS},author,createdAt,body`);
    return {
      ...issueOf(issue),
      author: issueAuthor(issue.author),
      createdAt: issue.createdAt ?? null,
      body: issue.body ?? '',
      comments: await this.comments(number),
    };
  }

  /**
   * The issue's comments in order, read from GitHub's REST API, every page of them, so
   * each author's login is the one an App's record names (GhComment).
   */
  private async comments(number: number): Promise<GhComment[]> {
    const out = await this.gh(['api', commentsPath(this.repo, number), '--paginate', '--slurp']);
    return (JSON.parse(out) as RestComment[][]).flat().map((comment) => ({
      author: comment.user ? { login: comment.user.login } : null,
      body: comment.body ?? '',
      createdAt: comment.created_at,
    }));
  }

  private async viewWith<T>(number: number, fields: string): Promise<T> {
    const out = await this.gh(['issue', 'view', String(number), '-R', this.repo, '--json', fields]);
    return JSON.parse(out) as T;
  }
}
