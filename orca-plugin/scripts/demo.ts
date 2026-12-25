// The demonstration project for seeing the Conductor panel (jhancarlosmj/conductor#3) in Orca: `node orca-plugin/scripts/demo.ts`.
// It writes the project into a new folder, prints the settings to give the panel, and then
// stays, holding the running agent's locks and adding a line to its log every two seconds,
// and to its notes every third, so the live log and notes can be watched. Ctrl-C ends it;
// the folder stays for another look.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConductor } from '../src/conductor.ts';
import { createDemo } from '../src/demo.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const conductor = await loadConductor(root);
const demo = await createDemo(await mkdtemp(join(tmpdir(), 'conductor-demo-')), conductor, {
  paused: process.argv.includes('--paused'),
});

console.log(`Proyecto de demostración en ${demo.dir}. Pon estos ajustes al panel:

  Configuración del proyecto  ${demo.configPath}
  Checkout del Conductor      ${root}
  Registro de ticks           ${demo.tickLogPath}
  Ejecutable de gh            ${demo.ghPath}

El agente del #13 escribe una línea cada dos segundos. Ctrl-C lo para.`);

let line = 0;
setInterval(() => {
  line++;
  // Every third line is something it tells, which its notes show (jhancarlosmj/conductor#38).
  void demo.agentStreams(
    line % 3 === 0
      ? { type: 'text', message: `Voy por la línea ${line}.\n` }
      : { type: 'toolCall', name: 'Bash', formattedArgs: `echo línea ${line}` },
  );
}, 2_000);
