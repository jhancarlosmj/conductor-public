// The Actions minutes used in a month, read from GitHub's billing usage through `gh api`
// with the host's own credentials (jhancarlosmj/conductor#47, ADR 0015). Only a tick
// reads it, once, as it starts; the panel reads what the tick printed. An organization's
// usage is `organizations/{org}/settings/billing/usage`; a user's, the same under
// `users/{user}`, asked only once the organization's says there is none.
import type { ActionsMinutesUsed, ActionsUsage } from '../actions-minutes.ts';
import { execFile } from 'node:child_process';

/** Runs `gh` with `args` and returns its standard output. */
export type GhRead = (args: string[]) => Promise<string>;

/** How long one `gh api` may take before the read counts as failed. */
export const GH_API_TIMEOUT_MS = 20_000;

const gh: GhRead = (args) =>
  new Promise((resolve, reject) => {
    execFile(
      'gh',
      args,
      { maxBuffer: 16 * 1024 * 1024, timeout: GH_API_TIMEOUT_MS },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`gh api failed: ${stderr.trim() || error.message}`));
        else resolve(stdout);
      },
    );
  });

/** `read`, or a failure once `ms` pass with no answer: a tick never waits on a hung `gh`. */
const within = <T>(ms: number, read: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`gh api did not answer in ${ms} ms`)), ms);
  });
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
};

/** One line of the billing usage, with the fields the sum reads. */
interface UsageItem {
  readonly product?: unknown;
  readonly sku?: unknown;
  readonly unitType?: unknown;
  readonly quantity?: unknown;
}

/**
 * How many of the plan's minutes one minute of each runner spends: GitHub's multipliers
 * for the included minutes. A runner not named here counts once, and the reading names it.
 */
const MULTIPLIERS: readonly (readonly [RegExp, number])[] = [
  [/\blinux\b/u, 1],
  [/\bwindows\b/u, 2],
  [/\bmacos\b/u, 10],
];

const lower = (value: unknown) => (typeof value === 'string' ? value.toLowerCase() : '');

/**
 * The Actions minutes of a billing usage, as the plan counts them: the `quantity` of each
 * item whose product is `actions` and whose unit is minutes, whatever their case, times its
 * runner's multiplier. Actions bills its storage under the same product in gigabyte-hours,
 * which are no minutes. An answer with no such item is one the Conductor cannot read: a 0
 * would never hold a pull request back.
 */
export const actionsMinutesIn = (usage: unknown): ActionsMinutesUsed => {
  const items = (usage as { usageItems?: unknown } | null)?.usageItems;
  if (!Array.isArray(items)) throw new Error('the billing usage has no usageItems');
  const minutes = (items as UsageItem[]).filter(
    (item) => lower(item.product) === 'actions' && lower(item.unitType) === 'minutes',
  );
  if (!minutes.length) throw new Error('the billing usage has no Actions minutes this month');
  const unknownSkus = new Set<string>();
  const total = minutes.reduce((sum, item) => {
    const quantity = typeof item.quantity === 'number' ? item.quantity : 0;
    const multiplier = MULTIPLIERS.find(([runner]) => runner.test(lower(item.sku)))?.[1];
    if (multiplier === undefined) unknownSkus.add(typeof item.sku === 'string' ? item.sku : '?');
    return sum + quantity * (multiplier ?? 1);
  }, 0);
  return { minutes: total, unknownSkus: [...unknownSkus] };
};

const isNotFound = (error: unknown) =>
  error instanceof Error && /\(HTTP 404\)|Not Found/u.test(error.message);

export class GitHubActionsUsage implements ActionsUsage {
  private readonly owner: string;
  private readonly gh: GhRead;
  private readonly timeoutMs: number;

  constructor(owner: string, run: GhRead = gh, timeoutMs = GH_API_TIMEOUT_MS) {
    this.owner = owner;
    this.gh = run;
    this.timeoutMs = timeoutMs;
  }

  async minutesUsed(at: Date): Promise<ActionsMinutesUsed> {
    // GitHub bills by the month in UTC.
    const month = `year=${at.getUTCFullYear()}&month=${at.getUTCMonth() + 1}`;
    const read = async (kind: 'organizations' | 'users') =>
      actionsMinutesIn(
        JSON.parse(
          await within(
            this.timeoutMs,
            this.gh(['api', `${kind}/${this.owner}/settings/billing/usage?${month}`]),
          ),
        ),
      );
    try {
      return await read('organizations');
    } catch (error) {
      if (!isNotFound(error)) throw error;
      return read('users');
    }
  }
}
