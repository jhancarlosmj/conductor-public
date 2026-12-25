// How the tracker tells the Conductor's comments from a person's once the
// Conductor writes as its App (ADR 0019, jhancarlosmj/conductor#63): by their
// author, the App. The mark counts only on a comment from before the change, one
// the person signed when the Conductor wrote with their login: written by a
// trusted author before the project's first tick as the App (app-record.ts), on
// every issue alike. The authors are read from GitHub's REST API, which names an
// App `<slug>[bot]` as no person can be named.
import { describe, expect, it } from 'vitest';
import { handBackComments } from '../question.ts';
import { CONDUCTOR_FOOTER, CONDUCTOR_MARK, type ConductorAuthors } from './github-issues.ts';
import { GitHubTracker } from './github.ts';

const APP = 'conductor-demo[bot]';
const PERSON = 'jhancarlosmj';
/** The project's first tick as the App. */
const CHANGE = '2026-12-25T11:00:00Z';
const marked = (text: string) => `${text}\n\n${CONDUCTOR_FOOTER}\n\n${CONDUCTOR_MARK}`;

interface Written {
  readonly author: string;
  readonly body: string;
  readonly at: string;
}

/**
 * A `gh` over issue #7 and `comments`, each author's login as GitHub's REST API gives it,
 * an App's ending in `[bot]`. `gh issue view --json comments` drops the `[bot]` and says
 * nothing of a bot, as GitHub's `gh` does, so a read through it cannot tell the App from a
 * person whose login is the App's slug.
 */
const trackerOver = (
  comments: readonly Written[],
  authors: ConductorAuthors = { apps: [APP], people: [PERSON], since: CHANGE },
) =>
  new GitHubTracker('owner/demo', {
    gh: async (args) => {
      const createdAt = (at: string) => `2026-12-25T${at}:00Z`;
      if (args[0] === 'api' && args[1] === 'repos/owner/demo/issues/7/comments?per_page=100') {
        // Two pages, as --paginate --slurp prints them.
        const rest = comments.map(({ author, body, at }) => ({
          user: { login: author, type: author.endsWith('[bot]') ? 'Bot' : 'User' },
          body,
          created_at: createdAt(at),
        }));
        return JSON.stringify([rest.slice(0, 2), rest.slice(2)]);
      }
      if (args[0] !== 'issue' || args[1] !== 'view') throw new Error(`gh ${args.join(' ')}`);
      return JSON.stringify({
        number: 7,
        title: 'Ticket',
        url: 'https://github.com/owner/demo/issues/7',
        state: 'OPEN',
        body: '',
        labels: [{ name: 'needs-decision' }],
        blockedBy: { nodes: [], totalCount: 0 },
        ...(args.at(-1)?.split(',').includes('comments')
          ? {
              comments: comments.map(({ author, body, at }) => ({
                author: { login: author.replace(/\[bot\]$/, '') },
                body,
                createdAt: createdAt(at),
              })),
            }
          : {}),
      });
    },
    authors,
  });

const read = async (tracker: GitHubTracker) =>
  (await tracker.get(7)).comments.map(({ author, body, fromConductor }) => [
    author,
    body,
    fromConductor,
  ]);

describe("the Conductor's comments by their author (jhancarlosmj/conductor#63)", () => {
  it("counts the App's comments, and a trusted author's marked ones only from before the change", async () => {
    const tracker = trackerOver([
      { author: PERSON, body: marked('En cola.'), at: '10:00' },
      { author: 'octo', body: marked('Hecho por mí.'), at: '10:30' },
      { author: APP, body: marked('Lanzo el agente.'), at: '11:30' },
      { author: APP, body: 'Sin marca.', at: '11:40' },
      { author: PERSON, body: marked('Copiado.'), at: '12:00' },
      { author: PERSON, body: 'Elige la opción A.', at: '12:30' },
    ]);

    expect(await read(tracker)).toEqual([
      [PERSON, 'En cola.', true],
      // A mark from anyone else never made a comment the Conductor's.
      ['octo', marked('Hecho por mí.'), false],
      [APP, 'Lanzo el agente.', true],
      [APP, 'Sin marca.', true],
      // After the change the mark is a person's text, kept whole.
      [PERSON, marked('Copiado.'), false],
      [PERSON, 'Elige la opción A.', false],
    ]);
  });

  it("never takes a person whose login is the App's slug for the App, mark or none", async () => {
    // GitHub's REST API gives the App as `conductor-demo[bot]`: no person's login ends so.
    const SLUG = APP.slice(0, -'[bot]'.length);
    const tracker = trackerOver([
      { author: SLUG, body: marked('Lanzo el agente.'), at: '10:00' },
      { author: SLUG, body: marked('Lanzo el agente.'), at: '11:30' },
      { author: SLUG, body: 'Sin marca.', at: '11:40' },
      { author: APP, body: marked('Lanzo el agente.'), at: '11:50' },
    ]);

    expect(await read(tracker)).toEqual([
      [SLUG, marked('Lanzo el agente.'), false],
      [SLUG, marked('Lanzo el agente.'), false],
      [SLUG, 'Sin marca.', false],
      [APP, 'Lanzo el agente.', true],
    ]);
  });

  it('takes the change as the project’s, on an issue the App never commented on', async () => {
    const tracker = trackerOver([
      { author: PERSON, body: marked('Antes.'), at: '10:00' },
      { author: PERSON, body: marked('Después.'), at: '12:00' },
    ]);

    expect(await read(tracker)).toEqual([
      [PERSON, 'Antes.', true],
      [PERSON, marked('Después.'), false],
    ]);
  });

  it("counts a trusted author's mark on every comment before the project's first tick as the App", async () => {
    const tracker = trackerOver([{ author: PERSON, body: marked('En cola.'), at: '12:00' }], {
      apps: [],
      people: [PERSON],
      since: null,
    });

    expect(await read(tracker)).toEqual([[PERSON, 'En cola.', true]]);
  });

  it("never takes a comment of the App as an answer, a trusted App's included", async () => {
    const tracker = trackerOver([
      { author: APP, body: marked('¿A o B?'), at: '11:10' },
      { author: PERSON, body: 'A.', at: '11:30' },
      { author: APP, body: 'Una nota sin marca.', at: '11:40' },
    ]);
    const { comments } = await tracker.get(7);

    expect(handBackComments(comments, [PERSON, APP], null)).toEqual([]);
    expect(handBackComments(comments, [PERSON, APP], '2026-12-25T09:00:00Z')).toEqual([
      { author: PERSON, body: 'A.', createdAt: '2026-12-25T11:30:00Z' },
    ]);
  });

  it("still takes the person's marked comment from before the change as the Conductor's", async () => {
    const tracker = trackerOver([
      { author: PERSON, body: 'Una nota previa.', at: '09:00' },
      { author: PERSON, body: marked('¿A o B?'), at: '10:00' },
      { author: PERSON, body: 'B.', at: '10:30' },
    ]);
    const { comments } = await tracker.get(7);

    expect(handBackComments(comments, [PERSON], null)).toEqual([
      { author: PERSON, body: 'B.', createdAt: '2026-12-25T10:30:00Z' },
    ]);
  });
});
