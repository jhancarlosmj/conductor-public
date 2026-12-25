// The tick log reader of the Conductor panel (jhancarlosmj/conductor#3).
import { assert, test } from 'orca/testing';
import { readTickLog } from './tick-log.ts';

const ENDED = /^--- Tick ended: (\S+) ---$/;
const ended = (at: string) => `--- Tick ended: ${at} ---`;

test('the latest summary is what follows the last line that ends a tick', () => {
  const log = [
    ended('2026-12-21T12:00:00.000Z'),
    'webapp: no ready ticket',
    '[#41] Started on branch agent/41-x',
    '  tail -f ../logs/agent-41-x--41.log',
    ended('2026-12-21T12:05:00.000Z'),
    'webapp: #41 → agent:review',
    'webapp: #42 → needs-decision',
    '',
  ].join('\n');
  assert.deepEqual(readTickLog(log, 'webapp: ', ENDED), {
    summary: ['webapp: #41 → agent:review', 'webapp: #42 → needs-decision'],
    progress: [],
    endedAt: Date.parse('2026-12-21T12:05:00.000Z'),
  });
});

test('ticks that found nothing show one line, however many ran', () => {
  const idle = Array.from({ length: 500 }, (_, minute) => [
    ended(`2026-12-21T12:${String(minute % 60).padStart(2, '0')}:00.000Z`),
    'webapp: no ready ticket',
  ]).flat();
  assert.deepEqual(readTickLog(idle.join('\n'), 'webapp: ', ENDED), {
    summary: ['webapp: no ready ticket'],
    progress: [],
    endedAt: Date.parse('2026-12-21T12:19:00.000Z'),
  });
});

test('what follows the summary is a tick still at work', () => {
  const log = `${ended('2026-12-21T12:00:00.000Z')}\nwebapp: no ready ticket\n[#7] Started on branch agent/7-y\n`;
  assert.deepEqual(readTickLog(log, 'webapp: ', ENDED), {
    summary: ['webapp: no ready ticket'],
    progress: ['[#7] Started on branch agent/7-y'],
    endedAt: Date.parse('2026-12-21T12:00:00.000Z'),
  });
});

test('a log from before ticks said when they ended shows only its last few summary lines', () => {
  const log = Array.from({ length: 173 }, () => 'webapp: no ready ticket');
  log.push('webapp: #50 → needs-decision');
  const { summary, progress, endedAt } = readTickLog(log.join('\n'), 'webapp: ', ENDED);
  assert.equal(endedAt, null);
  assert.equal(summary.length, 10);
  assert.equal(summary.at(-1), 'webapp: #50 → needs-decision');
  assert.deepEqual(progress, []);
});

test('another project of the same prefix is not a summary', () => {
  assert.deepEqual(readTickLog('webappx: no ready ticket', 'webapp: ', ENDED), {
    summary: [],
    progress: ['webappx: no ready ticket'],
    endedAt: null,
  });
  assert.deepEqual(readTickLog('', 'webapp: ', ENDED), {
    summary: [],
    progress: [],
    endedAt: null,
  });
});

test('the latest tick ended when its last line that ends a tick says, whatever progress follows (jhancarlosmj/conductor#35)', () => {
  const log = [
    ended('2026-12-21T12:00:00.000Z'),
    'webapp: no ready ticket',
    ended('2026-12-21T12:05:00.000Z'),
    'webapp: #41 → agent:review',
    '[#42] Started on branch agent/42-x',
    '[#42] Agent wrote a commit',
  ].join('\n');
  assert.equal(readTickLog(log, 'webapp: ', ENDED).endedAt, Date.parse('2026-12-21T12:05:00.000Z'));
  // A line that ends a tick with a time no clock gives says nothing of when.
  assert.equal(readTickLog(ended('yesterday'), 'webapp: ', ENDED).endedAt, null);
});
