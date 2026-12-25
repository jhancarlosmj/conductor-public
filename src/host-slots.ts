// The host's cap of tickets at once, which every project on the host shares
// (jhancarlosmj/conductor#51). All of them run their sandboxes in the one
// Docker of the host, so two projects with two slots each could open four at
// once and choke it. An optional `host.json` in the host's folder sets
// `maxParallelTickets` for the whole host; each of those slots is a lock in
// the host's own folder of locks, with the liveness of a project's (lock.ts),
// so the slot a tick that died held is taken over. A ticket at work holds one
// of its project's slots and one of the host's, taken in that order, agent
// or verdict alike.
// Without host.json, or with no cap in it, only the project's slots count.
import { readFile } from 'node:fs/promises';
import { ConfigError } from './config.ts';
import { hostConfigFile, hostLocksDir } from './host-files.ts';
import { FileLocks, type Locks } from './lock.ts';

/** The host's slots: how many there are and the locks that hold them. */
export interface HostSlots {
  readonly cap: number;
  readonly locks: Locks;
}

/**
 * The slots host.json in `hostDir` sets, or null when there is no host.json or
 * it sets no cap. A host.json that is not JSON, or a cap that is not a whole
 * number of at least 1, is a ConfigError: a host cap the tick cannot read must
 * not let every project's tickets run unchecked.
 */
export const loadHostSlots = async (hostDir: string): Promise<HostSlots | null> => {
  const cap = await readHostCap(hostDir);
  return cap === null ? null : { cap, locks: new FileLocks(hostLocksDir(hostDir)) };
};

/**
 * The cap host.json in `hostDir` sets, or null when there is no host.json or
 * it sets none; a ConfigError as loadHostSlots says. Only reads, for the
 * panel as for the tick.
 */
export const readHostCap = async (hostDir: string): Promise<number | null> => {
  const path = hostConfigFile(hostDir);
  const raw = await readHostConfig(path);
  if (raw === undefined) return null;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`${path} must hold an object`);
  }
  const cap = (raw as Record<string, unknown>)['maxParallelTickets'];
  if (cap === undefined) return null;
  if (!(Number.isInteger(cap) && (cap as number) >= 1)) {
    throw new ConfigError(`maxParallelTickets in ${path} must be a whole number of at least 1`);
  }
  return cap as number;
};

/**
 * The host's slots, read only once `sweep` has removed what a tick that died
 * left: a host.json the tick cannot read stops the rest of the tick, never
 * the sweep.
 */
export const sweepThenLoadHostSlots = async (
  sweep: () => Promise<unknown>,
  hostDir: string,
): Promise<HostSlots | null> => {
  await sweep();
  return loadHostSlots(hostDir);
};

/** What host.json at `path` holds, or undefined when there is none. */
const readHostConfig = async (path: string): Promise<unknown> => {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new ConfigError(`cannot read ${path}: ${(error as Error).message}`);
  }
};
