// The requests of the Conductor panel, declared to Orca (jhancarlosmj/conductor#3): what the
// panel (src/panel.tsx) sends its worker (src/worker.ts), and what each answers, in the
// types of src/protocol.ts. Kept apart from those types, so the core's commands, which read
// them without Orca (ADR 0022), never need Orca's own typings.
import type {
  Answer,
  Board,
  Conversation,
  HandBackAnswer,
  Live,
  LoadedCode,
  ProjectListing,
  RunText,
  TicketDetail,
  TriageAnswer,
} from './protocol.ts';

declare module 'orca' {
  interface PluginRequests {
    /** The tickets by state, with the brake, read from the tracker and the journal. */
    'board.get': { output: Answer<Board> };
    /** One ticket's journal, in order. */
    'ticket.get': { input: { number: number }; output: Answer<TicketDetail> };
    /** The latest run of a log in the clone's run logs, and its notes, cut as the live view cuts them. */
    'ticket.log': { input: { number: number; name: string }; output: Answer<RunText> };
    /** The ticket's issue and its comments, read only when the conversation unfolds. */
    'ticket.thread': { input: { number: number }; output: Answer<Conversation> };
    /**
     * Posts `body` as a comment on the ticket, signed by the `gh` account of the person:
     * the panel's first write (ADR 0013). `project` is the projects/<project>.json the panel
     * showed as the person wrote: a worker whose project has changed since posts nothing
     * (jhancarlosmj/conductor#48).
     */
    'ticket.comment': {
      input: { number: number; body: string; project: string };
      output: Answer<null>;
    };
    /**
     * Hands a ticket in needs-decision back to its agent: reads it again, posts `body` as
     * ticket.comment does when it is not blank, then removes needs-decision (ADR 0014).
     */
    'ticket.handBack': {
      input: { number: number; body: string; project: string };
      output: HandBackAnswer;
    };
    /**
     * Puts triage label `label` on an issue that waits for triage and removes needs-triage:
     * reads it again, posts `body` as ticket.comment does when it is not blank, then edits
     * its labels (ADR 0017). `label` is one of the core's four; ready-for-agent puts the
     * project's ready label.
     */
    'ticket.triage': {
      input: { number: number; label: string; body: string; project: string };
      output: TriageAnswer;
    };
    /** The live view once its version differs from `after`, or the same one after a while. */
    'live.next': { input: { after: string | null }; output: Answer<Live> };
    /** The Conductor's code the worker loaded, and whether it changed since. */
    'code.get': { output: Answer<LoadedCode> };
    /** The projects of the Conductor's checkout the panel can choose from (jhancarlosmj/conductor#48). */
    'projects.list': { output: Answer<ProjectListing> };
  }
}
