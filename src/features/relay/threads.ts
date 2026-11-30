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
import {
  afterUpperBound,
  readThreadAnchor,
  threadCursorFields,
} from "./thread-anchor";

const AUX = new Set([5, 7, 9005, 40003, 39005, 39006]);
const PAGE_SIZE = 50;
const INITIAL_WINDOW_SIZE = 10;
const MAX_PAGES = 50;
const MAX_EVENTS = 25_000;
const MAX_BYTES = 32 * 1024 * 1024;
/** The relay's `thread_window` row allowlist excludes legacy diffs (kind 40008). */
const STRICT_WINDOW_KINDS = [9, 40002];
const inChannel = (event: EventData, channelId: string) =>
  event.tags.some(([name, value]) => name === "h" && value === channelId);
/** Relay thread-cursor order (seconds, id); rendered order is `compareMessages`. */
const compare = (a: ThreadCursor, b: ThreadCursor) =>
  a.created_at - b.created_at || a.id.localeCompare(b.id);

// Undefined is an unread range; null means the relay proved exhaustion.
type ThreadRange = ThreadCursor | null | undefined;
type ThreadRefresh = { established?: boolean; latest?: boolean };

function withinThreadRange(range: ThreadRange, seconds: number, id: string) {
  return (
    range === null ||
    (range !== undefined &&
      (seconds > range.created_at ||
        (seconds === range.created_at && id <= range.id)))
  );
}

function extendThreadRange(range: ThreadRange, edge: ThreadCursor | null) {
  if (edge && withinThreadRange(range, edge.created_at, edge.id)) return range;
  return edge;
}

function retainsHeldReply(
  id: string,
  marked: ReadonlySet<string>,
  hasPlacement: boolean,
) {
  return !hasPlacement && !marked.has(id);
}

export type ThreadSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "error";
  root: ChannelMessage | undefined;
  /** Live root evidence, withdrawn when stream continuity is unknown. */
  rootVerified?: true | undefined;
  replies: readonly ChannelMessage[];
  loaded?: readonly ChannelMessage[];
  anchored?: boolean;
  error: string | undefined;
  /** Continuation is possible, not a claim about total thread size or exhaustion. */
  canLoadMore: boolean;
  limited: boolean;
  /** Older pages are demand-loaded; forward is the legacy bounded walk. */
  direction?: "older" | "forward";
  /** The in-flight or failed read, distinct from the traversal direction. */
  readKind?: "older" | "refresh" | undefined;
  /** Exact navigation target, folded independently of bounded thread traversal. */
  target?: ChannelMessage | undefined;
  targetStatus?: "loading" | "ready" | "unavailable" | "error" | undefined;
  /** Rows include a closed view's resumed rows, until this view's first
   * refresh settles either way. */
  resumed?: true | undefined;
  /** History not read yet may hold the parent of a reply shown without it. */
  seeking?: true | undefined;
  /** A read failed and waits on session recovery, which retries it. */
  recovering?: true | undefined;
  /** The relay answered without this view's message or its thread root, as
   * after a deletion; a failed read never sets it. */
  missing?: true | undefined;
}>;
/** What a closed ordinary thread last showed. A view opened from it shows
 * these rows at once, as display only: they are never evidence, and the
 * view's first refresh replaces them. */
export type ThreadResume = Readonly<{
  root: ChannelMessage;
  replies: readonly ChannelMessage[];
  direction: "older" | "forward";
  range?: ThreadRange;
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
  refreshLatest?(): Promise<void>;
  /** Reads older replies; with `through`, keeps paging in this one read until
   * a reply at or before the time it returns is loaded. */
  loadMore(through?: () => number): Promise<void>;
  /** Change exact selection only when verified ancestry belongs to this thread. */
  retarget(messageId: string, signal: AbortSignal): Promise<ThreadRetarget>;
  canPlaceAtReply?(): boolean;
  placeAtReply?(id: string, signal: AbortSignal): Promise<boolean>;
  loadNewer?(): Promise<void>;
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

type ThreadAdmission = (
  events: readonly RelayEvent[],
  nativeRangeOnly?: boolean,
) => readonly RelayEvent[];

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
  openedRoot,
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
  admitTarget?: ThreadAdmission;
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
  /** The root the opening named for this thread, a hint only. When it names
   * the opened message itself, an exact read answered without that message
   * confirms the root missing. It never shows two messages share a thread. */
  openedRoot?: string | undefined;
  /** Project the branch anchored by the opening message. */
  subthread?: boolean;
  /** Admission for every read this view makes. A passive reader, one that
   * only decorates a link, takes `background` so an opened or previewed
   * conversation's reads start ahead of it. */
  priority?: Priority | undefined;
  /** The session's send clock; rendered replies raise its channel watermark. */
  clock?: MessageClock;
  /** Exact finite reads enter session reconciliation only after a complete fold. */
  admit?: ThreadAdmission | undefined;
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
  let verifiedRootId: string | undefined;
  let rootProofAtDrop: string | undefined;
  let rootProofEpoch = 0;
  let rootUnavailable = false;
  // The relay's answer lacked the opened message or its root.
  let missing = false;
  let targetStatus: ThreadSnapshot["targetStatus"] = exact
    ? "loading"
    : undefined;
  let remote: readonly RelayEvent[] = [];
  let remoteIds = new Set<string>();
  const marked = new Set<string>();
  let staged: readonly RelayEvent[] = [];
  let selectionStaged: readonly RelayEvent[] = [];
  let selectionController: AbortController | undefined;
  let selectionRevision = 0;
  // A selected reply stays in the rows after a retarget back to the root.
  let selectedReply: string | undefined;
  // Strict reads require transport-supplied binding authority. Missing scope is
  // a configuration error, not evidence of an old relay that permits fallback.
  let mode: "probe" | "older" | "legacy" = canonicalChannel.test(channelId)
    ? "probe"
    : "legacy";
  let cursor: ThreadCursor | undefined;
  let pages = 0;
  let nativeRange: ThreadRange;
  // The revision still owns the placement when newer paging reaches the tail.
  let placement:
    | {
        revision: number;
        upper: ThreadCursor | undefined;
        resume: ThreadResume | "keep" | undefined;
      }
    | undefined;
  const inNativeRange = (seconds: number, id: string) => {
    const upper = placement?.upper;
    return (
      withinThreadRange(nativeRange, seconds, id) &&
      (!upper || afterUpperBound({ created_at: seconds, id }, upper))
    );
  };
  const isReply = (event: RelayEvent) =>
    !AUX.has(event.kind) &&
    event.id !== rootId &&
    inChannel(event, channelId) &&
    threadReference(event)?.rootId === rootId;
  /** Replies a strict refresh must reach from its newest page. The selected
   * target is retained beyond traversal by design. */
  const unverified = () =>
    new Set(
      remote
        .filter(
          (event) =>
            isReply(event) &&
            (mode === "legacy" ||
              retainsHeldReply(event.id, marked, !!placement) ||
              inNativeRange(event.created_at, event.id)) &&
            event.id !== subthreadId &&
            !(exact && event.id === messageId),
        )
        .map((event) => event.id),
    );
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
  /** A refresh requested while a read runs; the stream's return carries over. */
  let again: ThreadRefresh | undefined;
  /** An older page asked for while a read runs or a quiet failure waits, read
   * after it: `true`, or the frontier to read to. */
  let older: (() => number) | boolean = false;
  /** The read that failed transiently, which session recovery retries. */
  let failed: "refresh" | "latest" | "older" | undefined;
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
    limited: false,
  });
  const listeners = new Set<() => void>();
  // The last fold's local and profile inputs: its operations and the agent
  // owners it looked up.
  let localInputs: ReturnType<LocalEvents["snapshot"]> = [];
  let owners = new Map<string, string | undefined>();
  // Resumed rows re-verified against a changed owner, kept stable per verdict.
  const reattributed = new WeakMap<ChannelMessage, ChannelMessage>();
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
      ...[...remote, ...staged, ...selectionStaged, ...rows].map(
        (event) => event.id,
      ),
    ]);
    const result = new Map(rows.map((event) => [event.id, event]));
    // Aux closure includes deletion of an auxiliary, not just direct row overlays.
    for (let hop = 0; hop < 2; hop++) {
      for (const event of events) {
        if (!AUX.has(event.kind) || result.has(event.id)) continue;
        if (
          event.tags.some(
            ([name, value]) => name === "e" && ids.has(value ?? ""),
          )
        ) {
          result.set(event.id, event);
          ids.add(event.id);
        }
      }
    }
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
    // A retained parent needs paging only if it survives the fold below the range.
    const known = new Set(next.replies.map((row) => row.id));
    const seeking =
      seek !== null &&
      (next.direction
        ? next.direction === "older" && next.canLoadMore
        : next.status === "idle" || next.status === "loading") &&
      next.replies.some(
        (row) =>
          row.replyParentId &&
          row.replyParentId !== rootId &&
          !known.has(row.replyParentId) &&
          (!remoteIds.has(row.replyParentId) ||
            (mode === "older" &&
              !subthreadId &&
              nativeRange !== undefined &&
              next.loaded?.some(
                (parent) =>
                  parent.id === row.replyParentId &&
                  !withinThreadRange(nativeRange, parent.createdAt, parent.id),
              ))),
      );
    next = {
      ...next,
      seeking: seeking || undefined,
      recovering: failed ? true : undefined,
      missing: missing || undefined,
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
      snapshot.root
        ? [snapshot.root, ...(snapshot.loaded ?? snapshot.replies)]
        : (snapshot.loaded ?? snapshot.replies),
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
    // A verified deletion folded away the root this thread was opened at, so
    // that root is missing. The fold drops a root only for a deletion it
    // applies (see `deletionApplies`); a reply's deletion, a deletion the fold
    // ignores, or an unread root never marks it.
    if (
      !subthreadId &&
      rootId &&
      rootId === messageId &&
      inputs.has(rootId) &&
      deletionTargets(inputs.values()).has(rootId) &&
      !sourceRows.some((row) => row.id === rootId)
    )
      missing = true;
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
    const foldedReplies = readable
      .filter(
        (row) =>
          row.id !== displayedRoot &&
          (!rootUnavailable || row.id === messageId),
      )
      .sort(compareMessages);
    for (const row of foldedReplies)
      clock.observe(channelId, row.createdAtMs ?? row.createdAt * 1000);
    const previousLoaded = snapshot.loaded ?? snapshot.replies;
    const loaded =
      previousLoaded.length === foldedReplies.length &&
      previousLoaded.every((row, index) => row === foldedReplies[index])
        ? previousLoaded
        : Object.freeze(foldedReplies);
    let nextReplies = [...loaded];
    if (mode !== "legacy" && !subthreadId) {
      nextReplies = nextReplies.filter(
        (row) =>
          retainsHeldReply(row.id, marked, !!placement) ||
          inNativeRange(row.createdAt, row.id) ||
          (placement?.revision !== selectionRevision &&
            (row.id === target?.id || row.id === selectedReply)) ||
          (!placement?.upper && deliveries.has(row.id)),
      );
      if (placement?.upper && deliveries.size) {
        const listed = new Set(nextReplies.map((row) => row.id));
        nextReplies = loaded.filter((row) => {
          if (listed.has(row.id)) return true;
          const parent = row.replyParentId;
          if (!parent || !listed.has(parent) || !deliveries.has(row.id))
            return false;
          listed.add(row.id);
          return true;
        });
      }
    }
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
    emit({
      ...snapshot,
      ...patch,
      root: nextRoot,
      rootVerified:
        nextRoot && nextRoot.id === verifiedRootId ? true : undefined,
      replies,
      loaded,
      anchored: placement?.upper !== undefined,
      resumed: shown ? true : undefined,
      ...(exact ? { target, targetStatus } : {}),
    });
  }
  function retain(events: readonly RelayEvent[], commit = true) {
    if (events.length > maxEvents || listByteSize(events) > MAX_BYTES) {
      // Never silently evict a deletion/ancestor then display resurrected content.
      controller?.abort();
      selectionController?.abort();
      selectionStaged = [];
      remote = [];
      remoteIds.clear();
      marked.clear();
      staged = [];
      rootId = undefined;
      cursor = undefined;
      pages = 0;
      nativeRange = undefined;
      placement = undefined;
      again = undefined;
      older = false;
      failed = undefined;
      shown = undefined;
      if (exact) targetStatus = "error";
      publish({
        status: "error",
        limited: true,
        canLoadMore: false,
        error:
          "Thread view exceeded its memory limit. Refresh to read from the beginning.",
      });
      recover?.();
      return false;
    }
    if (commit) {
      remote = events;
      remoteIds = new Set(events.map((event) => event.id));
    }
    return true;
  }
  function receive(events: readonly RelayEvent[], marks?: ReadonlySet<string>) {
    if (disposed || !canAccess() || (!rootId && !exact)) return;
    let cleared = false;
    for (const { id } of events)
      if (!marks?.has(id) && marked.delete(id)) cleared = true;
    const fresh = events.filter(({ id }) => !remoteIds.has(id));
    const incoming = fresh.length ? related(fresh) : [];
    if (!incoming.length && !cleared) return;
    if (incoming.length && !retain(union(remote, incoming))) return;
    for (const { id } of incoming) if (marks?.has(id)) marked.add(id);
    publish();
    advance();
  }
  /** Reads the next older page once no read runs or waits on recovery: one
   * asked for, else, in the background, one that may hold the parent of a
   * reply shown without it. Each page that lands advances again. */
  function advance() {
    if (disposed || controller || failed) return;
    if (older) {
      const through = older === true ? undefined : older;
      older = false;
      void run(false, undefined, through);
    } else if (
      recover &&
      // A resumed view has no page of its own to read on from yet.
      cursor &&
      snapshot.status === "ready" &&
      snapshot.seeking
    )
      void run(false, undefined, undefined, true);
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
    nativeRange = resume.range;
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
    verifiedRootId = undefined;
    rootProofAtDrop = undefined;
    readAt = -Infinity;
    controller?.abort();
    selectionController?.abort();
    selectionController = undefined;
    selectionStaged = [];
    controller = undefined;
    again = undefined;
    older = false;
    failed = undefined;
    staged = [];
    shown = undefined;
    if (placement) placement.resume = "keep";
    if (exact) targetStatus = "loading";
    if (clear || !canAccess()) {
      remote = [];
      staged = [];
      rootId = undefined;
      missing = false;
      cursor = undefined;
      pages = 0;
      nativeRange = undefined;
      placement = undefined;
      held = undefined;
    } else remote = visible(remote);
    remoteIds = new Set(remote.map((event) => event.id));
    publish({
      status: "idle",
      canLoadMore: false,
      limited: false,
      error: canAccess()
        ? "Thread read interrupted. Refresh to continue."
        : "This channel is no longer available.",
      readKind: undefined,
    });
    recover?.();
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
    const proofEpoch = rootProofEpoch;
    const active = () =>
      !disposed &&
      !owned.signal.aborted &&
      (selecting ? selectionController : controller) === owned;
    let pending: readonly RelayEvent[] = [];
    const stage = (events: readonly RelayEvent[]) => {
      pending = events;
      if (selecting) selectionStaged = events;
      else staged = events;
      return retain(union(remote, staged, selectionStaged), false);
    };
    const target = targetReader.read(
      [{ ids: [id], "#h": [channelId], limit: 1 }],
      { signal: owned.signal },
    );
    // The overlay read overlaps the target read; its rows are staged only
    // after the target is.
    const overlaysRead = targetReader.read(
      [{ kinds: [5, 7, 9005, 40003, 39005], "#e": [id], limit: 500 }],
      { signal: owned.signal },
    );
    overlaysRead.catch(() => undefined);
    const response = await target;
    if (!active()) return "cancelled";
    // The reader verifies the wire response; this pure visibility check does
    // not reconcile the bare candidate into this or another published view.
    // Only the complete target/overlay fold enters shared admission below.
    const event = visible(response).find(
      (event) =>
        event.id === id &&
        isThreadContent(event) &&
        inChannel(event, channelId),
    );
    if (!active()) return "cancelled";
    if (!event) return "unavailable";
    const resolvedRoot = threadReference(event)?.rootId ?? event.id;
    if (expectedRoot && resolvedRoot !== expectedRoot) return "different";
    // Staging makes live overlay deletions resolvable without exposing an
    // incomplete selected fold. Existing displayed content remains untouched.
    if (!stage([event])) return "error";
    if (subthreadId && subthreadId !== resolvedRoot && id !== subthreadId) {
      const branch = await readSubthread(
        [event],
        { channel: channelId, root: resolvedRoot, anchor: subthreadId },
        [9, 40002, 40008],
        async (filters) =>
          visible(
            await targetReader.read(filters, {
              signal: owned.signal,
            }),
          ),
        new Map(remote.map((row) => [row.id, row])),
      );
      if (!active()) return "cancelled";
      if (!branch.events.length) {
        stage([]);
        return "different";
      }
    }
    const overlays = await overlaysRead;
    if (!active()) return "cancelled";
    if (!stage(union(pending, related(overlays, id)))) return "error";
    const ids = union(remote, pending)
      .filter(
        (event) =>
          AUX.has(event.kind) &&
          event.tags.some(([name, value]) => name === "e" && value === id),
      )
      .map((event) => event.id);
    if (ids.length) {
      const tombstones = await targetReader.read(
        [{ kinds: [5, 9005], "#e": ids, limit: 500 }],
        { signal: owned.signal },
      );
      if (!active()) return "cancelled";
      if (!stage(union(pending, related(tombstones, id)))) return "error";
    }
    // Live deletions received while reads were held are retained only by this
    // reader; admit them with the fold so every reader withdraws the overlay.
    const staging = new Set(pending.map((event) => event.id));
    const accepted = acceptTarget(
      union(
        pending,
        remote.filter(
          (event) =>
            (event.kind === 5 || event.kind === 9005) &&
            event.tags.some(
              ([name, value]) => name === "e" && staging.has(value ?? ""),
            ),
        ),
      ),
    );
    if (!active()) return "cancelled";
    if (!accepted.some((event) => event.id === id)) {
      stage([]);
      return "unavailable";
    }
    // Rejected first-open evidence must never latch a root that later live
    // traffic could populate. Resolve identity only after final admission.
    if (!selecting) rootId = resolvedRoot;
    const combined = union(remote, related(accepted, id));
    if (!retain(combined)) return "error";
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
    if (proofEpoch === rootProofEpoch && !threadReference(event))
      verifiedRootId = id;
    return "selected";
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
    try {
      const result = await readTarget(id, owned, rootId, true);
      if (disposed || owned.signal.aborted || selectionController !== owned)
        return "cancelled";
      if (result !== "selected") return result;
      selectionRevision++;
      messageId = id;
      exact = true;
      if (id !== rootId) selectedReply = id;
      targetStatus = "ready";
      publish(
        controller
          ? {}
          : { status: "ready", error: undefined, readKind: undefined },
      );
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

  const canPlaceAtReply = () => mode === "older";

  async function placeAtReply(id: string, signal: AbortSignal) {
    const target = remote.find(
      (event) =>
        event.id === id &&
        isReply(event) &&
        STRICT_WINDOW_KINDS.includes(event.kind),
    );
    if (!target || signal.aborted) return false;
    const index = snapshot.replies.findIndex((row) => row.id === id);
    if (
      index >= 0 &&
      inNativeRange(target.created_at, id) &&
      (index > 0 || nativeRange === null) &&
      (!placement?.upper ||
        snapshot.replies.some(
          (row, position) =>
            position > index && inNativeRange(row.createdAt, row.id),
        ))
    )
      return true;
    return readAndPlace(target, signal);
  }

  function commitPlacement(
    landing: Awaited<ReturnType<typeof readThreadAnchor>>,
    extending: boolean,
  ) {
    if (extending && placement) {
      placement.upper = landing.upper;
      if (!landing.upper) placement.resume = "keep";
      publish();
      return;
    }
    placement = {
      revision: selectionRevision,
      upper: landing.upper,
      resume: landing.upper
        ? placement?.upper
          ? placement.resume
          : thread.resume()
        : "keep",
    };
    controller?.abort();
    controller = undefined;
    staged = [];
    older = false;
    again = undefined;
    failed = undefined;
    nativeRange = landing.lower;
    cursor = landing.lower ?? undefined;
    pages = landing.pages;
    shown = undefined;
    publish({
      status: "ready",
      error: undefined,
      readKind: undefined,
      direction: "older",
      canLoadMore: !!cursor,
      limited: false,
    });
    advance();
  }

  async function readAndPlace(target: ThreadCursor, signal?: AbortSignal) {
    if (
      disposed ||
      signal?.aborted ||
      !canAccess() ||
      !rootId ||
      !canPlaceAtReply() ||
      subthreadId
    )
      return false;
    const extending = signal === undefined;
    if (extending && selectionController) return false;
    selectionController?.abort();
    selectionStaged = [];
    const owned = new AbortController();
    const requestSignal = signal
      ? AbortSignal.any([signal, owned.signal])
      : owned.signal;
    selectionController = owned;
    const active = () =>
      !disposed &&
      !requestSignal.aborted &&
      selectionController === owned &&
      (!extending || placement?.upper === target) &&
      canAccess();
    try {
      const landing = await readThreadAnchor(
        targetReader,
        {
          kinds: STRICT_WINDOW_KINDS,
          "#h": [channelId],
          "#e": [rootId],
          depth_limit: 100,
          limit: PAGE_SIZE,
        },
        target,
        isReply,
        requestSignal,
        !extending,
      );
      if (!active()) return false;
      const admitted = related(acceptTarget(landing.events, true));
      if (!active()) return false;
      if (
        (!extending && !admitted.some((event) => event.id === target.id)) ||
        !retain(union(remote, admitted))
      )
        return false;
      commitPlacement(landing, extending);
      return true;
    } catch (error) {
      if (extending && active())
        publishStatus({
          status: "error",
          error: String(error),
          readKind: undefined,
        });
      return false;
    } finally {
      owned.abort();
      if (selectionController === owned) selectionController = undefined;
    }
  }

  /** Demand for an older page. It waits out a quiet failure, whose retry is
   * session recovery's. */
  async function more(through?: () => number) {
    if (!failed) return run(false, undefined, through);
    older = through ?? (older || true);
    // The wait shows as the read it is for.
    publishStatus({ status: "loading", readKind: "older" });
  }
  async function run(
    replace: boolean,
    refresh?: ThreadRefresh,
    through?: () => number,
    /** For a missing parent, not a person: see `advance`. */
    sought = false,
  ) {
    if (disposed) return;
    const established = refresh?.established ?? false;
    // A read someone asked for takes the place of one for a missing parent.
    if (controller && controller === seek) controller.abort();
    else if (controller) {
      if (replace)
        again = {
          established: established || again?.established === true,
          latest: refresh?.latest === true || again?.latest === true,
        };
      else older = through ?? (older || true);
      return;
    }
    if (!canAccess()) {
      purge();
      return;
    }
    if (!replace && (!snapshot.canLoadMore || snapshot.limited)) return;
    // A retry stays as quiet as the failure it follows.
    const background =
      established || sought || (replace && (!!shown || !!failed));
    failed = undefined;
    const owned = new AbortController();
    controller = owned;
    if (seek !== null) seek = sought ? owned : undefined;
    // A read for a missing parent yields to the reads a person waits on.
    const yielding = sought ? { priority: "background" as const } : {};
    const startedAt = now();
    const proofEpoch = rootProofEpoch;
    // A read after the drop can fail or replace the rows the stream kept live,
    // so only an untouched view may skip its establishment refresh.
    liveAtDrop = false;
    // Cleared as this refresh starts, not when the stream came back: a refresh
    // it supersedes still completes against the replies held across the drop.
    if (established) dropped = false;
    const active = () =>
      !disposed && !owned.signal.aborted && controller === owned;
    const anchorUpper = placement?.upper;
    const fromAnchor = replace && anchorUpper !== undefined;
    const repairUpper = replace && !refresh?.latest ? anchorUpper : undefined;
    const nativeRangeOnly = !!placement && (!replace || !!repairUpper);
    const repairLower = repairUpper ? nativeRange : undefined;
    const targetPages = replace && !fromAnchor ? Math.max(1, pages) : 1;
    let nextCursor = replace ? repairUpper : cursor;
    let nextPages = replace ? 0 : pages;
    let reachedRange: ThreadRange;
    const needsAnchorCoverage = () =>
      repairLower !== undefined &&
      extendThreadRange(reachedRange, repairLower) !== reachedRange;
    let fetched: readonly RelayEvent[] = [];
    let branchSelection: { revision: number; id: string } | undefined;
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
        readKind: replace && !(background && older) ? "refresh" : "older",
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
          // The relay answered without a message opened as its own thread's
          // root, so that root is missing. A selected reply's absence says
          // nothing about its root, and a failed read throws before this.
          if (
            anchorResult === "unavailable" &&
            !subthreadId &&
            openedRoot === selectedId
          )
            missing = true;
          targetStatus = "unavailable";
          publish({ status: "ready", canLoadMore: false });
          return;
        }
        if (revision === selectionRevision) {
          // Prove the selection after the source read so deep branches can use
          // their loaded ancestry without spending bounded exact queries.
          if (subthreadId) branchSelection = { revision, id: selectedId };
          else {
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
        if (!event) {
          missing = true;
          throw new Error("The selected message is unavailable.");
        }
        rootId = threadReference(event)?.rootId ?? event.id;
      }
      const rootFilter: ReadFilter = {
        ids: [rootId],
        "#h": [channelId],
        limit: 1,
      };
      const filter: ReadFilter = {
        kinds: [9, 40002, 40008],
        "#h": [channelId],
        "#e": [rootId],
        depth_limit: 100,
        limit: PAGE_SIZE,
        include_aux: true,
      };
      const windowRead = (signal: AbortSignal) =>
        reader.read(
          [
            {
              ...filter,
              kinds: STRICT_WINDOW_KINDS,
              limit:
                nextPages === 0 && !repairUpper
                  ? INITIAL_WINDOW_SIZE
                  : PAGE_SIZE,
              thread_window: true,
              ...(nextCursor
                ? { until: nextCursor.created_at, before_id: nextCursor.id }
                : {}),
            },
          ],
          { signal, ...yielding, nativeRangeOnly },
        );
      let firstWindow: ReturnType<typeof windowRead> | undefined;
      let root: readonly RelayEvent[] = [];
      if (mode !== "legacy") {
        // Strict requests cannot batch an ID lookup with a window. Admit the
        // verified root first so channel-less root aux has visibility evidence:
        // the first window's rows are read only after it.
        // Revalidate once per run, not once per page of a retained-range repair.
        const rootRead = reader.read([rootFilter], {
          signal: owned.signal,
          ...yielding,
        });
        // An admitting reader would drop root aux from a window answered
        // before the root; only an unadmitting one overlaps the window.
        if (unadmitted) {
          firstWindow = windowRead(owned.signal);
          firstWindow.catch(() => undefined);
        }
        const rootResponse = await rootRead;
        if (!active()) return;
        root = admit(rootResponse);
        if (!active()) return;
        if (
          !root.some(
            (event) =>
              event.id === rootId &&
              isThreadContent(event) &&
              inChannel(event, channelId) &&
              !threadReference(event),
          )
        ) {
          rootUnavailable = true;
          missing = true;
          cursor = undefined;
          pages = 0;
          nativeRange = undefined;
          placement = undefined;
          publish({ canLoadMore: false });
          throw new Error("The original thread message is unavailable.");
        }
        if (proofEpoch === rootProofEpoch) verifiedRootId = rootId;
        if (!retain(union(remote, related(root)))) return;
        // An exact link can use proof for a root the reader already displays.
        // The ordinary window still controls when a newly read root is shown.
        if (
          snapshot.root?.id === rootId &&
          verifiedRootId === rootId &&
          !snapshot.rootVerified
        )
          publishStatus({ rootVerified: true });
      }
      // A strict refresh re-reads from the newest end. Live replay covers
      // minutes, not a long disconnect, so keep paging until a reply kept
      // across the drop is reached.
      const kept =
        replace && !fromAnchor ? (held ?? unverified()) : new Set<string>();
      let reached = !kept.size;
      let more = false;
      // Where the loop passed the range the reader had, so a fill that never
      // reaches a pre-refresh reply can settle back on it.
      let range: { cursor: ThreadCursor | undefined } | undefined;
      let oldest = Infinity;
      for (
        let page = 0;
        page < targetPages ||
        (mode === "older" && !reached && page < MAX_PAGES) ||
        (needsAnchorCoverage() && page < MAX_PAGES) ||
        (through !== undefined && oldest > through() && nextPages < MAX_PAGES);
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
            nextCursor = undefined;
            nextPages = 0;
            response = await reader.read([rootFilter, filter], {
              signal: owned.signal,
            });
          }
        } else {
          response = await reader.read(
            [
              rootFilter,
              {
                ...filter,
                ...(nextCursor && threadCursorFields(nextCursor)),
              },
            ],
            { signal: owned.signal },
          );
        }
        if (!active()) return;
        const events = admit(response, nativeRangeOnly);
        if (!active()) return;
        if (
          !events.some(
            (event) =>
              event.id === rootId &&
              isThreadContent(event) &&
              inChannel(event, channelId) &&
              !threadReference(event),
          )
        ) {
          // Hide unavailable history without throwing away known tombstones.
          rootUnavailable = true;
          missing = true;
          cursor = undefined;
          pages = 0;
          nativeRange = undefined;
          placement = undefined;
          publish({ canLoadMore: false });
          throw new Error("The original thread message is unavailable.");
        }
        if (proofEpoch === rootProofEpoch) verifiedRootId = rootId;
        // Count traversal rows before presentation filtering. The bridge may return
        // other content kinds, and appended auxiliaries do not consume its page limit.
        const replies = events.filter(isReply).sort(compare);
        reached ||= replies.some((event) => kept.has(event.id));
        for (const event of replies)
          oldest = Math.min(oldest, event.created_at);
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
        fetched = union(fetched, related(events));
        if (fetched.length > maxEvents || listByteSize(fetched) > MAX_BYTES) {
          retain(fetched);
          return;
        }
        // Only strict bounds prove exhaustion. Legacy short pages may be filtered
        // after LIMIT, so an empty continuation means merely no more returned.
        more = bounds ? bounds.hasMore : replies.length > 0;
        if (bounds) reachedRange = bounds.cursor;
        if (nextPages === targetPages) range = { cursor: nextCursor };
        // Each older page commits as it lands, so a later failure retries
        // from the next page rather than the first.
        if (!replace) {
          if (!retain(union(remote, fetched))) return;
          cursor = nextCursor;
          pages = nextPages;
          if (reachedRange !== undefined)
            nativeRange = extendThreadRange(nativeRange, reachedRange);
        }
        if (!more) break;
      }
      if (!active()) return;
      if (needsAnchorCoverage())
        throw new Error(
          "Thread history could not be refreshed within its page limit.",
        );
      // A bounded response cannot retract observed evidence. Retain known edits,
      // tombstones and live rows even when a later finite read omits them. Replies
      // the re-read never reached sit past a gap it cannot show; those go. The
      // pages read past the reader's range stay as evidence, but the range
      // settles back on the reader's: as the retained range, every later
      // refresh would re-read them all.
      const unreached = mode === "older" && !reached && more;
      if (unreached && range) {
        nextCursor = range.cursor;
        nextPages = targetPages;
      }
      if (
        !retain(
          union(
            unreached ? remote.filter((event) => !kept.has(event.id)) : remote,
            fetched,
          ),
        )
      )
        return;
      rootUnavailable = false;
      missing = false;
      if (!repairUpper) {
        cursor = nextCursor;
        pages = nextPages;
        if (replace) placement = undefined;
        if (reachedRange !== undefined)
          nativeRange = extendThreadRange(
            unreached || fromAnchor ? undefined : nativeRange,
            reachedRange,
          );
      }
      if (replace) readAt = startedAt;
      // While the stream is down (a drop mid-refresh ran stale() first) the
      // held replies stand; a view holding none, or a fill that gave them up,
      // takes the replies now.
      if (replace && !dropped) held = undefined;
      else if (replace && (unreached || !held?.size)) held = unverified();
      if (replace) shown = undefined;
      if (branchSelection?.revision === selectionRevision) {
        const result =
          branchSelection.id === subthreadId
            ? "selected"
            : await readTarget(branchSelection.id, owned, rootId);
        if (!active()) return;
        if (branchSelection.revision === selectionRevision)
          targetStatus = result === "selected" ? "ready" : "unavailable";
      }
      publish({
        status: "ready",
        error: undefined,
        readKind: undefined,
        direction: mode === "older" ? "older" : "forward",
        canLoadMore: repairUpper
          ? snapshot.canLoadMore
          : more && pages < MAX_PAGES,
        limited: repairUpper ? snapshot.limited : more && pages >= MAX_PAGES,
      });
    } catch (error) {
      if (active()) {
        // A relay's rejection is not one: the same read fails the same way.
        if (
          recover &&
          canRefresh() &&
          (error instanceof ReadError && error.status !== undefined
            ? transientStatus(error.status)
            : isRetryableRead(error))
        ) {
          failed = refresh?.latest ? "latest" : replace ? "refresh" : "older";
          // The page a person asked for is still wanted once this recovers,
          // to the frontier asked for last.
          if (!replace && !sought && typeof older !== "function")
            older = through ?? true;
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
            readKind: replace ? "refresh" : "older",
          });
        }
      }
    } finally {
      // Stops a read started alongside another that the run ended without.
      owned.abort();
      if (controller === owned) {
        staged = [];
        controller = undefined;
        if (again && !disposed) {
          const refresh = again;
          again = undefined;
          void run(true, refresh);
        } else advance();
        recover?.();
      }
    }
  }
  const thread = {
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
      if (controller || shown || selectedReply || failed) return "keep";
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
      if (placement?.upper) return placement.resume;
      return Object.freeze({
        root,
        // Pending local sends are the outbox's to show, not a resume's.
        replies: replies.filter((row) => !row.delivery),
        direction,
        range: nativeRange,
        canLoadMore,
        limited,
      });
    },
    /** The stream dropped: the replies held now are what its establishment
     * refresh must reach. */
    stale() {
      // Only the first drop: a later one keeps the views the first took.
      if (!dropped) {
        rootProofAtDrop = verifiedRootId;
        liveAtDrop =
          snapshot.status === "ready" &&
          !controller &&
          !again &&
          !failed &&
          now() - readAt <= RESUME_READ_AGE;
      }
      dropped = true;
      held ??= unverified();
      rootProofEpoch++;
      verifiedRootId = undefined;
      // A queued establishment was for the stream that just dropped.
      if (again) again.established = false;
      if (snapshot.rootVerified) publishStatus({ rootVerified: undefined });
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
      const retainedProof = rootProofAtDrop;
      rootProofAtDrop = undefined;
      if (!live) return run(true, { established: true });
      dropped = false;
      held = undefined;
      verifiedRootId ??= retainedProof;
      if (snapshot.root && snapshot.root.id === verifiedRootId)
        publishStatus({ rootVerified: true });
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
      if (failed === "latest") return void run(true, { latest: true });
      if (failed === "refresh") return void run(true);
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
      canPlaceAtReply,
      placeAtReply,
      async loadNewer() {
        if (placement?.upper && snapshot.status !== "error")
          await readAndPlace(placement.upper);
      },
      refresh(selection?: Parameters<ThreadView["refresh"]>[0]) {
        if (placement?.upper) selectionController?.abort();
        if (subthreadId && !branchOpening) {
          branchOpening = selection ?? { messageId };
          messageId = branchOpening.messageId;
        }
        return run(true);
      },
      refreshLatest() {
        if (placement?.upper) selectionController?.abort();
        return run(true, { latest: true });
      },
      loadMore: more,
      dispose() {
        listeners.clear();
        purge(true);
        disposed = true;
      },
    } satisfies ThreadView,
  };
  return thread;
}
