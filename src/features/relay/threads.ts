import { ReadError, transientStatus } from "./errors";
import { isRetryableRead, retryRead } from "./read-retry";
import { readSubthread, subthreadMessages } from "./subthread";
import {
  canonicalChannel,
  MissingThreadBounds,
  threadBounds,
  type ThreadCursor,
} from "./thread-window";
import { isThreadContent, threadReference } from "./thread-reference";
export { threadReference } from "./thread-reference";
import type { ChannelMessage } from "./contracts";
import type { EventData, ReadFilter, RelayEvent } from "./events";
import { newer } from "./events";
import type { LocalEvents } from "./outbox";
import type { Priority, RelayReader } from "./reader";
import type { RecoveryStatus } from "./recovery";
import { listByteSize } from "./budget";
import { foldMessages } from "./fold";
import { compareMessages, MessageClock } from "./message-order";
import { shareMessageRows } from "./row-identity";
import { RESUME_READ_AGE } from "./live";

const AUX = new Set([5, 7, 9005, 40003, 39005, 39006]);
const PAGE_SIZE = 50;
const INITIAL_WINDOW_SIZE = 10;
const INDEX_ANCHOR_AHEAD = 25;
const INDEX_ANCHOR_LIMIT = INDEX_ANCHOR_AHEAD + PAGE_SIZE + 2;
const INDEX_STEP_LIMIT = 105;
const WINDOW_BURST_LIMIT = 105;
const MAX_INDEX_STEPS = 10;
/** Resident pages. Reading past them evicts pages from the window's far end. */
const MAX_PAGES = 50;
/** Resident evidence above which far pages are evicted, never a wipe. */
const MAX_EVENTS = 25_000;
const MAX_BYTES = 32 * 1024 * 1024;
/** The relay's `thread_window` row allowlist excludes legacy diffs (kind 40008). */
const STRICT_WINDOW_KINDS = [9, 40002];
const inChannel = (event: EventData, channelId: string) =>
  event.tags.some(([name, value]) => name === "h" && value === channelId);
/** Relay thread-cursor order (seconds, id); rendered order is `compareMessages`. */
const compare = (a: ThreadCursor, b: ThreadCursor) =>
  a.created_at - b.created_at || a.id.localeCompare(b.id);
const olderOrder = (a: ThreadCursor, b: ThreadCursor) =>
  b.created_at - a.created_at || a.id.localeCompare(b.id);
type IndexSlot = ThreadCursor | null | undefined;
function endOfSecond(rows: readonly ThreadCursor[], index: number) {
  const second = rows[index]?.created_at;
  let end = index;
  while (
    second !== undefined &&
    end + 1 < rows.length &&
    rows[end + 1]?.created_at === second
  )
    end++;
  return end;
}
function tailCut(collected: readonly ThreadCursor[], afterIdx: number) {
  if (collected.length - 1 - afterIdx < INITIAL_WINDOW_SIZE) return undefined;
  const cut = endOfSecond(collected, collected.length - INITIAL_WINDOW_SIZE);
  return cut > afterIdx && cut + 1 < collected.length
    ? collected[cut]
    : undefined;
}
function planIndexStep(
  replies: readonly RelayEvent[],
  previous: readonly ThreadCursor[],
  cursor: ThreadCursor | undefined,
  limit: number,
  minCount: number,
  minSecond: number,
  step: number,
  rawCount = replies.length,
  rawLast: ThreadCursor | undefined = replies.at(-1),
) {
  const collected = [
    ...previous,
    ...replies
      .filter((event) => STRICT_WINDOW_KINDS.includes(event.kind))
      .map(({ created_at, id }) => ({ created_at, id })),
  ];
  const exhausted =
    rawCount < limit || !rawLast || (!!cursor && compare(rawLast, cursor) <= 0);
  if (collected.length > minCount) {
    const floor = Math.max(
      minSecond,
      collected[minCount - 1]?.created_at ?? minSecond,
    );
    const upperIdx = collected.findIndex(
      (row, index) => index >= minCount && row.created_at > floor,
    );
    if (upperIdx >= 0) {
      const endIdx = endOfSecond(collected, upperIdx);
      const upper = collected[endIdx];
      if (upper && (endIdx + 1 < collected.length || exhausted))
        return {
          outcome: "reached" as const,
          upper,
          checkpoints: planIndexCheckpoints(collected, upper, exhausted),
          span: endIdx,
        };
    }
  }
  if (exhausted) {
    const tail = tailCut(collected, -1);
    const checkpoints: IndexSlot[] = tail ? [undefined, tail] : [undefined];
    return {
      outcome: "exhausted" as const,
      checkpoints,
      span: collected.length,
    };
  }
  if (step + 1 >= MAX_INDEX_STEPS)
    return { outcome: "capped" as const, span: collected.length };
  return { outcome: "more" as const, next: rawLast, collected };
}
function planIndexCheckpoints(
  collected: readonly ThreadCursor[],
  upper: ThreadCursor,
  exhausted: boolean,
) {
  const startIdx = collected.findIndex((row) => row.id === upper.id);
  const head: IndexSlot = exhausted ? undefined : null;
  if (startIdx < 0) return [head, upper];
  const marks: IndexSlot[] = [upper];
  let idx = startIdx;
  while (idx + PAGE_SIZE < collected.length) {
    const next = endOfSecond(collected, idx + PAGE_SIZE);
    if (next + 1 === collected.length && !exhausted) break;
    const mark = collected[next];
    if (!mark) break;
    marks.push(mark);
    idx = next;
  }
  const tail = exhausted ? tailCut(collected, idx) : undefined;
  if (tail) marks.push(tail);
  return [head, ...marks.reverse()];
}

export type ThreadOrder = Readonly<{
  ids: readonly string[];
  complete: boolean;
  place?: string | undefined;
  order: "ascending" | "descending" | "ranked";
}>;
type OrderedSource = { owner: object; spec: ThreadOrder; revision: number };
type OrderedWindow = {
  source: OrderedSource;
  first: number;
  end: number;
  ranks: Map<string, number>;
};

function orderRange(
  source: OrderedSource,
  current: OrderedWindow | undefined,
  kind: "refresh" | "more" | "back" | "latest" | "anchor",
  place?: string,
) {
  const { ids, order } = source.spec;
  if (current?.source === source && kind === "refresh")
    return { ...current, ranks: new Map(current.ranks) };
  const index = kind === "latest" ? -1 : ids.indexOf(place ?? "");
  const opening =
    order === "ascending" ? Math.max(0, ids.length - INITIAL_WINDOW_SIZE) : 0;
  const half = PAGE_SIZE / 2;
  let first = index < 0 ? opening : Math.max(0, index - half);
  let end = Math.min(
    ids.length,
    index < 0 ? first + INITIAL_WINDOW_SIZE : index + half,
  );
  if (current?.source === source && (kind === "more" || kind === "back")) {
    first =
      kind === "more" ? current.first : Math.max(0, current.first - PAGE_SIZE);
    end =
      kind === "back"
        ? current.end
        : Math.min(ids.length, current.end + PAGE_SIZE);
  }
  return {
    source,
    first,
    end,
    ranks: new Map(ids.slice(first, end).map((id, rank) => [id, rank])),
  };
}

function orderReplies(
  replies: readonly ChannelMessage[],
  ranks: ReadonlyMap<string, number>,
  unranked: number,
  previous: readonly ChannelMessage[] | undefined,
) {
  const byId = new Map(replies.map((reply) => [reply.id, reply]));
  const ancestors = new Map<string, number>();
  for (const [id, rank] of ranks) {
    const seen = new Set([id]);
    let parent = byId.get(id)?.replyParentId;
    while (parent && byId.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      if (!ranks.has(parent))
        ancestors.set(
          parent,
          Math.min(rank, ancestors.get(parent) ?? Infinity),
        );
      parent = byId.get(parent)?.replyParentId;
    }
  }
  const rankOf = (row: ChannelMessage) =>
    ranks.get(row.id) ?? ancestors.get(row.id) ?? unranked;
  const next = [...replies].sort((a, b) => rankOf(a) - rankOf(b));
  return previous?.length === next.length &&
    previous.every((row, index) => row === next[index])
    ? previous
    : Object.freeze(next);
}

export type ThreadSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "error";
  root: ChannelMessage | undefined;
  replies: readonly ChannelMessage[];
  displayReplies?: readonly ChannelMessage[] | undefined;
  error: string | undefined;
  /** Continuation is possible, not a claim about total thread size or exhaustion. */
  canLoadMore: boolean;
  /** The window is full: the next continuation evicts its first page. */
  limited: boolean;
  /** Pages before the window's first were evicted and can be read again. */
  canLoadBack?: boolean;
  /** Traversal order: strict windows continue toward older replies, legacy
   * toward newer ones. */
  direction?: "older" | "forward" | undefined;
  /** The in-flight or failed read, distinct from the traversal direction. */
  readKind?: "older" | "back" | "refresh" | undefined;
  /** Exact navigation target, folded independently of bounded thread traversal. */
  target?: ChannelMessage | undefined;
  targetStatus?: "loading" | "ready" | "unavailable" | "error" | undefined;
  ordered?: Readonly<OrderedSource> | undefined;
  pinnedTarget?: ChannelMessage | undefined;
  waitingForLegacyWalk?: true | undefined;
  /** Rows include a closed view's resumed rows, until this view's first
   * refresh settles either way. */
  resumed?: true | undefined;
  /** History not read yet may hold the parent of a reply shown without it. */
  seeking?: true | undefined;
  /** A read failed and waits on session recovery, which retries it. */
  recovering?: true | undefined;
}>;
function legacyWalkSettled(next: ThreadSnapshot, recovering: boolean) {
  return !next.canLoadMore || next.limited || !!next.error || recovering;
}

/** What a closed ordinary thread last showed. A view opened from it shows
 * these rows at once, as display only: they are never evidence, and the
 * view's first refresh replaces them. */
export type ThreadResume = Readonly<{
  root: ChannelMessage;
  replies: readonly ChannelMessage[];
  direction: "older" | "forward";
  canLoadMore: boolean;
  limited: boolean;
}>;
/** Every ID a deletion among these events names, valid or not. */
function deletionTargets(events: Iterable<EventData>) {
  const ids = new Set<string>();
  for (const event of events)
    if (event.kind === 5 || event.kind === 9005)
      for (const [name, id] of event.tags) if (name === "e" && id) ids.add(id);
  return ids;
}
/** A resume without the rows any of these retained events deletes. A thread
 * view admits a deletion only beside its target, so a tombstone retained
 * alone would not hide a resumed row. */
export function resumeAfter(
  resume: ThreadResume,
  events: readonly EventData[],
): ThreadResume | undefined {
  const deleted = deletionTargets(events);
  if (deleted.has(resume.root.id)) return undefined;
  const replies = resume.replies.filter((row) => !deleted.has(row.id));
  return replies.length === resume.replies.length
    ? resume
    : Object.freeze({ ...resume, replies });
}
export type ThreadRetarget =
  | "selected"
  | "different"
  | "unavailable"
  | "error"
  | "cancelled";
export type ThreadView = {
  snapshot(): ThreadSnapshot;
  subscribe(listener: () => void): () => void;
  /** Start an opted-in branch with an exact selection and its source root. */
  refresh(selection?: {
    messageId: string;
    sourceThreadId?: string | undefined;
  }): Promise<void>;
  /** Reads older replies; with `through`, keeps paging in this one read until
   * a reply at or before the time it returns is loaded. */
  loadMore(through?: () => number): Promise<void>;
  /** Read again the page evicted just before the window. */
  loadBack(): Promise<void>;
  /** Strict windows: reopen at the newest page when newer pages were evicted. */
  latest(): Promise<void>;
  setOrder?(
    owner: object,
    spec: ThreadOrder | null,
    place?: string,
  ): number | false;
  /** Keep this reply loaded through eviction until it is cleared with
   * `undefined`: the parent of a reply being written. */
  pin(id: string | undefined): void;
  /** Change exact selection only when verified ancestry belongs to this thread. */
  retarget(messageId: string, signal: AbortSignal): Promise<ThreadRetarget>;
  dispose(): void;
};
/** Why an exact read can't show its target: this channel holds no such message
 * (`not-found`), or the read failed (`unavailable`). A failed thread read also
 * fails a target that is its `root`. Undefined while the read may still show it. */
export function threadFailure(
  snapshot: ThreadSnapshot,
  root: boolean,
): "not-found" | "unavailable" | undefined {
  if (root && snapshot.status === "error") return "unavailable";
  if (snapshot.targetStatus === "unavailable") return "not-found";
  if (snapshot.targetStatus === "error") return "unavailable";
  return undefined;
}

/** Session-owned evidence. Finite page cursors NEVER come from the live/local display union. */
export function createThreadView({
  channelId,
  messageId,
  relayAuthor,
  signingAuthority,
  agentOwner,
  reader: sourceReader,
  targetReader: sourceTargetReader = sourceReader,
  admitTarget,
  seed,
  resume,
  local,
  canAccess,
  canRefresh = canAccess,
  visible,
  notify,
  exact = false,
  subthread = false,
  priority = "foreground",
  admit = (events) => events,
  clock = new MessageClock(),
  dropped: openedDropped = false,
  now = Date.now,
  recover,
  maxEvents = MAX_EVENTS,
}: {
  channelId: string;
  messageId: string;
  relayAuthor: string;
  /** Explicit NIP-11 self; only it may attribute messages to others. */
  signingAuthority?: string | undefined;
  agentOwner?: ((pubkey: string) => string | undefined) | undefined;
  reader: RelayReader;
  targetReader?: RelayReader;
  admitTarget?: (events: readonly RelayEvent[]) => readonly RelayEvent[];
  seed: RelayEvent | undefined;
  /** Ignored by exact views and by a view of a reply. */
  resume?: ThreadResume | undefined;
  local: LocalEvents | undefined;
  canAccess(): boolean;
  /** Cached membership can display saved rows but cannot authorize a network retry. */
  canRefresh?(): boolean;
  visible(events: readonly RelayEvent[]): readonly RelayEvent[];
  notify(listener: () => void): void;
  exact?: boolean;
  /** Project the branch anchored by the opening message. */
  subthread?: boolean;
  /** Admission for every read this view makes. A passive reader, one that
   * only decorates a link, takes `background` so an opened or previewed
   * conversation's reads start ahead of it. */
  priority?: Priority | undefined;
  /** The session's send clock; rendered replies raise its channel watermark. */
  clock?: MessageClock;
  /** Exact finite reads enter session reconciliation only after a complete fold. */
  admit?:
    | ((events: readonly RelayEvent[]) => readonly RelayEvent[])
    | undefined;
  /** Opened while the stream was down, or before it was up: the first read
   * is the snapshot its establishment refresh must reach. */
  dropped?: boolean;
  /** The store's clock: a thread resumes with no read on the same age rule. */
  now?: (() => number) | undefined;
  /** Set for a view a person reads, not one that decorates a link. A transient
   * read failure keeps the state its read began in, for session recovery to
   * retry, and older pages are read for a loaded reply's missing parent.
   * Called when `recovery()` may have changed. */
  recover?: (() => void) | undefined;
  maxEvents?: number | undefined;
}) {
  // Only a view with `recover` is a session recovery source. The existing
  // selection/page controllers still own cancellation and stale-result fencing.
  const retrying = (source: RelayReader): RelayReader => ({
    read: (filters, settings) =>
      retryRead(
        (signal) => source.read(filters, { priority, ...settings, signal }),
        settings?.signal ?? new AbortController().signal,
        (error) => canRefresh() && isRetryableRead(error),
      ),
  });
  const reader = retrying(sourceReader);
  const targetReader = retrying(sourceTargetReader);
  const acceptTarget = admitTarget ?? admit;
  // Only a view created exact reads through a reader that returns rows
  // unadmitted; a retarget makes a view exact but keeps its reader.
  const unadmitted = exact;
  const subthreadId = subthread ? messageId : undefined;
  let branchOpening: Parameters<ThreadView["refresh"]>[0];
  let disposed = false;
  let rootId: string | undefined;
  let rootUnavailable = false;
  let targetStatus: ThreadSnapshot["targetStatus"] = exact
    ? "loading"
    : undefined;
  let remote: readonly RelayEvent[] = [];
  let remoteIds = new Set<string>();
  let staged: readonly RelayEvent[] = [];
  let selectionStaged: readonly RelayEvent[] = [];
  let selectionController: AbortController | undefined;
  let selectionRevision = 0;
  let waitingForLegacyWalk = false;
  // A selected reply stays in the rows after a retarget back to the root.
  let selectedReply = false;
  // Strict reads require transport-supplied binding authority. Missing scope is
  // a configuration error, not evidence of an old relay that permits fallback.
  let mode: "probe" | "older" | "legacy" = canonicalChannel.test(channelId)
    ? "probe"
    : "legacy";
  /** Where each page of the traversal starts (undefined: its origin), plus
   * the continuation past the last page read. Only pages [lo, pages) are
   * resident: the rest were evicted, and are read again from their start. */
  let starts: IndexSlot[] = [];
  let lo = 0;
  let pages = 0;
  /** The last page read proved more history past it. */
  let hasMore = false;
  /** A size bound evicted a page: the window is full, whatever its page count. */
  let filled = false;
  let orderRevision = 0;
  let orderedSource: OrderedSource | undefined;
  let orderedWindow: OrderedWindow | undefined;
  const sentInOrder = new Set<string>();
  let admittingOrder: ReadonlySet<RelayEvent> | undefined;
  let pinned: string | undefined;
  /** Evicted events, so a live deletion of one is kept for when it is read again. */
  const evicted = new Set<string>();
  const isReply = (event: RelayEvent) =>
    !AUX.has(event.kind) &&
    event.id !== rootId &&
    inChannel(event, channelId) &&
    threadReference(event)?.rootId === rootId;
  /** Replies a strict refresh must reach from its newest page. The selected
   * target and the pinned reply are retained beyond traversal by design. */
  const unverified = () =>
    new Set(
      remote
        .filter(
          (event) =>
            isReply(event) &&
            event.id !== subthreadId &&
            event.id !== pinned &&
            !(exact && event.id === messageId),
        )
        .map((event) => event.id),
    );
  /** Traversal order, as each relay pages: strict windows newest first with
   * ids ascending within a second, legacy oldest first. */
  const order = (a: ThreadCursor, b: ThreadCursor) =>
    mode === "older" ? olderOrder(a, b) : compare(a, b);
  /** A row past an evicted page boundary. Each page holds the rows after its
   * start, up to and including the next page's start. */
  const outside = (event: RelayEvent) => {
    if (orderedWindow)
      return !orderedWindow.ranks.has(event.id) && !sentInOrder.has(event.id);
    const first = lo > 0 ? (starts[lo] ?? undefined) : undefined;
    const last =
      pages < starts.length - 1 || (mode === "older" && hasMore)
        ? (starts[pages] ?? undefined)
        : undefined;
    return (
      (!!first && order(event, first) <= 0) ||
      (!!last && order(event, last) > 0)
    );
  };
  const canContinue = () => hasMore || pages < starts.length - 1;
  const paging = () =>
    orderedWindow
      ? {
          canLoadMore: orderedWindow.end < orderedWindow.source.spec.ids.length,
          canLoadBack: orderedWindow.first > 0,
          limited: false,
        }
      : {
          canLoadMore: canContinue(),
          canLoadBack: lo > 0,
          limited: canContinue() && (pages - lo >= MAX_PAGES || filled),
        };
  function rewind() {
    filled = false;
    reading = undefined;
    starts = [];
    lo = 0;
    pages = 0;
    hasMore = false;
  }
  /** Drop replies outside the window with their overlays. Deletions are kept
   * for the view's lifetime, so an evicted reply read again can never show
   * as undeleted; so are the exact target and every resident reply's
   * ancestors, so eviction never detaches a reply from its parent. */
  function evict(gone: (event: RelayEvent) => boolean = outside) {
    const byId = new Map(remote.map((event) => [event.id, event]));
    const kept = new Set<string>();
    const hold = (id: string | undefined) => {
      for (
        let event = id ? byId.get(id) : undefined;
        event && !kept.has(event.id);
        event = byId.get(threadReference(event)?.parentId ?? "")
      )
        kept.add(event.id);
    };
    for (const event of remote)
      if (isReply(event) && !gone(event)) hold(event.id);
    if (exact) hold(messageId);
    if (subthreadId) hold(subthreadId);
    hold(pinned);
    const dropped = new Set(
      remote
        .filter((event) => isReply(event) && !kept.has(event.id))
        .map((event) => event.id),
    );
    if (!dropped.size) return;
    for (let more = true; more; ) {
      more = false;
      for (const event of remote) {
        if (
          !AUX.has(event.kind) ||
          event.kind === 5 ||
          event.kind === 9005 ||
          dropped.has(event.id)
        )
          continue;
        const targets = event.tags.filter(([name]) => name === "e");
        if (
          targets.length &&
          targets.every(([, id]) => dropped.has(id ?? ""))
        ) {
          dropped.add(event.id);
          more = true;
        }
      }
    }
    for (const id of dropped) evicted.add(id);
    setRemote(remote.filter((event) => !dropped.has(event.id)));
    if (held) held = new Set([...held].filter((id) => !dropped.has(id)));
  }
  const over = () =>
    remote.length > maxEvents || listByteSize(remote) > MAX_BYTES;
  /** Live replies grew the only resident page: end a page at its middle
   * reply, so one half can be evicted and read again from there. */
  function split() {
    const rows = remote
      .filter((event) => isReply(event) && !outside(event))
      .sort(order);
    const cut = rows[Math.ceil(rows.length / 2) - 1];
    if (rows.length < 2 || !cut) return false;
    starts.splice(pages, 0, { created_at: cut.created_at, id: cut.id });
    pages++;
    if (starts.length <= pages) starts.length = pages + 1;
    return true;
  }
  /** Evict whole pages from one end until the window fits. The last page
   * always stays, so one oversized page is held rather than lost; live
   * growth may divide it. */
  function shrink(from: "start" | "end", live = false) {
    let moved = false;
    while (
      pages - lo > MAX_PAGES ||
      (over() && (pages - lo > 1 || (live && pages - lo === 1 && split())))
    ) {
      if (from === "start") lo++;
      else pages--;
      evict();
      moved = true;
    }
    filled ||= moved;
    return moved;
  }
  const oldest = () => (mode === "older" ? "end" : "start");
  /** The end of the window the last page read landed at. */
  let reading: "start" | "end" | undefined;
  /** Live growth evicts the oldest end, away from where replies arrive. A
   * window off that end evicts away from the page last read instead. */
  const away = () => {
    if (!reading || (mode === "older" ? lo === 0 : !canContinue()))
      return oldest();
    return reading === "end" ? "start" : "end";
  };
  /** The replies held when the stream dropped, or read while it was down,
   * until the refresh after it is back completes. The re-established stream
   * replays its last minutes before that refresh; those replies are newer
   * than any gap, not overlap with it. */
  let held: Set<string> | undefined;
  /** The stream is down: a completed refresh keeps `held`, taking one from
   * its replies if the view has none. Only its establishment refresh clears it. */
  let dropped = openedDropped;
  /** The view was ready, with no read running, when the stream dropped, and
   * its replies came from a refresh started at most `RESUME_READ_AGE` before:
   * they reached the live stream then. Cleared by any establishment. */
  let liveAtDrop = false;
  /** When the refresh whose replies the view holds started. */
  let readAt = -Infinity;
  let controller: AbortController | undefined;
  /** Replies that arrived outside the window while a read ran: the window it
   * lands on may hold them. */
  let arrivals: RelayEvent[] = [];
  /** A refresh requested while a read runs; the stream's return carries over. */
  let again: false | "refresh" | "established" = false;
  /** An older page asked for while a read runs or a quiet failure waits, read
   * after it: `true`, or the frontier to read to. */
  let older: (() => number) | boolean = false;
  /** A window move requested while a read runs or a quiet failure waits. */
  let queued: false | "back" | "latest" | { anchor: string | undefined } =
    false;
  /** The read that failed transiently, which session recovery retries. */
  let failed: "refresh" | "older" | undefined;
  /** The read running is one for a missing parent, or `null` once the relay
   * rejected one: no other follows. See `advance`. */
  let seek: AbortController | null | undefined;
  /** Resumed rows shown beside the evidence until the first refresh settles.
   * That refresh reads as a fresh view would, in the background. */
  let shown: ThreadResume | undefined;
  let snapshot: ThreadSnapshot = Object.freeze({
    status: "idle",
    root: undefined,
    replies: Object.freeze([]),
    error: undefined,
    canLoadMore: false,
    canLoadBack: false,
    limited: false,
  });
  const listeners = new Set<() => void>();
  // The last fold's local and profile inputs: its operations and the agent
  // owners it looked up.
  let localInputs: ReturnType<LocalEvents["snapshot"]> = [];
  let owners = new Map<string, string | undefined>();
  // Resumed rows re-verified against a changed owner, kept stable per verdict.
  const reattributed = new WeakMap<ChannelMessage, ChannelMessage>();
  function overlayClosure<T extends EventData>(
    events: readonly T[],
    relatedIds: ReadonlySet<string>,
    evicted?: ReadonlySet<string>,
  ) {
    const result = new Map<string, T>();
    for (let hop = 0; hop < 2; hop++) {
      for (const event of events) {
        if (!AUX.has(event.kind) || result.has(event.id)) continue;
        const deletion = event.kind === 5 || event.kind === 9005;
        if (
          event.tags.some(
            ([name, value]) =>
              name === "e" &&
              (relatedIds.has(value ?? "") ||
                result.has(value ?? "") ||
                (deletion && evicted?.has(value ?? ""))),
          )
        ) {
          result.set(event.id, event);
        }
      }
    }
    return result.values();
  }
  function related<T extends EventData>(
    events: readonly T[],
    selectedId = exact ? messageId : undefined,
  ): T[] {
    if (!rootId && !selectedId) return [];
    const rows = events.filter(
      (event) =>
        !AUX.has(event.kind) &&
        event.kind !== 39007 &&
        inChannel(event, channelId) &&
        (event.id === rootId ||
          (!!selectedId && event.id === selectedId) ||
          (!!rootId && threadReference(event)?.rootId === rootId)),
    );
    const ids = new Set([
      ...(selectedId ? [selectedId] : []),
      ...[...remote, ...staged, ...selectionStaged, ...arrivals, ...rows].map(
        (event) => event.id,
      ),
    ]);
    const result = new Map(rows.map((event) => [event.id, event]));
    for (const event of overlayClosure(events, ids, evicted))
      result.set(event.id, event);
    return [...result.values()];
  }
  function union(...batches: readonly (readonly RelayEvent[])[]) {
    const events = new Map<string, RelayEvent>();
    const summaries = new Map<string, RelayEvent>();
    for (const event of batches.flat()) {
      if (event.kind === 39005) {
        const target = event.tags.find(([name]) => name === "e")?.[1];
        if (!target || event.pubkey !== relayAuthor) continue;
        const previous = summaries.get(target);
        const latest = newer(previous, event);
        if (latest !== event) continue;
        if (previous) events.delete(previous.id);
        summaries.set(target, event);
      }
      events.set(event.id, event);
    }
    // Match the fold before budgeting; messages and tombstones remain evidence.
    return [...events.values()];
  }
  /** A fold that changed nothing keeps the snapshot and notifies no one. */
  function emit(next: ThreadSnapshot) {
    // A parent retained but not shown, as a deleted one is, is not coming.
    const known = new Set(next.replies.map((row) => row.id));
    const seeking =
      !orderedSource &&
      seek !== null &&
      (next.direction
        ? next.direction === "older" && next.canLoadMore && !next.limited
        : next.status === "idle" || next.status === "loading") &&
      next.replies.some(
        (row) =>
          row.replyParentId &&
          row.replyParentId !== rootId &&
          !known.has(row.replyParentId) &&
          !remoteIds.has(row.replyParentId),
      );
    if (legacyWalkSettled(next, !!failed)) waitingForLegacyWalk = false;
    next = {
      ...next,
      seeking: seeking || undefined,
      recovering: failed ? true : undefined,
      waitingForLegacyWalk: waitingForLegacyWalk || undefined,
    };
    const keys = Object.keys(next) as (keyof ThreadSnapshot)[];
    if (keys.every((key) => next[key] === snapshot[key])) return;
    snapshot = Object.freeze(next);
    for (const listener of listeners) notify(listener);
  }
  function publishStatus(patch: Partial<ThreadSnapshot>) {
    if (disposed) return;
    emit({
      ...snapshot,
      ...patch,
      ...(exact
        ? {
            target: targetStatus === "ready" ? snapshot.target : undefined,
            targetStatus,
          }
        : {}),
    });
  }
  /** This thread's local operations; others never reach its fold. */
  function localOperations() {
    const operations = (canAccess() ? (local?.snapshot() ?? []) : []).filter(
      // Failed reply intent stays visible for same-event retry, just like channel
      // messages; failed edits/reactions must not change the rendered content.
      (item) => item.delivery !== "failed" || isThreadContent(item.event),
    );
    const events = new Set(related(operations.map((item) => item.event)));
    return operations.filter((item) => events.has(item.event));
  }
  function publish(patch: Partial<ThreadSnapshot> = {}) {
    if (disposed) return;
    const operations = localOperations();
    localInputs = operations;
    const inputs = new Map(
      remote.map((event) => [event.id, event as EventData]),
    );
    for (const item of operations) inputs.set(item.event.id, item.event);
    if (orderedWindow)
      for (const item of operations)
        if (isThreadContent(item.event)) sentInOrder.add(item.event.id);
    const deliveries = new Map(operations.map((item) => [item.event.id, item]));
    const looked = new Map<string, string | undefined>();
    owners = looked;
    // A resumed row was attributed by the owner its agent had when the thread
    // closed. Verify it again as the fold would, against the owner now.
    const attributed = (row: ChannelMessage) => {
      const relayed = row.relayedFrom;
      if (!relayed) return row;
      const owner = agentOwner?.(relayed.agent);
      looked.set(relayed.agent, owner);
      const verified = !row.signerId && owner === row.authorId;
      if (verified === relayed.verified) return row;
      const cached = reattributed.get(row);
      if (cached?.relayedFrom?.verified === verified) return cached;
      const next = Object.freeze({
        ...row,
        relayedFrom: Object.freeze({ ...relayed, verified }),
      });
      reattributed.set(row, next);
      return next;
    };
    const sourceRows = shareMessageRows(
      [
        ...(snapshot.root ? [snapshot.root] : []),
        ...snapshot.replies,
        ...(snapshot.pinnedTarget ? [snapshot.pinnedTarget] : []),
      ],
      foldMessages(
        channelId,
        relayAuthor,
        rootUnavailable && !exact ? [] : [...inputs.values()],
        {
          includeReplies: true,
          signingAuthority,
          agentOwner:
            agentOwner &&
            ((pubkey) => {
              const owner = agentOwner(pubkey);
              looked.set(pubkey, owner);
              return owner;
            }),
        },
      ).map((row) => {
        const item = deliveries.get(row.id);
        return item
          ? Object.freeze({
              ...row,
              delivery: item.delivery,
              deliveryError: item.error,
            })
          : row;
      }),
    );
    const displayedRoot = subthreadId ?? rootId;
    let rows = sourceRows;
    if (subthreadId) {
      if (
        rootUnavailable ||
        !sourceRows.some((row) => row.id === rootId) ||
        !sourceRows.some((row) => row.id === subthreadId)
      )
        rows = [];
      else if (subthreadId !== rootId)
        rows = subthreadMessages(
          sourceRows,
          subthreadId,
          targetStatus === "ready" ? messageId : undefined,
        );
    }
    const target =
      targetStatus === "ready"
        ? rows.find((row) => row.id === messageId)
        : undefined;
    if (targetStatus === "ready" && !target) targetStatus = "unavailable";
    const readable = rows.filter(
      (row) => !exact || row.id !== messageId || targetStatus === "ready",
    );
    const pinnedTarget = pinned
      ? readable.find((row) => row.id === pinned)
      : undefined;
    const byId = new Map(remote.map((event) => [event.id, event]));
    const inWindow = new Set<string>();
    const holdWindow = (id: string | undefined) => {
      for (
        let event = id ? byId.get(id) : undefined;
        event && !inWindow.has(event.id);
        event = byId.get(threadReference(event)?.parentId ?? "")
      )
        inWindow.add(event.id);
    };
    for (const event of remote)
      if (isReply(event) && !outside(event)) holdWindow(event.id);
    const exactEvent = exact ? byId.get(messageId) : undefined;
    if (
      exact &&
      !orderedWindow &&
      (mode !== "older" ||
        rootUnavailable ||
        !!subthreadId ||
        (!!exactEvent && !STRICT_WINDOW_KINDS.includes(exactEvent.kind)))
    )
      holdWindow(messageId);
    const windowReplies = readable.filter(
      (row) =>
        row.id !== displayedRoot &&
        (!rootUnavailable || row.id === messageId) &&
        (orderedWindow
          ? inWindow.has(row.id) || sentInOrder.has(row.id)
          : !byId.has(row.id) || inWindow.has(row.id)),
    );
    const cutSecond =
      !orderedWindow && mode === "older" && lo > 0
        ? starts[lo]?.created_at
        : undefined;
    const cutKeep = new Set<string>();
    if (
      cutSecond !== undefined &&
      windowReplies.some((row) => row.createdAt !== cutSecond)
    ) {
      const rowById = new Map(windowReplies.map((row) => [row.id, row]));
      const keepRow = (id: string | undefined) => {
        for (
          let row = id ? rowById.get(id) : undefined;
          row && !cutKeep.has(row.id);
          row = row.replyParentId ? rowById.get(row.replyParentId) : undefined
        )
          cutKeep.add(row.id);
      };
      for (const row of windowReplies)
        if (
          row.createdAt !== cutSecond ||
          (exact && row.id === messageId) ||
          deliveries.has(row.id)
        )
          keepRow(row.id);
    }
    const nextReplies = (
      cutKeep.size
        ? windowReplies.filter((row) => cutKeep.has(row.id))
        : windowReplies
    ).sort(compareMessages);
    for (const row of nextReplies)
      clock.observe(channelId, row.createdAtMs ?? row.createdAt * 1000);
    let nextRoot = !rootUnavailable
      ? readable.find((row) => row.id === displayedRoot)
      : undefined;
    if (shown && !rootUnavailable) {
      // Evidence wins. A resumed row fills in only an event not read yet, and
      // never one a retained deletion names, valid or not: the refresh decides.
      const read = deletionTargets(inputs.values());
      for (const event of inputs.values()) read.add(event.id);
      nextReplies.push(
        ...shown.replies.filter((row) => !read.has(row.id)).map(attributed),
      );
      nextReplies.sort(compareMessages);
      if (!read.has(shown.root.id)) nextRoot ??= attributed(shown.root);
    }
    const replies =
      snapshot.replies.length === nextReplies.length &&
      snapshot.replies.every((row, index) => row === nextReplies[index])
        ? snapshot.replies
        : Object.freeze(nextReplies);
    const displayReplies = orderedWindow
      ? orderReplies(
          replies,
          orderedWindow.ranks,
          orderedWindow.source.spec.order === "descending" ? -1 : Infinity,
          snapshot.displayReplies,
        )
      : undefined;
    emit({
      ...snapshot,
      ...patch,
      root: nextRoot,
      replies,
      displayReplies,
      ordered: orderedWindow?.source,
      pinnedTarget,
      resumed: shown ? true : undefined,
      ...(exact ? { target, targetStatus } : {}),
    });
  }
  function setRemote(events: readonly RelayEvent[]) {
    remote = events;
    remoteIds = new Set(events.map((event) => event.id));
  }
  function receive(events: readonly RelayEvent[]) {
    if (disposed || !canAccess() || (!rootId && !exact)) return;
    const fresh = events.filter(
      (event) => !remoteIds.has(event.id) && !admittingOrder?.has(event),
    );
    if (!fresh.length) return;
    // A reply past an evicted page would show beyond the gap; it returns
    // with its page, unless a read moving the window lands over it first.
    const found = related(fresh);
    const incoming = found.filter(
      (event) => !isReply(event) || !outside(event),
    );
    const heldOff = found.filter((event) => isReply(event) && outside(event));
    for (const event of heldOff) evicted.add(event.id);
    if (controller && heldOff.length) arrivals.push(...heldOff);
    if (!incoming.length) return;
    setRemote(union(remote, incoming));
    // A read in progress fits the window when it lands.
    publish(
      !orderedWindow && !controller && shrink(away(), true) ? paging() : {},
    );
    advance();
  }
  /** Reads the next older page once no read runs or waits on recovery: one
   * asked for, else, in the background, one that may hold the parent of a
   * reply shown without it. Each page that lands advances again. */
  function advance() {
    if (disposed || controller || failed) return;
    if (queued) {
      const kind = queued;
      queued = false;
      if (typeof kind === "string") void run(kind);
      else void run("anchor", false, undefined, false, kind.anchor);
    } else if (older) {
      const through = older === true ? undefined : older;
      older = false;
      void run("more", false, through);
    } else if (
      !orderedSource &&
      recover &&
      // A resumed view has no page of its own to read on from yet.
      pages > 0 &&
      snapshot.status === "ready" &&
      snapshot.seeking
    )
      void run("more", false, undefined, true);
  }
  if (
    !subthreadId &&
    seed &&
    canAccess() &&
    isThreadContent(seed) &&
    inChannel(seed, channelId)
  ) {
    rootId = threadReference(seed)?.rootId ?? seed.id;
    if (seed.id === rootId) {
      remote = [seed];
      remoteIds.add(seed.id);
    }
    publish();
  }
  if (
    resume &&
    !exact &&
    canAccess() &&
    resume.root.id === messageId &&
    (!rootId || rootId === messageId)
  ) {
    rootId = messageId;
    shown = resume;
    publish({
      status: "ready",
      direction: resume.direction,
      canLoadMore: resume.canLoadMore,
      limited: resume.limited,
    });
  }
  function purge(clear = false) {
    // A purged view no longer holds what the stream delivered before the drop.
    liveAtDrop = false;
    readAt = -Infinity;
    controller?.abort();
    selectionController?.abort();
    selectionController = undefined;
    selectionStaged = [];
    controller = undefined;
    arrivals = [];
    again = false;
    older = false;
    queued = false;
    failed = undefined;
    staged = [];
    shown = undefined;
    if (exact) targetStatus = "loading";
    if (clear || !canAccess()) {
      remote = [];
      staged = [];
      evicted.clear();
      orderedSource = orderedWindow = undefined;
      sentInOrder.clear();
      pinned = undefined;
      rootId = undefined;
      rewind();
      held = undefined;
    } else remote = visible(remote);
    remoteIds = new Set(remote.map((event) => event.id));
    publish({
      status: "idle",
      canLoadMore: false,
      canLoadBack: false,
      limited: false,
      error: canAccess()
        ? "Thread read interrupted. Refresh to continue."
        : "This channel is no longer available.",
      readKind: undefined,
    });
    recover?.();
  }
  async function readExactOverlays(filter: ReadFilter, signal: AbortSignal) {
    const result: RelayEvent[] = [];
    let request = filter;
    let cursor: ThreadCursor | undefined;
    for (;;) {
      const page = await targetReader.read([request], {
        signal,
        exactEvidencePage: true,
      });
      signal.throwIfAborted();
      const boundary = cursor;
      if (boundary && page.some((event) => olderOrder(event, boundary) <= 0))
        throw new Error("Thread overlay pagination did not advance.");
      result.push(...page);
      if (page.length < request.limit) return result;
      const next = [...page].sort(olderOrder).at(-1);
      if (!next) return result;
      cursor = next;
      request = {
        ...filter,
        until: next.created_at,
        before_id: next.id,
      };
    }
  }
  async function readExact(
    ids: string[],
    signal: AbortSignal,
    stage: (events: readonly RelayEvent[]) => void,
    select: (rows: RelayEvent[]) => RelayEvent[] | Promise<RelayEvent[]>,
    paginate = false,
  ) {
    const readOverlays = (filter: ReadFilter) =>
      paginate
        ? readExactOverlays(filter, signal)
        : targetReader.read([filter], { signal });
    const targets = targetReader.read(
      [{ ids, "#h": [channelId], limit: ids.length }],
      { signal },
    );
    const overlays = readOverlays({
      kinds: [5, 7, 9005, 40003, 39005],
      "#e": ids,
      limit: 500,
    });
    overlays.catch(() => undefined);
    const response = await targets;
    signal.throwIfAborted();
    const rows = await select(
      visible(response).filter(
        (event) =>
          ids.includes(event.id) &&
          isThreadContent(event) &&
          inChannel(event, channelId),
      ),
    );
    signal.throwIfAborted();
    if (!rows.length && !paginate) return [];
    stage(rows);
    const direct = await overlays;
    signal.throwIfAborted();
    const rowIds = new Set(rows.map((row) => row.id));
    let evidence = union(rows, [
      ...overlayClosure(direct, rowIds, paginate ? new Set(ids) : undefined),
    ]);
    stage(evidence);
    const overlayIds = union(remote, evidence)
      .filter(
        (event) =>
          AUX.has(event.kind) &&
          event.tags.some(([name, id]) => name === "e" && rowIds.has(id ?? "")),
      )
      .map((event) => event.id);
    for (let index = 0; index < overlayIds.length; index += 500) {
      const batch = overlayIds.slice(index, index + 500);
      const tombstones = await readOverlays({
        kinds: [5, 9005],
        "#e": batch,
        limit: 500,
      });
      signal.throwIfAborted();
      evidence = union(evidence, [
        ...overlayClosure(tombstones, new Set(batch)),
      ]);
    }
    const stagedIds = new Set(evidence.map((event) => event.id));
    return union(
      evidence,
      remote.filter(
        (event) =>
          (event.kind === 5 || event.kind === 9005) &&
          event.tags.some(
            ([name, id]) => name === "e" && stagedIds.has(id ?? ""),
          ),
      ),
    );
  }
  // Exact selection shares the same bounded evidence and live reconciliation
  // as initial navigation, but never uses the selected row as a page cursor.
  async function readTarget(
    id: string,
    owned: AbortController,
    expectedRoot?: string,
    selecting = false,
  ): Promise<ThreadRetarget> {
    if (!/^[0-9a-f]{64}$/.test(id)) return "unavailable";
    const active = () =>
      !disposed &&
      !owned.signal.aborted &&
      (selecting ? selectionController : controller) === owned;
    const stage = (events: readonly RelayEvent[]) => {
      if (selecting) selectionStaged = events;
      else staged = events;
    };
    let resolvedRoot: string | undefined;
    let rejected: ThreadRetarget = "unavailable";
    const evidence = await readExact(
      [id],
      owned.signal,
      stage,
      async ([event]) => {
        if (!event || !active()) return [];
        resolvedRoot = threadReference(event)?.rootId ?? event.id;
        if (expectedRoot && resolvedRoot !== expectedRoot) {
          rejected = "different";
          return [];
        }
        stage([event]);
        if (subthreadId && subthreadId !== resolvedRoot && id !== subthreadId) {
          const branch = await readSubthread(
            [event],
            { channel: channelId, root: resolvedRoot, anchor: subthreadId },
            [9, 40002, 40008],
            async (filters) =>
              visible(
                await targetReader.read(filters, { signal: owned.signal }),
              ),
            new Map(remote.map((row) => [row.id, row])),
          );
          if (!active()) return [];
          if (!branch.events.length) {
            rejected = "different";
            stage([]);
            return [];
          }
        }
        return [event];
      },
    );
    if (!active()) return "cancelled";
    if (!evidence.length) return rejected;
    const accepted = acceptTarget(evidence);
    if (!active()) return "cancelled";
    if (!accepted.some((event) => event.id === id)) {
      stage([]);
      return "unavailable";
    }
    // Rejected first-open evidence must never latch a root that later live
    // traffic could populate. Resolve identity only after final admission.
    if (!selecting) rootId = resolvedRoot;
    const combined = union(remote, related(accepted, id));
    setRemote(combined);
    stage([]);
    if (
      (selecting || subthreadId) &&
      !foldMessages(channelId, relayAuthor, combined, {
        includeReplies: true,
        signingAuthority,
        agentOwner,
      }).some((row) => row.id === id)
    ) {
      // Keep real tombstones, but do not replace the selected target with a
      // message whose complete fold is unavailable.
      publish();
      return "unavailable";
    }
    return "selected";
  }
  type ReadCtx = {
    owned: AbortController;
    active: () => boolean;
    yielding: { priority?: Priority };
  };
  const findReply = (id: string) =>
    remote.find((event) => event.id === id && isReply(event));
  const publishReady = (extra?: Partial<ThreadSnapshot>) =>
    publish({
      status: "ready",
      error: undefined,
      readKind: undefined,
      ...paging(),
      ...extra,
    });
  function stopRun() {
    controller?.abort();
    waitingForLegacyWalk = false;
    controller = undefined;
    arrivals = [];
    older = false;
    queued = false;
    failed = undefined;
  }
  const hasValidRoot = (events: readonly RelayEvent[]) =>
    events.some(
      (event) =>
        event.id === rootId &&
        isThreadContent(event) &&
        inChannel(event, channelId) &&
        !threadReference(event),
    );
  const needsAnchorFor = (event: RelayEvent) =>
    pages === 0 ||
    outside(event) ||
    (lo > 0 && starts[lo]?.created_at === event.created_at) ||
    (hasMore && starts[pages]?.created_at === event.created_at);
  function failRootUnavailable(
    deferredRevision?: number,
    patch?: Partial<ThreadSnapshot>,
  ) {
    rootUnavailable = true;
    orderedSource = orderedWindow = undefined;
    sentInOrder.clear();
    rewind();
    if (deferredRevision === selectionRevision) targetStatus = "ready";
    publish({ canLoadMore: false, canLoadBack: false, ...patch });
  }
  const threadFilter = (limit: number, extra: Partial<ReadFilter>) =>
    ({
      kinds: STRICT_WINDOW_KINDS,
      "#h": [channelId],
      "#e": [rootId ?? ""],
      depth_limit: 100,
      limit,
      ...extra,
    }) satisfies ReadFilter;
  const indexFilter = (limit: number, cursor?: ThreadCursor) =>
    threadFilter(limit, {
      include_aux: false,
      ...(cursor
        ? { thread_cursor: cursor.created_at, thread_cursor_id: cursor.id }
        : {}),
    });
  function commitAnchor(
    anchored: {
      starts: IndexSlot[];
      lo: number;
      pages: number;
      hasMore: boolean;
      rawPages: readonly (readonly RelayEvent[])[];
    },
    active: () => boolean,
    options: {
      replace?: boolean;
      startedAt?: number;
      selection?: { id: string } | { revision: number };
      stopMain?: boolean;
    } = {},
  ) {
    const admitted = acceptTarget(union(...anchored.rawPages));
    if (!active()) return "cancelled" as const;
    if (!hasValidRoot(admitted)) return "root-unavailable" as const;
    if (options.stopMain) {
      stopRun();
      orderedSource = undefined;
    }
    orderedWindow = undefined;
    sentInOrder.clear();
    mode = "older";
    ({ starts, lo, pages, hasMore } = anchored);
    filled = false;
    reading = undefined;
    setRemote(union(remote, related(admitted)));
    rootUnavailable = false;
    if (options.replace && options.startedAt !== undefined) {
      readAt = options.startedAt;
      if (!dropped) held = undefined;
      else if (!held?.size) held = unverified();
      shown = undefined;
    }
    const sel = options.selection;
    if (sel && "id" in sel) {
      selectionRevision++;
      messageId = sel.id;
      exact = true;
      selectedReply = true;
      targetStatus = "ready";
    } else if (sel && "revision" in sel && sel.revision === selectionRevision)
      targetStatus = "ready";
    const arrived = arrivals.filter((event) => !outside(event));
    if (arrived.length) setRemote(union(remote, arrived));
    evict();
    shrink("start");
    publishReady({ direction: "older" });
    return "committed" as const;
  }
  async function findIndexUpper(
    from: ThreadCursor,
    minCount: number,
    minSecond: number,
    ctx: ReadCtx,
    initialBatch?: readonly RelayEvent[],
    firstLimit = INDEX_STEP_LIMIT,
  ) {
    if (!rootId) return { outcome: "cancelled" as const };
    let collected: readonly ThreadCursor[] = [];
    let cursor: ThreadCursor | undefined = from;
    for (let step = 0; step < MAX_INDEX_STEPS; step++) {
      const limit = step === 0 ? firstLimit : INDEX_STEP_LIMIT;
      const raw =
        step === 0 && initialBatch
          ? initialBatch
          : await targetReader.read([indexFilter(limit, cursor)], {
              signal: ctx.owned.signal,
              ...ctx.yielding,
            });
      if (!ctx.active()) return { outcome: "cancelled" as const };
      const ordered = [...raw].sort(compare);
      const res = planIndexStep(
        ordered.filter(isReply),
        collected,
        cursor,
        limit,
        minCount,
        minSecond,
        step,
        ordered.length,
        ordered.at(-1),
      );
      if (res.outcome !== "more") return res;
      collected = res.collected;
      cursor = res.next;
    }
    return { outcome: "capped" as const, span: collected.length };
  }
  async function readAnchoredWindow(
    target: ThreadCursor,
    ctx: ReadCtx,
    root: readonly RelayEvent[],
    initialMode: "probe" | "older" | "legacy",
  ) {
    if (!rootId) return { kind: "cancelled" as const };
    const found = await findIndexUpper(
      target,
      INDEX_ANCHOR_AHEAD,
      target.created_at,
      ctx,
      undefined,
      INDEX_ANCHOR_LIMIT,
    );
    if (found.outcome === "cancelled") return { kind: "cancelled" as const };
    if (found.outcome === "capped")
      throw new Error(
        "Could not locate the selected message in thread history.",
      );
    const upper = found.outcome === "reached" ? found.upper : undefined;
    const nextStarts: IndexSlot[] =
      found.outcome === "reached" ? found.checkpoints : [undefined];
    const firstLoaded = nextStarts.length - 1;
    let fullCursor = upper;
    let lastMore = true;
    const rawPages: (readonly RelayEvent[])[] = [];
    const burstFirst = found.span >= PAGE_SIZE;
    const firstLimit = burstFirst
      ? WINDOW_BURST_LIMIT
      : firstLoaded === 0
        ? INITIAL_WINDOW_SIZE
        : PAGE_SIZE;
    for (
      let pageIndex = firstLoaded;
      lastMore &&
      (pageIndex === firstLoaded ||
        (!!fullCursor &&
          fullCursor.created_at >= target.created_at &&
          pageIndex - firstLoaded < MAX_PAGES));
      pageIndex++
    ) {
      const pageLimit =
        pageIndex === firstLoaded
          ? firstLimit
          : fullCursor?.created_at === target.created_at
            ? WINDOW_BURST_LIMIT
            : PAGE_SIZE;
      let page: readonly RelayEvent[];
      try {
        page = await targetReader.read(
          [
            threadFilter(pageLimit, {
              include_aux: true,
              thread_window: true,
              ...(fullCursor
                ? { until: fullCursor.created_at, before_id: fullCursor.id }
                : {}),
            }),
          ],
          { signal: ctx.owned.signal, ...ctx.yielding },
        );
      } catch (error) {
        if (!ctx.active()) return { kind: "cancelled" as const };
        if (
          error instanceof MissingThreadBounds &&
          error.legacyRows &&
          initialMode === "probe" &&
          pageIndex === firstLoaded
        )
          return { kind: "legacy" as const };
        throw error;
      }
      if (!ctx.active()) return { kind: "cancelled" as const };
      const bound = page.find((event) => event.kind === 39007);
      if (!bound) throw new MissingThreadBounds();
      const bounds = threadBounds(bound);
      rawPages.push([...root, ...page.filter((event) => event.kind !== 39007)]);
      fullCursor = bounds.cursor ?? undefined;
      lastMore = bounds.hasMore;
      nextStarts.push(fullCursor);
    }
    const hasTarget = rawPages.some((raw) =>
      raw.some((event) => event.id === target.id),
    );
    const completeSecond =
      !lastMore || (!!fullCursor && fullCursor.created_at < target.created_at);
    if (!hasTarget || !completeSecond)
      throw new Error("Could not load the selected message in thread context.");
    return {
      kind: "anchored" as const,
      starts: nextStarts,
      lo: firstLoaded,
      pages: nextStarts.length - 1,
      hasMore: lastMore,
      rawPages,
    };
  }
  async function readOrderedPage(
    ids: string[],
    signal: AbortSignal,
    repair?: Set<string>,
  ) {
    let evidence: readonly RelayEvent[] = [];
    const requested = repair ?? new Set<string>();
    for (let round = 0; ids.length && round < 5; round++) {
      for (const id of ids) requested.add(id);
      const batch = await readExact(
        ids,
        signal,
        (pending) => {
          staged = union(evidence, pending);
        },
        (rows) =>
          rows.filter((row) => isReply(row) || (!!repair && row.id === rootId)),
        true,
      );
      signal.throwIfAborted();
      evidence = union(evidence, batch);
      ids = [
        ...new Set(
          batch.filter(isReply).map((row) => threadReference(row)?.parentId),
        ),
      ].filter(
        (id): id is string =>
          !!id &&
          id !== rootId &&
          !requested.has(id) &&
          (!!repair || !remoteIds.has(id)),
      );
    }
    return evidence;
  }

  async function retarget(
    id: string,
    signal: AbortSignal,
  ): Promise<ThreadRetarget> {
    if (disposed || signal.aborted || !canAccess()) return "cancelled";
    if (!/^[0-9a-f]{64}$/.test(id)) return "unavailable";
    // A route hint is never evidence that two messages belong to one thread.
    if (!rootId || !snapshot.root) return "different";
    selectionController?.abort();
    selectionStaged = [];
    const owned = new AbortController();
    const cancel = () => owned.abort();
    signal.addEventListener("abort", cancel, { once: true });
    selectionController = owned;
    const retargetActive = () =>
      !disposed && !owned.signal.aborted && selectionController === owned;
    try {
      const resident =
        orderedWindow?.source === orderedSource &&
        orderedWindow?.ranks.has(id) &&
        snapshot.replies.some((reply) => reply.id === id);
      const result = resident
        ? "selected"
        : await readTarget(id, owned, rootId, true);
      if (!retargetActive()) return "cancelled";
      if (result !== "selected") return result;
      const targetEvent = remote.find((event) => event.id === id);
      const inOrder = orderedSource?.spec.ids.includes(id);
      const hides = inOrder === false && id !== rootId;
      if (inOrder && !resident) {
        await run("anchor", false, undefined, false, id, owned);
        if (!retargetActive()) return "cancelled";
        if (snapshot.status === "error") return "error";
        if (!snapshot.replies.some((reply) => reply.id === id))
          return "unavailable";
      } else if (inOrder && controller) stopRun();
      if (
        mode !== "legacy" &&
        !subthreadId &&
        id !== rootId &&
        targetEvent &&
        STRICT_WINDOW_KINDS.includes(targetEvent.kind) &&
        (hides || (!orderedSource && needsAnchorFor(targetEvent)))
      ) {
        const anchored = await readAnchoredWindow(
          targetEvent,
          { owned, active: retargetActive, yielding: {} },
          remote.filter((event) => event.id === rootId),
          mode,
        );
        if (!retargetActive() || anchored.kind === "cancelled")
          return "cancelled";
        if (anchored.kind === "legacy") mode = "legacy";
        else {
          const outcome = commitAnchor(anchored, retargetActive, {
            selection: { id },
            stopMain: true,
          });
          if (outcome === "cancelled") return "cancelled";
          if (outcome === "root-unavailable") {
            stopRun();
            failRootUnavailable(undefined, {
              status: "error",
              error: "The original thread message is unavailable.",
            });
            return "unavailable";
          }
          return snapshot.targetStatus === "ready" ? "selected" : "unavailable";
        }
      }
      const select = () => {
        if (hides) orderedSource = undefined;
        waitingForLegacyWalk = hides && mode === "legacy";
        selectionRevision++;
        messageId = id;
        exact = true;
        if (id !== rootId) selectedReply = true;
        targetStatus = "ready";
      };
      if (hides) {
        await run("anchor", false, undefined, false, undefined, owned, select);
        if (!retargetActive()) return "cancelled";
        if (snapshot.status === "error") return "error";
      } else {
        select();
        publish(
          controller
            ? {}
            : { status: "ready", error: undefined, readKind: undefined },
        );
      }
      return snapshot.targetStatus === "ready" ? "selected" : "unavailable";
    } catch {
      return disposed || owned.signal.aborted || selectionController !== owned
        ? "cancelled"
        : "error";
    } finally {
      // Stops a read started alongside another that this ended without.
      owned.abort();
      signal.removeEventListener("abort", cancel);
      if (selectionController === owned) {
        selectionStaged = [];
        selectionController = undefined;
      }
    }
  }

  /** Demand for an older page. It waits out a quiet failure, whose retry is
   * session recovery's. */
  async function more(through?: () => number) {
    if (!failed) return run("more", false, through);
    if (queued !== "latest") older = through ?? (older || true);
    // The wait shows as the read it is for.
    publishStatus({ status: "loading", readKind: "older" });
  }
  /** Demand to move the window back toward its first page. */
  async function page(kind: "back" | "latest") {
    if (!failed) return run(kind);
    if (queued !== "latest") {
      queued = kind;
      older = false;
    }
    publishStatus({
      status: "loading",
      readKind: kind === "back" ? "back" : "refresh",
    });
  }
  /** A refresh re-reads the resident pages; `more` continues the traversal;
   * `back` reads the evicted page before the window again; `latest` reads
   * the first page, replacing a window that had moved off it. */
  async function run(
    kind: "refresh" | "more" | "back" | "latest" | "anchor",
    established = false,
    through?: () => number,
    /** For a missing parent, not a person: see `advance`. */
    sought = false,
    anchorTarget?: string,
    selection?: AbortController,
    restoreNative?: () => void,
  ) {
    if (disposed) return;
    const replace = kind === "refresh";
    // A read someone asked for takes the place of one for a missing parent.
    if (kind === "anchor") stopRun();
    else if (controller && controller === seek) controller.abort();
    else if (controller) {
      if (established) again = "established";
      else if (replace) again ||= "refresh";
      else if (kind === "more") {
        // Reopening at the newest page outranks a page read asked for after it.
        if (queued !== "latest") older = through ?? (older || true);
      } else if (queued !== "latest") {
        queued = kind;
        older = false;
      }
      return;
    }
    if (!canAccess()) {
      purge();
      return;
    }
    if (
      (kind === "more" && !snapshot.canLoadMore) ||
      (kind === "back" && !snapshot.canLoadBack) ||
      (kind === "latest" && !orderedSource && !lo) ||
      (sought && snapshot.limited)
    )
      return;
    // A retry stays as quiet as the failure it follows.
    const background =
      established || sought || (replace && (!!shown || !!failed));
    failed = undefined;
    const asked =
      kind === "more" ? "older" : kind === "back" ? "back" : "refresh";
    const owned = new AbortController();
    const cancelSelection = () => owned.abort();
    selection?.signal.addEventListener("abort", cancelSelection, {
      once: true,
    });
    controller = owned;
    if (seek !== null) seek = sought ? owned : undefined;
    // A read for a missing parent yields to the reads a person waits on.
    const yielding = sought ? { priority: "background" as const } : {};
    const startedAt = now();
    // A read after the drop can fail or replace the rows the stream kept live,
    // so only an untouched view may skip its establishment refresh.
    liveAtDrop = false;
    // Cleared as this refresh starts, not when the stream came back: a refresh
    // it supersedes still completes against the replies held across the drop.
    if (established) dropped = false;
    const active = () =>
      !disposed &&
      !owned.signal.aborted &&
      controller === owned &&
      (!selection || selectionController === selection);
    // Pages [first, first + count) are read from their recorded starts.
    const first = {
      refresh: lo,
      more: pages,
      back: lo - 1,
      latest: 0,
      anchor: 0,
    }[kind];
    const count = replace ? Math.max(1, pages - lo) : 1;
    // A page read again ends where the window begins, unless a reply was
    // since backdated into it.
    const boundary = kind === "back" ? (starts[lo] ?? undefined) : undefined;
    let nextCursor = starts[first] ?? undefined;
    let nextPages = first;
    let fetched: readonly RelayEvent[] = [];
    let expandTargetSecond: number | undefined;
    let expandBurst = false;
    let branchSelection: { revision: number; id: string } | undefined;
    let deferredExactTarget: { revision: number; id: string } | undefined;
    // Repair retains already-verified presentation; only a new/unavailable
    // selection waits for its initial fold. Never unmount a reader on reconnect.
    if (exact && replace && targetStatus !== "ready") targetStatus = "loading";
    // A stream establishment (a reconnect, or a minute renewal) repairs a ready
    // view in the background: it stays ready unless the repair changes it.
    if (!background || snapshot.status !== "ready")
      publishStatus({
        status: "loading",
        error: undefined,
        // A quiet retry leaves a page asked for behind it showing as that
        // page.
        readKind: kind === "refresh" && background && older ? "older" : asked,
      });
    try {
      if (exact && replace) {
        const revision = selectionRevision;
        const selectedId = messageId;
        const anchor = subthreadId ?? selectedId;
        const anchorResult = await readTarget(
          anchor,
          owned,
          branchOpening?.sourceThreadId,
        );
        if (!active()) return;
        if (anchorResult !== "selected" && revision === selectionRevision) {
          targetStatus = "unavailable";
          publish({ status: "ready", canLoadMore: false });
          return;
        }
        if (revision === selectionRevision) {
          // Prove the selection after the source read so deep branches can use
          // their loaded ancestry without spending bounded exact queries.
          if (subthreadId) branchSelection = { revision, id: selectedId };
          else if (
            recover &&
            mode !== "legacy" &&
            pages === 0 &&
            priority !== "background" &&
            selectedId !== rootId
          ) {
            if (
              !foldMessages(channelId, relayAuthor, remote, {
                includeReplies: true,
                signingAuthority,
                agentOwner,
              }).some((row) => row.id === selectedId)
            ) {
              targetStatus = "unavailable";
              publish({ status: "ready", canLoadMore: false });
              return;
            }
            deferredExactTarget = { revision, id: selectedId };
          } else {
            targetStatus = "ready";
            publish();
            if (snapshot.targetStatus !== "ready") {
              publish({ status: "ready", canLoadMore: false });
              return;
            }
          }
        }
      }
      if (!rootId) {
        const selected = await reader.read(
          [{ ids: [messageId], "#h": [channelId], limit: 1 }],
          { signal: owned.signal },
        );
        if (!active()) return;
        const event = selected.find(
          (event) =>
            event.id === messageId &&
            isThreadContent(event) &&
            inChannel(event, channelId),
        );
        if (!event) throw new Error("The selected message is unavailable.");
        rootId = threadReference(event)?.rootId ?? event.id;
      }
      const rootFilter: ReadFilter = {
        ids: [rootId],
        "#h": [channelId],
        limit: 1,
      };
      const repair = replace && orderedSource ? new Set<string>() : undefined;
      const filter: ReadFilter = {
        kinds: [9, 40002, 40008],
        "#h": [channelId],
        "#e": [rootId],
        depth_limit: 100,
        limit: PAGE_SIZE,
        include_aux: true,
      };
      const speculativeBack = kind === "back";
      const backFromIndex = speculativeBack && starts[first] === null;
      const pageReader = () =>
        speculativeBack || expandTargetSecond !== undefined
          ? targetReader
          : reader;
      const rawBackPages: (readonly RelayEvent[])[] = [];
      const backStarts: (ThreadCursor | undefined)[] = [];
      const prevStarts =
        replace && mode === "older"
          ? starts.slice(first, first + count + 1)
          : undefined;
      const burstPage = (index: number) => {
        if (!prevStarts || index >= count) return false;
        const from = first + index > 0 ? prevStarts[index] : undefined;
        const to = prevStarts[index + 1];
        return (
          remote.filter(
            (event) =>
              isReply(event) &&
              (!from || order(event, from) > 0) &&
              (!to || order(event, to) <= 0),
          ).length > PAGE_SIZE
        );
      };
      const pageLimit = () =>
        burstPage(nextPages - first) ||
        (expandTargetSecond !== undefined &&
          expandBurst &&
          nextCursor?.created_at === expandTargetSecond)
          ? WINDOW_BURST_LIMIT
          : nextPages === 0
            ? INITIAL_WINDOW_SIZE
            : PAGE_SIZE;
      const windowRead = (signal: AbortSignal) =>
        pageReader().read(
          [
            {
              ...filter,
              kinds: STRICT_WINDOW_KINDS,
              limit: pageLimit(),
              thread_window: true,
              ...(nextCursor
                ? { until: nextCursor.created_at, before_id: nextCursor.id }
                : {}),
            },
          ],
          { signal, ...yielding },
        );
      let firstWindow: ReturnType<typeof windowRead> | undefined;
      let root: readonly RelayEvent[] = [];
      let initialIndex: readonly RelayEvent[] | undefined;
      const runCtx: ReadCtx = { owned, active, yielding };
      const finishAnchor = (
        anchored: Extract<
          Awaited<ReturnType<typeof readAnchoredWindow>>,
          { kind: "anchored" }
        >,
        options: Parameters<typeof commitAnchor>[2],
      ) => {
        if (commitAnchor(anchored, active, options) === "root-unavailable") {
          failRootUnavailable(deferredExactTarget?.revision);
          throw new Error("The original thread message is unavailable.");
        }
      };
      const prefetchCursor =
        mode !== "legacy" &&
        speculativeBack &&
        !backFromIndex &&
        first === 1 &&
        starts[0] === null
          ? (starts[1] ?? undefined)
          : undefined;
      const batchIndex =
        mode === "legacy" || orderedSource
          ? undefined
          : backFromIndex && boundary
            ? indexFilter(INDEX_STEP_LIMIT, boundary)
            : prefetchCursor
              ? indexFilter(INDEX_STEP_LIMIT, prefetchCursor)
              : undefined;
      if (mode !== "legacy" || orderedSource) {
        // Strict requests cannot batch an ID lookup with a window. Admit the
        // verified root first so channel-less root aux has visibility evidence:
        // the first window's rows are read only after it.
        // Revalidate once per run, not once per page of a retained-range repair.
        const rootRead = repair
          ? readOrderedPage([rootId], owned.signal, repair)
          : (batchIndex || orderedSource ? targetReader : pageReader()).read(
              batchIndex ? [rootFilter, batchIndex] : [rootFilter],
              { signal: owned.signal, ...yielding },
            );
        // An admitting reader would drop root aux from a window answered
        // before the root; only an unadmitting one overlaps the window.
        if (
          !orderedSource &&
          kind !== "anchor" &&
          (unadmitted || speculativeBack) &&
          !backFromIndex
        ) {
          firstWindow = windowRead(owned.signal);
          firstWindow.catch(() => undefined);
        }
        const rootBatch = await rootRead;
        if (!active()) return;
        initialIndex = batchIndex
          ? rootBatch.filter((event) => event.id !== rootId)
          : undefined;
        const rawRoot = batchIndex
          ? rootBatch.filter((event) => event.id === rootId)
          : rootBatch;
        root =
          orderedSource || speculativeBack ? visible(rawRoot) : admit(rawRoot);
        if (!active()) return;
        if (!hasValidRoot(root)) {
          if (!restoreNative)
            failRootUnavailable(deferredExactTarget?.revision);
          throw new Error("The original thread message is unavailable.");
        }
        if (!orderedSource && !speculativeBack)
          setRemote(union(remote, related(root)));
      }
      if (orderedSource && !restoreNative) {
        const source = orderedSource;
        const range = orderRange(
          source,
          orderedWindow,
          kind,
          anchorTarget ?? source.spec.place,
        );
        const ids = [...range.ranks.keys()].filter(
          (id) => replace || !orderedWindow?.ranks.has(id),
        );
        for (const id of ids) repair?.add(id);
        let evidence = root;
        for (let start = 0; start < ids.length; start += PAGE_SIZE) {
          evidence = union(
            evidence,
            await readOrderedPage(
              ids.slice(start, start + PAGE_SIZE),
              owned.signal,
              repair,
            ),
          );
          if (!active()) return;
        }
        admittingOrder = new Set(evidence);
        let accepted: readonly RelayEvent[];
        try {
          accepted = acceptTarget(evidence);
        } finally {
          admittingOrder = undefined;
        }
        if (!active() || orderedSource !== source) return;
        if (!hasValidRoot(accepted) || !snapshot.root) {
          failRootUnavailable(deferredExactTarget?.revision);
          throw new Error("The original thread message is unavailable.");
        }
        if (orderedWindow?.source !== source) sentInOrder.clear();
        orderedWindow = range;
        shown = undefined;
        rootUnavailable = false;
        setRemote(
          union(
            remote,
            related(accepted),
            arrivals.filter((event) => !outside(event)),
          ),
        );
        while (
          range.end - range.first > MAX_PAGES * PAGE_SIZE ||
          (over() && range.end - range.first > PAGE_SIZE)
        ) {
          if (kind === "back")
            range.ranks.delete(source.spec.ids[--range.end] ?? "");
          else range.ranks.delete(source.spec.ids[range.first++] ?? "");
          evict();
        }
        evict();
        if (replace) readAt = startedAt;
        publish({
          status: "ready",
          error: undefined,
          readKind: undefined,
          direction: "forward",
          ...paging(),
        });
        return;
      }
      if (kind === "anchor" && anchorTarget && mode !== "legacy") {
        let target = findReply(anchorTarget);
        if (
          !target &&
          (await readTarget(anchorTarget, owned, rootId)) === "selected"
        )
          target = findReply(anchorTarget);
        if (!active()) return;
        if (target) {
          const anchored = await readAnchoredWindow(target, runCtx, root, mode);
          if (!active() || anchored.kind === "cancelled") return;
          if (anchored.kind === "anchored") {
            finishAnchor(anchored, { replace, startedAt });
            return;
          }
          mode = "legacy";
          nextCursor = undefined;
          nextPages = 0;
        }
      }
      let backPrefix: IndexSlot[] = [];
      if (backFromIndex && boundary && mode !== "legacy") {
        const found = await findIndexUpper(
          boundary,
          PAGE_SIZE - 1,
          boundary.created_at,
          runCtx,
          initialIndex,
        );
        if (found.outcome === "cancelled") return;
        if (found.outcome === "capped")
          throw new Error("Could not load newer replies.");
        const upper = found.outcome === "reached" ? found.upper : undefined;
        backPrefix =
          found.outcome === "reached" ? found.checkpoints : [undefined];
        nextCursor = upper;
        nextPages = upper ? 1 : 0;
      }
      // A strict refresh at the window's newest end re-reads from it. Live
      // replay covers minutes, not a long disconnect, so keep paging until a
      // reply kept across the drop is reached.
      const kept = replace ? (held ?? unverified()) : new Set<string>();
      let reached = !kept.size;
      let more = false;
      let oldestRead = Infinity;
      for (
        let page = 0;
        page < count ||
        (mode === "older" && !reached && page < MAX_PAGES) ||
        (through !== undefined &&
          oldestRead > through() &&
          nextPages - lo < MAX_PAGES) ||
        (expandTargetSecond !== undefined &&
          more &&
          !!nextCursor &&
          nextCursor.created_at >= expandTargetSecond &&
          page < MAX_PAGES) ||
        (!!boundary &&
          more &&
          !!nextCursor &&
          order(nextCursor, boundary) < 0 &&
          page < MAX_PAGES);
        page++
      ) {
        let response: readonly RelayEvent[];
        let bounds: ReturnType<typeof threadBounds> | undefined;
        if (mode !== "legacy") {
          try {
            const read = firstWindow ?? windowRead(owned.signal);
            firstWindow = undefined;
            const page = await read;
            if (!active()) return;
            const bound = page.find((event) => event.kind === 39007);
            if (!bound) throw new MissingThreadBounds();
            bounds = threadBounds(bound); // Reader already verified signer and full request binding.
            mode = "older";
            response = [
              ...root,
              ...page.filter((event) => event.kind !== 39007),
            ];
          } catch (error) {
            if (!active()) return;
            if (
              !(error instanceof MissingThreadBounds) ||
              !error.legacyRows ||
              mode !== "probe"
            )
              throw error;
            // A 200 without bounds is not support. Probe rows never entered the
            // session; retry from scratch without a reverse cursor or opt-in.
            mode = "legacy";
            if (deferredExactTarget?.revision === selectionRevision) {
              targetStatus = "ready";
              deferredExactTarget = undefined;
            }
            nextCursor = undefined;
            nextPages = 0;
            response = await pageReader().read([rootFilter, filter], {
              signal: owned.signal,
            });
          }
        } else {
          response = await pageReader().read(
            [
              rootFilter,
              {
                ...filter,
                ...(nextCursor
                  ? {
                      thread_cursor: nextCursor.created_at,
                      thread_cursor_id: nextCursor.id,
                    }
                  : {}),
              },
            ],
            { signal: owned.signal },
          );
        }
        if (!active()) return;
        if (
          deferredExactTarget?.revision === selectionRevision &&
          bounds &&
          page === 0
        ) {
          const targetEvent = findReply(deferredExactTarget.id);
          if (
            targetEvent &&
            STRICT_WINDOW_KINDS.includes(targetEvent.kind) &&
            bounds.hasMore &&
            bounds.cursor &&
            targetEvent.created_at <= bounds.cursor.created_at
          ) {
            if (order(targetEvent, bounds.cursor) > 0) {
              const anchored = await readAnchoredWindow(
                targetEvent,
                runCtx,
                root,
                mode,
              );
              if (!active() || anchored.kind === "cancelled") return;
              if (anchored.kind === "anchored") {
                finishAnchor(anchored, {
                  replace: true,
                  startedAt,
                  selection: { revision: deferredExactTarget.revision },
                });
                return;
              }
            } else {
              const parentId = threadReference(targetEvent)?.parentId;
              const missingParent =
                !!parentId &&
                parentId !== rootId &&
                !response.some((event) => event.id === parentId);
              if (!missingParent) {
                expandTargetSecond = targetEvent.created_at;
                expandBurst =
                  response.filter(
                    (event) =>
                      isReply(event) &&
                      event.created_at === targetEvent.created_at,
                  ).length >= INITIAL_WINDOW_SIZE;
              }
            }
          }
        }
        const speculative = speculativeBack || expandTargetSecond !== undefined;
        const events = speculative ? visible(response) : admit(response);
        if (!active()) return;
        if (!hasValidRoot(events)) {
          if (!restoreNative)
            failRootUnavailable(deferredExactTarget?.revision);
          throw new Error("The original thread message is unavailable.");
        }
        // Count traversal rows before presentation filtering. The bridge may return
        // other content kinds, and appended auxiliaries do not consume its page limit.
        const replies = events.filter(isReply).sort(compare);
        reached ||= replies.some((event) => kept.has(event.id));
        for (const event of replies)
          oldestRead = Math.min(oldestRead, event.created_at);
        if (
          !bounds &&
          replies.some((event) => nextCursor && compare(event, nextCursor) <= 0)
        )
          throw new Error(
            "Thread pagination did not advance. Refresh to try again.",
          );
        nextCursor = bounds
          ? (bounds.cursor ?? undefined)
          : (replies.at(-1) ?? nextCursor);
        nextPages++;
        if (speculative) rawBackPages.push(response);
        else fetched = union(fetched, related(events));
        // Only strict bounds prove exhaustion. Legacy short pages may be filtered
        // after LIMIT, so an empty continuation means merely no more returned.
        more = bounds ? bounds.hasMore : replies.length > 0;
        // A page read again keeps the window's recorded boundary.
        if (kind !== "back") starts[nextPages] = nextCursor;
        else if (
          boundary &&
          more &&
          nextCursor &&
          order(nextCursor, boundary) < 0
        )
          backStarts.push(nextCursor);
        // Each older page commits as it lands, so a later failure retries
        // from the next page rather than the first.
        if (kind === "more") {
          setRemote(union(remote, fetched));
          pages = nextPages;
          hasMore = more;
        }
        if (!more) break;
      }
      if (!active()) return;
      if (
        expandTargetSecond !== undefined &&
        more &&
        nextCursor &&
        nextCursor.created_at >= expandTargetSecond
      )
        throw new Error(
          "Could not load the selected message in thread context.",
        );
      const spliceHead = (items: IndexSlot[], nextLo?: number) => {
        starts.splice(0, 1, ...items);
        const delta = items.length - 1;
        pages += delta;
        lo = nextLo ?? lo + delta;
      };
      // Replies arrived above the window since it left them: the read cap ended
      // short of its boundary, and joining the two ranges would leave a gap.
      if (boundary && more && nextCursor && order(nextCursor, boundary) < 0) {
        if (backFromIndex) spliceHead([...backPrefix, ...backStarts]);
        else if (backStarts.length) {
          starts.splice(lo, 0, ...backStarts);
          lo += backStarts.length;
          pages += backStarts.length;
        }
        publishReady();
        return;
      }
      if (
        (speculativeBack || expandTargetSecond !== undefined) &&
        rawBackPages.length
      ) {
        const admitted = acceptTarget(union(...rawBackPages));
        if (!active()) return;
        if (!hasValidRoot(admitted)) {
          failRootUnavailable(deferredExactTarget?.revision);
          throw new Error("The original thread message is unavailable.");
        }
        fetched = related(admitted);
      }
      restoreNative?.();
      if (orderedWindow) {
        orderedWindow = undefined;
        sentInOrder.clear();
      }
      // A bounded response cannot retract observed evidence. Retain known edits,
      // tombstones and live rows even when a later finite read omits them. Replies
      // the re-read never reached sit past a gap it cannot show; those go, with
      // the pages read past the reader's range: as resident pages, every later
      // refresh would re-read them all.
      const unreached = mode === "older" && !reached && more;
      setRemote(
        union(
          unreached ? remote.filter((event) => !kept.has(event.id)) : remote,
          fetched,
        ),
      );
      rootUnavailable = false;
      if (kind === "back") {
        if (backFromIndex)
          spliceHead([...backPrefix, ...backStarts], backPrefix.length - 1);
        else {
          if (backStarts.length) {
            starts.splice(lo, 0, ...backStarts);
            pages += backStarts.length;
          }
          lo = first;
        }
        if (prefetchCursor && initialIndex && lo === 1 && starts[0] === null) {
          const orderedPrefetch = [...initialIndex].sort(compare);
          const prefetched = planIndexStep(
            orderedPrefetch.filter(isReply),
            [],
            prefetchCursor,
            INDEX_STEP_LIMIT,
            PAGE_SIZE - 1,
            prefetchCursor.created_at,
            0,
            orderedPrefetch.length,
            orderedPrefetch.at(-1),
          );
          if (
            prefetched.outcome === "reached" ||
            prefetched.outcome === "exhausted"
          )
            spliceHead(prefetched.checkpoints);
        }
      } else {
        if (kind === "latest" || restoreNative) {
          starts.length = nextPages + 1;
          starts[0] = undefined;
          lo = 0;
          filled = false;
        }
        pages = unreached ? first + count : nextPages;
        hasMore = more;
        if (!more) starts.length = pages + 1;
      }
      if (replace) readAt = startedAt;
      const arrived = arrivals.filter((event) => !outside(event));
      if (arrived.length) setRemote(union(remote, arrived));
      evict();
      if (!replace) reading = kind === "more" ? "end" : "start";
      shrink(kind === "more" ? "start" : kind === "back" ? "end" : away());
      // While the stream is down (a drop mid-refresh ran stale() first) the
      // held replies stand; a view holding none, or a fill that gave them up,
      // takes the replies now.
      if (replace && !dropped) held = undefined;
      else if (replace && (unreached || !held?.size)) held = unverified();
      if (replace) shown = undefined;
      if (deferredExactTarget?.revision === selectionRevision)
        targetStatus = "ready";
      if (branchSelection?.revision === selectionRevision) {
        const result =
          branchSelection.id === subthreadId
            ? "selected"
            : await readTarget(branchSelection.id, owned, rootId);
        if (!active()) return;
        if (branchSelection.revision === selectionRevision)
          targetStatus = result === "selected" ? "ready" : "unavailable";
      }
      publishReady({ direction: mode === "older" ? "older" : "forward" });
    } catch (error) {
      if (active()) {
        // A relay's rejection is not one: the same read fails the same way.
        if (
          recover &&
          !selection &&
          canRefresh() &&
          (error instanceof ReadError && error.status !== undefined
            ? transientStatus(error.status)
            : isRetryableRead(error))
        ) {
          failed = replace ? "refresh" : "older";
          // The page a person asked for is still wanted once this recovers,
          // to the frontier asked for last.
          if (kind === "more" && !sought && typeof older !== "function")
            older = through ?? true;
          else if (
            (kind === "back" || kind === "latest") &&
            queued !== "latest"
          )
            queued = kind;
          else if (kind === "anchor" && !queued)
            queued = { anchor: anchorTarget };
          publishStatus({});
        } else if (sought && !rootUnavailable) {
          // Nobody asked for this read: its failure shows only as the parent
          // not being found. A root it found gone is the thread's failure.
          seek = null;
          publishStatus({});
        } else {
          // A failed repair stays visible with Retry; the page queued behind
          // it would clear that error.
          older = false;
          queued = false;
          if (targetStatus === "loading") targetStatus = "error";
          // A failed refresh shows what is read, as a fresh view would.
          if (replace && shown) {
            shown = undefined;
            publish();
          }
          publishStatus({
            status: "error",
            error: String(error),
            // A background read published no kind when it began, and a
            // page asked for behind it published its own.
            readKind: asked,
          });
        }
      }
    } finally {
      // Stops a read started alongside another that the run ended without.
      owned.abort();
      selection?.signal.removeEventListener("abort", cancelSelection);
      if (controller === owned) {
        staged = [];
        arrivals = [];
        controller = undefined;
        if (selection?.signal.aborted && snapshot.status === "loading")
          publishStatus({
            status: "ready",
            error: undefined,
            readKind: undefined,
          });
        if (again && !controller && !disposed) {
          const established = again === "established";
          again = false;
          void run("refresh", established);
        } else advance();
        recover?.();
      }
    }
  }
  return {
    channelId,
    // Staged verified IDs allow immediate live delete-of-overlay access checks,
    // without publishing the incomplete finite overlay into any shared view.
    event: (id: string) =>
      [...remote, ...staged, ...selectionStaged].find(
        (event) => event.id === id,
      ),
    events: () => [...remote, ...staged, ...selectionStaged],
    receive,
    purge,
    /** What a later view of this thread may show at once: a settled ordinary
     * view of a root. `keep` leaves an earlier resume in place: a read runs,
     * rows are still resumed, or a retarget selected a reply, which can sit
     * outside the root's window. A retarget only to the root keeps its rows. */
    resume(): ThreadResume | "keep" | undefined {
      if (orderedSource || orderedWindow) return "keep";
      if (controller || shown || selectedReply || failed) return "keep";
      if (lo > 0) return undefined;
      const { status, root, replies, direction, canLoadMore, limited } =
        snapshot;
      if (
        disposed ||
        rootId !== messageId ||
        rootUnavailable ||
        status !== "ready" ||
        !root ||
        !direction
      )
        return undefined;
      return Object.freeze({
        root,
        // Pending local sends are the outbox's to show, not a resume's.
        replies: replies.filter((row) => !row.delivery),
        direction,
        canLoadMore,
        limited,
      });
    },
    /** The stream dropped: the replies held now are what its establishment
     * refresh must reach. */
    stale() {
      // Only the first drop: a later one keeps the views the first took.
      if (!dropped)
        liveAtDrop =
          snapshot.status === "ready" &&
          !controller &&
          !again &&
          !failed &&
          now() - readAt <= RESUME_READ_AGE;
      dropped = true;
      held ??= unverified();
      // A queued establishment was for the stream that just dropped.
      if (again === "established") again = "refresh";
    },
    /** The stream is back: refresh, reaching the replies held across the drop.
     * When the channel's replay was continuous (`resumed`) and the view was
     * live at the drop, the replay delivered every reply since: no read. */
    established(resumed = false) {
      const live =
        resumed &&
        liveAtDrop &&
        dropped &&
        !controller &&
        snapshot.status === "ready";
      liveAtDrop = false;
      if (!live) return run("refresh", true);
      dropped = false;
      held = undefined;
      return Promise.resolve();
    },
    localChanged() {
      const next = localOperations();
      if (
        next.length !== localInputs.length ||
        next.some((item, index) => item !== localInputs[index])
      )
        publish();
    },
    /** For session recovery: a transient failure waits for `retry`. */
    recovery: (): RecoveryStatus =>
      failed ? "failed" : recover && controller ? "busy" : "settled",
    /** `timed` is recovery's own delay. Any other retry follows a reconnect,
     * which a view the stream dropped answers with its establishment refresh. */
    retry(timed?: boolean) {
      if (!failed || (dropped && !timed)) return;
      if (failed === "refresh") return void run("refresh");
      failed = undefined;
      advance();
      // Nothing may be left to read: the wait is over either way.
      publishStatus({});
    },
    /** Profiles change the rows only through an owner the fold looked up. */
    ownersChanged() {
      for (const [pubkey, owner] of owners)
        if (agentOwner?.(pubkey) !== owner) return publish();
    },
    view: {
      snapshot: () => snapshot,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      retarget,
      refresh(selection?: Parameters<ThreadView["refresh"]>[0]) {
        if (subthreadId && !branchOpening) {
          branchOpening = selection ?? { messageId };
          messageId = branchOpening.messageId;
        }
        return run("refresh");
      },
      loadMore: more,
      loadBack: () => page("back"),
      latest: () =>
        orderedSource || mode === "older" ? page("latest") : Promise.resolve(),
      setOrder(owner: object, spec: ThreadOrder | null, place?: string) {
        const ownerInView = (orderedSource ?? orderedWindow?.source)?.owner;
        if (
          disposed ||
          !snapshot.root ||
          (ownerInView && ownerInView !== owner)
        )
          return false;
        if (!spec && !ownerInView) return false;
        selectionController?.abort();
        const revision = ++orderRevision;
        orderedSource = spec
          ? {
              owner,
              revision,
              spec: {
                ...spec,
                place: place ?? spec.place,
                ids: [...new Set(spec.ids)].filter(
                  (id) => id !== rootId && /^[0-9a-f]{64}$/.test(id),
                ),
              },
            }
          : undefined;
        stopRun();
        if (!spec && orderedWindow) rewind();
        void run("anchor", false, undefined, false, place);
        return revision;
      },
      pin(id: string | undefined) {
        if (pinned === id) return;
        pinned = id;
        evict();
        publish();
      },
      dispose() {
        listeners.clear();
        purge(true);
        disposed = true;
      },
    } satisfies ThreadView,
  };
}
