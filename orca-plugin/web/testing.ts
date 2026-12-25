// The web page's panel in a test, with no browser: the view runs on the web runtime, a
// stand-in worker answers it, and steps act on the host nodes the page would draw, through
// the same handlers a click, a change or a key would reach.
import type { JsonValue } from './atoms.ts';
import type { HostErrorCode } from './host-errors.ts';
import { findControl, findTabs } from './reading.ts';
import type { Handler, HostElement, HostNode } from './render.ts';
import { hostError, startPanel, type PanelModule } from './runtime.ts';

/** Each request's answer, as a function of its input; it may throw `fail(code)`. */
export type Requests = Record<string, (input: never) => unknown>;

export type Step =
  | { press: { role: string; name: string } }
  | { select: { label: string; value: string } }
  /** The box holds `text` after it, whatever it held. */
  | { type: { label: string; text: string } }
  | { toggle: string };

export type PageOptions = {
  settings: Record<string, JsonValue>;
  requests: (fail: (code: HostErrorCode) => Error) => Requests;
  locale: string;
};

export type TestPage = {
  tree(): readonly HostNode[];
  errors(): readonly string[];
  warnings(): readonly string[];
  settled(): Promise<void>;
  act(step: Step): Promise<void>;
  stop(): void;
};

/** A stand-in for the event a handler gets: its target holds what the person changed. */
const event = (target: Record<string, unknown>): Event =>
  ({ target, currentTarget: target, preventDefault() {}, key: '' }) as unknown as Event;

const fire = (element: HostElement, name: string, target: Record<string, unknown> = {}) => {
  const handler: Handler | undefined = element.on[name];
  if (!handler) throw new Error(`the ${element.tag} has no ${name} handler`);
  handler(event(target));
};

export function startPage(module: PanelModule, options: PageOptions): TestPage {
  const kept = new Map<string, string>();
  const values: Record<string, JsonValue> = { ...options.settings };
  const requests = options.requests(hostError);
  const running = startPanel(
    module,
    {
      request: async (name, input) => {
        const answer = requests[name];
        if (!answer) throw hostError('unknown_method', `no panel handler named ${name}`);
        return (await (answer as (input: unknown) => unknown)(input)) as JsonValue;
      },
      readSettings: async () => ({ ...values }),
      writeSetting: async (key, value) => {
        values[key] = value;
      },
      storage: {
        getItem: (key) => kept.get(key) ?? null,
        setItem: (key, value) => void kept.set(key, value),
      },
      locale: options.locale,
    },
    () => {},
  );
  const settled = () => running.drawn();
  return {
    tree: running.tree,
    errors: running.errors,
    warnings: running.warnings,
    settled,
    stop: running.stop,
    async act(step) {
      const tree = running.tree();
      if ('press' in step) fire(findControl(tree, step.press.role, step.press.name), 'click');
      else if ('type' in step) {
        fire(findControl(tree, 'textbox', step.type.label), 'input', { value: step.type.text });
      } else if ('select' in step) {
        const tabs = findTabs(tree, step.select.label);
        if (tabs) {
          const tab = tabs.children.find(
            (child): child is HostElement =>
              typeof child !== 'string' && child.key === step.select.value,
          );
          if (!tab) throw new Error(`no tab ${step.select.value} in «${step.select.label}»`);
          fire(tab, 'click');
        } else {
          fire(findControl(tree, 'combobox', step.select.label), 'change', {
            value: step.select.value,
          });
        }
      } else {
        let control: HostElement;
        try {
          control = findControl(tree, 'disclosure', step.toggle);
        } catch {
          control = findControl(tree, 'switch', step.toggle);
          fire(control, 'change', { checked: control.attrs['checked'] !== true });
          await settled();
          return;
        }
        fire(control, 'click');
      }
      await settled();
    },
  };
}
