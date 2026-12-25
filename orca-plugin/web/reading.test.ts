// How the parity test reads the page's controls (web/reading.ts): an `input` is a text box
// only for the types Orca's Input has, so another kind of `input` is never read as one.
import { assert, test } from 'orca/testing';
import { hostControls, hostReading, roleOf } from './reading.ts';
import type { HostElement } from './render.ts';

const input = (attrs: HostElement['attrs']): HostElement => ({
  tag: 'input',
  key: undefined,
  attrs: { 'aria-label': 'Campo', value: 'dentro', ...attrs },
  on: {},
  children: [],
});

test('an input of one of Input’s types is a text box, and reads what it holds', () => {
  for (const type of [undefined, 'text', 'search', 'password']) {
    const box = input(type === undefined ? {} : { type });
    assert.equal(roleOf(box), 'textbox', String(type));
    assert.equal(hostReading([box]), 'dentro', String(type));
  }
});

test('an input of any other type is no text box, and its value is not read as text', () => {
  assert.equal(roleOf(input({ type: 'checkbox' })), 'checkbox');
  for (const type of ['range', 'hidden', 'number', 'file']) {
    assert.notEqual(roleOf(input({ type })), 'textbox', type);
    assert.equal(hostReading([input({ type })]), '', type);
    assert.deepEqual(hostControls([input({ type })]), [], type);
  }
});
