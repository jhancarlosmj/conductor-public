// What `conductor panel` (src/panel.ts) and the server it starts (web/server.ts) agree on,
// with no import of the worker, so the core's own types check the command against it.

export interface PanelServerOptions {
  /** The folder of the built page: index.html, panel.js and panel.css. */
  readonly pageDir: string;
  /**
   * The folder the picker lists, `~/.conductor/projects/`: the server answers only for a
   * project whose configuration is a file of it, and for none chosen yet.
   */
  readonly projectsDir: string;
  /**
   * The settings the worker of `project` reads, as Orca's Settings would hold them, but
   * `projectConfig`, which is `project` itself. None by default: each takes its default.
   */
  readonly settings?: (project: string) => Readonly<Record<string, string>>;
  /** The port to listen on; a free one by default. */
  readonly port?: number;
  /** Where the server tells what went wrong in it; standard error by default. */
  readonly log?: (line: string) => void;
}

export interface PanelServer {
  readonly host: string;
  readonly port: number;
  /** `http://127.0.0.1:<port>`, the only Origin the server takes. */
  readonly origin: string;
  /** This start's token. */
  readonly token: string;
  /** The address to open: the page, with the token. */
  readonly url: string;
  /** Stops listening and ends every open stream. */
  close(): Promise<void>;
}

/** What server.js exports, as the build bundles web/server.ts. */
export type StartPanelServer = (options: PanelServerOptions) => Promise<PanelServer>;
