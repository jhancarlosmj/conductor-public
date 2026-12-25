// Every write of the tracker goes as the Conductor's GitHub App (ADR 0019,
// jhancarlosmj/conductor#63): the `gh` it runs carries the App's installation
// token and no login of a person's, whatever the person's environment holds.
// The `gh` is a stand-in that notes the credentials of each call
// (test/recording-gh.ts).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordingGh, type RecordingGh } from '../../test/recording-gh.ts';
import { appGh, APP_GH_CONFIG_DIR } from '../app-writes.ts';
import { GitHubTracker } from './github.ts';

const APP_TOKEN = 'ghs_trackerStandInToken0123456789';
const PERSON = { GH_TOKEN: 'gho_person', GITHUB_TOKEN: 'gho_person2', GH_CONFIG_DIR: '/person/gh' };

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  // A person's credentials in the environment, as a shell that ran `gh auth` may leave them.
  for (const [key, value] of Object.entries(PERSON)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** What the tracker wrote: every call but a read. The tracker reads alone through `gh api`. */
const writesOf = (calls: Awaited<ReturnType<RecordingGh['calls']>>) =>
  calls.filter(
    ({ args }) =>
      args[0] !== 'api' &&
      !['issue view', 'issue list', 'label list', 'pr list', 'pr view'].includes(
        args.slice(0, 2).join(' '),
      ),
  );

describe('GitHubTracker as the App (jhancarlosmj/conductor#63)', () => {
  it("makes every write with the App's token, and none with the person's gh", async () => {
    const gh = await recordingGh();
    const asked: string[] = [];
    const tokens = {
      token: async (repo: string) => {
        asked.push(repo);
        return APP_TOKEN;
      },
    };
    const tracker = new GitHubTracker('owner/demo', { gh: appGh(tokens, 'owner/demo', gh.bin) });

    await tracker.move(7, null, 'agent:queued', 'En cola.');
    await tracker.comment(7, null, 'Sin PR por ahora.');
    await tracker.postProposal(7, 'Propuesta.');
    await tracker.addNeedsTriage(7);
    await tracker.openPullRequest({
      ticket: 7,
      branch: 'agent/7-x',
      base: 'develop',
      title: 'X',
      body: 'B',
    });
    await gh.openPullRequest();
    await tracker.openPullRequest({
      ticket: 7,
      branch: 'agent/7-x',
      base: 'develop',
      title: 'X',
      body: 'C',
    });
    await tracker.close(7, 'Cerrado.');

    const calls = await gh.calls();
    const writes = writesOf(calls).map(({ args }) => args.slice(0, 2).join(' '));
    // Each kind of write the tracker makes, so none is left out of the check below.
    expect(new Set(writes)).toEqual(
      new Set([
        'label create',
        'issue edit',
        'issue comment',
        'pr create',
        'pr edit',
        'issue close',
      ]),
    );
    for (const call of calls) {
      expect(call).toMatchObject({
        ghToken: APP_TOKEN,
        githubToken: '<unset>',
        configDir: APP_GH_CONFIG_DIR,
      });
    }
    expect(new Set(asked)).toEqual(new Set(['owner/demo']));
    // The person's environment is as it was: the token went to each command alone.
    expect(process.env['GH_TOKEN']).toBe(PERSON.GH_TOKEN);
  });

  it('runs nothing when the App has no token to give', async () => {
    const gh = await recordingGh();
    const tracker = new GitHubTracker('owner/demo', {
      gh: appGh(
        {
          token: async () => {
            throw new Error('GitHub answers the token of owner/demo with 401');
          },
        },
        'owner/demo',
        gh.bin,
      ),
    });

    await expect(tracker.comment(7, null, 'Hola.')).rejects.toThrow(/401/);

    expect(await gh.calls()).toEqual([]);
  });
});
