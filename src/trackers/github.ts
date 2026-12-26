// GitHub Issues through the `gh` CLI. Only the Conductor runs this; an agent in
// the sandbox has no `gh` login. A tick's `gh` is its GitHub App's
// (app-writes.ts, ADR 0019), so the Conductor knows its comments by their
// author, the App. Until then it wrote with a person's login, and told its
// comments apart only by a hidden mark after a visible footer for
// whoever reads the issue (#33): every comment still carries both, and the
// mark still counts on a comment from before the change (conductorComment).
// GitHub merges no pull request: the Conductor pushes the sha to
// the base, and GitHub marks the pull request merged once it sees the push
// (ADR 0002). A pull request's checks are the check runs and the commit
// statuses on its head sha (#2); a failed Actions job
// brings the end of its log. Issues are read through GitHubIssues
// (github-issues.ts), which the Orca panel loads as well. It also gives the
// triage what it reads and its one write (jhancarlosmj/conductor#57).
import { execFile } from 'node:child_process';
import { hasLabel, labelKey, sameLabel } from '../label-names.ts';
import { DEFAULT_READY_LABEL, labelNamed, NEEDS_TRIAGE } from '../labels.ts';
import { tail } from '../tail.ts';
import {
  checkStillIn,
  checkStillOpen,
  type CheckState,
  type MoveOptions,
  type PullRequestCheck,
  type PullRequest,
  type PullRequestRequest,
  type Tracker,
} from '../tracker.ts';
import {
  stateNamed,
  type LabelledState,
  type Ticket,
  type TicketState,
  type TicketSummary,
} from '../ticket.ts';
import {
  isUntriaged,
  TriagedMeanwhileError,
  type IssueRelations,
  type ListedIssue,
  type TriageTracker,
} from '../triage-tracker.ts';
import {
  CONDUCTOR_FOOTER,
  CONDUCTOR_MARK,
  conductorComment,
  GitHubIssues,
  type ConductorAuthors,
  type GhIssue,
  type Issue,
} from './github-issues.ts';

/** The comment as a move writes it: the message, the footer, then the mark. */
const marked = (message: string) => `${message}\n\n${CONDUCTOR_FOOTER}\n\n${CONDUCTOR_MARK}`;

/** How many times merge() reads the pull request, and how long it waits between reads. */
const MERGE_READS = 10;
const MERGE_WAIT_MS = 3_000;

/** A check run as the REST API gives it. */
interface GhCheckRun {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  app: { slug: string } | null;
  output: { title: string | null; summary: string | null; text: string | null } | null;
}

/** A commit status, the older kind of check, as the combined status gives it. */
interface GhStatus {
  context: string;
  state: string;
  description: string | null;
}

/** Conclusions that let the pull request merge. */
const PASSING = new Set(['success', 'neutral', 'skipped']);
/** Conclusions with no result for the agent to fix; any other of a completed run fails. */
const STOPPED = new Set(['cancelled', 'stale', 'action_required']);

const runState = (run: GhCheckRun): CheckState => {
  if (run.status !== 'completed') return 'pending';
  if (run.conclusion && PASSING.has(run.conclusion)) return 'passed';
  return run.conclusion && STOPPED.has(run.conclusion) ? 'stopped' : 'failed';
};

const statusState = (status: GhStatus): CheckState => {
  if (status.state === 'success') return 'passed';
  return status.state === 'pending' ? 'pending' : 'failed';
};

/** A check with `log` only when there is one. */
const pullRequestCheck = (name: string, state: CheckState, log?: string): PullRequestCheck =>
  log === undefined ? { name, state } : { name, state, log };

/** Runs `gh` with `args` and returns its standard output. */
export type Gh = (args: string[], stdin?: string) => Promise<string>;

/** Waits `ms` milliseconds. */
export type Wait = (ms: number) => Promise<void>;

const wait: Wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** What a call of `gh` runs, as its error names it: `pr view`, or `api` and its route. */
const commandOf = (args: readonly string[]) =>
  args
    .filter((arg) => !arg.startsWith('-'))
    .slice(0, 2)
    .join(' ');

/**
 * `gh` at `bin`, run with `env` as its whole environment: the person's own by
 * default, the App's token alone in a tick (app-writes.ts). Its standard input
 * is closed after `stdin`, or at once with none. An error names the first two
 * words of the command that are not options: for `gh api`, the route.
 */
export const execGh =
  (bin = 'gh', env: () => Promise<NodeJS.ProcessEnv> = async () => process.env): Gh =>
  async (args, stdin) => {
    const environment = await env();
    return new Promise((resolve, reject) => {
      const child = execFile(
        bin,
        args,
        { env: environment, maxBuffer: 64 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            reject(new Error(`gh ${commandOf(args)} failed: ${stderr.trim() || error.message}`));
          } else resolve(stdout);
        },
      );
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(stdin ?? '');
    });
  };

/** The ticket's summary alone, as the Tracker gives it: no link and nothing of its closing. */
const summaryOf = (issue: Issue): TicketSummary => ({
  number: issue.number,
  title: issue.title,
  labels: issue.labels,
  state: issue.state,
  blockers: issue.blockers,
  blockersComplete: issue.blockersComplete,
});

/** The most open issues the triage lists; a listing that reaches it may be cut. */
const TRIAGE_LIST_LIMIT = 2000;

/** An open issue as `gh issue list --json number,title,body,author,labels` prints it. */
interface GhListedIssue {
  number: number;
  title: string;
  body: string;
  author: { login: string } | null;
  labels: { name: string }[];
}

/** The most sub-issues the triage names; GitHub allows a hundred to an issue. */
const MAX_SUB_ISSUES = 100;

/** What a tracker is made with; each left out, as a person's `gh` reads. */
export interface GitHubTrackerOptions {
  /** The `gh` every call runs: the App's in a tick (app-writes.ts), the person's by default. */
  readonly gh?: Gh;
  readonly wait?: Wait;
  /** The project's ready label, which the triage counts as a triage label. */
  readonly readyLabel?: string;
  /** Who the Conductor's comments are by; left out, the mark alone tells (conductorComment). */
  readonly authors?: ConductorAuthors;
}

export class GitHubTracker implements Tracker, TriageTracker {
  private readonly repo: string;
  private readonly gh: Gh;
  private readonly wait: Wait;
  private readonly issues: GitHubIssues;
  /** The project's ready label, which the triage counts as a triage label. */
  private readonly readyLabel: string;
  private readonly authors: ConductorAuthors | undefined;
  private knownLabels: Promise<Set<string>> | undefined;

  constructor(
    repo: string,
    {
      gh: run = execGh(),
      wait: pause = wait,
      readyLabel = DEFAULT_READY_LABEL,
      authors,
    }: GitHubTrackerOptions = {},
  ) {
    this.repo = repo;
    this.gh = run;
    this.wait = pause;
    this.readyLabel = readyLabel;
    this.authors = authors;
    this.issues = new GitHubIssues(repo, (args) => run([...args]));
  }

  async listLabelled(label: string): Promise<TicketSummary[]> {
    // No `--label`: with it, `gh` asks the search API, which lags behind a
    // label just added. Listing every open issue reads the repository itself.
    const issues = await this.issues.list({ state: 'open' });
    return issues.filter((issue) => hasLabel(issue.labels, label)).map(summaryOf);
  }

  async get(number: number): Promise<Ticket> {
    const issue = await this.issues.viewThread(number);
    return {
      ...summaryOf(issue),
      open: issue.open,
      body: issue.body,
      comments: issue.comments.map((comment) => {
        // A deleted account shows as no author: it is never a trusted one, nor an App.
        const author = comment.author?.login ?? '';
        const { createdAt } = comment;
        return {
          author,
          ...conductorComment({ author, body: comment.body, createdAt }, this.authors),
          createdAt,
        };
      }),
    };
  }

  async move(
    number: number,
    from: LabelledState,
    to: TicketState,
    message: string,
    { drop = [], closing = false }: MoveOptions = {},
  ): Promise<void> {
    const out = await this.gh([
      'issue',
      'view',
      String(number),
      '-R',
      this.repo,
      '--json',
      'labels,state',
    ]);
    const issue = JSON.parse(out) as Pick<GhIssue, 'labels' | 'state'>;
    // Closing an issue leaves its labels: only its state says a person closed it.
    checkStillOpen(number, issue.state === 'OPEN', closing);
    const labels = issue.labels.map((label) => label.name);
    checkStillIn(number, from, labels);
    // GitHub has no conditional edit: a person who relabels or closes the
    // ticket between the read above and this edit loses to the move (a window
    // accepted).
    await this.ensureLabel(to);
    const stale = labels.filter(
      (label) => !sameLabel(label, to) && (stateNamed(label) || hasLabel(drop, label)),
    );
    const args = ['issue', 'edit', String(number), '-R', this.repo, '--add-label', to];
    if (stale.length) args.push('--remove-label', stale.join(','));
    await this.gh(args);
    await this.gh(
      ['issue', 'comment', String(number), '-R', this.repo, '--body-file', '-'],
      marked(message),
    );
  }

  async comment(number: number, from: LabelledState, message: string): Promise<void> {
    const out = await this.gh([
      'issue',
      'view',
      String(number),
      '-R',
      this.repo,
      '--json',
      'labels,state',
    ]);
    const issue = JSON.parse(out) as Pick<GhIssue, 'labels' | 'state'>;
    checkStillOpen(number, issue.state === 'OPEN');
    checkStillIn(
      number,
      from,
      issue.labels.map((label) => label.name),
    );
    await this.gh(
      ['issue', 'comment', String(number), '-R', this.repo, '--body-file', '-'],
      marked(message),
    );
  }

  async listOpenIssues(): Promise<ListedIssue[]> {
    const out = await this.gh([
      'issue',
      'list',
      '-R',
      this.repo,
      '--state',
      'open',
      '--limit',
      String(TRIAGE_LIST_LIMIT),
      '--json',
      'number,title,body,author,labels',
    ]);
    const issues = JSON.parse(out) as GhListedIssue[];
    if (issues.length >= TRIAGE_LIST_LIMIT) {
      throw new Error(
        `${this.repo} has ${TRIAGE_LIST_LIMIT} or more open issues; the listing may be cut`,
      );
    }
    return issues.map((issue) => ({
      number: issue.number,
      title: issue.title,
      body: issue.body,
      // A deleted account shows as no author: it is never a trusted one.
      author: issue.author?.login ?? '',
      labels: issue.labels.map((label) => label.name),
    }));
  }

  async relations(number: number): Promise<IssueRelations> {
    const [owner, name] = this.repo.split('/');
    const out = await this.gh([
      'api',
      'graphql',
      '-f',
      `query=query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { parent { number title } subIssues(first: ${MAX_SUB_ISSUES}) { nodes { number title } } } } }`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `number=${number}`,
    ]);
    const { issue } = (
      JSON.parse(out) as {
        data: {
          repository: {
            issue: {
              parent: { number: number; title: string } | null;
              subIssues: { nodes: { number: number; title: string }[] };
            };
          };
        };
      }
    ).data.repository;
    return {
      parent: issue.parent ? { number: issue.parent.number, title: issue.parent.title } : null,
      subIssues: issue.subIssues.nodes.map((sub) => ({ number: sub.number, title: sub.title })),
    };
  }

  async postProposal(number: number, message: string): Promise<void> {
    await this.checkUntriaged(number);
    // The label first, so a repository that cannot have it gets no comment.
    await this.ensureLabel(NEEDS_TRIAGE);
    await this.gh(
      ['issue', 'comment', String(number), '-R', this.repo, '--body-file', '-'],
      marked(message),
    );
  }

  async addNeedsTriage(number: number): Promise<void> {
    await this.checkUntriaged(number);
    await this.gh(['issue', 'edit', String(number), '-R', this.repo, '--add-label', NEEDS_TRIAGE]);
  }

  /**
   * Throw TriagedMeanwhileError unless the issue is open and untriaged. GitHub
   * has no conditional edit, so a person who labels the issue between this
   * read and the write after it still gets the Conductor's write beside their
   * label. ADR 0017 records that window for the panel's write only, where the
   * person loses to it; the triage keeps it to one read before each write.
   */
  private async checkUntriaged(number: number): Promise<void> {
    const out = await this.gh([
      'issue',
      'view',
      String(number),
      '-R',
      this.repo,
      '--json',
      'labels,state',
    ]);
    const issue = JSON.parse(out) as Pick<GhIssue, 'labels' | 'state'>;
    const labels = issue.labels.map((label) => label.name);
    if (issue.state !== 'OPEN' || !isUntriaged(labels, this.readyLabel)) {
      throw new TriagedMeanwhileError(number);
    }
  }

  async openPullRequest({ branch, base, title, body }: PullRequestRequest): Promise<PullRequest> {
    const out = await this.gh([
      'pr',
      'list',
      '-R',
      this.repo,
      '--head',
      branch,
      '--state',
      'open',
      '--json',
      'number,url',
    ]);
    const [open] = JSON.parse(out) as PullRequest[];
    if (open) {
      await this.gh(['pr', 'edit', String(open.number), '-R', this.repo, '--body-file', '-'], body);
      return { number: open.number, url: open.url };
    }
    const url = (
      await this.gh(
        [
          'pr',
          'create',
          '-R',
          this.repo,
          '--base',
          base,
          '--head',
          branch,
          '--title',
          title,
          '--body-file',
          '-',
        ],
        body,
      )
    ).trim();
    const number = Number(url.split('/').at(-1));
    if (!Number.isInteger(number)) throw new Error(`gh pr create returned no pull request: ${url}`);
    return { number, url };
  }

  async merge(pullRequest: number, sha: string): Promise<void> {
    // GitHub sees the pushes a few seconds after them: the one that moved the
    // branch after a rebase, and the one to the base. Until then the pull
    // request may still show the old head, or show open.
    for (let read = 1; ; read++) {
      const out = await this.gh([
        'pr',
        'view',
        String(pullRequest),
        '-R',
        this.repo,
        '--json',
        'state,headRefOid',
      ]);
      const { state, headRefOid } = JSON.parse(out) as { state: string; headRefOid: string };
      if (state === 'MERGED' && headRefOid === sha) return;
      if (read >= MERGE_READS) {
        throw new Error(
          headRefOid === sha
            ? `pull request #${pullRequest} does not show as merged: it is ${state}`
            : `pull request #${pullRequest} has its head at ${headRefOid}, not ${sha}`,
        );
      }
      await this.wait(MERGE_WAIT_MS);
    }
  }

  async checks(pullRequest: number, sha: string): Promise<readonly PullRequestCheck[] | null> {
    // Checks are on a commit, not on the pull request: until GitHub shows the
    // push of `sha` as its head, none of its checks can be on `sha` yet.
    const head = await this.gh([
      'pr',
      'view',
      String(pullRequest),
      '-R',
      this.repo,
      '--json',
      'headRefOid',
      '--jq',
      '.headRefOid',
    ]);
    if (head.trim() !== sha) return null;

    const commit = `repos/${this.repo}/commits/${sha}`;
    const runs = (await this.pages<{ check_runs: GhCheckRun[] }>(`${commit}/check-runs`))
      .flatMap((page) => page.check_runs)
      .filter((run) => run.head_sha === sha);
    const statuses = (await this.pages<{ statuses: GhStatus[] }>(`${commit}/status`)).flatMap(
      (page) => page.statuses,
    );

    const fromRuns: PullRequestCheck[] = [];
    for (const run of runs) {
      const state = runState(run);
      fromRuns.push(
        pullRequestCheck(run.name, state, state === 'failed' ? await this.runLog(run) : undefined),
      );
    }
    return [
      ...fromRuns,
      ...statuses.map((status) => {
        const state = statusState(status);
        const log = state === 'failed' ? (status.description ?? undefined) : undefined;
        return pullRequestCheck(status.context, state, log ? tail(log) : undefined);
      }),
    ];
  }

  /** Every page of a list endpoint, as `gh api --paginate --slurp` gathers them. */
  private async pages<T>(path: string): Promise<T[]> {
    return JSON.parse(
      await this.gh(['api', '--paginate', '--slurp', `${path}?per_page=100`]),
    ) as T[];
  }

  /**
   * The end of a failed check run's log: an Actions job's own, read with the
   * run's id, which is the job's; otherwise, or when GitHub no longer keeps
   * it, what the check says of itself.
   */
  private async runLog(run: GhCheckRun): Promise<string | undefined> {
    if (run.app?.slug === 'github-actions') {
      try {
        const log = tail(await this.gh(['api', `repos/${this.repo}/actions/jobs/${run.id}/logs`]));
        if (log) return log;
      } catch {
        // Expired or never kept: the check's output says what it can.
      }
    }
    const { title, summary, text } = run.output ?? { title: null, summary: null, text: null };
    return tail([title, summary, text].filter(Boolean).join('\n'));
  }

  async close(number: number, body: string): Promise<void> {
    await this.gh(['issue', 'edit', String(number), '-R', this.repo, '--body-file', '-'], body);
    await this.gh(['issue', 'close', String(number), '-R', this.repo, '--reason', 'completed']);
  }

  /**
   * Create a label of the Conductor's list, a state's or needs-triage, with
   * its color and description, the first time the repo needs it; never touch
   * one that exists.
   */
  private async ensureLabel(state: TicketState | typeof NEEDS_TRIAGE): Promise<void> {
    this.knownLabels ??= this.gh([
      'label',
      'list',
      '-R',
      this.repo,
      '--limit',
      '1000',
      '--json',
      'name',
    ]).then((out) => new Set((JSON.parse(out) as { name: string }[]).map((l) => labelKey(l.name))));
    const known = await this.knownLabels;
    if (known.has(labelKey(state))) return;
    const spec = labelNamed(state);
    if (!spec) throw new Error(`${state} is not among the Conductor's labels`);
    const { color, description } = spec;
    try {
      await this.gh([
        'label',
        'create',
        state,
        '-R',
        this.repo,
        '--color',
        color,
        '--description',
        description,
      ]);
    } catch (error) {
      // Someone created it after the listing above: it is there, as needed.
      if (!(error instanceof Error && error.message.includes('already exists'))) throw error;
    }
    known.add(labelKey(state));
  }
}
