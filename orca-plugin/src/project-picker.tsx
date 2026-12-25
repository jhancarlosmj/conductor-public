// The project picker in the panel's header (jhancarlosmj/conductor#48): the projects the
// worker lists from ~/.conductor/projects/ (jhancarlosmj/conductor#69), each with what the panel knows of it, and,
// with none chosen, a prompt to choose or the command that makes the first one. The panel
// keeps the choice in its own `projectConfig` setting (ADR 0016).
import { Callout, Code, Select, Stack, Text } from 'orca';
import type { Answer, ProjectChoice, ProjectListing } from './protocol.ts';

/** The command that makes a project, with the installed Conductor (ADR 0021). */
export const INIT_COMMAND = 'conductor init <owner/repo>';

export interface ProjectPickerProps {
  /** The worker's listing; null until it answers. */
  readonly listing: Answer<ProjectListing> | null;
  /** The project Settings name now; empty with none. */
  readonly chosen: string;
  /** What to say beside a project, as `frenado`; null for nothing. */
  readonly notice: (project: ProjectChoice) => string | null;
  readonly onChoose: (path: string) => void;
}

/** The projects of `listing` that load: the only ones a person, or the panel, can choose. */
const validOf = (listing: Answer<ProjectListing> | null): readonly ProjectChoice[] =>
  listing?.ok ? listing.value.projects.filter((project) => project.problem === null) : [];

/** The option of `project`: one that does not load cannot be chosen. */
const optionOf = (project: ProjectChoice, notice: string | null) =>
  project.name === null
    ? { value: project.path, label: `${project.file} · no carga`, disabled: true }
    : { value: project.path, label: notice ? `${project.name} · ${notice}` : project.name };

/**
 * Whether the panel waits for a person: none chosen, and not exactly one project that loads,
 * the one the panel takes on its own.
 */
export const waitsForChoice = (listing: Answer<ProjectListing> | null, chosen: string): boolean =>
  chosen === '' && listing?.ok === true && validOf(listing).length !== 1;

export function ProjectPicker({ listing, chosen, notice, onChoose }: ProjectPickerProps) {
  const projects = listing?.ok ? listing.value.projects : [];
  const folder = listing?.ok ? listing.value.folder : '';
  const valid = validOf(listing).length;
  const waiting = waitsForChoice(listing, chosen);
  const listed = projects.some((project) => project.path === chosen);
  const options = [
    // A project chosen outside the folder listed still shows as chosen.
    ...(chosen && !listed ? [{ value: chosen, label: chosen }] : []),
    ...projects.map((project) => optionOf(project, notice(project))),
  ];
  return (
    <Stack gap="xs">
      {options.length ? (
        <Select
          label="Proyecto"
          labelHidden
          placeholder="Elige un proyecto"
          value={chosen}
          options={options}
          onChange={onChoose}
        />
      ) : null}
      {listing && !listing.ok ? (
        <Text muted size="xs">
          {`No se pudo listar los proyectos: ${listing.problem}`}
        </Text>
      ) : null}
      {projects
        .filter((project) => project.problem !== null)
        .map((project) => (
          <Text key={project.path} muted size="xs">
            {`${project.file} no carga: ${project.problem}`}
          </Text>
        ))}
      {waiting && valid > 1 ? (
        <Callout tone="accent" title="Elige un proyecto">
          <Text>
            {`Hay ${valid} proyectos en ${folder}. El panel enseña el que elijas arriba.`}
          </Text>
        </Callout>
      ) : null}
      {waiting && valid === 0 ? (
        <Callout tone="accent" title="No hay ningún proyecto">
          <Text>{`No hay ningún proyecto que cargue en ${folder}. Crea uno con:`}</Text>
          <Code block>{INIT_COMMAND}</Code>
        </Callout>
      ) : null}
    </Stack>
  );
}
