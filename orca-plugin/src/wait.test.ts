// The waits of the Conductor panel (jhancarlosmj/conductor#3).
import { assert, test } from 'orca/testing';
import { wait } from './wait.ts';

/** A signal that counts the abort listeners still attached to it. */
const countingSignal = () => {
  const controller = new AbortController();
  const { signal } = controller;
  let listeners = 0;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((...args: Parameters<typeof add>) => {
    listeners++;
    add(...args);
  }) as typeof add;
  signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
    listeners--;
    remove(...args);
  }) as typeof remove;
  return { controller, signal, listeners: () => listeners };
};

test('a wait that ends on time leaves no listener on the signal', async () => {
  const counting = countingSignal();
  for (let index = 0; index < 5; index++) await wait(1, counting.signal);
  assert.equal(counting.listeners(), 0);
});

test('an abort ends the wait at once and leaves no listener', async () => {
  const counting = countingSignal();
  const started = Date.now();
  const waiting = wait(60_000, counting.signal);
  counting.controller.abort();
  await waiting;
  assert.ok(Date.now() - started < 1_000);
  assert.equal(counting.listeners(), 0);
  await wait(60_000, counting.signal);
});
