// Runs the panel's view on the web page (ADR 0022) as Orca runs it: `setup(ctx)` once, after
// persisted atoms load, then the default export drawn again after each change. What Orca's
// worker answers through `plugin.request`, and the panel's settings, come from a connection:
// the page's own to `conductor panel` (web/main.ts), or a test's stand-in.
import {
  atom,
  set,
  startAtoms,
  whileDrawing,
  type AtomStorage,
  type JsonValue,
  type ReadonlyAtom,
} from './atoms.ts';
import { clock } from './clock.ts';
import { isRetryable, type HostErrorCode } from './host-errors.ts';
import type { WebNode } from './element.ts';
import { forgetLocal, render, type HostNode } from './render.ts';
import { takeWarnings } from './warnings.ts';

export type Disposable = { dispose(): void };
export type PanelContext = {
  subscriptions: Disposable[];
  signal: AbortSignal;
  visible: ReadonlyAtom<boolean>;
  panel: { id: string };
};
export type PanelModule = {
  default?: () => WebNode;
  setup?: (ctx: PanelContext) => void | (() => void);
};

/** A rejection as Orca's, with one of its host error codes (web/host-errors.ts). */
export type HostError = Error & { code: HostErrorCode; retryable: boolean; retryAfterMs?: number };
export const hostError = (code: HostErrorCode, message: string = code): HostError =>
  Object.assign(new Error(message), { code, retryable: isRetryable(code) });

/** What the page reaches outside itself. */
export type Connection = {
  /** Runs the worker's handler `name`, as `orca.panels.handle` would. */
  request(name: string, input: JsonValue | undefined, signal: AbortSignal): Promise<JsonValue>;
  /** The settings the panel's view reads and writes, by key, as the page keeps them. */
  readSettings(): Promise<Record<string, JsonValue>>;
  writeSetting(key: string, value: JsonValue): Promise<void>;
  storage: AtomStorage;
  locale: string;
  /** Told each warning once, as Orca's console would be. */
  warn?: (message: string) => void;
};

export type PluginRequestOptions = { signal?: AbortSignal; timeoutMs?: number };
export type DataChange = { key: string };

let connection: Connection | null = null;
const settingListeners = new Set<(change: DataChange) => void>();
const visible = atom(true);

const connected = (): Connection => {
  if (!connection) throw hostError('unavailable', 'the page is not connected to the Conductor');
  return connection;
};

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;

export const plugin = {
  /** Rejects with `timeout` past `timeoutMs`, and with the signal's reason once it aborts. */
  request(name: string, input?: JsonValue, options: PluginRequestOptions = {}): Promise<never> {
    const done = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, done.signal]) : done.signal;
    const ms = Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(hostError('timeout', `${name} took longer than ${ms} ms`));
        done.abort();
      }, ms);
      const end = () => {
        clearTimeout(timer);
        done.abort();
      };
      if (options.signal?.aborted) {
        end();
        reject(options.signal.reason);
        return;
      }
      options.signal?.addEventListener('abort', () => {
        end();
        reject(options.signal?.reason);
      });
      let asked: Promise<JsonValue>;
      try {
        asked = connected().request(name, input, signal);
      } catch (error) {
        end();
        reject(error);
        return;
      }
      asked.then(
        (value) => {
          end();
          resolve(value as never);
        },
        (error: unknown) => {
          end();
          reject(error);
        },
      );
    });
  },
};

export const settings = {
  get: (async (key?: string) => {
    const all = await connected().readSettings();
    return key === undefined ? all : all[key];
  }) as {
    (): Promise<Record<string, JsonValue>>;
    (key: string): Promise<JsonValue | undefined>;
  },
  async set(key: string, value: JsonValue): Promise<void> {
    await connected().writeSetting(key, value);
    for (const listener of [...settingListeners]) listener({ key });
  },
  onDidChange(listener: (change: DataChange) => void): Disposable {
    settingListeners.add(listener);
    return { dispose: () => settingListeners.delete(listener) };
  },
};

/** A panel running on the page. */
export type Running = {
  /** What the page draws now. */
  tree(): readonly HostNode[];
  /** What the view threw, as Orca's `errors` list it. */
  errors(): readonly string[];
  /** Props the page dropped, as Orca's `warnings` list them: each once. */
  warnings(): readonly string[];
  /** Resolves once no request is waiting for an answer it would draw and nothing is left to draw. */
  drawn(): Promise<void>;
  stop(): void;
};

/** How often a relative time is drawn again, so it stays current. */
const TICK_MS = 30_000;

/**
 * Starts `module` on `connection`; `draw` is given each new tree. Only one panel runs at a
 * time: starting one stops the last.
 */
export function startPanel(
  module: PanelModule,
  link: Connection,
  draw: (tree: readonly HostNode[]) => void,
): Running {
  stopCurrent();
  connection = link;
  clock.locale = link.locale;
  settingListeners.clear();
  forgetLocal();
  const errors: string[] = [];
  const warnings: string[] = [];
  takeWarnings();
  const noteWarnings = () => {
    for (const message of takeWarnings()) {
      if (warnings.includes(message)) continue;
      warnings.push(message);
      link.warn?.(message);
    }
  };
  let tree: readonly HostNode[] = [];
  let scheduled = false;
  let stopped = false;
  const redraw = () => {
    scheduled = false;
    if (stopped || !module.default) return;
    try {
      tree = whileDrawing(() => render(module.default as () => WebNode, schedule));
      draw(tree);
    } catch (error) {
      errors.push((error as Error).stack ?? String(error));
    }
    noteWarnings();
  };
  const schedule = () => {
    if (scheduled || stopped) return;
    scheduled = true;
    queueMicrotask(redraw);
  };
  startAtoms(link.storage, schedule);
  const controller = new AbortController();
  const ctx: PanelContext = {
    subscriptions: [],
    signal: controller.signal,
    visible,
    panel: { id: 'conductor-flow' },
  };
  let cleanup: void | (() => void);
  try {
    cleanup = module.setup?.(ctx);
  } catch (error) {
    errors.push((error as Error).stack ?? String(error));
  }
  redraw();
  const ticker = setInterval(schedule, TICK_MS);
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(ticker);
    controller.abort();
    for (const subscription of ctx.subscriptions) subscription.dispose();
    if (typeof cleanup === 'function') cleanup();
    settingListeners.clear();
    if (current === running) current = null;
  };
  const running: Running = {
    tree: () => tree,
    errors: () => errors,
    warnings: () => warnings,
    drawn: async () => {
      // Answers and the draws they cause take a few turns of the event loop.
      for (let turn = 0; turn < 20; turn++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      if (scheduled) redraw();
    },
    stop,
  };
  current = running;
  return running;
}

let current: Running | null = null;
const stopCurrent = () => current?.stop();

/** Whether the page can see the panel, for `ctx.visible`. */
export const setVisible = (value: boolean): void => set(visible, value);
