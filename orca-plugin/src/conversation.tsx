// A ticket's conversation on GitHub in its detail (jhancarlosmj/conductor#39): the issue
// and its comments, read only while the section shows open, and a comment box. The box
// comes first and the thread newest first, in a box of its own height, so the last question
// sits by the comment box and the rest of the detail stays near (jhancarlosmj/conductor#44). The
// comment goes to the worker's ticket.comment, which posts it as a comment signed by the
// person's `gh` account (ADR 0013). For a ticket in needs-decision, a button beside the box
// hands it back to its agent with the comment, through ticket.handBack (ADR 0014,
// jhancarlosmj/conductor#40). It lives in a file of its own so the detail only places it.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Collapsible,
  Link,
  Markdown,
  plugin,
  read,
  RelativeTime,
  set,
  Row,
  Skeleton,
  Stack,
  Text,
  Textarea,
  update,
} from 'orca';
import { excerpt } from './excerpt.ts';
import { HAND_BACK_WITHOUT_COMMENT } from './panel-text.ts';
import { projectEpoch, shownProject } from './project-epoch.ts';
import { choose, isOpen } from './fold.ts';
import type { Answer, Conversation, HandBackAnswer, Post } from './protocol.ts';
import { WholeButton } from './whole.tsx';

/**
 * Each ticket's conversation the person opened or folded, by its number, kept across runs of
 * the panel as the board's columns are. One missing from it follows `decisionsSeen`.
 */
const threadsOpen = atom<Partial<Record<number, boolean>>>(
  'conversationsOpen',
  {},
  { persist: 'plugin' },
);
/**
 * The tickets whose detail showed them in needs-decision since it last opened: their
 * conversation opens by default, since answering is what they wait for. It stays so after a
 * hand-back moves the ticket on, so the section does not fold under the person's hand.
 */
const decisionsSeen = atom<Record<number, boolean>>({});
/** The tickets whose detail opened since their conversation was last read. */
const stale = new Set<number>();
/** The tickets whose conversation is being read. */
const reading = new Set<number>();
/** Each long comment the person asked to see whole, by `postKey`. */
const wholePosts = atom<Record<string, boolean>>({});
/** What reading each ticket's conversation last gave. */
const threadReads = atom<Record<number, Answer<Conversation>>>({});
/** The comment being written on each ticket, kept while a post fails and when Orca reloads the panel. */
const drafts = atom<Record<number, string>>('conversationDrafts', {});
/** Why the last comment on each ticket was not posted. */
const commentProblems = atom<Record<number, string>>({});
/** The tickets whose comment or hand-back is on its way. */
const sending = atom<Record<number, boolean>>({});
/** The tickets whose hand-back without a comment waits for the person to confirm it. */
const confirmingHandBack = atom<Record<number, boolean>>({});
/** Why the last hand-back of each ticket failed, and whether its comment was posted all the same. */
const handBackProblems = atom<Record<number, { problem: string; posted: boolean }>>({});

const without = <T,>(record: Record<number, T>, number: number): Record<number, T> => {
  const rest = { ...record };
  delete rest[number];
  return rest;
};

const failed = (error: unknown): Answer<never> => ({
  ok: false,
  problem: (error as Error).message,
});

async function loadThread(number: number): Promise<void> {
  const epoch = projectEpoch();
  stale.delete(number);
  reading.add(number);
  let answer: Answer<Conversation>;
  try {
    answer = await plugin.request('ticket.thread', { number });
  } catch (error) {
    answer = failed(error);
  }
  // Read for the last project: its #n is not this one's.
  if (epoch !== projectEpoch()) return;
  reading.delete(number);
  update(threadReads, (previous) => ({ ...previous, [number]: answer }));
}

/**
 * The detail of `number` opens: the conversation is read again the next time the detail is
 * read with it open. For a ticket other than the one already shown, whether it opens by
 * default starts over too; for that one it stays, so the section does not fold while the
 * detail is read again.
 */
export function conversationOpening(number: number, alreadyShown: boolean): void {
  stale.add(number);
  if (!alreadyShown) update(decisionsSeen, (previous) => without(previous, number));
}

/**
 * The board was read: the folds of tickets it no longer shows are dropped, so the persisted
 * choices do not grow with every ticket the panel ever opened.
 */
export function forgetConversations(onBoard: ReadonlySet<number>): void {
  const kept = Object.keys(read(threadsOpen)).filter((key) => onBoard.has(Number(key)));
  if (kept.length === Object.keys(read(threadsOpen)).length) return;
  update(threadsOpen, (previous) =>
    Object.fromEntries(Object.entries(previous).filter(([key]) => onBoard.has(Number(key)))),
  );
}

/**
 * Another project is shown (jhancarlosmj/conductor#48): everything kept of a ticket, by its
 * number, was of the last project's ticket, drafts included, so nothing of it shows on, or
 * is posted to, the new project's ticket of the same number.
 */
export function forgetEveryConversation(): void {
  stale.clear();
  reading.clear();
  forgetConversations(new Set());
  set(decisionsSeen, {});
  set(threadReads, {});
  set(drafts, {});
  set(commentProblems, {});
  set(sending, {});
  set(confirmingHandBack, {});
  set(handBackProblems, {});
  set(wholePosts, {});
}

/**
 * The detail of `number` was read, in needs-decision or not. A conversation that shows open,
 * by the person's choice or by default, is read here, since no press unfolded it.
 */
export function conversationDetailRead(number: number, inDecision: boolean): void {
  const seen = inDecision || (read(decisionsSeen)[number] ?? false);
  if (inDecision) update(decisionsSeen, (previous) => ({ ...previous, [number]: true }));
  if (!isOpen(threadsOpen, number, seen) || reading.has(number)) return;
  if (stale.has(number) || read(threadReads)[number] === undefined) void loadThread(number);
}

/**
 * Posts the draft, once: a second press or Enter while it is on its way sends nothing, and
 * an empty draft is not sent. The conversation is read again afterwards, after a failure
 * too, so a comment GitHub took before `gh` failed shows before anyone sends it again.
 */
async function postComment(number: number): Promise<void> {
  const body = read(drafts)[number] ?? '';
  if (read(sending)[number] || !body.trim()) return;
  update(sending, (previous) => ({ ...previous, [number]: true }));
  const epoch = projectEpoch();
  let answer: Answer<null>;
  try {
    answer = await plugin.request('ticket.comment', { number, body, project: shownProject() });
  } catch (error) {
    answer = failed(error);
  }
  if (epoch !== projectEpoch()) return;
  update(sending, (previous) => ({ ...previous, [number]: false }));
  if (!answer.ok) {
    const { problem } = answer;
    update(commentProblems, (previous) => ({ ...previous, [number]: problem }));
    await loadThread(number);
    return;
  }
  update(commentProblems, (previous) => {
    const rest = { ...previous };
    delete rest[number];
    return rest;
  });
  update(drafts, (previous) => ({ ...previous, [number]: '' }));
  await loadThread(number);
}

/**
 * Hands the ticket back with the draft as its comment, once. With no comment it first asks:
 * a hand-back resumes the agent only with a person's comment written since its last run,
 * and with none the Conductor puts the ticket back in needs-decision (src/tick.ts). The
 * conversation, the board and the detail are read again after it, after a failure too, so
 * a person sees what the worker found.
 */
async function handBack(
  number: number,
  afterwards: () => Promise<void>,
  confirmed: boolean,
): Promise<void> {
  const body = read(drafts)[number] ?? '';
  if (read(sending)[number]) return;
  if (!body.trim() && !confirmed) {
    update(confirmingHandBack, (previous) => ({ ...previous, [number]: true }));
    return;
  }
  update(confirmingHandBack, (previous) => without(previous, number));
  update(sending, (previous) => ({ ...previous, [number]: true }));
  const epoch = projectEpoch();
  let answer: HandBackAnswer;
  try {
    answer = await plugin.request('ticket.handBack', { number, body, project: shownProject() });
  } catch (error) {
    // Nothing tells whether the worker got as far as the comment: the conversation read
    // again below shows it if it did.
    answer = { ok: false, problem: (error as Error).message, posted: false };
  }
  if (epoch !== projectEpoch()) return;
  update(sending, (previous) => ({ ...previous, [number]: false }));
  if (answer.ok) {
    update(handBackProblems, (previous) => without(previous, number));
    update(commentProblems, (previous) => without(previous, number));
  } else {
    const { problem, posted } = answer;
    update(handBackProblems, (previous) => ({ ...previous, [number]: { problem, posted } }));
  }
  // A comment that is on GitHub leaves the box, so it is not sent a second time.
  if (answer.ok || answer.posted) update(drafts, (previous) => ({ ...previous, [number]: '' }));
  await Promise.all([loadThread(number), afterwards()]);
}

/**
 * Each post's key among the ticket's, for `wholePosts` and for drawing: the panel reads no
 * comment id from GitHub, and the author and the time stay the same when the thread is read
 * again with new comments. Posts of one author in the same second, or with no time, are told
 * apart by their order among those, which a new comment, always later, does not change.
 */
const postKeys = (number: number, posts: readonly Post[]): string[] => {
  const seen = new Map<string, number>();
  return posts.map((post) => {
    const base = `${number}|${post.kind}|${post.author ?? ''}|${post.at ?? ''}`;
    const nth = seen.get(base) ?? 0;
    seen.set(base, nth + 1);
    return `${base}|${nth}`;
  });
};

function PostView({ post, postId }: { post: Post; postId: string }) {
  const cut = excerpt(post.body);
  const whole = cut === null || (read(wholePosts)[postId] ?? false);
  return (
    <Card>
      <Stack gap="xs">
        <Row gap="xs" wrap>
          <Text size="sm" weight="medium">
            {post.author ?? 'una cuenta borrada'}
          </Text>
          {post.kind === 'issue' ? <Badge tone="neutral">abrió el issue</Badge> : null}
          {post.fromConductor ? <Badge tone="accent">Conductor</Badge> : null}
          {post.at === null ? null : <RelativeTime at={Date.parse(post.at)} muted />}
        </Row>
        {post.body.trim() ? (
          <Markdown content={whole ? post.body : cut} />
        ) : (
          <Text muted size="sm">
            (sin texto)
          </Text>
        )}
        {cut === null ? null : (
          <WholeButton
            whole={whole}
            onPress={() => update(wholePosts, (previous) => ({ ...previous, [postId]: !whole }))}
          />
        )}
      </Stack>
    </Card>
  );
}

/**
 * What a ticket's detail lets the person do beyond replying: hand it back, for one in
 * needs-decision, then read again what the hand-back changed. Null for any other state.
 */
export type HandBack = (() => Promise<void>) | null;

function CommentBox({ number, afterHandBack }: { number: number; afterHandBack: HandBack }) {
  const draft = read(drafts)[number] ?? '';
  const problem = read(commentProblems)[number];
  const busy = read(sending)[number] ?? false;
  const handBackProblem = read(handBackProblems)[number];
  const confirming = (read(confirmingHandBack)[number] ?? false) && !draft.trim();
  return (
    <Stack gap="xs">
      <Textarea
        label="Tu respuesta"
        value={draft}
        rows={4}
        placeholder="Se publica en GitHub como un comentario de tu cuenta de gh."
        disabled={busy}
        onChange={(value) => update(drafts, (previous) => ({ ...previous, [number]: value }))}
        onSubmit={() => void postComment(number)}
      />
      {problem ? (
        <Callout tone="danger" title="No se pudo publicar la respuesta">
          <Text>{problem}</Text>
        </Callout>
      ) : null}
      <Row gap="sm">
        <Button
          variant="solid"
          disabled={busy || !draft.trim()}
          onPress={() => void postComment(number)}
        >
          Responder
        </Button>
        {afterHandBack ? (
          <Button
            variant="outline"
            disabled={busy}
            onPress={() => void handBack(number, afterHandBack, false)}
          >
            Devolver al agente
          </Button>
        ) : null}
      </Row>
      {afterHandBack ? (
        <Text muted size="xs">
          Devolver al agente publica tu respuesta, si la escribiste, y quita needs-decision. Si el
          agente dejó una pregunta, el siguiente tick lo reanuda con los comentarios escritos
          después de ella; si no, y ya hizo commits, con los escritos desde su último run; sin
          ninguno, el ticket vuelve a needs-decision. Un ticket sin pregunta y sin commits se lanza
          de nuevo desde la base. Solo cuentan los comentarios de las cuentas de confianza del
          proyecto.
        </Text>
      ) : null}
      {afterHandBack && confirming ? (
        <Callout tone="warning" title="¿Devolver sin respuesta?">
          <Stack gap="xs">
            <Text>{HAND_BACK_WITHOUT_COMMENT}</Text>
            <Row gap="sm">
              <Button
                variant="solid"
                tone="warning"
                disabled={busy}
                onPress={() => void handBack(number, afterHandBack, true)}
              >
                Devolver sin respuesta
              </Button>
              <Button
                variant="ghost"
                onPress={() => update(confirmingHandBack, (previous) => without(previous, number))}
              >
                Cancelar
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}
      {afterHandBack && handBackProblem ? (
        <Callout
          tone="danger"
          title={handBackProblem.posted ? 'No se quitó needs-decision' : 'No se devolvió el ticket'}
        >
          <Text>{handBackProblem.problem}</Text>
        </Callout>
      ) : null}
    </Stack>
  );
}

/** How tall the thread grows before it scrolls, in pixels: about two long comments. */
const THREAD_HEIGHT = 480;

/**
 * The ticket's conversation, read each time it unfolds and each time its detail opens with
 * it open. It shows open as the person left it, or for a ticket in needs-decision.
 */
export function ConversationView({
  number,
  url,
  afterHandBack,
}: {
  number: number;
  url: string;
  /** Given for a ticket in needs-decision: the detail can hand it back (jhancarlosmj/conductor#40). */
  afterHandBack: HandBack;
}) {
  const shown = read(threadReads)[number];
  return (
    <Collapsible
      title="Conversación"
      description="Tu respuesta y el issue con sus comentarios en GitHub, el último primero"
      open={isOpen(threadsOpen, number, read(decisionsSeen)[number] ?? false)}
      onChange={(opened) => {
        choose(threadsOpen, number, opened);
        if (opened) void loadThread(number);
      }}
    >
      <Stack gap="sm">
        <CommentBox number={number} afterHandBack={afterHandBack} />
        <Link href={url}>Abrir en GitHub</Link>
        {shown === undefined ? (
          <Skeleton lines={3} label="Leyendo la conversación" />
        ) : shown.ok ? (
          <Box maxHeight={THREAD_HEIGHT} scroll="y">
            <Stack gap="sm">
              {postKeys(number, shown.value.posts)
                .map((id, index) => ({ post: shown.value.posts[index]!, id }))
                .reverse()
                .map(({ post, id }) => (
                  <PostView key={id} post={post} postId={id} />
                ))}
            </Stack>
          </Box>
        ) : (
          <Callout tone="warning" title="No se pudo leer la conversación">
            <Text>{shown.problem}</Text>
          </Callout>
        )}
      </Stack>
    </Collapsible>
  );
}
