// When the panel says the Conductor has stopped (jhancarlosmj/conductor#47): a Conductor
// with no tick while work waits must not look like one at rest.
import { assert, test } from 'orca/testing';
import { boardFixture, liveFixture } from './fixtures.ts';
import type { Board, Live } from './protocol.ts';
import { DEFAULT_TICK_INTERVAL_SECONDS, stallOf } from './stall.ts';

const ENDED = Date.parse('2026-12-22T09:00:00Z');
const minutes = (n: number) => n * 60_000;

/** The live view with its last tick ended at ENDED and no tick at work. */
const quiet = (launchd: Live['launchd'] = null): Live => {
  const live = liveFixture('');
  return {
    ...live,
    lastTick: live.lastTick && { ...live.lastTick, at: ENDED, running: false },
    launchd,
  };
};

/** A board whose only tickets wait for a person or are done. */
const atRest = (): Board => {
  const board = boardFixture();
  return {
    ...board,
    columns: board.columns.map((column) =>
      column.id === 'needs-decision' || column.id === 'agent:done'
        ? column
        : { ...column, cards: [] },
    ),
  };
};

test('two intervals with no tick and tickets waiting for the Conductor is a stall', () => {
  assert.equal(DEFAULT_TICK_INTERVAL_SECONDS, 300);
  assert.equal(stallOf(boardFixture(), quiet(), ENDED + minutes(10)), null);
  assert.deepEqual(stallOf(boardFixture(), quiet(), ENDED + minutes(11)), {
    kind: 'silent',
    at: ENDED,
    intervalSeconds: 300,
  });
});

test("the interval is launchd's when it gives one", () => {
  const job = {
    label: 'com.example.conductor.demo',
    loaded: true,
    intervalSeconds: 60,
    oldJob: false,
  };
  assert.deepEqual(stallOf(boardFixture(), quiet(job), ENDED + minutes(3)), {
    kind: 'silent',
    at: ENDED,
    intervalSeconds: 60,
  });
});

test('an old job loaded with no tick ever ended is a stall when tickets wait (jhancarlosmj/conductor#78)', () => {
  const job = {
    label: 'com.example.conductor.demo',
    loaded: true,
    intervalSeconds: 300,
    oldJob: true,
  };
  const live = quiet(job);
  const never = { kind: 'silent', at: null, intervalSeconds: 300 };
  const noEnd = { ...live, lastTick: live.lastTick && { ...live.lastTick, at: null } };
  assert.deepEqual(stallOf(boardFixture(), noEnd, ENDED), never);
  // Nor has it a log before launchd first runs it.
  assert.deepEqual(stallOf(boardFixture(), { ...live, lastTick: null }, ENDED), never);

  assert.equal(stallOf(atRest(), noEnd, ENDED), null);
  assert.equal(stallOf(boardFixture(true), noEnd, ENDED), null);
  assert.equal(
    stallOf(
      boardFixture(),
      { ...noEnd, lastTick: noEnd.lastTick && { ...noEnd.lastTick, running: true } },
      ENDED,
    ),
    null,
  );
  // A job that can tick may only be new.
  assert.equal(
    stallOf(boardFixture(), { ...noEnd, launchd: { ...job, oldJob: false } }, ENDED),
    null,
  );
});

test('no stall with nothing for the Conductor to do, with a tick at work, or with no tick read', () => {
  const late = ENDED + minutes(60);
  assert.equal(stallOf(atRest(), quiet(), late), null);
  const working = quiet();
  assert.equal(
    stallOf(
      boardFixture(),
      { ...working, lastTick: working.lastTick && { ...working.lastTick, running: true } },
      late,
    ),
    null,
  );
  assert.equal(
    stallOf(
      boardFixture(),
      { ...working, lastTick: working.lastTick && { ...working.lastTick, at: null } },
      late,
    ),
    null,
  );
  assert.equal(stallOf(null, quiet(), late), null);
});

test('a ticket under its own brake is no work for the Conductor', () => {
  const board = atRest();
  const braked = boardFixture().columns.find((column) => column.id === 'ready');
  const only = {
    ...board,
    columns: board.columns.map((column) =>
      column.id === 'ready'
        ? { ...column, cards: (braked?.cards ?? []).filter((card) => card.braked) }
        : column,
    ),
  };
  assert.equal(stallOf(only, quiet(), ENDED + minutes(60)), null);
});

test('a job launchd does not have is a stall at once, whether the board has work or not', () => {
  const job = {
    label: 'com.example.conductor.demo',
    loaded: false,
    intervalSeconds: null,
    oldJob: false,
  };
  const unloaded = { kind: 'unloaded', label: 'com.example.conductor.demo', braked: false };
  assert.deepEqual(stallOf(atRest(), quiet(job), ENDED), unloaded);
  assert.deepEqual(stallOf(boardFixture(), quiet(job), ENDED), unloaded);
});

test('with the global brake on, the Conductor is braked, not stopped', () => {
  const job = {
    label: 'com.example.conductor.demo',
    loaded: false,
    intervalSeconds: null,
    oldJob: false,
  };
  assert.equal(stallOf(boardFixture(true), quiet(), ENDED + minutes(60)), null);
  assert.deepEqual(stallOf(boardFixture(true), quiet(job), ENDED), {
    kind: 'unloaded',
    label: 'com.example.conductor.demo',
    braked: true,
  });
});
