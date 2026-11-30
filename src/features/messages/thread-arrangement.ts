import type { ChannelMessage } from "../relay/contracts";
import { compareMessages } from "../relay/message-order";

function arrangementDirection(rows: readonly ChannelMessage[]) {
  let ascending = true;
  let descending = true;
  for (let index = 1; index < rows.length; index++) {
    const before = rows[index - 1];
    const after = rows[index];
    if (!before || !after) continue;
    const delta = compareMessages(before, after);
    ascending &&= delta <= 0;
    descending &&= delta >= 0;
  }
  return ascending ? "ascending" : descending ? "descending" : "ranked";
}

export function arrange(
  loaded: readonly ChannelMessage[],
  ids: readonly string[],
  own: ReadonlySet<string>,
  rankedOwn: ReadonlySet<string>,
) {
  const byId = new Map(loaded.map((row) => [row.id, row]));
  const listed = new Set(ids);
  const selected = [...listed].flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
  const direction = arrangementDirection(selected);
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
