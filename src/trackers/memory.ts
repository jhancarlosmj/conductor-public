// A tracker held in memory, for tests and for trying the Conductor without a
// network. It refuses a move whose ticket is no longer in `from`, or is
// closed outside the Conductor's own closing, as every tracker must; the
// Conductor enforces the transitions. Its own comments are those written by
// its author `self`. A test scripts the checks of its pull
// requests, each on the sha it ran on. It holds what the triage reads and
// writes as well (jhancarlosmj/conductor#57), and records every label it adds.
import { hasLabel } from '../label-names.ts';
import { DEFAULT_READY_LABEL, NEEDS_TRIAGE } from '../labels.ts';
import {
  checkStillIn,
  checkStillOpen,
  type MoveOptions,
  type PullRequestCheck,
  type PullRequest,
  type PullRequestRequest,
  type Tracker,
} from '../tracker.ts';
import {
  stateNamed,
  stateFromLabels,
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

export interface MemoryIssue {
  number: number;
  title: string;
  body: string;
  /** Who opened it: the tracker's own author unless a test says otherwise. */
  author: string;
  /** The issue it is a sub-issue of, if any. */
  parent?: number;
  open: boolean;
  labels: string[];
  blockedBy: number[];
  comments: { author: string; body: string; createdAt: string }[];
}

export interface MemoryPullRequest extends PullRequestRequest {
  readonly number: number;
  body: string;
  open: boolean;
  /** The sha it was merged with, once merged. */
  mergedSha?: string;
}

/** A check a test scripted, on the commit it ran on. */
export interface MemoryCheck extends PullRequestCheck {
  readonly pullRequest: number;
  readonly sha: string;
}

/** A label the tracker added to an issue, by a move or by the triage, in order. */
export interface MemoryLabelAdded {
  readonly issue: number;
  readonly label: string;
}

/** A move the tracker made, in the order it made them. */
export interface MemoryMove {
  readonly ticket: number;
  readonly from: LabelledState;
  readonly to: TicketState;
  readonly message: string;
}

export class MemoryTracker implements Tracker, TriageTracker {
  readonly issues = new Map<number, MemoryIssue>();
  readonly moves: MemoryMove[] = [];
  readonly labelsAdded: MemoryLabelAdded[] = [];
  readonly pullRequests: MemoryPullRequest[] = [];
  /** Set to make the next merge fail with this message, as a host that did not register it would. */
  refuseMerge: string | undefined;
  /** The checks of every pull request, as a test scripts them; none means a project that runs no checks. */
  scriptedChecks: MemoryCheck[] = [];
  /** Set while the host has not yet seen the push of a pull request's head. */
  headUnseen = false;
  /** Set to make adding needs-triage fail with this message, as a host that refused it would. */
  refuseNeedsTriage: string | undefined;
  private clock = Date.parse('2026-12-11T09:00:00Z');

  private readonly self: string;
  /** The project's ready label, which the triage counts as a triage label. */
  private readonly readyLabel: string;

  constructor(self = 'conductor', readyLabel: string = DEFAULT_READY_LABEL) {
    this.self = self;
    this.readyLabel = readyLabel;
  }

  add(issue: Partial<MemoryIssue> & Pick<MemoryIssue, 'number'>): MemoryIssue {
    const full: MemoryIssue = {
      title: `Ticket ${issue.number}`,
      body: '',
      author: this.self,
      open: true,
      labels: [],
      blockedBy: [],
      comments: [],
      ...issue,
    };
    this.issues.set(full.number, full);
    return full;
  }

  issue(number: number): MemoryIssue {
    const issue = this.issues.get(number);
    if (!issue) throw new Error(`no issue #${number}`);
    return issue;
  }

  stateOf(number: number): LabelledState {
    return stateFromLabels(this.issue(number).labels);
  }

  /** The states the Conductor moved the ticket to, oldest first. */
  movedTo(number: number): TicketState[] {
    return this.moves.filter((move) => move.ticket === number).map((move) => move.to);
  }

  private summary(issue: MemoryIssue): TicketSummary {
    return {
      number: issue.number,
      title: issue.title,
      labels: [...issue.labels],
      state: stateFromLabels(issue.labels),
      blockers: issue.blockedBy.map((n) => ({ number: n, open: this.issues.get(n)?.open ?? true })),
      blockersComplete: true,
    };
  }

  async listLabelled(label: string): Promise<TicketSummary[]> {
    return [...this.issues.values()]
      .filter((issue) => issue.open && hasLabel(issue.labels, label))
      .map((issue) => this.summary(issue));
  }

  async get(number: number): Promise<Ticket> {
    const issue = this.issue(number);
    return {
      ...this.summary(issue),
      open: issue.open,
      body: issue.body,
      comments: issue.comments.map((comment) => ({
        ...comment,
        fromConductor: comment.author === this.self,
      })),
    };
  }

  async move(
    number: number,
    from: LabelledState,
    to: TicketState,
    message: string,
    { drop = [], closing = false }: MoveOptions = {},
  ): Promise<void> {
    const issue = this.issue(number);
    checkStillOpen(number, issue.open, closing);
    checkStillIn(number, from, issue.labels);
    issue.labels = [
      ...issue.labels.filter((label) => !stateNamed(label) && !hasLabel(drop, label)),
      to,
    ];
    this.moves.push({ ticket: number, from, to, message });
    this.labelsAdded.push({ issue: number, label: to });
    this.commentAsSelf(issue, message);
  }

  private commentAsSelf(issue: MemoryIssue, message: string): void {
    this.clock += 60_000;
    issue.comments.push({
      author: this.self,
      body: message,
      createdAt: new Date(this.clock).toISOString(),
    });
  }

  async listOpenIssues(): Promise<ListedIssue[]> {
    return [...this.issues.values()]
      .filter((issue) => issue.open)
      .map(({ number, title, body, author, labels }) => ({
        number,
        title,
        body,
        author,
        labels: [...labels],
      }));
  }

  async relations(number: number): Promise<IssueRelations> {
    const { parent } = this.issue(number);
    const of = (issue: MemoryIssue) => ({ number: issue.number, title: issue.title });
    return {
      parent: parent === undefined ? null : of(this.issue(parent)),
      subIssues: [...this.issues.values()].filter((sub) => sub.parent === number).map(of),
    };
  }

  async postProposal(number: number, message: string): Promise<void> {
    this.commentAsSelf(this.untriaged(number), message);
  }

  async addNeedsTriage(number: number): Promise<void> {
    const issue = this.untriaged(number);
    if (this.refuseNeedsTriage !== undefined) throw new Error(this.refuseNeedsTriage);
    issue.labels = [...issue.labels, NEEDS_TRIAGE];
    this.labelsAdded.push({ issue: number, label: NEEDS_TRIAGE });
  }

  /** The issue, while it is open and untriaged; else TriagedMeanwhileError. */
  private untriaged(number: number): MemoryIssue {
    const issue = this.issue(number);
    if (!issue.open || !isUntriaged(issue.labels, this.readyLabel)) {
      throw new TriagedMeanwhileError(number);
    }
    return issue;
  }

  async comment(number: number, from: LabelledState, message: string): Promise<void> {
    const issue = this.issue(number);
    checkStillOpen(number, issue.open);
    checkStillIn(number, from, issue.labels);
    this.clock += 60_000;
    issue.comments.push({
      author: this.self,
      body: message,
      createdAt: new Date(this.clock).toISOString(),
    });
  }

  async openPullRequest(request: PullRequestRequest): Promise<PullRequest> {
    const open = this.pullRequests.find((pr) => pr.open && pr.branch === request.branch);
    if (open) {
      open.body = request.body;
      return { number: open.number, url: `memory://pull/${open.number}` };
    }
    // Pull requests share the issues' numbers, as on GitHub.
    const number =
      Math.max(0, ...this.issues.keys(), ...this.pullRequests.map((p) => p.number)) + 1;
    this.pullRequests.push({ ...request, number, open: true });
    return { number, url: `memory://pull/${number}` };
  }

  /** Stands for the host noticing the push of `sha` to the base: the pull request merges. */
  async merge(pullRequest: number, sha: string): Promise<void> {
    const pr = this.pullRequests.find((p) => p.number === pullRequest);
    if (!pr?.open) throw new Error(`no open pull request #${pullRequest}`);
    if (this.refuseMerge) {
      const message = this.refuseMerge;
      this.refuseMerge = undefined;
      throw new Error(message);
    }
    pr.open = false;
    pr.mergedSha = sha;
  }

  async checks(pullRequest: number, sha: string): Promise<readonly PullRequestCheck[] | null> {
    if (!this.pullRequests.some((pr) => pr.number === pullRequest)) {
      throw new Error(`no pull request #${pullRequest}`);
    }
    if (this.headUnseen) return null;
    return this.scriptedChecks
      .filter((check) => check.pullRequest === pullRequest && check.sha === sha)
      .map(({ name, state, log }) => ({ name, state, ...(log === undefined ? {} : { log }) }));
  }

  async close(number: number, body: string): Promise<void> {
    const issue = this.issue(number);
    issue.body = body;
    issue.open = false;
  }
}
