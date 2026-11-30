import type { ReaderList } from "../conversation/contracts";
import type { ChannelMessage } from "../relay/contracts";
import { compareMessages } from "../relay/message-order";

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
