// Issues as `gh issue list` and `gh issue view --json` print them, with every field the
// Conductor asks for: recorded from the test repositories, the repository renamed and
// the numbers, titles and bodies changed to tell the cases apart. A stand-in `gh`
// answers with the fields a call names in `--json`, as `gh` does, so a read that asks
// for one field fewer gets it no more.

/** An issue as `gh --json` prints it, every field the Conductor asks for. */
export type RecordedIssue = Record<string, unknown> & { number: number };

const label = (id: string, name: string, color: string, description = '') => ({
  id,
  name,
  description,
  color,
});

const READY = label('LA_kwDOWPbkMc8AAAADILlvuw', 'ready-for-agent', '5319E7');
const REVIEW = label(
  'LA_kwDOWPbkMc8AAAADIMfT0Q',
  'agent:review',
  'fbca04',
  'Conductor: el agente terminó, en revisión',
);
const DECISION = label('LA_kwDOWPbkMc8AAAADISngrg', 'needs-decision', '0052CC');

const blocker = (id: string, number: number, state: string, title: string) => ({
  id,
  number,
  state,
  title,
  url: `https://github.com/owner/demo/issues/${number}`,
});

/** Open, ready, blocked by one closed issue: the list is whole. */
export const READY_UNBLOCKED: RecordedIssue = {
  blockedBy: {
    nodes: [blocker('I_kwDOWPZ3t88AAAABp1OhDg', 19, 'CLOSED', 'Un bloqueador cerrado')],
    totalCount: 1,
  },
  author: { id: 'U_kgDOAbCdEf', is_bot: false, login: 'demo', name: '' },
  body: 'Lo que hay que hacer.',
  closedAt: null,
  comments: [
    {
      id: 'IC_kwDOWPbkMc7wQ2rB',
      author: { login: 'demo' },
      authorAssociation: 'OWNER',
      body: 'Una nota de una persona.',
      createdAt: '2026-12-18T15:51:10Z',
      includesCreatedEdit: false,
      isMinimized: false,
      minimizedReason: '',
      reactionGroups: [],
      url: 'https://github.com/owner/demo/issues/20#issuecomment-1',
      viewerDidAuthor: true,
    },
    {
      id: 'IC_kwDOWPbkMc7wQ2rC',
      author: null,
      authorAssociation: 'NONE',
      body: 'En cola.\n\n<!-- conductor -->',
      createdAt: '2026-12-18T15:52:00Z',
      includesCreatedEdit: false,
      isMinimized: false,
      minimizedReason: '',
      reactionGroups: [],
      url: 'https://github.com/owner/demo/issues/20#issuecomment-2',
      viewerDidAuthor: false,
    },
  ],
  createdAt: '2026-12-18T15:50:00Z',
  labels: [READY],
  number: 20,
  state: 'OPEN',
  title: 'Un issue de GitHub se convierte en ticket en un solo sitio',
  url: 'https://github.com/owner/demo/issues/20',
};

/** Open, ready, blocked by an open issue and a closed one. */
export const READY_BLOCKED: RecordedIssue = {
  blockedBy: {
    nodes: [
      blocker('I_kwDOWPZ3t88AAAABp1OhDh', 21, 'OPEN', 'Un bloqueador abierto'),
      blocker('I_kwDOWPZ3t88AAAABpzuSag', 18, 'CLOSED', 'Un bloqueador cerrado'),
    ],
    totalCount: 2,
  },
  body: '',
  closedAt: null,
  comments: [],
  labels: [READY],
  number: 23,
  state: 'OPEN',
  title: 'Un ticket bloqueado',
  url: 'https://github.com/owner/demo/issues/23',
};

/** Open, ready, with a blocker list GitHub cut: one node of three. */
export const READY_CUT_BLOCKERS: RecordedIssue = {
  blockedBy: {
    nodes: [blocker('I_kwDOWPZ3t88AAAABpzuSaa', 30, 'CLOSED', 'El primer bloqueador')],
    totalCount: 3,
  },
  body: '',
  closedAt: null,
  comments: [],
  labels: [READY],
  number: 33,
  state: 'OPEN',
  title: 'Un ticket con la lista de bloqueadores cortada',
  url: 'https://github.com/owner/demo/issues/33',
};

/** Open, with no ready label and two state labels at once. */
export const UNLABELLED_CONFLICT: RecordedIssue = {
  blockedBy: { nodes: [], totalCount: 0 },
  body: '',
  closedAt: null,
  comments: [],
  labels: [REVIEW, DECISION],
  number: 40,
  state: 'OPEN',
  title: 'Dos etiquetas de estado',
  url: 'https://github.com/owner/demo/issues/40',
};

/** Closed, with its closing time, still carrying the ready label and a state. */
export const CLOSED_IN_REVIEW: RecordedIssue = {
  blockedBy: { nodes: [], totalCount: 0 },
  body: 'Cerrado.',
  closedAt: '2026-12-18T16:32:47Z',
  updatedAt: '2026-12-18T16:32:47Z',
  comments: [],
  labels: [READY, REVIEW],
  number: 573,
  state: 'CLOSED',
  title: 'Seatbelt run 2026-12-18T16:32:15.091Z',
  url: 'https://github.com/owner/demo/issues/573',
};

/** The fields `args` asks for in `--json`. */
const fieldsOf = (args: readonly string[]): string[] => {
  const at = args.indexOf('--json');
  if (at < 0) throw new Error(`gh ${args.join(' ')} asks for no --json fields`);
  return (args[at + 1] ?? '').split(',');
};

const pick = (issue: RecordedIssue, fields: readonly string[]) =>
  Object.fromEntries(fields.map((field) => [field, issue[field]]));

/** Every recorded issue: open ones ready, blocked, cut and in conflict, and a closed one. */
export const RECORDED_ISSUES: readonly RecordedIssue[] = [
  READY_UNBLOCKED,
  READY_BLOCKED,
  READY_CUT_BLOCKERS,
  UNLABELLED_CONFLICT,
  CLOSED_IN_REVIEW,
];

/** How many issues one page of a GraphQL listing gives, as `first: 100` asks. */
const GRAPHQL_PAGE = 100;

/** `issue` as a node of GraphQL's issue connection: its labels and blockers under `nodes`. */
const graphqlNode = (issue: RecordedIssue) => ({
  number: issue.number,
  title: issue['title'],
  url: issue['url'],
  state: issue['state'],
  closedAt: issue['closedAt'] ?? null,
  updatedAt: issue['updatedAt'] ?? null,
  labels: { nodes: (issue['labels'] as { name: string }[]).map(({ name }) => ({ name })) },
  blockedBy: issue['blockedBy'],
});

/**
 * `gh api graphql --paginate --slurp` on a query of the repository's closed issues that
 * carry any of the labels it names (jhancarlosmj/conductor#42): every page, in an array.
 */
const closedWithLabels = (issues: readonly RecordedIssue[], args: readonly string[]): string => {
  const query = args.find((arg) => arg.startsWith('query=')) ?? '';
  const named = /states: CLOSED, labels: (\[[^\]]*\])/.exec(query)?.[1];
  if (!named || !args.includes('--paginate') || !args.includes('--slurp')) {
    throw new Error(`recorded gh: no listing of closed issues by label in ${args.join(' ')}`);
  }
  const labels = JSON.parse(named) as string[];
  const closed = issues.filter(
    (issue) =>
      issue['state'] === 'CLOSED' &&
      (issue['labels'] as { name: string }[]).some(({ name }) => labels.includes(name)),
  );
  const pages = [];
  for (let start = 0; start === 0 || start < closed.length; start += GRAPHQL_PAGE) {
    const nodes = closed.slice(start, start + GRAPHQL_PAGE).map(graphqlNode);
    const hasNextPage = start + GRAPHQL_PAGE < closed.length;
    const pageInfo = { hasNextPage, endCursor: hasNextPage ? `cursor-${start}` : null };
    pages.push({ data: { repository: { issues: { pageInfo, nodes } } } });
  }
  return JSON.stringify(pages);
};

/**
 * A `gh` that answers `issue list` with `issues`, open or all as `--state` says,
 * `issue view N` with issue N, each with the fields asked, and the GraphQL listing of the
 * closed issues with any of some labels; it notes every call.
 */
/** The REST path of an issue's comments, and the issue's number in it. */
const COMMENTS_PATH = /^repos\/owner\/demo\/issues\/(\d+)\/comments(?:\?per_page=100)?$/;

/**
 * An issue's comments as `gh api repos/OWNER/REPO/issues/N/comments` prints them: from
 * `restComments` when the issue holds them, else from its `comments` as `gh issue view`
 * prints them, each author's login as REST gives a person's.
 */
const restComments = (issue: RecordedIssue): unknown[] =>
  (issue['restComments'] as unknown[] | undefined) ??
  (
    (issue['comments'] as {
      author: { login: string } | null;
      body: string;
      createdAt: string;
    }[]) ?? []
  ).map((comment) => ({
    user: comment.author ? { login: comment.author.login, type: 'User' } : null,
    body: comment.body,
    created_at: comment.createdAt,
  }));

export const recordedGh = (issues: readonly RecordedIssue[]) => {
  const calls: string[][] = [];
  const run = async (args: readonly string[]): Promise<string> => {
    calls.push([...args]);
    const [noun, verb, ...rest] = args;
    if (noun === 'api' && verb === 'graphql') return closedWithLabels(issues, args);
    const commented = noun === 'api' ? COMMENTS_PATH.exec(verb ?? '') : null;
    if (commented) {
      const issue = issues.find((i) => i.number === Number(commented[1]));
      if (!issue) throw new Error(`gh api failed: HTTP 404: no issue ${commented[1]}`);
      return JSON.stringify([restComments(issue)]);
    }
    const fields = fieldsOf(args);
    if (noun === 'issue' && verb === 'list') {
      const state = rest[rest.indexOf('--state') + 1];
      const listed = state === 'all' ? issues : issues.filter((i) => i['state'] === 'OPEN');
      return JSON.stringify(listed.map((issue) => pick(issue, fields)));
    }
    if (noun === 'issue' && verb === 'view') {
      const issue = issues.find((i) => i.number === Number(rest[0]));
      if (!issue) throw new Error(`gh issue view failed: no issue ${rest[0]}`);
      return JSON.stringify(pick(issue, fields));
    }
    throw new Error(`recorded gh: ${noun} ${verb} is not a read`);
  };
  return { calls, run };
};

/** `count` open issues, as many as a listing may hold, each with no label. */
export const manyIssues = (count: number): RecordedIssue[] =>
  Array.from({ length: count }, (_, index) => ({
    ...UNLABELLED_CONFLICT,
    labels: [],
    number: 1000 + index,
    url: `https://github.com/owner/demo/issues/${1000 + index}`,
  }));
