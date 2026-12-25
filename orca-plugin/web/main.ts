// The web panel's page (ADR 0022): runs src/panel.tsx, the view Orca draws, against
// `conductor panel` on this host, through the connection of web/connection.ts.
import * as panel from '../src/panel.tsx';
import { pageConnection } from './connection.ts';
import { patch } from './dom.ts';
import { setVisible, startPanel } from './runtime.ts';

const connection = pageConnection({
  address: () => new URL(window.location.href),
  setAddress: (next) => window.history.replaceState(null, '', next),
  fetch: (url, init) => window.fetch(url, init),
  openStream: (url) => new EventSource(url),
  storage: {
    getItem: (key) => {
      try {
        return window.localStorage.getItem(key);
      } catch {
        return null;
      }
    },
    setItem: (key, value) => {
      try {
        window.localStorage.setItem(key, value);
      } catch {
        // A page with no storage keeps its atoms while it is open.
      }
    },
  },
  locale: navigator.language || 'es-ES',
});

const root = document.getElementById('panel');
if (!root) throw new Error('the page has no #panel');
document.addEventListener('visibilitychange', () =>
  setVisible(document.visibilityState === 'visible'),
);
startPanel(panel, { ...connection, warn: (message) => console.warn(message) }, (tree) =>
  patch(root, tree),
);
