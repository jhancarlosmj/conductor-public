// A stand-in `gh` that notes, for each call, its arguments and the credentials
// it was started with: GH_TOKEN, GITHUB_TOKEN and GH_CONFIG_DIR, where `gh`
// finds a person's login. It answers as GitHub would for one open issue, #7,
// with no label, and a repository with no label and no pull request but
// those `opened` names.
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface GhCall {
  readonly args: readonly string[];
  readonly ghToken: string;
  readonly githubToken: string;
  readonly configDir: string;
}

export interface RecordingGh {
  /** The stand-in's path, to run in place of `gh`. */
  readonly bin: string;
  /** Make `gh pr list` give an open pull request from now on. */
  openPullRequest(): Promise<void>;
  calls(): Promise<GhCall[]>;
}

const script = (dir: string) => `#!/bin/sh
{
  printf '%s\\n' "\${GH_TOKEN-<unset>}"
  printf '%s\\n' "\${GITHUB_TOKEN-<unset>}"
  printf '%s\\n' "\${GH_CONFIG_DIR-<unset>}"
  printf '%s\\t' "$@"
  printf '\\n'
} > "${dir}/call.tmp"
cat "${dir}/call.tmp" >> "${dir}/calls.log"
printf '\\036\\n' >> "${dir}/calls.log"
case "$1 $2" in
  "issue view") echo '{"labels":[],"state":"OPEN"}' ;;
  "label list") echo '[]' ;;
  "pr list") if [ -f "${dir}/open-pr" ]; then cat "${dir}/open-pr"; else echo '[]'; fi ;;
  "pr create") cat > /dev/null; echo 'https://github.com/owner/demo/pull/9' ;;
  *) cat > /dev/null ;;
esac
`;

export const recordingGh = async (): Promise<RecordingGh> => {
  const dir = await mkdtemp(join(tmpdir(), 'conductor-gh-'));
  const bin = join(dir, 'gh');
  await writeFile(bin, script(dir));
  await chmod(bin, 0o755);
  return {
    bin,
    openPullRequest: () =>
      writeFile(
        join(dir, 'open-pr'),
        '[{"number":9,"url":"https://github.com/owner/demo/pull/9"}]\n',
      ),
    calls: async () =>
      (await readFile(join(dir, 'calls.log'), 'utf8').catch(() => ''))
        .split('\x1e\n')
        .filter(Boolean)
        .map((record) => {
          const [ghToken = '', githubToken = '', configDir = '', args = ''] = record.split('\n');
          return {
            args: args.split('\t').slice(0, -1),
            ghToken,
            githubToken,
            configDir,
          };
        }),
  };
};
