#!/usr/bin/env node
// `conductor <init | doctor | tick | status | answer | hand-back | triage | panel> [...]`:
// the one executable of the Conductor (ADR 0021, jhancarlosmj/conductor#68). The
// last four are the panel from a terminal (ADR 0022, jhancarlosmj/conductor#71),
// named in panel-command-names.ts, and `panel` serves the panel as a page
// (jhancarlosmj/conductor#73) or, with `install`, installs it in Orca
// (jhancarlosmj/conductor#74). The package names it as its `bin`, the
// checkout's bin/conductor runs it, and so do `pnpm run init|doctor|tick`.
// Each command's module is loaded only when it runs, so `init` and the doctor
// never load what only a tick needs.

import { PANEL_COMMANDS } from './panel-command-names.ts';

const USAGE = `uso: conductor <${['init', 'doctor', 'tick', ...PANEL_COMMANDS].join(' | ')} | panel> [opciones]
  conductor init <owner/repo>              hace de un repositorio un proyecto del Conductor
  conductor doctor <nombre>                dice qué le falta a un proyecto, y cómo arreglarlo
  conductor tick <nombre>                  un tick del proyecto; con --dry-run, solo lo que haría
  conductor status <nombre>                el tablero del panel: cada ticket por estado, el freno,
                                           el último tick y las issues que esperan triaje
  conductor answer <nombre> <n> <texto>    tu respuesta en el ticket n
  conductor hand-back <nombre> <n> [texto] devuelve el ticket n a su agente
  conductor triage <nombre> <n> <etiqueta> pone la etiqueta de triaje en la issue n
  conductor panel [--no-open]              el panel en una página del navegador, sin Orca;
                                           con --no-open, solo escribe su dirección
  conductor panel install                  instala el panel en Orca, como complemento
  conductor --version                      la versión instalada
Cada orden con --help dice sus opciones.`;

/** What each command runs: its arguments in, its exit code out. */
interface Command {
  main(args: readonly string[]): Promise<number>;
}

const COMMANDS: Readonly<Record<string, () => Promise<Command>>> = {
  init: () => import('./init.ts'),
  doctor: () => import('./doctor.ts'),
  tick: () => import('./main.ts'),
  panel: () => import('./panel.ts'),
  ...Object.fromEntries(
    PANEL_COMMANDS.map((name) => [
      name,
      async () => ({ main: (await import('./panel-commands.ts')).main[name] }),
    ]),
  ),
};

const [name, ...args] = process.argv.slice(2);
if (name === '--help' || name === '-h') {
  process.stdout.write(`${USAGE}\n`);
} else if (name === '--version' || name === '-v') {
  process.stdout.write(`${(await import('./install.ts')).ownVersion()}\n`);
} else {
  const load = name !== undefined && Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (load) {
    const code = await (await load()).main(args);
    // Only here does the process exit, once what the command said is written
    // out, which an exit would otherwise cut short on a pipe; a read the dry
    // run left open does not keep it running.
    await Promise.all(
      [process.stdout, process.stderr].map((out) => new Promise((done) => out.write('', done))),
    );
    process.exit(code);
  } else {
    process.stderr.write(`${name === undefined ? '' : `no conozco la orden ${name}\n`}${USAGE}\n`);
    process.exitCode = 2;
  }
}
