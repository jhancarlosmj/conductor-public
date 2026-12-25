/**
 * The commands of the first `sh` block of a reviewer's prompt, one a line:
 * what the prompt tells the reviewer to run, which a test can then run too.
 */
export const commandsOf = (prompt: string): string[] =>
  (/^\s*```sh\n([\s\S]*?)^\s*```/m.exec(prompt)?.[1] ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
