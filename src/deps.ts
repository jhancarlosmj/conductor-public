// What one tick works with: the project, its tracker, its sandbox, its clone,
// its local journal, the locks it shares with other ticks and, when the
// project keeps one, its wiki. A project's services sit behind its runner
// (serviced-runner.ts).
import type { ActionsMinutesGate, ActionsUsage } from './actions-minutes.ts';
import type { AgentRunner } from './agent-runner.ts';
import type { ClosedClones } from './closed-clones.ts';
import type { ProjectConfig } from './config.ts';
import type { Journal } from './journal.ts';
import type { HostSlots } from './host-slots.ts';
import type { Locks } from './lock.ts';
import type { Repository } from './repository.ts';
import type { Tracker } from './tracker.ts';
import type { TriageDeps } from './triage.ts';
import type { Wiki } from './wiki.ts';

export interface TickDeps {
  readonly config: ProjectConfig;
  readonly tracker: Tracker;
  readonly runner: AgentRunner;
  readonly repository: Repository;
  readonly journal: Journal;
  /** Present when the project's configuration has a wiki. */
  readonly wiki?: Wiki;
  /**
   * The ticket and slot locks this tick shares with any other tick of the
   * project (lock.ts). Left out, the tick shares its tickets with no other.
   */
  readonly locks?: Locks;
  /**
   * The host's slots, which every project on the host shares, when its host.json sets a
   * cap (host-slots.ts). Left out, only the project's own slots count.
   */
  readonly hostSlots?: HostSlots;
  /**
   * Throw BrakeError if the brake is on for this step's ticket. Present on the
   * deps tick() hands a step (brake.ts), for a local write that only makes
   * sense if a write outward follows it.
   */
  readonly checkBrake?: () => Promise<void>;
  /**
   * Where the tick reads the Actions minutes used this month, when the project has a
   * budget of them (jhancarlosmj/conductor#47). Left out, no tick reads them.
   */
  readonly actionsUsage?: ActionsUsage;
  /**
   * The minutes the tick read as it started, which its steps share: set by tick(), never
   * by its caller, so each tick reads them once.
   */
  readonly actionsMinutes?: ActionsMinutesGate;
  /**
   * What the tick triages the untriaged issues with (jhancarlosmj/conductor#57).
   * Left out, the tick triages nothing.
   */
  readonly triage?: TriageDeps;
  /**
   * The clones of the tickets on the host, which the tick cleans as it starts once a
   * person closed their ticket (closed-clones.ts, jhancarlosmj/conductor#87). Left out,
   * the tick cleans none.
   */
  readonly closedClones?: ClosedClones;
}
