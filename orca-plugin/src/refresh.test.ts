// The board's refresher in the Conductor panel (jhancarlosmj/conductor#3).
import { assert, test } from 'orca/testing';
import { refresher } from './refresh.ts';
import { wait } from './wait.ts';

const counting = (ms = 0) => {
  let reads = 0;
  let overlapping = 0;
  let open = 0;
  const load = async () => {
    reads++;
    open++;
    overlapping = Math.max(overlapping, open);
    await wait(ms);
    open--;
  };
  return { load, reads: () => reads, overlapping: () => overlapping };
};

test('requests close together make one read', async () => {
  const controller = new AbortController();
  const board = counting();
  const refresh = refresher({
    load: board.load,
    debounceMs: 30,
    everyMs: 60_000,
    signal: controller.signal,
  });
  for (let index = 0; index < 5; index++) refresh.request();
  await wait(80);
  assert.equal(board.reads(), 1);
  controller.abort();
});

test('no two reads overlap: one asked during a read follows it, once', async () => {
  const controller = new AbortController();
  const board = counting(40);
  const refresh = refresher({
    load: board.load,
    debounceMs: 1,
    everyMs: 60_000,
    signal: controller.signal,
  });
  const first = refresh.now();
  void refresh.now();
  void refresh.now();
  await first;
  await wait(80);
  assert.equal(board.reads(), 2);
  assert.equal(board.overlapping(), 1);
  controller.abort();
});

test('the board is read on a beat, and the beat ends with the panel', async () => {
  const controller = new AbortController();
  const board = counting();
  refresher({ load: board.load, debounceMs: 1, everyMs: 20, signal: controller.signal });
  await wait(110);
  const beats = board.reads();
  assert.ok(beats >= 3, `${beats} reads`);
  controller.abort();
  await wait(60);
  assert.equal(board.reads(), beats);
});
