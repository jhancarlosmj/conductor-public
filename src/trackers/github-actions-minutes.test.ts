// The Actions minutes as GitHub's billing usage gives them (jhancarlosmj/conductor#47),
// with `gh` replaced.
import { describe, expect, it } from 'vitest';
import { GitHubActionsUsage } from './github-actions-minutes.ts';

const item = (
  product: string,
  quantity: number,
  unitType = 'Minutes',
  sku = product.toLowerCase() === 'actions' ? 'Actions Linux' : 'Shared Storage',
) => ({ date: '2026-12-01T00:26:12Z', product, sku, quantity, unitType });

const DECEMBER = new Date('2026-12-22T10:00:00Z');

describe('GitHubActionsUsage', () => {
  it("sums the month's Actions minutes of an organization, and nothing else", async () => {
    const asked: string[][] = [];
    const usage = new GitHubActionsUsage('acme', async (args) => {
      asked.push(args);
      return JSON.stringify({
        usageItems: [
          item('actions', 126),
          item('actions', 1894),
          item('packages', 40),
          item('actions', 3, 'GigabyteHours'),
        ],
      });
    });

    expect(await usage.minutesUsed(DECEMBER)).toEqual({ minutes: 2020, unknownSkus: [] });
    expect(asked).toEqual([
      ['api', 'organizations/acme/settings/billing/usage?year=2026&month=12'],
    ]);
  });

  it('takes the month in UTC, as GitHub bills it', async () => {
    const asked: string[][] = [];
    const usage = new GitHubActionsUsage('acme', async (args) => {
      asked.push(args);
      return JSON.stringify({ usageItems: [item('actions', 1)] });
    });

    await usage.minutesUsed(new Date('2027-01-01T00:30:00+01:00'));
    expect(asked[0]?.[1]).toBe('organizations/acme/settings/billing/usage?year=2026&month=12');
  });

  it("reads a user's usage when the owner is no organization", async () => {
    const asked: string[] = [];
    const usage = new GitHubActionsUsage('jhancarlosmj', async (args) => {
      asked.push(args[1] ?? '');
      if (args[1]?.startsWith('organizations/')) {
        throw new Error('gh api failed: gh: Not Found (HTTP 404)');
      }
      return JSON.stringify({ usageItems: [item('actions', 42)] });
    });

    expect((await usage.minutesUsed(DECEMBER)).minutes).toBe(42);
    expect(asked).toEqual([
      'organizations/jhancarlosmj/settings/billing/usage?year=2026&month=12',
      'users/jhancarlosmj/settings/billing/usage?year=2026&month=12',
    ]);
  });

  it('throws any other failure of the read, and an answer it cannot read', async () => {
    const refused = new GitHubActionsUsage('acme', async () => {
      throw new Error('gh api failed: HTTP 403');
    });
    await expect(refused.minutesUsed(DECEMBER)).rejects.toThrow('HTTP 403');

    const odd = new GitHubActionsUsage('acme', async () => '{"usage":[]}');
    await expect(odd.minutesUsed(DECEMBER)).rejects.toThrow('usageItems');
  });

  it('weighs each runner as the plan counts its minutes: Linux once, Windows twice, macOS ten times (jhancarlosmj/conductor#47)', async () => {
    const usage = new GitHubActionsUsage('acme', async () =>
      JSON.stringify({
        usageItems: [
          item('actions', 100, 'Minutes', 'Actions Linux'),
          item('actions', 10, 'Minutes', 'Actions Windows'),
          item('actions', 5, 'Minutes', 'Actions macOS'),
        ],
      }),
    );

    expect(await usage.minutesUsed(DECEMBER)).toEqual({ minutes: 170, unknownSkus: [] });
  });

  it('counts a runner it does not know once, and names it', async () => {
    const usage = new GitHubActionsUsage('acme', async () =>
      JSON.stringify({
        usageItems: [
          item('actions', 100),
          item('actions', 7, 'Minutes', 'Actions Quantum'),
          item('actions', 3, 'Minutes', 'Actions Quantum'),
        ],
      }),
    );

    expect(await usage.minutesUsed(DECEMBER)).toEqual({
      minutes: 110,
      unknownSkus: ['Actions Quantum'],
    });
  });

  it('reads the product, the unit and the runner whatever their case', async () => {
    const usage = new GitHubActionsUsage('acme', async () =>
      JSON.stringify({
        usageItems: [
          item('Actions', 10, 'minutes', 'actions linux'),
          item('ACTIONS', 1, 'MINUTES', 'ACTIONS MACOS'),
        ],
      }),
    );

    expect((await usage.minutesUsed(DECEMBER)).minutes).toBe(20);
  });

  it('takes an answer with no Actions minutes for one it cannot read, never for none used', async () => {
    const usage = new GitHubActionsUsage('acme', async () =>
      JSON.stringify({ usageItems: [item('packages', 40), item('actions', 3, 'GigabyteHours')] }),
    );

    await expect(usage.minutesUsed(DECEMBER)).rejects.toThrow('no Actions minutes');
  });

  it('gives up on a gh that does not answer', async () => {
    const usage = new GitHubActionsUsage('acme', () => new Promise<string>(() => {}), 50);

    await expect(usage.minutesUsed(DECEMBER)).rejects.toThrow('gh api did not answer in 50 ms');
  });
});
