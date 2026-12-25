// `conductor doctor <name>`: what a project of the Conductor lacks, and the
// command that fixes each thing (jhancarlosmj/conductor#49). It exits with 1
// when a check fails, so `conductor init` can run it as its last step; with 3
// when every failure waits only on its open pull request, the starter
// policy's (#70), which init tells apart; and with 2 when it is called wrong. The checks are in project-doctor.ts.
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import { refuseAsEntryPoint } from './entry-point.ts';
import { launchAgentsDirOf, projectsDirOf } from './host-files.ts';
import { conductorRoot } from './install.ts';
import { describeDoctor, doctorExitCode, doctorProject, hostProbes } from './project-doctor.ts';

const USAGE = `uso: conductor doctor <nombre | ruta/<nombre>.json>
       [--projects-dir <carpeta>] [--launch-agents <carpeta>]`;

export const main = async (args: readonly string[]): Promise<number> => {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        'projects-dir': { type: 'string' },
        'launch-agents': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    console.error(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const [target] = positionals;
  if (!target || positionals.length > 1) {
    console.error(USAGE);
    return 2;
  }
  const checks = await doctorProject(
    {
      target,
      checkout: conductorRoot,
      cwd: process.cwd(),
      home: homedir(),
      projectsDir: projectsDirOf(values['projects-dir'], process.cwd()),
      launchAgentsDir: launchAgentsDirOf(values['launch-agents'], process.cwd()),
    },
    hostProbes(conductorRoot),
  );
  process.stdout.write(`${describeDoctor(checks).join('\n')}\n`);
  return doctorExitCode(checks);
};

refuseAsEntryPoint(import.meta.url, 'conductor doctor <proyecto>');
