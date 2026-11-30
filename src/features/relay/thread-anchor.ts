import type { ReadFilter, RelayEvent } from "./events";
import type { RelayReader } from "./reader";
import {
  MissingThreadBounds,
  threadBounds,
  type ThreadCursor,
} from "./thread-window";

const INDEX_LIMIT = 77;
const INDEX_AHEAD = 25;
const MAX_INDEX_READS = 10;
const PAGE_SIZE = 50;
const MAX_WINDOW_READS = 10;

export function compareThreadCursor(a: ThreadCursor, b: ThreadCursor) {
  return a.created_at - b.created_at || a.id.localeCompare(b.id);
}

export function afterUpperBound(event: ThreadCursor, upper: ThreadCursor) {
  return (
    event.created_at < upper.created_at ||
    (event.created_at === upper.created_at && event.id > upper.id)
  );
}

function anchorUpper(
  rows: readonly ThreadCursor[],
  target: ThreadCursor,
  exhausted: boolean,
) {
  const after = rows.findIndex(
    (row, index) => index >= INDEX_AHEAD && row.created_at > target.created_at,
  );
  if (after < 0) return exhausted ? { upper: undefined } : undefined;
  let last = after;
  while (rows[last + 1]?.created_at === rows[after]?.created_at) last++;
  return last + 1 < rows.length || exhausted
    ? { upper: rows[last] }
    : undefined;
}

export async function readThreadAnchor(
  reader: RelayReader,
  filter: ReadFilter,
  target: ThreadCursor,
  isReply: (event: RelayEvent) => boolean,
  signal: AbortSignal,
  includeTarget = true,
) {
  const index: ThreadCursor[] = [];
  let next = target;
  let position: ReturnType<typeof anchorUpper>;
  for (let read = 0; read < MAX_INDEX_READS; read++) {
    const raw = await reader.read(
      [
        {
          ...filter,
          limit: INDEX_LIMIT,
          include_aux: false,
          ...threadCursorFields(next),
        },
      ],
      { signal },
    );
    signal.throwIfAborted();
    const rows = [...raw].sort(compareThreadCursor);
    const last = rows.at(-1);
    const progressed = last && compareThreadCursor(last, next) > 0;
    index.push(
      ...rows.filter(
        (row) => isReply(row) && compareThreadCursor(row, next) > 0,
      ),
    );
    position = anchorUpper(
      index,
      target,
      raw.length < INDEX_LIMIT || !progressed,
    );
    if (position || !last) break;
    next = last;
  }
  if (!position)
    throw new Error("Could not locate the selected message in thread history.");

  const { upper } = position;
  let cursor = upper;
  const events: RelayEvent[] = [];
  for (let pages = 1; pages <= MAX_WINDOW_READS; pages++) {
    const raw = await reader.read(
      [
        {
          ...filter,
          thread_window: true,
          include_aux: true,
          limit: cursor?.created_at === target.created_at ? 105 : PAGE_SIZE,
          ...(cursor && { until: cursor.created_at, before_id: cursor.id }),
        },
      ],
      { signal },
    );
    signal.throwIfAborted();
    const bound = raw.find((event) => event.kind === 39007);
    if (!bound) throw new MissingThreadBounds();
    const { cursor: lower } = threadBounds(bound);
    events.push(...raw.filter((event) => event.kind !== 39007));
    if (!lower || lower.created_at < target.created_at) {
      if (!includeTarget || events.some((event) => event.id === target.id))
        return { upper, lower, pages, events };
      break;
    }
    cursor = lower;
  }
  throw new Error("Could not load the selected message in thread context.");
}

export function threadCursorFields(cursor: ThreadCursor) {
  return { thread_cursor: cursor.created_at, thread_cursor_id: cursor.id };
}
