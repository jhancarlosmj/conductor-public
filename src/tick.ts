// One pass of the Conductor: give the verdict on the tickets in agent:review
// and take the next ready ones, up to the project's cap of tickets at once
//, each on its own at the same time. Tickets in review go first: they
// are closest to merging. A slot a step frees goes to the next ticket in the
// tick's queue. launchd calls this every few minutes, but never starts
// a project's job again while its last tick lives, so a tick fills its own
// slots while it lives (jhancarlosmj/conductor#45): with steps still going, it
// lists the tickets again every RELIST_AFTER_MS, and that listing's queue, in
// the same order, replaces the old one. Once no step goes on, a tick that
// started one since its last listing lists once more, for the tickets it has
// not worked, and ends if that listing starts nothing; it ends too when every
// slot is another tick's. A listing that fails is an error of the tick: the
// steps go on and the next listing tries again. Ticks run by hand may still
// overlap: each ticket a tick works is under its own lock and holds one of
// the project's slots (lock.ts), so a ticket another tick, or a step of this
// one, holds is left to it, another tick's counts against the cap, and a
// ticket in needs-decision holds no slot. With a host cap, a ticket holds one
// of the host's slots too, which every project shares, taken after its lock
// and the project's slot (host-slots.ts, jhancarlosmj/conductor#51). Which
// tickets a tick takes, as it starts and each time it fills its slots, and
// why it leaves out the others, admission.ts decides, as it does for the dry
// run; the tick only takes the locks and slots (jhancarlosmj/conductor#53). A
// ticket in agent:queued or agent:running that no tick holds, and still where
// the first listing saw it, was left there by one that died. A move a person overtook leaves that
// ticket as the person left it; the next tick reads it again. So does a
// ticket a person closed, which no move but the closing's after the merge
// touches: the reread before a ready ticket's step finds it closed and starts
// nothing but the closing of one already merged (ADR 0012), and the move that
// starts each launch and each resume reads it again, never trusting the
// listing. An event the journal refuses is a bug of the
// Conductor: the ticket waits for a person. Any other error leaves the ticket
// where it is, for the next tick to try again: once every step has ended, the
// tick throws TickError, with what it did all the same. With the global brake
// on, a tick does nothing, and it is read again before each listing and each
// start, so a brake put on mid-tick starts nothing more; a ticket's
// own brake keeps the tick off that ticket alone. Each step sees its deps
// through braked(), so a brake put on mid-step stops it as a stale move would.
// A closing that did not end, on a ticket already closed and so off the
// listing, is taken up from the journal; one a person moved since is theirs. A
// ticket handed back while its agent's question is open is never launched
// again: an answer resumes the session that asked, and no answer puts it back
//. Nor is one handed back with the agent's commit on its branch: the
// comments since the Conductor's last one resume its session, and none puts
// it back (jhancarlosmj/conductor#31). A project with a budget of Actions
// minutes has them read once, as the tick starts, and every step shares that
// reading: with fewer left than the reserve, no pull request opens
// (jhancarlosmj/conductor#47, ADR 0015). As it starts, before any step, a tick
// removes the clones of the tickets a person closed with all their work on the
// base, and keeps the others (closed-clones.ts, jhancarlosmj/conductor#87).
import { ActionsMinutesGate, readActionsMinutes } from './actions-minutes.ts';
import { admitQueue, closingsOf, orphanOf, readSlots } from './admission.ts';
import { attempt, type AskingRecord, type ResumableRecord } from './attempt.ts';
import { Brake, BrakeError, braked } from './brake.ts';
import { close } from './close.ts';
import { cleanClosedClones, cleanupDidSomething } from './closed-clones.ts';
import { slotsOf } from './config.ts';
import type { TickDeps } from './deps.ts';
import { UnsafeGitDirError, type UnsafeKind } from './safe-git-dir.ts';
import { JournalInvariantError } from './journal.ts';
import type { HostSlots } from './host-slots.ts';
import {
  heldOf,
  hostSlotLock,
  MemoryLocks,
  slotLock,
  ticketLock,
  type Locks,
  type Release,
} from './lock.ts';
import {
  shortSha,
  TickError,
  TicketMoves,
  type Moved,
  type TickReport,
  type TickResult,
} from './moves.ts';
import { describeQuestion, type AnswerComment } from './question.ts';
import { rereadStepOf } from './ready-step.ts';
import { closingStepOf, conflictsOf, leftRunningOf, queueOf } from './tick-order.ts';
import { review } from './review.ts';
import { triage, triageDidSomething, type TriageReport } from './triage.ts';
import { isConflict, type LabelledState, type Ticket, type TicketSummary } from './ticket.ts';
import { ClosedTicketError, StaleMoveError, type Untouched } from './tracker.ts';

export type { TickDeps } from './deps.ts';
export type { TickReport, TickResult } from './moves.ts';
export { TickError } from './moves.ts';

/**
 * Runs one ticket's steps on deps that check the brake before each write. A
 * move a person overtook, or a brake, ends them without failing the tick.
 */
type Guard = (ticket: number, step: (deps: TickDeps) => Promise<TickResult>) => Promise<TickResult>;

/** Runs `use` holding the ticket's lock, or does nothing when another tick holds it. */
type WithTicketLock = (number: number, use: () => Promise<TickResult>) => Promise<TickResult>;

/** How long a tick whose steps still go on waits before it lists the tickets again. */
export const RELIST_AFTER_MS = 3 * 60_000;

export interface TickOptions {
  /** The wait between listings while steps go on: RELIST_AFTER_MS unless a test shortens it. */
  readonly relistAfterMs?: number;
}

export const tick = async (given: TickDeps, options: TickOptions = {}): Promise<TickReport> => {
  const brake = new Brake(given.tracker, given.config.pinnedIssue);
  if (await brake.global()) return { moved: [], paused: true };
  // Read once, as the tick starts, and shared by every step (jhancarlosmj/conductor#47).
  // A gate the caller passed is never this tick's reading.
  const rest: { -readonly [K in keyof TickDeps]: TickDeps[K] } = { ...given };
  delete rest.actionsMinutes;
  const gate = await actionsMinutesGate(rest);
  const deps: TickDeps = gate ? { ...rest, actionsMinutes: gate } : rest;

  // Beside the tickets, holding no slot (jhancarlosmj/conductor#57).
  const triaging = runTriage(deps, brake);
  const locks = deps.locks ?? new MemoryLocks();
  // As the tick starts, before any step: the clones of tickets a person closed
  // (jhancarlosmj/conductor#87). It never throws, and fails no tick.
  const cleanup = deps.closedClones
    ? await cleanClosedClones(deps.tracker, deps.journal, deps.closedClones, brake, locks)
    : null;

  const untouched: Untouched[] = [];
  const closed: number[] = [];
  const brakedTickets: number[] = [];
  const { moved, errors } = await runTick(
    deps,
    locks,
    async (ticket, step) => {
      try {
        return await step(braked(deps, brake, ticket));
      } catch (error) {
        if (error instanceof BrakeError) {
          brakedTickets.push(ticket);
          return { ticket: null };
        }
        if (error instanceof ClosedTicketError) {
          closed.push(error.ticket);
          return { ticket: null };
        }
        if (!(error instanceof StaleMoveError)) throw error;
        untouched.push({ ticket: error.ticket, expected: error.expected, found: error.found });
        return { ticket: null };
      }
    },
    () => brake.global(),
    options.relistAfterMs ?? RELIST_AFTER_MS,
  );
  const triaged = await triaging;
  const report: TickReport = {
    moved,
    ...(untouched.length ? { untouched } : {}),
    ...(closed.length ? { closed } : {}),
    ...(brakedTickets.length ? { braked: brakedTickets } : {}),
    ...(gate ? { actionsMinutes: gate.reading } : {}),
    ...(gate?.held().length ? { heldForMinutes: gate.held() } : {}),
    ...(triaged && triageDidSomething(triaged) ? { triage: triaged } : {}),
    ...(cleanup && cleanupDidSomething(cleanup) ? { cleanup } : {}),
  };
  if (errors.length) throw new TickError(errors, report);
  return report;
};

/**
 * What the tick's triage did, when it has what to triage with. The triage
 * never throws: an issue list or a triage journal it could not read fails no
 * ticket and not the tick; the report says why, and the next tick tries again.
 */
const runTriage = async (deps: TickDeps, brake: Brake): Promise<TriageReport | null> =>
  deps.triage ? triage(deps, deps.triage, brake) : null;

/**
 * The Actions minutes of this month, read once for the whole tick, when the project has a
 * budget of them and the tick a place to read them; null otherwise, and nothing is held.
 */
const actionsMinutesGate = async (deps: TickDeps): Promise<ActionsMinutesGate | null> => {
  const { config, actionsUsage } = deps;
  if (!config.actionsMinutes || !actionsUsage) return null;
  return new ActionsMinutesGate(
    await readActionsMinutes(actionsUsage, config.actionsMinutes, new Date()),
  );
};

/**
 * The tickets the tick's steps moved, in the order it took them, and the
 * errors of its steps and of the listings after the first.
 */
const runTick = async (
  deps: TickDeps,
  locks: Locks,
  guard: Guard,
  globalBrake: () => Promise<boolean>,
  relistAfterMs: number,
): Promise<{ moved: Moved[]; errors: unknown[] }> => {
  const { config, tracker } = deps;
  /** The project's locks and, with a host cap, the host's, read without taking any. */
  const held = heldOf(locks);
  const host = deps.hostSlots && { cap: deps.hostSlots.cap, held: heldOf(deps.hostSlots.locks) };

  const withTicketLock: WithTicketLock = async (number, use) => {
    const release = await locks.take(ticketLock(number));
    if (!release) return { ticket: null };
    try {
      return await movingRefusedToDecision(deps, guard, number, use);
    } finally {
      await release();
    }
  };

  /**
   * The tickets of a listing the tick may work, in the order it takes them,
   * once each ticket with two state labels has gone to a person. A ticket
   * under its own brake is not the tick's to touch.
   */
  const queueAfterConflicts = async (
    listed: readonly TicketSummary[],
  ): Promise<TicketSummary[]> => {
    for (const { number, state } of conflictsOf(listed)) {
      await toPersonForConflict(number, state, withTicketLock, guard);
    }
    return queueOf(listed, config.readyLabel);
  };

  const listed = await tracker.listLabelled(config.readyLabel);
  let queue = await queueAfterConflicts(listed);

  // Held by a live tick, a ticket in agent:queued or agent:running is that
  // tick's run. Once its lock is free, it is read again, and it is an orphan
  // only if it is still where the listing saw it (orphanOf): a tick that held
  // it may have moved it since. Only the first listing looks for them, and
  // for closings left unfinished: both are what a tick that died left, and a
  // step of this tick that fails is this tick's error, never an interrupted run.
  for (const orphan of leftRunningOf(listed)) {
    await withTicketLock(orphan.number, async () => {
      if (orphanOf(orphan, await tracker.get(orphan.number)) === 'gone') return { ticket: null };
      return guard(orphan.number, (scoped) =>
        new TicketMoves(scoped, orphan.number, orphan.state).to(
          'needs-decision',
          `La ejecución anterior del Conductor se interrumpió con el ticket en \`${orphan.state}\`.`,
        ),
      );
    });
  }

  await finishClosings(deps, listed, withTicketLock, guard);

  const steps: Promise<TickResult>[] = [];
  /** What failed outside the steps: taking a slot, or reading the brake before a start. */
  const failures: unknown[] = [];
  /** The listings after the first that failed: the first error of each message, and how often. */
  const failedListings = new Map<string, { first: unknown; times: number }>();
  /** This tick's steps still going, each settled without throwing. */
  const going = new Set<Promise<unknown>>();
  /** The tickets a step of this tick has worked. */
  const worked = new Set<number>();
  /** Whether a step started since the last listing. */
  let startedSinceListing = false;

  /**
   * Start the tickets of `waiting` that admission takes with the slots free
   * now, in order, and return those left for a slot. One another tick, or a
   * step of this one, holds is passed over: it spends no slot. A ticket whose
   * lock another process took first counts as held, and admission is asked
   * again for the rest; a slot another took first leaves the rest waiting.
   * With the global brake on, nothing starts and the queue is dropped: the
   * next listing reads the brake again.
   */
  const fill = async (waiting: readonly TicketSummary[]): Promise<TicketSummary[]> => {
    let rest = waiting;
    /** Whether the brake was read already for the first ticket of `rest`. */
    let brakeRead = false;
    admitting: while (rest.length) {
      const entries = await admitQueue(rest, held, await readSlots(slotsOf(config), held, host));
      for (const [at, { does, summary }] of entries.entries()) {
        if (!(at === 0 && brakeRead) && (await globalBrake())) return [];
        brakeRead = false;
        if (does === 'held') continue;
        if (does !== 'take') {
          if (at === 0) return [...rest];
          // The slots were read before the tickets ahead of it: a step may
          // have freed one since, so admission reads them again for the rest.
          rest = rest.slice(at);
          brakeRead = true;
          continue admitting;
        }
        const release = await locks.take(ticketLock(summary.number));
        if (!release) {
          rest = rest.slice(at + 1);
          continue admitting;
        }
        let slot: Release | null;
        try {
          slot = await takeSlots(locks, slotsOf(config), deps.hostSlots);
        } catch (error) {
          await release();
          throw error;
        }
        if (!slot) {
          await release();
          return rest.slice(at);
        }
        const freeSlot = slot;
        const running = movingRefusedToDecision(deps, guard, summary.number, () =>
          step(deps, summary, guard),
        ).finally(() => releaseEach(release, freeSlot));
        steps.push(running);
        worked.add(summary.number);
        startedSinceListing = true;
        const leave = (): void => void going.delete(settled);
        const settled: Promise<void> = running.then(leave, leave);
        going.add(settled);
      }
      return [];
    }
    return [];
  };

  /**
   * The queue of a new listing, empty with the global brake on, or null when
   * the brake or the listing could not be read: the steps go on, and the next
   * listing tries again.
   */
  const relist = async (): Promise<TicketSummary[] | null> => {
    startedSinceListing = false;
    try {
      if (await globalBrake()) return [];
      return await queueAfterConflicts(await tracker.listLabelled(config.readyLabel));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const seen = failedListings.get(message);
      if (seen) seen.times++;
      else failedListings.set(message, { first: error, times: 1 });
      return null;
    }
  };

  // A slot a step frees goes to the next ticket in the queue. While steps go
  // on, the tickets are listed again every relistAfterMs, and the new queue
  // replaces the old: a ticket that reached agent:review or became ready
  // meanwhile is not left for the next tick, which launchd starts only once
  // this one ends. Once no step goes on, a tick that started one since its
  // last listing lists once more, and ends if that listing starts nothing.
  // That last listing passes over the tickets this tick has worked, which are
  // the next tick's: a ticket whose checks are pending would otherwise start a
  // verdict that ends at once, again and again, and the tick would never end.
  let listedAt = Date.now();
  try {
    for (;;) {
      queue = await fill(queue);
      if (!going.size) {
        if (!startedSinceListing) break;
        const last = (await relist()) ?? [];
        listedAt = Date.now();
        queue = last.filter((summary) => !worked.has(summary.number));
        continue;
      }
      let timer: NodeJS.Timeout | undefined;
      const due = new Promise<'relist'>((resolve) => {
        timer = setTimeout(
          () => resolve('relist'),
          Math.max(0, listedAt + relistAfterMs - Date.now()),
        );
      });
      const woke = await Promise.race([...going, due]);
      clearTimeout(timer);
      if (woke !== 'relist') continue;
      queue = (await relist()) ?? queue;
      listedAt = Date.now();
    }
  } catch (error) {
    // Nothing more starts, and the steps going still end before the tick fails.
    failures.push(error);
  }

  // Every step ends before an error fails the tick: none is left half done.
  const results = await Promise.allSettled(steps);
  return {
    moved: results.flatMap((result) =>
      result.status === 'fulfilled' && result.value.ticket !== null
        ? [{ ticket: result.value.ticket, state: result.value.state }]
        : [],
    ),
    errors: [
      ...results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason as unknown] : [],
      ),
      ...failures,
      ...[...failedListings].map(([message, { first, times }]) =>
        times === 1
          ? first
          : new Error(`${message} (${times} listings failed alike)`, { cause: first }),
      ),
    ],
  };
};

/** One of `cap` slots named by `name`, or null when every one is held. */
const takeSlot = async (
  locks: Locks,
  cap: number,
  name: (slot: number) => string,
): Promise<Release | null> => {
  for (let slot = 0; slot < cap; slot++) {
    const release = await locks.take(name(slot));
    if (release) return release;
  }
  return null;
};

/**
 * One of the project's `cap` slots and then, when the host has a cap, one of
 * the host's, always in that order after the ticket's lock, so no two ticks
 * wait on each other (jhancarlosmj/conductor#51). A host slot goes only to a
 * ticket that has its project's, so a tick whose project is full never holds
 * one, not even for a moment, that another project's tick could take. Null
 * when either is full; then, and when taking one throws, the slot already
 * taken is let go. With no host cap, the project's slot is taken just as it
 * was before the host had one.
 */
const takeSlots = (
  locks: Locks,
  cap: number,
  host: HostSlots | undefined,
): Promise<Release | null> =>
  host ? takeProjectThenHostSlot(locks, cap, host) : takeSlot(locks, cap, slotLock);

const takeProjectThenHostSlot = async (
  locks: Locks,
  cap: number,
  host: HostSlots,
): Promise<Release | null> => {
  const projectSlot = await takeSlot(locks, cap, slotLock);
  if (!projectSlot) return null;
  let hostSlot: Release | null;
  try {
    hostSlot = await takeSlot(host.locks, host.cap, hostSlotLock);
  } catch (error) {
    await projectSlot();
    throw error;
  }
  if (!hostSlot) {
    await projectSlot();
    return null;
  }
  const taken = hostSlot;
  return () => releaseEach(taken, projectSlot);
};

/**
 * Let go of every lock in `releases`, in order, each one even when letting go
 * of another throws, so a lock that does not answer keeps no other held. The
 * first error is thrown once all have been tried.
 */
const releaseEach = async (...releases: Release[]): Promise<void> => {
  const errors: unknown[] = [];
  for (const release of releases) {
    try {
      await release();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw errors[0];
};

/** What a git dir holds that git never makes, as the ticket's comment says it. */
const UNSAFE_IN_SPANISH: Record<UnsafeKind, string> = {
  link: 'un enlace simbólico',
  fifo: 'un FIFO, en el que git esperaría para siempre',
  socket: 'un socket',
  device: 'un dispositivo',
  alternates: 'una lista de otros repositorios de los que leer objetos',
  commondir: 'el nombre de otro directorio de git que leer como si fuera este',
  modules: 'directorios de git de submódulos, que el clon de una ejecución nunca tiene',
  closed:
    'una carpeta que no puedo listar o en la que no puedo entrar, y que puede esconder un enlace',
  refused: 'algo que no es un archivo ni una carpeta normal, o que lleva a otro repositorio',
};

/** The UnsafeGitDirError `error` is, or was caused by, if any. */
const unsafeGitDir = (error: unknown): UnsafeGitDirError | null => {
  for (let at = error; at instanceof Error; at = at.cause) {
    if (at instanceof UnsafeGitDirError) return at;
  }
  return null;
};

/** Move `ticket` to needs-decision saying `why`, unless it is there already. */
const toDecision = async (
  deps: TickDeps,
  guard: Guard,
  ticket: number,
  why: string,
): Promise<TickResult> => {
  const { state } = await deps.tracker.get(ticket);
  if (state === 'needs-decision') return { ticket, state };
  return guard(ticket, (scoped) =>
    new TicketMoves(scoped, ticket, state).to('needs-decision', why),
  );
};

/**
 * Run the work on `ticket`, moving the ticket to needs-decision when the
 * journal refuses one of its events, or when a git dir a sandbox shares holds
 * a link, on which the Conductor runs no git command (safe-git-dir.ts).
 */
const movingRefusedToDecision = async (
  deps: TickDeps,
  guard: Guard,
  ticket: number,
  use: () => Promise<TickResult>,
): Promise<TickResult> => {
  try {
    return await use();
  } catch (error) {
    if (error instanceof JournalInvariantError) {
      return await toDecision(
        deps,
        guard,
        error.ticket,
        `El diario local rechazó un evento \`${error.event.type}\`: ${error.invariant}. Es un fallo del Conductor, no del agente, así que paro aquí.`,
      );
    }
    const unsafe = unsafeGitDir(error);
    if (!unsafe) throw error;
    return await toDecision(
      deps,
      guard,
      ticket,
      `\`${unsafe.path}\` es ${UNSAFE_IN_SPANISH[unsafe.kind]}, que git nunca crea y que solo un agente pudo dejar ahí. No ejecuto ningún comando de git en ese clon hasta que una persona lo quite.`,
    );
  }
};

/**
 * Take up each closing the journal holds unfinished on a ticket off the
 * listing (closingsOf), which the tracker closed. Still in agent:review, the
 * closing goes on; in agent:done, a tick before the end event finished it;
 * anywhere else, a person moved it, and it is theirs (closingStepOf). The
 * record and the ticket are read again under the ticket's lock: another tick
 * may have finished the closing meanwhile, or a person moved the ticket.
 */
const finishClosings = async (
  deps: TickDeps,
  listed: readonly TicketSummary[],
  withTicketLock: WithTicketLock,
  guard: Guard,
): Promise<void> => {
  const { tracker, journal } = deps;
  for (const number of closingsOf(listed, await journal.unfinished())) {
    await withTicketLock(number, async () => {
      const record = await journal.read(number);
      if (!record || record.finished) return { ticket: null };
      const ticket = await tracker.get(number);
      const next = closingStepOf(ticket);
      if (next === 'braked') return { ticket: null };
      if (next === 'finish-closing') {
        return guard(number, (scoped) =>
          close(scoped, new TicketMoves(scoped, number, 'agent:review'), ticket, record),
        );
      }
      await journal.record(number, { type: next === 'records-done' ? 'done' : 'handed-over' });
      return { ticket: null };
    });
  }
};

/** Move the ticket `number`, whose state is `state`, with two state labels, to a person. */
const toPersonForConflict = async (
  number: number,
  state: LabelledState,
  withTicketLock: WithTicketLock,
  guard: Guard,
): Promise<void> => {
  if (!isConflict(state)) return;
  const labels = state.conflict.map((label) => `\`${label}\``).join(', ');
  await withTicketLock(number, () =>
    guard(number, (scoped) =>
      new TicketMoves(scoped, number, state).to(
        'needs-decision',
        `El ticket tenía varias etiquetas de estado a la vez (${labels}): dejo solo \`needs-decision\` hasta que una persona decida.`,
      ),
    ),
  );
};

/** Give the verdict on a ticket in review, or take up a ready one. */
const step = async (deps: TickDeps, summary: TicketSummary, guard: Guard): Promise<TickResult> => {
  const { config, tracker } = deps;
  if (summary.state === 'agent:review') {
    return guard(summary.number, (scoped) => review(scoped, summary.number));
  }

  // Read it again in full: the listing may be stale by now. The same
  // decision a dry run reports (ready-step.ts).
  const ticket = await tracker.get(summary.number);
  const next = rereadStepOf(
    ticket,
    await deps.journal.read(ticket.number),
    config.readyLabel,
    config.trustedAuthors,
  );
  const moves = (scoped: TickDeps) => new TicketMoves(scoped, ticket.number, null);
  switch (next.kind) {
    case 'not-ready':
      return { ticket: null };
    // A person closed it since the listing: no step starts, and the report
    // names it, as when a move finds it closed (jhancarlosmj/conductor#54).
    case 'closed':
      return guard(ticket.number, async () => {
        throw new ClosedTicketError(ticket.number);
      });
    // Merged before a person handed it back: only the closing is left, never a launch.
    case 'closing':
      return guard(ticket.number, (scoped) => close(scoped, moves(scoped), ticket, next.record));
    // Handed back with the agent's question open: only its answer goes on.
    case 'answer':
      return guard(ticket.number, (scoped) =>
        takeUpQuestion(scoped, moves(scoped), ticket, next.record, next.answer),
      );
    case 'no-answer':
      return guard(ticket.number, (scoped) =>
        moves(scoped).to('needs-decision', noAnswer(next.record)),
      );
    // Handed back with the agent's commit on its branch: the session goes on, never a new launch.
    case 'hand-back':
      return guard(ticket.number, (scoped) =>
        takeUpHandBack(scoped, moves(scoped), ticket, next.record, next.answer),
      );
    case 'no-hand-back-comments':
      return guard(ticket.number, (scoped) =>
        moves(scoped).to('needs-decision', noHandBackComments(next.record)),
      );
    case 'launch':
      return guard(ticket.number, (scoped) =>
        attempt(scoped, {
          ticket,
          moves: moves(scoped),
          queueReason: 'En cola para un agente.',
          kind: 'launch',
        }),
      );
  }
};

/** Why a ticket handed back with the agent's commit and no comment waits again. */
const noHandBackComments = (record: ResumableRecord) =>
  `Sin comentarios: la rama \`${record.branch}\` tiene el commit \`${shortSha(record.sha)}\` del agente, así que no lo lanzo de nuevo desde la base. Escribe en un comentario qué quieres, una pregunta o cómo seguir, y quita la etiqueta: reanudo su sesión con él.`;

/**
 * A person handed back a ticket whose branch holds the agent's commit, with
 * no question open (jhancarlosmj/conductor#31). Their comments since the
 * agent's last run, `answer`, resume its session, as an answer does.
 */
const takeUpHandBack = async (
  deps: TickDeps,
  moves: TicketMoves,
  ticket: Ticket,
  record: ResumableRecord,
  answer: readonly AnswerComment[],
): Promise<TickResult> =>
  attempt(deps, {
    ticket,
    moves,
    queueReason:
      'Una persona devolvió el ticket con comentarios: reanudo la sesión del agente con ellos.',
    kind: 'hand-back',
    record,
    answer,
  });

/**
 * Why a ticket handed back without an answer to its question waits again. It
 * repeats the question: a tick that died before posting it, or a person who
 * moved the ticket first, may have left it recorded but never posted.
 */
const noAnswer = (record: AskingRecord) =>
  `Sin respuesta: contesta y quita la etiqueta. La pregunta del agente sigue abierta, y quitar la etiqueta sin contestar no es un sí.\n\n${describeQuestion(record.question)}`;

/**
 * The ticket was handed back with the agent's question open, and `answer`
 * answers it: the session that asked resumes with it.
 */
const takeUpQuestion = async (
  deps: TickDeps,
  moves: TicketMoves,
  ticket: Ticket,
  record: AskingRecord,
  answer: readonly AnswerComment[],
): Promise<TickResult> =>
  attempt(deps, {
    ticket,
    moves,
    queueReason: 'La pregunta del agente tiene respuesta: reanudo su sesión con ella.',
    kind: 'answer',
    record,
    answer,
  });
