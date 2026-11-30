import type { ReaderList } from "../conversation/contracts";
import type { ChannelMessage } from "../relay/contracts";
import { compareMessages } from "../relay/message-order";

type VerticalBounds = { top: number; bottom: number };

export function overlapsViewport(
  row: VerticalBounds,
  viewport: VerticalBounds,
) {
  return row.bottom > viewport.top && row.top < viewport.bottom;
}

export function heldReplyTarget(
  viewport: VerticalBounds & { paddingTop: number },
  reply?: VerticalBounds & { contentTop: number },
) {
  if (reply && overlapsViewport(reply, viewport))
    return {
      top: reply.contentTop,
      offset: reply.contentTop - viewport.top - viewport.paddingTop,
    };
  return { top: (viewport.top + viewport.bottom) / 2, offset: undefined };
}

export function arrange(
  loaded: readonly ChannelMessage[],
  { ids, direction }: ReaderList,
  own: ReadonlySet<string>,
  rankedOwn: ReadonlySet<string>,
) {
  const byId = new Map(loaded.map((row) => [row.id, row]));
  const listed = new Set(ids);
  const selected = [...listed].flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
  const sends = loaded.filter((row) =>
    direction === "ranked"
      ? rankedOwn.has(row.id) && !listed.has(row.id)
      : own.has(row.id),
  );
  if (!sends.length) return { replies: selected, direction };
  if (direction === "ranked")
    return { replies: [...selected, ...sends], direction };
  const chronological = [
    ...selected.filter((row) => !own.has(row.id)),
    ...sends,
  ].sort(compareMessages);
  return {
    replies:
      direction === "descending" ? chronological.reverse() : chronological,
    direction,
  };
}
