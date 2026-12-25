// Why a ticket waits for a decision, cut into the prose and the code the detail shows
// (jhancarlosmj/conductor#36).
import { assert, test } from 'orca/testing';
import { PROTECTED_REASON } from './fixtures.ts';
import { reasonParts } from './reason.ts';

test('a reason with no code is one part of Markdown (jhancarlosmj/conductor#36)', () => {
  assert.deepEqual(reasonParts('El agente pregunta:\n\n- Un aviso\n- Nada\n'), [
    { kind: 'markdown', text: 'El agente pregunta:\n\n- Un aviso\n- Nada' },
  ]);
});

test('the reason of a protected change gives its paths and each command as code (jhancarlosmj/conductor#36)', () => {
  assert.deepEqual(
    reasonParts(PROTECTED_REASON).map((part) => part.kind),
    ['markdown', 'code', 'markdown', 'code', 'markdown', 'code'],
  );
  assert.deepEqual(reasonParts(PROTECTED_REASON)[1], {
    kind: 'code',
    code: '.github/workflows/ci.yml\nconductor-policy.json',
  });
});

test('a fence closes only on one as long of the same mark, as Markdown reads it (jhancarlosmj/conductor#36)', () => {
  assert.deepEqual(reasonParts('Salida:\n\n````sh\n```\nno cierra\n````\nFin.'), [
    { kind: 'markdown', text: 'Salida:' },
    { kind: 'code', code: '```\nno cierra' },
    { kind: 'markdown', text: 'Fin.' },
  ]);
  assert.deepEqual(reasonParts('~~~\na\n```\n~~~'), [{ kind: 'code', code: 'a\n```' }]);
});

test('a fence left open runs to the end, as Markdown reads it (jhancarlosmj/conductor#36)', () => {
  assert.deepEqual(reasonParts('Corte:\n\n```\nlínea'), [
    { kind: 'markdown', text: 'Corte:' },
    { kind: 'code', code: 'línea' },
  ]);
});

test('a list with prose beside its code stays Markdown (jhancarlosmj/conductor#36)', () => {
  assert.deepEqual(reasonParts('- `a` falla\n- b'), [
    { kind: 'markdown', text: '- `a` falla\n- b' },
  ]);
});

test('a list that mixes a code item with a prose one stays one list of Markdown (jhancarlosmj/conductor#36)', () => {
  assert.deepEqual(reasonParts('Las rutas:\n- `a`\n- b'), [
    { kind: 'markdown', text: 'Las rutas:\n- `a`\n- b' },
  ]);
});

test('a fence indented four spaces does not close, and a backtick info does not open (jhancarlosmj/conductor#36)', () => {
  assert.deepEqual(reasonParts('```\nx\n    ```\ny\n```'), [
    { kind: 'code', code: 'x\n    ```\ny' },
  ]);
  assert.deepEqual(reasonParts('```a```\nb'), [{ kind: 'markdown', text: '```a```\nb' }]);
});
