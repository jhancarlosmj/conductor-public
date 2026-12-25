import { describe, expect, it } from 'vitest';
import { codeBlock, TicketMoves } from './moves.ts';
import { MemoryTracker } from './trackers/memory.ts';

describe('codeBlock', () => {
  it('fences text in three backticks', () => {
    expect(codeBlock('FAIL a.test.ts')).toBe('```\nFAIL a.test.ts\n```');
  });

  it('fences text with backticks inside in a longer fence, which they cannot close', () => {
    expect(codeBlock('a ```b``` and ````c````')).toBe('`````\na ```b``` and ````c````\n`````');
  });
});

describe('TicketMoves.noteForPerson (jhancarlosmj/conductor#41)', () => {
  const comments = (tracker: MemoryTracker) =>
    tracker.issue(5).comments.map((comment) => comment.body);

  it('closes the comment of a move to needs-decision with the note', async () => {
    const tracker = new MemoryTracker('conductor');
    tracker.add({ number: 5, labels: ['agent:review'] });
    const moves = new TicketMoves({ config: { notify: 'octo' }, tracker }, 5, 'agent:review');
    moves.noteForPerson('La copia no coincide.');

    await moves.to('needs-decision', 'El revisor no terminó.');

    expect(comments(tracker).at(-1)).toBe(
      '@octo\n\nEl revisor no terminó.\n\nLa copia no coincide.',
    );
  });

  it('drops the note on any other move, so the run it starts is judged anew', async () => {
    const tracker = new MemoryTracker('conductor');
    tracker.add({ number: 5, labels: ['agent:review'] });
    const moves = new TicketMoves({ config: { notify: 'octo' }, tracker }, 5, 'agent:review');
    moves.noteForPerson('La copia no coincide.');

    await moves.to('agent:queued', 'Reanudo.');
    await moves.to('agent:running', 'Lanzo.');
    await moves.to('needs-decision', 'El agente falló.');

    expect(comments(tracker).join('\n')).not.toContain('La copia no coincide.');
  });
});
