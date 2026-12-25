// `conductor panel install`: installs the Orca plugin the package carries (ADR 0022,
// jhancarlosmj/conductor#74) with Orca's own CLI. The tick, `init` and the doctor never need
// Orca, so this is the one module of the Conductor that runs `orca`; src/panel-install.test.ts
// checks it. The plugin runs code, so Orca asks for the person's approval: this command
// approves nothing itself, and only passes on the fingerprint the person gives.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { conductorRoot } from './install.ts';

const USAGE = `uso: conductor panel install [--approve <huella>]
  Instala en Orca el complemento del panel que trae el Conductor, con la CLI de Orca (orca).
  --approve <huella>   aprueba lo que el complemento pide; Orca escribe la huella al pedirla`;

/** Orca's exit code when the plugin needs an approval, or a new one. */
const APPROVAL_NEEDED = 3;

/** The plugin's folder: the checkout's, or the one the build copies into the package's dist/. */
const pluginDir = join(conductorRoot, 'orca-plugin');

/** Runs `orca` on the person's terminal: its exit code, or undefined when there is no `orca`. */
const orca = (args: readonly string[]): Promise<number | undefined> =>
  new Promise((resolve, reject) => {
    const child = spawn('orca', args, { stdio: 'inherit' });
    child.on('error', (error: NodeJS.ErrnoException) =>
      error.code === 'ENOENT' ? resolve(undefined) : reject(error),
    );
    // A signal gives no code.
    child.on('close', (code) => resolve(code ?? 1));
  });

export const main = async (args: readonly string[]): Promise<number> => {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: { approve: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    }));
  } catch (error) {
    console.error(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const approval = values.approve === undefined ? [] : ['--approve', values.approve];
  let code;
  try {
    code = await orca(['plugin', 'install', pluginDir, ...approval]);
  } catch (error) {
    console.error(`No se pudo ejecutar la CLI de Orca: ${(error as Error).message}`);
    return 1;
  }
  if (code === undefined) {
    console.error(
      [
        'No encuentro la CLI de Orca (orca) en el PATH, y el complemento se instala con ella.',
        'Instala Orca, comprueba que `orca --help` responde en esta terminal y repite `conductor panel install`.',
        'Sin Orca, tienes el mismo panel en el navegador con `conductor panel`.',
      ].join('\n'),
    );
    return 1;
  }
  if (code === APPROVAL_NEEDED) {
    console.error(
      'Orca pide tu aprobación: mira arriba a qué da acceso y, si estás de acuerdo, ejecuta `conductor panel install --approve <huella>` con la huella que ha escrito. Si ya tenías el complemento, sigue como estaba hasta entonces.',
    );
    return code;
  }
  if (code !== 0) {
    console.error(`Orca no instaló el complemento (código ${code}): arriba está lo que dijo.`);
    return code;
  }
  // Orca runs its own copy of the plugin, which has no Conductor beside it.
  console.log(
    [
      'El complemento está instalado. Si ya tenías el complemento, esta versión lo sustituye.',
      'En Orca, en Settings → Plugins → Conductor, pon esta carpeta en «Checkout del Conductor»:',
      `  ${conductorRoot}`,
      'Después elige el proyecto en la cabecera del panel.',
    ].join('\n'),
  );
  return 0;
};
