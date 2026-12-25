// The Conductor panel's first write on the tracker (ADR 0013, jhancarlosmj/conductor#39): a
// person's comment on a ticket, posted as a comment with the host's `gh`, so it is signed by
// that person's account as if they wrote it on GitHub. It knows a single command, and it
// sends the body on standard input, so no text of the comment can become an argument of
// `gh`. The second write, removing needs-decision, has a writer of its own (src/hand-back.ts,
// ADR 0014); every other call of the panel goes through readOnly() in src/github.ts.
import { execFile } from 'node:child_process';

/** Runs `gh` with `args`, writing `input` to its standard input, and returns its output. */
export type GhWithInput = (args: readonly string[], input: string) => Promise<string>;

/** How long a post may take before `gh` is stopped and the post counts as failed. */
export const GH_POST_TIMEOUT_MS = 60_000;

/**
 * The `gh` at `path`, run as a child process that reads `input` on its standard input. A
 * `gh` that ends before it reads its input, or that runs past `timeoutMs`, fails the post
 * instead of the worker: the broken pipe is handled, and the process is stopped.
 */
export const execGhWithInput =
  (path: string, timeoutMs = GH_POST_TIMEOUT_MS): GhWithInput =>
  (args, input) =>
    new Promise((resolve, reject) => {
      const command = `gh ${args.slice(0, 2).join(' ')}`;
      const child = execFile(path, [...args], { timeout: timeoutMs }, (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        const why = error.killed
          ? `no answer in ${timeoutMs / 1000} s`
          : stderr.trim() || error.message;
        reject(new Error(`${command} failed: ${why}`));
      });
      // The exit callback above says why the post failed; a pipe that broke adds nothing.
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    });

/** Comments on the issues of one repository: the configuration's, which the worker gives it. */
export class IssueCommenter {
  private readonly repo: string;
  private readonly gh: GhWithInput;

  constructor(repo: string, gh: GhWithInput) {
    this.repo = repo;
    this.gh = gh;
  }

  /** Posts `body` on issue `number`. The worker checks the number and the body first. */
  async comment(number: number, body: string): Promise<void> {
    await this.gh(['issue', 'comment', String(number), '-R', this.repo, '--body-file', '-'], body);
  }
}
