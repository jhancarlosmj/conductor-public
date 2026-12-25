// The Conductor panel's second write on the tracker (ADR 0014, jhancarlosmj/conductor#40):
// removing `needs-decision` from a ticket, which hands it back to its agent. Like the
// comment's writer (src/comment.ts), it is a writer apart that knows a single command,
// with the label written here and not taken as an argument, so no caller can make it
// remove another label or add one. It runs the host's `gh`, so the change is the person's.
// Every other call of the panel goes through readOnly() in src/github.ts.
import type { Gh } from './github.ts';

/** The one label this writer removes: the state a person hands a ticket back from. */
const NEEDS_DECISION = 'needs-decision';

/** Removes needs-decision from issues of one repository: the configuration's. */
export class NeedsDecisionRemover {
  private readonly repo: string;
  private readonly gh: Gh;

  constructor(repo: string, gh: Gh) {
    this.repo = repo;
    this.gh = gh;
  }

  /** Removes needs-decision from issue `number`. The worker reads the issue again first. */
  async remove(number: number): Promise<void> {
    await this.gh([
      'issue',
      'edit',
      String(number),
      '-R',
      this.repo,
      '--remove-label',
      NEEDS_DECISION,
    ]);
  }
}
