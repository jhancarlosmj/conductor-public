// The Conductor as the panel reads it, from this process's own code: what panel-reads.ts
// exports, in the shape the panel's worker loads it (orca-plugin/src/conductor.ts), for the
// panel's commands (ADR 0022) and their tests. A command lives for one request, so no file
// it loaded can change under it, and it lists none.
import type { Conductor } from '../orca-plugin/src/conductor.ts';
import { conductorRoot } from './install.ts';
import * as panelReads from './panel-reads.ts';

export const panelConductor: Conductor = {
  ...panelReads,
  root: conductorRoot,
  codeFiles: [],
  codeStamp: '',
};
