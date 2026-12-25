// What the worker of the Conductor panel (jhancarlosmj/conductor#3) answers for a small
// project, for the panel's tests and `orca plugin check`.
import type { Board, Card, Live, TicketDetail, TriageBoard } from './protocol.ts';

const card = (number: number, title: string, extra: Partial<Card> = {}): Card => ({
  number,
  title,
  url: `https://github.com/demo/conductor-demo/issues/${number}`,
  branch: `agent/${number}-ticket`,
  since: Date.parse('2026-12-13T09:00:00Z'),
  conflict: null,
  braked: false,
  blockedBy: [],
  blockersComplete: true,
  recordProblem: null,
  openQuestion: false,
  failures: 0,
  pullRequest: null,
  ...extra,
});

const conflict = card(17, 'Dos etiquetas de estado a la vez', {
  conflict: ['agent:review', 'needs-decision'],
});

/** The issues that wait for triage, as the demo's board lists them (jhancarlosmj/conductor#59). */
export const triageFixture = (readyLabel = 'ready-for-agent'): TriageBoard => ({
  labels: [
    { label: 'spec', name: 'spec' },
    { label: 'ready-for-human', name: 'ready-for-human' },
    { label: 'ready-for-agent', name: readyLabel },
    { label: 'needs-info', name: 'needs-info' },
  ],
  issues: [
    {
      number: 20,
      title: 'Una issue que espera triaje',
      url: 'https://github.com/demo/conductor-demo/issues/20',
      proposal: {
        label: 'needs-info',
        reason: 'Sería un ticket, pero no dice cómo se comprueba.',
        at: '2026-12-13T08:40:00.000Z',
      },
      proposalProblem: null,
    },
    {
      number: 21,
      title: 'Otra issue que espera triaje',
      url: 'https://github.com/demo/conductor-demo/issues/21',
      proposal: null,
      proposalProblem: null,
    },
  ],
});

export const boardFixture = (global = false): Board => ({
  project: 'demo',
  repo: 'demo/conductor-demo',
  brake: {
    global,
    pinnedIssue: { number: 1, url: 'https://github.com/demo/conductor-demo/issues/1' },
  },
  columns: [
    {
      id: 'ready',
      cards: [
        card(10, 'Un ticket listo'),
        card(19, 'Un ticket con su propio freno', { braked: true }),
      ],
    },
    { id: 'blocked', cards: [card(11, 'Un ticket listo pero bloqueado', { blockedBy: [9] })] },
    { id: 'agent:queued', cards: [card(12, 'Un ticket en cola')] },
    { id: 'agent:running', cards: [card(13, 'Un agente trabaja en este')] },
    {
      id: 'agent:review',
      cards: [
        card(14, 'Un ticket esperando los checks', {
          pullRequest: { number: 40, url: 'https://github.com/demo/conductor-demo/pull/40' },
        }),
        conflict,
      ],
    },
    {
      id: 'needs-decision',
      cards: [
        card(15, 'El agente tiene una pregunta', { openQuestion: true, failures: 2 }),
        conflict,
      ],
    },
    { id: 'agent:done', cards: [card(16, 'Un ticket fusionado y cerrado')] },
  ],
  triage: triageFixture(),
  readAt: Date.parse('2026-12-13T12:00:00Z'),
});

/** The sha a sandbox run's clone held as it started, in the fixtures. */
export const SHA_RUN = 'b1c2d3e4f5a60718293a4b5c6d7e8f9011223344';

export const liveFixture = (tail: string, version = 'v1', notes: string | null = null): Live => ({
  version,
  runs: [
    {
      ticket: 13,
      role: 'agent',
      reviewer: null,
      sha: SHA_RUN,
      log: 'agent-13-un-agente-trabaja-en-este--13.log',
      startedAt: '2026-12-13T09:05:00.000Z',
      updatedAt: Date.parse('2026-12-13T09:06:00Z'),
      sessionId: null,
      tail,
      notes,
    },
  ],
  slots: { used: 1, cap: 2 },
  hostSlots: null,
  lastTick: {
    at: Date.parse('2026-12-13T11:55:00Z'),
    running: true,
    summary: [{ text: 'demo: #12 → agent:queued', move: { ticket: 12, state: 'agent:queued' } }],
    progress: ['[#13] Started on branch agent/13-un-agente-trabaja-en-este'],
    actionsMinutes: null,
    heldForMinutes: [],
    actionsMinutesShort: false,
  },
  launchd: null,
  journals: { 14: 'j14', 15: 'j15' },
  codeChanged: false,
});

export const detailFixture: TicketDetail = {
  number: 15,
  url: 'https://github.com/demo/conductor-demo/issues/15',
  branch: 'agent/15-el-agente-tiene-una-pregunta',
  sessionId: 'session-15',
  pullRequest: null,
  failures: 2,
  maxFailures: 3,
  entries: [
    {
      at: '2026-12-13T09:00:00.000Z',
      type: 'attempt',
      title: 'Lanzamiento',
      tone: 'accent',
      sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9011223344',
      details: ['Terminó con la señal de fin.'],
      failures: 0,
    },
    {
      at: '2026-12-13T09:10:01.000Z',
      type: 'failure',
      title: 'Fallo 1 de 3',
      tone: 'danger',
      sha: null,
      details: ['El revisor dio STOP.'],
      failures: 1,
    },
    {
      at: null,
      type: 'question',
      title: 'Pregunta del agente',
      tone: 'warning',
      sha: null,
      details: ['¿El caso vacío muestra un aviso o nada?'],
      failures: 1,
    },
  ],
  problem: null,
  logs: [],
  issue: {
    ok: true,
    value: {
      title: 'El agente tiene una pregunta',
      state: 'needs-decision',
      conflict: null,
      decisionReason:
        'El agente pregunta: ¿El caso vacío muestra un aviso o nada?\n\n- Un aviso\n- Nada',
    },
  },
};

/**
 * Why a change to a protected path waits for a person, as the Conductor's comment says it
 * (`touchesProtected` in src/review.ts): the paths as a list of code, then the commands.
 */
export const PROTECTED_REASON = [
  'El cambio en `b1b2c3d4e5f6` toca rutas protegidas, que solo fusiona una persona:\n- `.github/workflows/ci.yml`\n- `conductor-policy.json`',
  'No subo la rama a origin ni abro la PR: los checks de GitHub ejecutan lo que trae la rama, así que súbela solo después de leer el cambio. Esta orden lo muestra en el host:\n\n```\nGIT_NO_REPLACE_OBJECTS=1 git -C ~/clone/.sandcastle/trusted diff c0ffee...b1b2c3\n```',
  'Y esta sube la rama `agent/15-el-agente-tiene-una-pregunta` desde el clon de confianza, para revisarla en una PR contra `main`:\n\n````\nGIT_NO_REPLACE_OBJECTS=1 git -C ~/clone/.sandcastle/trusted push origin b1b2c3:refs/heads/agent/15-el-agente-tiene-una-pregunta\n````',
].join('\n\n');
