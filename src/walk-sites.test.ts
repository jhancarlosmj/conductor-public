// The walk's two sites as run sites (ADR 0008), each command given its run's
// abort signal (ADR 0020, jhancarlosmj/conductor#66).
import { describe, expect, it } from 'vitest';
import type { RunSite } from './run-site.ts';
import { RunSiteWalkSites } from './walk-sites.ts';

describe('RunSiteWalkSites', () => {
  it("runs each command of the stack and the harness with its site's abort signal", async () => {
    const given: (AbortSignal | undefined)[] = [];
    const signals: AbortSignal[] = [];
    const sites = new RunSiteWalkSites({
      open: async (): Promise<RunSite> => {
        const { signal } = new AbortController();
        signals.push(signal);
        return {
          path: '/copies/1/clone',
          sandbox: {
            exec: async (_: string, options?: { signal?: AbortSignal }) => {
              given.push(options?.signal);
              return { exitCode: 0, stdout: '', stderr: '' };
            },
          } as never,
          signal,
          abort: () => undefined,
          close: async () => undefined,
        };
      },
    });

    const harness = await sites.harness({
      ticket: 5,
      base: 'b'.repeat(40),
      file: 'walk.mjs',
      walk: '',
      results: '/walks/5/x',
      channel: [],
      stackLog: '/walks/5/stack.log',
    });
    const stack = await sites.stack({
      ticket: 5,
      sha: 'a'.repeat(40),
      base: 'b'.repeat(40),
      harness: '/copies/1/clone',
      stackLog: '/walks/5/stack.log',
      variables: {},
    });
    await harness.exec(['true']);
    await stack.exec(['true']);

    expect(given).toEqual(signals);
    expect(given).toHaveLength(2);
  });
});
