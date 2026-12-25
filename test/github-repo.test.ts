// The helpers of the GitHub test repository, run without reaching GitHub: a new
// issue is read only once GraphQL resolves it, and labels are set up from the
// Conductor's list, both against stand-ins.
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONDUCTOR_LABELS } from '../src/labels.ts';
import { closeLeftovers, ensureLabel, untilIssueResolves } from './github-repo.ts';

const NOT_YET = new Error(
  'GraphQL: Could not resolve to an issue or pull request with the number of 1436. (repository.issue)',
);

describe('closeLeftovers', () => {
  const NOW = new Date('2026-12-23T12:00:00Z');
  const listing = JSON.stringify([
    { number: 891, createdAt: '2026-12-21T13:52:55Z' },
    { number: 1500, createdAt: '2026-12-23T11:30:00Z' },
    { number: 1054, createdAt: '2026-12-22T06:47:47Z' },
  ]);

  it('closes the open issues of runs that ended before closing them, older than an hour', async () => {
    const asked: string[][] = [];
    const closed = await closeLeftovers('owner/sandbox', {
      gh: async (args) => {
        asked.push(args);
        return args[1] === 'list' ? listing : '';
      },
      now: NOW,
    });

    expect(closed).toEqual([891, 1054]);
    expect(asked).toEqual([
      [
        'issue',
        'list',
        '-R',
        'owner/sandbox',
        '--state',
        'open',
        '--limit',
        '1000',
        '--json',
        'number,createdAt',
      ],
      ['issue', 'close', '891', '-R', 'owner/sandbox', '--reason', 'not planned'],
      ['issue', 'close', '1054', '-R', 'owner/sandbox', '--reason', 'not planned'],
    ]);
  });

  it('leaves the issues of a suite running now, made within the hour', async () => {
    const asked: string[][] = [];
    await closeLeftovers('owner/sandbox', {
      gh: async (args) => {
        asked.push(args);
        return args[1] === 'list' ? listing : '';
      },
      now: NOW,
    });

    expect(asked.some((args) => args.includes('1500'))).toBe(false);
  });

  it('goes on past an issue that does not close, and says which ones it closed', async () => {
    const closed = await closeLeftovers('owner/sandbox', {
      gh: async (args) => {
        if (args[1] === 'list') return listing;
        if (args[2] === '891') throw new Error('HTTP 502');
        return '';
      },
      now: NOW,
    });

    expect(closed).toEqual([1054]);
  });
});

describe('untilIssueResolves', () => {
  it('asks again until the issue resolves, with the number and the repository', async () => {
    const asked: string[][] = [];
    let answers = 0;
    await untilIssueResolves('owner/sandbox', 1436, {
      view: async (args) => {
        asked.push(args);
        if (++answers < 3) throw NOT_YET;
        return '{"number":1436}';
      },
      pauseMs: 1,
      timeoutMs: 1_000,
    });

    expect(asked).toHaveLength(3);
    expect(asked[0]).toEqual(['issue', 'view', '1436', '-R', 'owner/sandbox', '--json', 'number']);
  });

  it('fails clearly when the issue never resolves', async () => {
    const wait = untilIssueResolves('owner/sandbox', 1436, {
      view: async () => {
        throw NOT_YET;
      },
      pauseMs: 5,
      timeoutMs: 40,
    });

    await expect(wait).rejects.toThrow(
      /#1436 of owner\/sandbox did not resolve through GraphQL within 40 ms: .*Could not resolve/,
    );
  });
});

describe('ensureLabel of the test repository (#50)', () => {
  const path = process.env['PATH'];
  let calls: string;

  beforeEach(async () => {
    const bin = await mkdtemp(join(tmpdir(), 'conductor-gh-'));
    calls = join(bin, 'calls');
    await writeFile(
      join(bin, 'gh'),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\n[ "$1 $2" = "label list" ] && echo '[]'\nexit 0\n`,
    );
    await chmod(join(bin, 'gh'), 0o755);
    process.env['PATH'] = [bin, path].join(delimiter);
  });

  afterEach(() => {
    process.env['PATH'] = path;
  });

  it('creates a label of the list with its color and description', async () => {
    const ready = CONDUCTOR_LABELS.find((label) => label.name === 'ready-for-agent');
    if (!ready) throw new Error('ready-for-agent is not in CONDUCTOR_LABELS');

    await ensureLabel('owner/demo', 'ready-for-agent');

    expect((await readFile(calls, 'utf8')).split('\n')).toContain(
      `label create ready-for-agent -R owner/demo --color ${ready.color} --description ${ready.description}`,
    );
  });
});
