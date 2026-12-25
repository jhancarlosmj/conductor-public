// The page's connection to `conductor panel` (ADR 0022). The address carries the token of
// that start and the project shown, so two tabs can show two projects and the server keeps
// no choice: choosing another project changes the address. Each request of the view is a
// `POST` to `request` with the token in `x-conductor-token`, answered with the same code
// Orca's worker runs. The live view, which Orca's worker answers through live.next, the
// server pushes by Server-Sent Events on `events`; an EventSource sends no headers, so its
// token goes in the stream's address. The README of the panel says the whole contract.
import type { AtomStorage, JsonValue } from './atoms.ts';
import { hostErrorCode } from './host-errors.ts';
import { hostError, type Connection } from './runtime.ts';

/** What the page needs of an EventSource. */
export type StreamLike = {
  addEventListener(type: 'live' | 'error', listener: (event: { data?: string }) => void): void;
  close(): void;
};

/** What the page reaches of the browser, so a test can stand in for it. */
export type PageEnvironment = {
  address(): URL;
  setAddress(next: URL): void;
  fetch(url: URL, init: RequestInit): Promise<Response>;
  openStream(url: string): StreamLike;
  storage: AtomStorage;
  locale: string;
};

/** What `POST request` answers: the handler's output, or why it failed, with Orca's codes. */
type RequestAnswer = { ok: true; output: JsonValue } | { ok: false; code: string; message: string };

/** What the worker's live.next answers, as each `live` event carries it. */
type LiveAnswer = { ok: true; value: { version: string } } | { ok: false; problem: string };

type Waiter = {
  after: string | null;
  resolve(answer: LiveAnswer): void;
  reject(error: unknown): void;
};

/** Whether `answer` is news to a view that last saw `after`. */
const isNews = (answer: LiveAnswer, after: string | null): boolean =>
  !answer.ok || answer.value.version !== after;

export function pageConnection(environment: PageEnvironment): Connection {
  const token = () => environment.address().searchParams.get('token') ?? '';
  const project = () => environment.address().searchParams.get('project') ?? '';
  /** The settings the view keeps that the address does not: they last while the page is open. */
  const session: Record<string, JsonValue> = {};

  let stream: StreamLike | null = null;
  let latest: LiveAnswer | null = null;
  const waiters = new Set<Waiter>();

  const answerWaiters = () => {
    if (!latest) return;
    for (const waiter of [...waiters]) {
      if (!isNews(latest, waiter.after)) continue;
      waiters.delete(waiter);
      waiter.resolve(latest);
    }
  };

  const follow = () => {
    if (stream) return;
    const url = new URL('events', environment.address());
    url.search = new URLSearchParams({ token: token(), project: project() }).toString();
    const opened = environment.openStream(url.href);
    stream = opened;
    opened.addEventListener('live', (event) => {
      if (stream !== opened) return;
      try {
        latest = JSON.parse(event.data ?? '') as LiveAnswer;
      } catch {
        return;
      }
      answerWaiters();
    });
    // The EventSource tries again by itself; the view, told the worker is unavailable, asks
    // again a second later.
    opened.addEventListener('error', () => {
      if (stream !== opened) return;
      for (const waiter of [...waiters]) {
        waiters.delete(waiter);
        waiter.reject(hostError('unavailable', 'conductor panel no responde: ¿sigue en marcha?'));
      }
    });
  };

  const unfollow = () => {
    stream?.close();
    stream = null;
    latest = null;
  };

  const liveNext = (input: JsonValue | undefined, signal: AbortSignal): Promise<JsonValue> => {
    const after = ((input as { after?: string | null } | null)?.after ?? null) as string | null;
    follow();
    if (latest && isNews(latest, after)) return Promise.resolve(latest as JsonValue);
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { after, resolve: (answer) => resolve(answer as JsonValue), reject };
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      waiters.add(waiter);
      signal.addEventListener('abort', () => {
        if (waiters.delete(waiter)) reject(signal.reason);
      });
    });
  };

  const post = async (name: string, input: JsonValue | undefined, signal: AbortSignal) => {
    let response: Response;
    try {
      response = await environment.fetch(new URL('request', environment.address()), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-conductor-token': token() },
        body: JSON.stringify({ name, input: input ?? null, project: project() }),
        signal,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw hostError('unavailable', 'conductor panel no responde: ¿sigue en marcha?');
    }
    const answer = (await response.json().catch(() => null)) as RequestAnswer | null;
    if (!answer) throw hostError('unavailable', `conductor panel respondió ${response.status}`);
    // A code Orca does not know is action_failed, as Orca's host treats it.
    if (!answer.ok) throw hostError(hostErrorCode(answer.code), answer.message);
    return answer.output;
  };

  return {
    request: (name, input, signal) =>
      name === 'live.next' ? liveNext(input, signal) : post(name, input, signal),
    async readSettings() {
      return { ...session, projectConfig: project() };
    },
    async writeSetting(key, value) {
      if (key !== 'projectConfig') {
        session[key] = value;
        return;
      }
      if (String(value ?? '') === project()) return;
      const next = new URL(environment.address());
      if (value === '' || value === null) next.searchParams.delete('project');
      else next.searchParams.set('project', String(value));
      environment.setAddress(next);
      // The live view is the project's: the next wait follows the new project's stream.
      unfollow();
    },
    storage: environment.storage,
    locale: environment.locale,
  };
}
