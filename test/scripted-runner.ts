// A sandbox whose agent and reviewer follow scripts, for the suites that run
// tick() past the launch.
import type {
  AgentOutcome,
  AgentResume,
  AgentRun,
  WithServiceVariables,
  ReviewRun,
  ScreenWalkRun,
  SandboxRunner,
} from '../src/agent-runner.ts';
import type { ScreenWalkResult } from '../src/screen-walk.ts';

export type Script<I, O> = (input: I) => Promise<O> | O;

type Run = WithServiceVariables<AgentRun>;
type Resume = WithServiceVariables<AgentResume>;
type Review = WithServiceVariables<ReviewRun>;
type Walk = WithServiceVariables<ScreenWalkRun>;

/** The result a scripted walk gives unless a test says otherwise. */
export const walkedResult = (walk: ScreenWalkRun): ScreenWalkResult => ({
  kind: 'walked',
  file: walk.file,
  base: walk.base,
  exitCode: 0,
  files: [
    { name: 'summary.md', sha256: 'e'.repeat(64), content: '| AC-1 | passed |', truncated: false },
  ],
  others: ['ac-1-phone-end.png'],
  folder: `/walks/${walk.ticket}/${walk.sha.slice(0, 12)}`,
});

/** A sandbox whose agent and reviewer follow scripts, recording what they were given. */
export class ScriptedRunner implements SandboxRunner {
  readonly runs: Run[] = [];
  readonly resumes: Resume[] = [];
  readonly reviews: Review[] = [];
  readonly screenWalks: Walk[] = [];
  /** Every run, review and walk in the order they started. */
  readonly order: string[] = [];
  onScreenWalk: Script<Walk, ScreenWalkResult> = walkedResult;
  onRun: Script<Run, AgentOutcome>;
  onResume: Script<Resume, AgentOutcome>;
  onReview: Script<Review, unknown>;

  constructor(
    onRun: Script<Run, AgentOutcome>,
    onResume: Script<Resume, AgentOutcome>,
    onReview: Script<Review, unknown>,
  ) {
    this.onRun = onRun;
    this.onResume = onResume;
    this.onReview = onReview;
  }

  async run(run: Run) {
    this.runs.push(run);
    return this.onRun(run);
  }
  async resume(resume: Resume) {
    this.resumes.push(resume);
    return this.onResume(resume);
  }
  async review(review: Review) {
    this.reviews.push(review);
    this.order.push(`review ${review.name}`);
    return this.onReview(review);
  }
  async screenWalk(walk: Walk) {
    this.screenWalks.push(walk);
    this.order.push('screen walk');
    return this.onScreenWalk(walk);
  }
}
