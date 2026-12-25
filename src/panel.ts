// `conductor panel`: the panel as a page in the browser, for those who do not use Orca
// (ADR 0022, jhancarlosmj/conductor#73). It starts the web panel's server, which the build
// leaves beside the page in dist/web-panel/ (orca-plugin/scripts/build-web.ts), on
// 127.0.0.1 and a free port; the server's worker reads with this install's own code, the
// checkout's src/ or the package's dist/src/. It prints the address, which carries this
// start's token, opens it in the browser, and serves until Ctrl-C.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { StartPanelServer } from '../orca-plugin/web/server-types.ts';
import { hostFolder, projectsFolder } from './host-files.ts';
import { conductorRoot } from './install.ts';

const USAGE = `uso: conductor panel [--no-open]
  Sirve el panel en una página de este equipo, en 127.0.0.1, y la abre en el navegador.
  --no-open   solo escribe la dirección, sin abrir el navegador
Ctrl-C lo para.
conductor panel install lo instala en Orca, como complemento; con --help dice sus opciones.`;

/** What the server the build leaves in server.js exports: orca-plugin/web/server.ts. */
interface PanelServerModule {
  readonly startPanelServer: StartPanelServer;
}

/** What the command reaches outside itself, so a test can stand in for it. */
export interface PanelRun {
  /** The folder that holds src/: the checkout, or dist/ of the package. */
  readonly codeRoot: string;
  /** The folder the picker lists, ~/.conductor/projects/: the only projects the page shows. */
  readonly projectsDir: string;
  /** Resolves when the person stops the server. */
  readonly stopped: () => Promise<void>;
  /** Opens `url` in the person's browser. */
  readonly open: (url: string) => Promise<void>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

/**
 * Where the build may have left the page and its server, in order: dist/web-panel/ of the
 * package, beside its dist/src/, or of the checkout, below its root.
 */
export const webPanelDirs = (codeRoot: string): string[] => [
  join(codeRoot, 'web-panel'),
  join(codeRoot, 'dist', 'web-panel'),
];

export const run = async (args: readonly string[], options: PanelRun): Promise<number> => {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        'no-open': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (error) {
    options.err(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    options.out(USAGE);
    return 0;
  }
  const pageDir = webPanelDirs(options.codeRoot).find((dir) => existsSync(join(dir, 'server.js')));
  if (!pageDir) {
    options.err(
      'Falta el panel web construido (dist/web-panel/). En el checkout, constrúyelo con `pnpm run build:web`.',
    );
    return 1;
  }
  const { startPanelServer } = (await import(
    pathToFileURL(join(pageDir, 'server.js')).href
  )) as PanelServerModule;
  // The worker reads with this install's code; every other setting takes its default.
  const server = await startPanelServer({
    pageDir,
    projectsDir: options.projectsDir,
    settings: () => ({ conductorPath: options.codeRoot }),
  });
  options.out(`El panel está en ${server.url}`);
  options.out('Ctrl-C lo para.');
  if (!values['no-open']) {
    await options.open(server.url).catch((error: unknown) => {
      options.err(
        `No se pudo abrir el navegador (${(error as Error).message}): abre la dirección a mano.`,
      );
    });
  }
  await options.stopped();
  await server.close();
  return 0;
};

/** Resolves on the first Ctrl-C, or on a TERM as launchd or a shell sends it. */
const stopSignal = (): Promise<void> =>
  new Promise((resolve) => {
    process.once('SIGINT', () => resolve());
    process.once('SIGTERM', () => resolve());
  });

/** macOS's `open`, which opens the address in the person's default browser. */
const openInBrowser = (url: string): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile('open', [url], (error) => (error ? reject(error) : resolve()));
  });

export const main = async (args: readonly string[]): Promise<number> => {
  // The panel in Orca instead of the page (jhancarlosmj/conductor#74).
  if (args[0] === 'install') return (await import('./panel-install.ts')).main(args.slice(1));
  return run(args, {
    codeRoot: conductorRoot,
    projectsDir: projectsFolder(hostFolder(homedir())),
    stopped: stopSignal,
    open: openInBrowser,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  });
};
