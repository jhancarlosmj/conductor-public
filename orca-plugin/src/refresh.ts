// How the Conductor panel (jhancarlosmj/conductor#3) reads the board again: each read
// asks the tracker several times, so the requests that come close together fold into
// one, no two reads overlap, and the board is also read on a fixed beat, so a brake or a
// label a person sets between two ticks shows without waiting for the next tick.
import { wait } from './wait.ts';

export interface RefresherOptions {
  readonly load: () => Promise<void>;
  /** How long a request waits for others to fold into it. */
  readonly debounceMs: number;
  /** The beat of the reads nobody asked for. */
  readonly everyMs: number;
  /** Ends the beat and every pending request. */
  readonly signal: AbortSignal;
}

export interface Refresher {
  /** Read soon: requests within `debounceMs` of each other make one read. */
  request(): void;
  /** Read now, or right after the read that is running. */
  now(): Promise<void>;
}

export const refresher = ({ load, debounceMs, everyMs, signal }: RefresherOptions): Refresher => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | null = null;
  let again = false;

  const now = async (): Promise<void> => {
    clearTimeout(timer);
    if (signal.aborted) return;
    if (running) {
      again = true;
      return running;
    }
    running = load().finally(() => {
      running = null;
      if (again) {
        again = false;
        void now();
      }
    });
    return running;
  };

  const request = () => {
    clearTimeout(timer);
    if (!signal.aborted) timer = setTimeout(() => void now(), debounceMs);
  };
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });

  void (async () => {
    while (!signal.aborted) {
      await wait(everyMs, signal);
      if (!signal.aborted) request();
    }
  })();

  return { request, now };
};
