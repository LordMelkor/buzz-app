import { createHash } from "node:crypto";
import { verifiedSymbol } from "nostr-tools";
import { assert, afterEach, expect, it, vi } from "vitest";
import { createRelaySession } from "./session";
import { connectBrokerTransport } from "./transport";
import type { ReadFilter, RelayEvent } from "./events";
import type { LiveCallbacks } from "./live";
import { keypair, message, roster, signed } from "./testing";
import { compareMessages, eventMs } from "./message-order";
import { threadBinding, threadAuthority } from "./thread-window";
import { createThreadView, type ThreadResume } from "./threads";

const channel = "00000000-0000-0000-0000-000000000000";
const origin = "https://relay.example:8443";
const relay = keypair(),
  viewer = keypair(),
  author = keypair();
const root = message(author, channel, "root", 1);
const reply = (n: number) =>
  message(author, channel, `reply ${n}`, 10 + Math.floor(n / 3), [
    ["e", root.id, "", "reply"],
  ]);
// Independent encoder: do not sign fixture bounds with the client's implementation.
function bounds(
  filter: ReadFilter,
  cursor: { created_at: number; id: string } | null = null,
  patch: Record<string, unknown> = {},
  key = relay,
) {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "tw",
        1,
        "older",
        "relay.example:8443",
        viewer.pubkey,
        channel,
        root.id,
        filter.limit,
        filter.depth_limit ?? 100,
        [...new Set(filter.kinds)].sort((a, b) => a - b),
        filter.until === undefined ? null : [filter.until, filter.before_id],
        filter.include_aux ?? false,
      ]),
    )
    .digest("hex");
  return signed(key, {
    kind: 39007,
    tags: [
      ["d", `tw:1:${digest}`],
      ["h", channel],
      ["e", root.id],
    ],
    content: JSON.stringify({
      version: 1,
      direction: "older",
      has_more: cursor !== null,
      next_cursor: cursor,
      ...patch,
    }),
  });
}
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  vi.unstubAllGlobals();
});
async function setup(
  answer: (
    filter: ReadFilter,
  ) => readonly RelayEvent[] | Promise<readonly RelayEvent[]>,
  raw?: (
    filters: ReadFilter[],
  ) => Response | undefined | Promise<Response | undefined>,
) {
  const requests: ReadFilter[][] = [];
  const fetcher = vi.fn(async (url: string, options?: RequestInit) => {
    if (url.endsWith("/session"))
      return Response.json({
        viewer: viewer.pubkey,
        relayAuthor: relay.pubkey,
        relayUrl: origin,
      });
    const filters = JSON.parse(options?.body as string) as ReadFilter[];
    requests.push(filters);
    const direct = await raw?.(filters);
    if (direct) return direct;
    return Response.json((await Promise.all(filters.map(answer))).flat());
  });
  vi.stubGlobal("fetch", fetcher);
  const transport = await connectBrokerTransport();
  let traffic!: LiveCallbacks;
  const owner = createRelaySession({
    ...transport,
    subscribe(callbacks) {
      traffic = callbacks;
      return { update() {}, retry() {}, dispose() {} };
    },
  });
  cleanup.push(owner.dispose);
  traffic.receive([root, roster(relay, channel, [viewer.pubkey])]);
  return {
    ...owner,
    traffic,
    requests,
    fetcher,
    view: owner.session.thread(channel, root.id),
    transport,
  };
}
it("matches the Rust binding vector and normalized authority, including IPv6 and ports", async () => {
  expect(
    await threadBinding(
      {
        thread_window: true,
        "#h": [channel],
        "#e": ["ab".repeat(32)],
        kinds: [9],
        limit: 50,
      },
      "https://Relay.Example.:443",
      "ab".repeat(32),
    ),
  ).toBe(
    "tw:1:5252322dfd797ddb1d5f1150acd4cf914b9fc09e39bcf3048d25aed514b3546d",
  );
  expect(threadAuthority("wss://RELAY.example.:8443")).toBe(
    "relay.example.:8443",
  );
  expect(threadAuthority("http://[::1]:3000")).toBe("[::1]:3000");
});
it("pages 303 tied replies newest-first, deduplicates live rows and repairs retained overlays", async () => {
  const rows = Array.from({ length: 303 }, (_, n) => reply(n));
  const newest = [...rows].sort(
    (a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id),
  );
  const late = message(author, channel, "live", 999, [
    ["e", root.id, "", "reply"],
  ]);
  const oldest = rows[0];
  const latest = newest[0];
  assert.exists(oldest);
  assert.exists(latest);
  let overlays: RelayEvent[] = [];
  const h = await setup((f) => {
    if (f.ids) return [root];
    expect(f.thread_window).toBe(true);
    expect(f.thread_cursor).toBeUndefined();
    const eligible = newest.filter(
      (e) =>
        f.until === undefined ||
        e.created_at < f.until ||
        (e.created_at === f.until && e.id > (f.before_id ?? "")),
    );
    const page = eligible.slice(0, f.limit);
    const last = page.at(-1);
    assert.exists(last);
    return [
      ...page,
      ...overlays.filter((e) =>
        e.tags.some(([k, id]) => k === "e" && page.some((r) => r.id === id)),
      ),
      bounds(
        f,
        eligible.length > page.length
          ? { created_at: last.created_at, id: last.id }
          : null,
      ),
    ];
  });
  await h.view.refresh();
  expect(h.view.snapshot()).toMatchObject({
    status: "ready",
    direction: "older",
    canLoadMore: true,
  });
  expect(new Set(h.view.snapshot().replies.map((e) => e.id))).toEqual(
    new Set(newest.slice(0, 10).map((e) => e.id)),
  );
  h.traffic.receive([late, latest]);
  while (h.view.snapshot().canLoadMore) await h.view.loadMore();
  expect(h.view.snapshot()).toMatchObject({ status: "ready", limited: false });
  expect(h.view.snapshot().replies.map((e) => e.id)).toEqual(
    [...rows, late]
      .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
      .map((e) => e.id),
  );
  const windows = h.requests.filter(([f]) => f?.thread_window);
  expect(windows).toHaveLength(7);
  expect(windows.map(([f]) => f?.limit)).toEqual([10, 50, 50, 50, 50, 50, 50]);
  expect(windows.every(([f]) => f?.include_aux === true)).toBe(true);
  // The relay's window row allowlist rejects legacy diff kind 40008.
  expect(
    h.requests
      .filter(([f]) => f?.thread_window)
      .every(([f]) => !f?.kinds?.includes(40008)),
  ).toBe(true);
  expect(h.requests.every((filters) => filters.length === 1)).toBe(true);
  overlays = [
    signed(author, {
      kind: 40003,
      created_at: 1000,
      content: "edited oldest",
      tags: [["e", oldest.id]],
    }),
  ];
  const beforeRepair = h.requests.length;
  await h.view.refresh();
  const repair = h.requests.slice(beforeRepair);
  expect(repair).toHaveLength(8);
  expect(repair[0]).toEqual([{ ids: [root.id], "#h": [channel], limit: 1 }]);
  expect(repair.slice(1).every(([filter]) => filter?.thread_window)).toBe(true);
  expect(repair.slice(1).map(([filter]) => filter?.limit)).toEqual([
    10, 50, 50, 50, 50, 50, 50,
  ]);
  expect(repair.every((filters) => filters.length === 1)).toBe(true);
  expect(
    h.view.snapshot().replies.find((r) => r.id === oldest.id)?.content,
  ).toBe("edited oldest");
  const edit = overlays[0];
  assert.exists(edit);
  h.traffic.receive([
    signed(author, {
      kind: 5,
      content: "",
      created_at: 1001,
      tags: [["e", edit.id]],
    }),
  ]);
  expect(
    h.view.snapshot().replies.find((r) => r.id === oldest.id)?.content,
  ).toBe(oldest.content);
});
it("pages older to a read frontier in one read, revalidating the root once", async () => {
  const newest = Array.from({ length: 303 }, (_, n) => reply(n)).sort(
    (a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id),
  );
  const h = await setup((f) => {
    if (f.ids) return [root];
    const eligible = newest.filter(
      (e) =>
        f.until === undefined ||
        e.created_at < f.until ||
        (e.created_at === f.until && e.id > (f.before_id ?? "")),
    );
    const page = eligible.slice(0, f.limit);
    const last = page.at(-1);
    assert.exists(last);
    return [
      ...page,
      bounds(
        f,
        eligible.length > page.length
          ? { created_at: last.created_at, id: last.id }
          : null,
      ),
    ];
  });
  await h.view.refresh();
  const before = h.requests.length;
  await h.view.loadMore(() => 50);
  const read = h.requests.slice(before);
  expect(read[0]).toEqual([{ ids: [root.id], "#h": [channel], limit: 1 }]);
  expect(read.slice(1).map(([f]) => f?.limit)).toEqual([50, 50, 50, 50]);
  expect(h.view.snapshot()).toMatchObject({
    status: "ready",
    canLoadMore: true,
  });
  expect(h.view.snapshot().replies[0]?.createdAt).toBeLessThanOrEqual(50);
});
// A strict-window relay over `replies`, newest first.
const pagedThread =
  (replies: readonly RelayEvent[]) =>
  (f: ReadFilter): readonly RelayEvent[] => {
    if (f.ids) return [root];
    const eligible = replies.filter(
      (e) =>
        f.until === undefined ||
        e.created_at < f.until ||
        (e.created_at === f.until && e.id > (f.before_id ?? "")),
    );
    const page = eligible.slice(0, f.limit);
    const last = page.at(-1);
    return [
      ...page,
      bounds(
        f,
        last && eligible.length > page.length
          ? { created_at: last.created_at, id: last.id }
          : null,
      ),
    ];
  };
it("reads a shallow frontier without loading large older replies", async () => {
  const large = "x".repeat(30 * 1024);
  const replies = Array.from({ length: 210 }, (_, n) =>
    n < 150
      ? message(author, channel, `${large}${n}`, 10 + n, [
          ["e", root.id, "", "reply"],
        ])
      : message(author, channel, `reply ${n}`, 10 + n, [
          ["e", root.id, "", "reply"],
        ]),
  ).reverse();
  const h = await setup(pagedThread(replies));
  await h.view.refresh();
  const before = h.requests.length;
  // Unread from the 40th newest reply: one 50-row continuation reaches it.
  await h.view.loadMore(() => 10 + 170);
  expect(h.requests.slice(before + 1).map(([f]) => f?.limit)).toEqual([50]);
  expect(h.view.snapshot()).toMatchObject({
    status: "ready",
    canLoadMore: true,
    limited: false,
  });
  expect(h.view.snapshot().replies).toHaveLength(60);
});
it("stops a frontier load when the frontier moves past the loaded replies", async () => {
  const replies = Array.from({ length: 303 }, (_, n) =>
    message(author, channel, `reply ${n}`, 10 + n, [
      ["e", root.id, "", "reply"],
    ]),
  ).reverse();
  const relay = pagedThread(replies);
  let frontier = 0;
  const h = await setup((f) => {
    // A read synced from another device while the first older page loads.
    if (f.until !== undefined) frontier = Infinity;
    return relay(f);
  });
  await h.view.refresh();
  const before = h.requests.length;
  await h.view.loadMore(() => frontier);
  expect(h.requests.slice(before + 1).map(([f]) => f?.limit)).toEqual([50]);
  expect(h.view.snapshot().replies).toHaveLength(60);
});
it("resumes a failed frontier load from the page that failed", async () => {
  const replies = Array.from({ length: 303 }, (_, n) =>
    message(author, channel, `reply ${n}`, 10 + n, [
      ["e", root.id, "", "reply"],
    ]),
  ).reverse();
  const relay = pagedThread(replies);
  let windows = 0;
  let fail = true;
  const h = await setup((f) => {
    if (f.thread_window && f.until !== undefined && ++windows === 2 && fail)
      return relay(f).filter((event) => event.kind !== 39007);
    return relay(f);
  });
  await h.view.refresh();
  await h.view.loadMore(() => 0);
  expect(h.view.snapshot().status).toBe("error");
  fail = false;
  const retry = h.requests.length;
  await h.view.loadMore();
  const [window] =
    h.requests.slice(retry).find(([f]) => f?.thread_window) ?? [];
  // The retry reads the failed second page, not the first again.
  expect(window?.until).toBe(10 + 303 - 60);
  expect(h.view.snapshot()).toMatchObject({ status: "ready" });
  expect(h.view.snapshot().replies).toHaveLength(110);
});
it("uses raw scan progress across empty pages without deriving cursors from rows", async () => {
  let pages = 0;
  const h = await setup((f) =>
    f.ids
      ? [root]
      : [
          bounds(
            f,
            ++pages === 1 ? { created_at: 20, id: "a".repeat(64) } : null,
          ),
        ],
  );
  await h.view.refresh();
  expect(h.view.snapshot()).toMatchObject({
    status: "ready",
    canLoadMore: true,
    replies: [],
  });
  await h.view.loadMore();
  expect(h.requests.at(-1)?.[0]).toMatchObject({
    until: 20,
    before_id: "a".repeat(64),
  });
  expect(h.view.snapshot()).toMatchObject({
    status: "ready",
    canLoadMore: false,
    replies: [],
  });
});
it("discards an old relay's 200 probe and restarts legacy with clean state", async () => {
  const old = reply(0),
    probeOnly = reply(100);
  const h = await setup((f) =>
    f.ids
      ? [root]
      : f.thread_window
        ? [probeOnly]
        : f.thread_cursor === undefined
          ? [old]
          : [],
  );
  await h.view.refresh();
  expect(h.view.snapshot()).toMatchObject({
    status: "ready",
    direction: "forward",
    canLoadMore: true,
  });
  expect(h.view.snapshot().replies.map((r) => r.id)).toEqual([old.id]);
  expect(h.requests.at(-1)).toHaveLength(2);
  expect(h.requests.at(-1)?.[1]).not.toHaveProperty("thread_window");
  expect(h.requests.at(-1)?.[1]).not.toHaveProperty("until");
  expect(h.requests.at(-1)?.[1]?.kinds).toContain(40008);
  await h.view.loadMore();
  expect(h.requests.at(-1)?.[1]).toMatchObject({
    thread_cursor: old.created_at,
    thread_cursor_id: old.id,
  });
  expect(h.view.snapshot().canLoadMore).toBe(false);
});
it("does not downgrade a later missing bound or admit its rows", async () => {
  let calls = 0;
  const first = reply(200),
    untrusted = reply(0);
  const h = await setup((f) =>
    f.ids
      ? [root]
      : ++calls === 1
        ? [first, bounds(f, { created_at: first.created_at, id: first.id })]
        : [untrusted],
  );
  await h.view.refresh();
  await h.view.loadMore();
  expect(h.view.snapshot()).toMatchObject({
    status: "error",
    direction: "older",
  });
  expect(h.view.snapshot().replies.map((r) => r.id)).toEqual([first.id]);
  expect(h.requests.every((fs) => fs.length === 1)).toBe(true);
});
it.each([
  ["wrong signer", (f: ReadFilter) => [bounds(f, null, {}, author)]],
  ["duplicate bounds", (f: ReadFilter) => [bounds(f), bounds(f)]],
  [
    "missing tags",
    (f: ReadFilter) => [
      signed(relay, { ...bounds(f), tags: bounds(f).tags.slice(0, 2) }),
    ],
  ],
  ["wrong binding", (f: ReadFilter) => [bounds({ ...f, limit: 49 })]],
  ["wrong version", (f: ReadFilter) => [bounds(f, null, { version: 2 })]],
  [
    "wrong direction",
    (f: ReadFilter) => [bounds(f, null, { direction: "newer" })],
  ],
  [
    "wrong flag type",
    (f: ReadFilter) => [bounds(f, null, { has_more: "false" })],
  ],
  [
    "missing cursor",
    (f: ReadFilter) => [bounds(f, null, { next_cursor: undefined })],
  ],
  [
    "bad timestamp",
    (f: ReadFilter) => [bounds(f, { created_at: -1, id: "a".repeat(64) })],
  ],
  [
    "bad ID",
    (f: ReadFilter) => [bounds(f, { created_at: 1, id: "A".repeat(64) })],
  ],
  ["contradiction", (f: ReadFilter) => [bounds(f, null, { has_more: true })]],
  [
    "bad signature",
    (f: ReadFilter) => [{ ...bounds(f), sig: "0".repeat(128) }],
  ],
] as const)(
  "rejects %s before shared session admission",
  async (_name, bad) => {
    const row = reply(0);
    const h = await setup((f) => (f.ids ? [root] : [row, ...bad(f)]));
    const observer = h.session.observe([
      { kinds: [9], "#h": [channel], limit: 50 },
    ]);
    await h.view.refresh();
    expect(h.view.snapshot().status).toBe("error");
    expect(h.view.snapshot().replies).toEqual([]);
    expect(observer.snapshot().events.some((e) => e.id === row.id)).toBe(false);
    expect(h.requests).toHaveLength(2);
    observer.dispose();
  },
);
it("keeps ambiguous empty access-scoped responses as errors, not fallback or exhaustion", async () => {
  const h = await setup((f) => (f.ids ? [root] : []));
  await h.view.refresh();
  expect(h.view.snapshot()).toMatchObject({
    status: "error",
    canLoadMore: false,
  });
  expect(h.requests).toHaveLength(2);
});
it.each([401, 403, 429, 500])(
  "does not downgrade HTTP %s and can explicitly retry",
  async (status) => {
    const h = await setup((f) => (f.ids ? [root] : [bounds(f)]));
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, options?: RequestInit) => {
      const f = options?.body
        ? JSON.parse(options.body as string)[0]
        : undefined;
      return f?.thread_window
        ? Response.json({ error: "fixture failure" }, { status })
        : original(url, options);
    });
    vi.useFakeTimers();
    const pending = h.view.refresh();
    await vi.advanceTimersByTimeAsync(7000);
    await pending;
    if (status === 401 || status === 403) {
      expect(h.view.snapshot()).toMatchObject({
        status: "idle",
        root: undefined,
        replies: [],
      });
      expect(h.view.snapshot().error).toContain("no longer available");
    } else expect(h.view.snapshot().status).toBe("error");
    expect(h.requests).toHaveLength(1);
    vi.stubGlobal("fetch", original);
    if (status !== 401 && status !== 403) {
      await h.view.refresh();
      expect(h.view.snapshot().status).toBe("ready");
    }
    vi.useRealTimers();
  },
);

it("validates binding changes and non-advancing cursors on continuation before admission", async () => {
  const first = reply(100),
    older = reply(0);
  let corrupt = false;
  const h = await setup((filter) => {
    if (filter.ids) return [root];
    if (filter.until === undefined)
      return [
        first,
        bounds(filter, { created_at: first.created_at, id: first.id }),
      ];
    return [
      older,
      bounds(
        corrupt ? { ...filter, until: 1 } : filter,
        corrupt ? null : { created_at: first.created_at, id: first.id },
      ),
    ];
  });
  await h.view.refresh();
  await h.view.loadMore();
  expect(h.view.snapshot().status).toBe("error");
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([first.id]);
  corrupt = true;
  await h.view.loadMore();
  expect(h.view.snapshot().status).toBe("error");
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([first.id]);
});

it("refreshes retained strict pages after establishment while preserving live deletions", async () => {
  const one = reply(0),
    two = reply(60);
  let edited = false;
  const h = await setup((filter) => {
    if (filter.ids) return [root];
    if (filter.until === undefined)
      return [two, bounds(filter, { created_at: two.created_at, id: two.id })];
    return [
      one,
      ...(edited
        ? [
            signed(author, {
              kind: 40003,
              content: "repaired",
              created_at: 500,
              tags: [["e", one.id]],
            }),
          ]
        : []),
      bounds(filter),
    ];
  });
  await h.view.refresh();
  await h.view.loadMore();
  h.traffic.receive([
    signed(author, {
      kind: 5,
      created_at: 501,
      content: "",
      tags: [["e", two.id]],
    }),
  ]);
  edited = true;
  const before = h.requests.length;
  h.traffic.established(channel);
  await vi.waitFor(() =>
    expect(h.view.snapshot().replies[0]?.content).toBe("repaired"),
  );
  expect(h.view.snapshot().status).toBe("ready");
  expect(h.requests.slice(before)).toMatchObject([
    [{ ids: [root.id] }],
    [{ thread_window: true }],
    [{ thread_window: true, until: two.created_at, before_id: two.id }],
  ]);
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([one.id]);
});

const at = (n: number) =>
  message(author, channel, `reply ${n}`, 10 * n, [["e", root.id, "", "reply"]]);
const cursorOf = (row: RelayEvent) => ({
  created_at: row.created_at,
  id: row.id,
});

it("refresh after establishment pages past its re-read until it reaches a retained reply", async () => {
  // Live replay covers minutes; a long disconnect can leave the newest page
  // short of the retained replies. Pages continue until one is reached.
  const one = at(1),
    two = at(2),
    three = at(3);
  let reconnected = false;
  const h = await setup((filter) => {
    if (filter.ids) return [root];
    if (!reconnected) return [one, bounds(filter, cursorOf(one))];
    if (filter.until === undefined)
      return [three, bounds(filter, cursorOf(three))];
    if (filter.until === three.created_at)
      return [two, bounds(filter, cursorOf(two))];
    return [one, bounds(filter, cursorOf(one))];
  });
  await h.view.refresh();
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([one.id]);
  reconnected = true;
  const before = h.requests.length;
  h.traffic.established(channel);
  await vi.waitFor(() => {
    const snapshot = h.view.snapshot();
    expect(snapshot.replies.map((row) => row.id)).toEqual([
      one.id,
      two.id,
      three.id,
    ]);
    expect(snapshot).toMatchObject({
      status: "ready",
      canLoadMore: true,
      limited: false,
    });
  });
  expect(h.requests.slice(before)).toMatchObject([
    [{ ids: [root.id] }],
    [{ thread_window: true }],
    [{ thread_window: true, until: three.created_at, before_id: three.id }],
    [{ thread_window: true, until: two.created_at, before_id: two.id }],
  ]);
});

it("replies the re-established stream replays before refresh are not overlap with the replies kept across the drop", async () => {
  const one = at(1),
    two = at(2),
    three = at(3);
  let reconnected = false;
  const h = await setup((filter) => {
    if (filter.ids) return [root];
    if (!reconnected) return [one, bounds(filter, cursorOf(one))];
    if (filter.until === undefined)
      return [three, two, bounds(filter, cursorOf(two))];
    return [one, bounds(filter, cursorOf(one))];
  });
  await h.view.refresh();
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([one.id]);
  reconnected = true;
  h.traffic.state({ status: "connected", routes: [] });
  h.traffic.state({ status: "retrying", routes: [] });
  h.traffic.state({ status: "connected", routes: [] });
  h.traffic.receive([three]);
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([
    one.id,
    three.id,
  ]);
  const before = h.requests.length;
  h.traffic.established(channel);
  await vi.waitFor(() => {
    const snapshot = h.view.snapshot();
    expect(snapshot.replies.map((row) => row.id)).toEqual([
      one.id,
      two.id,
      three.id,
    ]);
    expect(snapshot).toMatchObject({ status: "ready", limited: false });
  });
  // The newest page overlaps the replayed reply; the fill still pages on to
  // the reply kept across the drop.
  expect(h.requests.slice(before)).toMatchObject([
    [{ ids: [root.id] }],
    [{ thread_window: true }],
    [{ thread_window: true, until: two.created_at, before_id: two.id }],
  ]);
});

it("refresh after establishment drops a retained reply it cannot reach within the page bound and settles on the range the reader had", async () => {
  const old = at(1);
  const fresh = Array.from({ length: 50 }, (_, index) => at(100 - index));
  let reconnected = false;
  const h = await setup((filter) => {
    if (filter.ids) return [root];
    if (!reconnected) return [old, bounds(filter, cursorOf(old))];
    const row =
      fresh[
        filter.until === undefined
          ? 0
          : fresh.findIndex(
              (candidate) => candidate.created_at === filter.until,
            ) + 1
      ];
    assert(row);
    return [row, bounds(filter, cursorOf(row))];
  });
  await h.view.refresh();
  reconnected = true;
  h.traffic.established(channel);
  // Fifty pages never reached `old`: it goes rather than sitting below a gap.
  // The reader had one page, so the window settles on one and evicts the
  // pages read past it: a later refresh re-reads one page, not fifty, and older
  // pages continue from its bound. The repair stays ready throughout, so
  // wait on its rows.
  const shown = [fresh[0]?.id];
  await vi.waitFor(() => {
    expect(h.view.snapshot().replies.map((row) => row.id)).toEqual(shown);
    expect(h.view.snapshot()).toMatchObject({
      status: "ready",
      limited: false,
      canLoadMore: true,
    });
  });
  let before = h.requests.length;
  await h.view.refresh();
  expect(h.requests.slice(before)).toMatchObject([
    [{ ids: [root.id] }],
    [{ thread_window: true }],
  ]);
  expect(h.requests.at(-1)?.[0]).not.toHaveProperty("until");
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual(shown);
  before = h.requests.length;
  await h.view.loadMore();
  expect(h.requests.slice(before)).toMatchObject([
    [{ ids: [root.id] }],
    [
      {
        thread_window: true,
        until: fresh[0]?.created_at,
        before_id: fresh[0]?.id,
      },
    ],
  ]);
  expect(h.view.snapshot()).toMatchObject({
    status: "ready",
    canLoadMore: true,
    limited: false,
  });
});

/** Reconnect pages: `four` and `three` on the newest page, then `two`, then `one`. */
const reconnectPages =
  (reconnected: () => boolean) =>
  (filter: ReadFilter): readonly RelayEvent[] => {
    const [one, two, three, four] = [at(1), at(2), at(3), at(4)];
    if (filter.ids) return [root];
    if (!reconnected()) return [one, bounds(filter, cursorOf(one))];
    if (filter.until === undefined)
      return [four, three, bounds(filter, cursorOf(three))];
    if (filter.until === three.created_at)
      return [two, bounds(filter, cursorOf(two))];
    return [one, bounds(filter, cursorOf(one))];
  };

it("a refresh completing while the stream is down keeps the replies held across the drop for the establishment refresh to reach", async () => {
  const [one, two, three, four] = [at(1), at(2), at(3), at(4)];
  let reconnected = false;
  const h = await setup(reconnectPages(() => reconnected));
  await h.view.refresh();
  h.traffic.state({ status: "connected", routes: [] });
  h.traffic.state({ status: "retrying", routes: [] });
  // A user refresh while the stream is down re-reads the same page. Were it
  // to clear the drop-time snapshot, the replayed reply would be the
  // establishment refresh's overlap.
  await h.view.refresh();
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([one.id]);
  reconnected = true;
  h.traffic.state({ status: "connected", routes: [] });
  h.traffic.receive([four]);
  const before = h.requests.length;
  h.traffic.established(channel);
  await vi.waitFor(() => {
    const snapshot = h.view.snapshot();
    expect(snapshot.replies.map((row) => row.id)).toEqual([
      one.id,
      two.id,
      three.id,
      four.id,
    ]);
    expect(snapshot).toMatchObject({ status: "ready", limited: false });
  });
  expect(h.requests.slice(before)).toMatchObject([
    [{ ids: [root.id] }],
    [{ thread_window: true }],
    [{ thread_window: true, until: three.created_at, before_id: three.id }],
    [{ thread_window: true, until: two.created_at, before_id: two.id }],
  ]);
});

it("an establishment refresh queued before a drop runs as a plain refresh, keeping the replies held for the next establishment", async () => {
  // A renewal EOSE while a read runs queues an establishment refresh. Run as
  // one after the drop, it would clear the drop-time snapshot while offline.
  const [one, two, three, four] = [at(1), at(2), at(3), at(4)];
  let reconnected = false;
  let gate: Promise<void> | undefined;
  let release = () => {};
  const pages = reconnectPages(() => reconnected);
  const h = await setup(async (filter) => {
    const held = filter.thread_window ? gate : undefined;
    if (held) gate = undefined;
    await held;
    return pages(filter);
  });
  h.traffic.state({ status: "connected", routes: [] });
  await h.view.refresh();
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([one.id]);
  gate = new Promise((resolve) => {
    release = resolve;
  });
  const refreshing = h.view.refresh();
  let queued = 0;
  try {
    await vi.waitFor(() => expect(gate).toBeUndefined());
    queued = h.requests.length;
    h.traffic.established(channel);
    h.traffic.state({ status: "retrying", routes: [] });
  } finally {
    release();
  }
  await refreshing;
  await vi.waitFor(() => {
    expect(h.requests.slice(queued)).toMatchObject([
      [{ ids: [root.id] }],
      [{ thread_window: true }],
    ]);
    expect(h.view.snapshot().status).toBe("ready");
  });
  reconnected = true;
  h.traffic.state({ status: "connected", routes: [] });
  h.traffic.receive([four]);
  const before = h.requests.length;
  h.traffic.established(channel);
  await vi.waitFor(() => {
    const snapshot = h.view.snapshot();
    expect(snapshot.replies.map((row) => row.id)).toEqual([
      one.id,
      two.id,
      three.id,
      four.id,
    ]);
    expect(snapshot).toMatchObject({ status: "ready", limited: false });
  });
  expect(h.requests.slice(before)).toMatchObject([
    [{ ids: [root.id] }],
    [{ thread_window: true }],
    [{ thread_window: true, until: three.created_at, before_id: three.id }],
    [{ thread_window: true, until: two.created_at, before_id: two.id }],
  ]);
});

it("a thread view opened while the stream is down keeps its first read for the establishment refresh to reach", async () => {
  const [one, two, three, four] = [at(1), at(2), at(3), at(4)];
  let reconnected = false;
  const h = await setup(reconnectPages(() => reconnected));
  h.traffic.state({ status: "connected", routes: [] });
  h.traffic.state({ status: "retrying", routes: [] });
  h.view.dispose();
  const view = h.session.thread(channel, root.id);
  cleanup.push(view.dispose);
  await view.refresh();
  expect(view.snapshot().replies.map((row) => row.id)).toEqual([one.id]);
  reconnected = true;
  h.traffic.state({ status: "connected", routes: [] });
  h.traffic.receive([four]);
  const before = h.requests.length;
  h.traffic.established(channel);
  await vi.waitFor(() => {
    const snapshot = view.snapshot();
    expect(snapshot.replies.map((row) => row.id)).toEqual([
      one.id,
      two.id,
      three.id,
      four.id,
    ]);
    expect(snapshot).toMatchObject({ status: "ready", limited: false });
  });
  expect(h.requests.slice(before)).toMatchObject([
    [{ ids: [root.id] }],
    [{ thread_window: true }],
    [{ thread_window: true, until: three.created_at, before_id: three.id }],
    [{ thread_window: true, until: two.created_at, before_id: two.id }],
  ]);
});

it("a thread view opened before the first connection keeps its first read for the establishment refresh to reach", async () => {
  // Replies the first connection replays before EOSE are newer than any gap
  // between the pre-connect read and them, not overlap with it.
  const [one, two, three, four] = [at(1), at(2), at(3), at(4)];
  let reconnected = false;
  const h = await setup(reconnectPages(() => reconnected));
  await h.view.refresh();
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([one.id]);
  reconnected = true;
  h.traffic.state({ status: "connected", routes: [] });
  h.traffic.receive([four]);
  const before = h.requests.length;
  h.traffic.established(channel);
  await vi.waitFor(() => {
    const snapshot = h.view.snapshot();
    expect(snapshot.replies.map((row) => row.id)).toEqual([
      one.id,
      two.id,
      three.id,
      four.id,
    ]);
    expect(snapshot).toMatchObject({ status: "ready", limited: false });
  });
  expect(h.requests.slice(before)).toMatchObject([
    [{ ids: [root.id] }],
    [{ thread_window: true }],
    [{ thread_window: true, until: three.created_at, before_id: three.id }],
    [{ thread_window: true, until: two.created_at, before_id: two.id }],
  ]);
});

it("keeps a root edit from a window that answers before an unretained root", async () => {
  const row = reply(0);
  const edit = signed(author, {
    kind: 40003,
    created_at: 50,
    content: "edited root",
    tags: [["e", root.id]],
  });
  // Like the session's verified reader, each answer is admitted as it
  // resolves: an edit whose target is not known yet is dropped.
  const known = new Set<string>();
  let held: Promise<void> | undefined;
  let release = () => {};
  let rootPending = false;
  const reader = {
    async read(filters: readonly ReadFilter[]) {
      const [f] = filters;
      assert.exists(f);
      let events: RelayEvent[];
      if (f.ids?.includes(root.id)) {
        rootPending = true;
        await held;
        rootPending = false;
        events = [root];
      } else if (f.ids) events = [row];
      else if (f.thread_window) events = [row, edit, bounds(f)];
      else events = [];
      const admitted = events.filter(
        (event) =>
          event.kind !== 40003 ||
          event.tags.every(([name, id]) => name !== "e" || known.has(id ?? "")),
      );
      for (const event of admitted) known.add(event.id);
      return admitted;
    },
  };
  // The root answers only once the test releases it, after any read started
  // alongside it has answered.
  const refresh = async (view: { refresh(): Promise<void> }) => {
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refreshing = view.refresh();
    await vi.waitFor(() => expect(rootPending).toBe(true));
    release();
    await refreshing;
    held = undefined;
  };
  const open = (resume?: ThreadResume) =>
    createThreadView({
      channelId: channel,
      messageId: root.id,
      relayAuthor: relay.pubkey,
      reader,
      seed: undefined,
      resume,
      local: undefined,
      canAccess: () => true,
      visible: (events) => events,
      notify: () => {},
    });
  const first = open();
  await first.view.refresh();
  const resume = first.resume();
  first.view.dispose();
  assert(typeof resume === "object");
  // The resume holds the root; the shared evidence no longer does.
  known.clear();
  const reopened = open(resume);
  await refresh(reopened.view);
  expect(reopened.view.snapshot()).toMatchObject({
    status: "ready",
    root: { id: root.id, content: "edited root" },
  });
  // A retarget makes this ordinary view exact; its reader still admits.
  await expect(
    reopened.view.retarget(row.id, new AbortController().signal),
  ).resolves.toBe("selected");
  reopened.purge(true);
  known.clear();
  await refresh(reopened.view);
  expect(reopened.view.snapshot()).toMatchObject({
    status: "ready",
    root: { id: root.id, content: "edited root" },
  });
});

it("stops an exact view's overlapped window when the root is missing", async () => {
  let rootReads = 0;
  let window:
    | { filter: ReadFilter; signal: AbortSignal | undefined }
    | undefined;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reader = {
    async read(
      filters: readonly ReadFilter[],
      settings?: { signal?: AbortSignal },
    ) {
      const [f] = filters;
      assert.exists(f);
      if (f.ids) return ++rootReads === 1 ? [root] : [];
      if (!f.thread_window) return [];
      window = { filter: f, signal: settings?.signal };
      await held;
      return [reply(0), bounds(f)];
    },
  };
  const view = createThreadView({
    channelId: channel,
    messageId: root.id,
    relayAuthor: relay.pubkey,
    reader,
    seed: undefined,
    local: undefined,
    exact: true,
    canAccess: () => true,
    visible: (events) => events,
    notify: () => {},
  });
  // The target read finds the root; the root read that follows does not.
  const loading = view.view.refresh();
  await vi.waitFor(() => expect(rootReads).toBe(2));
  await loading;
  expect(view.view.snapshot()).toMatchObject({ status: "error" });
  // The window read started with the root read and is stopped.
  expect(window?.filter.thread_window).toBe(true);
  expect(window?.signal?.aborted).toBe(true);
  release();
});

it("revalidates a missing strict root before repair and preserves tombstones on retry", async () => {
  const row = reply(0);
  let missing = false;
  const h = await setup((filter) =>
    filter.ids ? (missing ? [] : [root]) : [row, bounds(filter)],
  );
  await h.view.refresh();
  h.traffic.receive([
    signed(author, {
      kind: 5,
      created_at: 500,
      content: "",
      tags: [["e", row.id]],
    }),
  ]);
  missing = true;
  const before = h.requests.length;
  await h.view.refresh();
  expect(h.requests.slice(before)).toEqual([
    [{ ids: [root.id], "#h": [channel], limit: 1 }],
  ]);
  expect(h.view.snapshot()).toMatchObject({
    status: "error",
    root: undefined,
    replies: [],
    canLoadMore: false,
  });
  expect(h.view.snapshot().error).toContain(
    "original thread message is unavailable",
  );
  missing = false;
  await h.view.refresh();
  expect(h.view.snapshot()).toMatchObject({
    status: "ready",
    root: { id: root.id },
    replies: [],
    canLoadMore: false,
  });
});

it.each([
  ["dispose", "root"],
  ["clear", "root"],
  ["revoke", "root"],
  ["dispose", "window"],
  ["clear", "window"],
  ["revoke", "window"],
])("fences %s during a held strict %s read", async (action, phase) => {
  let release!: (events: readonly RelayEvent[]) => void;
  const held = new Promise<readonly RelayEvent[]>((resolve) => {
    release = resolve;
  });
  let pending: ReadFilter | undefined;
  const h = await setup((filter) => {
    if (phase === "window" && filter.ids) return [root];
    pending = filter;
    return held;
  });
  const loading = h.view.refresh();
  try {
    await vi.waitFor(() => expect(pending).toBeDefined());
    if (action === "dispose") h.dispose();
    else if (action === "clear") await h.clearCache();
    else h.traffic.receive([roster(relay, channel, [], 1_700_000_001)]);
  } finally {
    release(
      phase === "root" ? [root] : pending ? [reply(0), bounds(pending)] : [],
    );
  }
  await loading;
  expect(h.view.snapshot().replies).toEqual([]);
  expect(h.view.snapshot().root).toBeUndefined();
  expect(h.requests).toHaveLength(phase === "root" ? 1 : 2);
});

it.each([8_210_266_876_800, Number.MAX_SAFE_INTEGER])(
  "rejects signed timestamps outside chrono's domain (%s) before admission",
  async (created_at) => {
    const row = reply(0);
    const h = await setup((filter) =>
      filter.ids ? [root] : [row, bounds(filter, { created_at, id: row.id })],
    );
    const observer = h.session.observe([
      { kinds: [9], "#h": [channel], limit: 50 },
    ]);
    await h.view.refresh();
    expect(h.view.snapshot().status).toBe("error");
    expect(
      observer.snapshot().events.some((event) => event.id === row.id),
    ).toBe(false);
    expect(h.requests).toHaveLength(2);
    observer.dispose();
  },
);
it("accepts and echoes chrono's inclusive maximum cursor", async () => {
  const cursor = { created_at: 8_210_266_876_799, id: "a".repeat(64) };
  const h = await setup((filter) =>
    filter.ids
      ? [root]
      : [bounds(filter, filter.until === undefined ? cursor : null)],
  );
  await h.view.refresh();
  expect(h.view.snapshot()).toMatchObject({
    status: "ready",
    canLoadMore: true,
  });
  await h.view.loadMore();
  expect(h.requests.at(-1)?.[0]).toMatchObject({
    until: cursor.created_at,
    before_id: cursor.id,
  });
  expect(h.view.snapshot()).toMatchObject({
    status: "ready",
    canLoadMore: false,
  });
});

const filler = (n: number) =>
  message(author, channel, `filler ${n}`, 20 + n, [
    ["e", root.id, "", "reply"],
  ]);
const nested = (text: string, at: number, parent: string) =>
  message(author, channel, text, at, [
    ["e", root.id, "", "root"],
    ["e", parent, "", "reply"],
  ]);
/** A relay holding `rows`, served newest first in signed windows. */
const serving = (rows: readonly RelayEvent[]) => (f: ReadFilter) => {
  if (f.ids) return [root];
  if (!f.thread_window) return [];
  const eligible = [...rows]
    .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))
    .filter(
      (e) =>
        f.until === undefined ||
        e.created_at < f.until ||
        (e.created_at === f.until && e.id > (f.before_id ?? "")),
    );
  const page = eligible.slice(0, f.limit);
  const last = page.at(-1);
  return [
    ...page,
    bounds(
      f,
      last && eligible.length > page.length
        ? { created_at: last.created_at, id: last.id }
        : null,
    ),
  ];
};
const windows = (requests: readonly ReadFilter[][]) =>
  requests.filter(([f]) => f?.thread_window).map(([f]) => f?.limit);

it("shows a read view's window, then reads older pages for the parent of a loaded reply, and leaves other views bounded", async () => {
  const parent = filler(0);
  const child = nested("child", 100, parent.id);
  const rows = [parent, ...Array.from({ length: 12 }, (_, n) => filler(n + 1))];
  const h = await setup(serving([...rows, child]));
  await h.view.refresh();
  expect(h.view.snapshot()).toMatchObject({ canLoadMore: true });
  expect(h.view.snapshot().replies.map((row) => row.id)).not.toContain(
    parent.id,
  );
  expect(windows(h.requests)).toEqual([10]);

  const view = h.session.thread(channel, root.id, { reading: true });
  const before = h.requests.length;
  const statuses: string[] = [];
  view.subscribe(() => {
    const { status, replies } = view.snapshot();
    statuses.push(`${status} ${replies.length}`);
  });
  await view.refresh();
  await vi.waitFor(() =>
    expect(view.snapshot()).toMatchObject({
      status: "ready",
      canLoadMore: false,
      seeking: undefined,
    }),
  );
  // The window shows, and stays ready, while the page that holds the parent
  // is read behind it at background priority.
  expect(
    statuses
      .slice(statuses.indexOf("ready 10"))
      .filter((status) => !status.startsWith("ready")),
  ).toEqual([]);
  expect(windows(h.requests.slice(before))).toEqual([10, 50]);
  expect(
    h.fetcher.mock.calls
      .filter(([, sent]) => String(sent?.body).includes("thread_window"))
      .map(([, sent]) => new Headers(sent?.headers).get("X-Buzz-Read-Priority"))
      .slice(-2),
  ).toEqual(["foreground", "background"]);
  expect(view.snapshot().replies.map((row) => row.id)).toContain(parent.id);
  view.dispose();
});

it("reads a read view to the end for a parent the relay does not hold, once", async () => {
  const orphan = nested("orphan", 100, "e".repeat(64));
  const rows = Array.from({ length: 70 }, (_, n) => filler(n));
  const h = await setup(serving([...rows, orphan]));
  const view = h.session.thread(channel, root.id, { reading: true });
  await view.refresh();
  await vi.waitFor(() =>
    expect(view.snapshot()).toMatchObject({
      status: "ready",
      canLoadMore: false,
      limited: false,
    }),
  );
  expect(windows(h.requests)).toEqual([10, 50, 50]);
  expect(
    view.snapshot().replies.find((row) => row.id === orphan.id)?.replyParentId,
  ).toBe("e".repeat(64));
  // Exhausted history is the answer: another orphan starts no read.
  h.traffic.receive([nested("later orphan", 101, "d".repeat(64))]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(windows(h.requests)).toHaveLength(3);
  view.dispose();
});

it("reads a read view back for a live reply to a parent outside its loaded pages", async () => {
  const parent = filler(0);
  const rows = [parent, ...Array.from({ length: 12 }, (_, n) => filler(n + 1))];
  const h = await setup(serving(rows));
  const view = h.session.thread(channel, root.id, { reading: true });
  await view.refresh();
  expect(view.snapshot()).toMatchObject({ status: "ready", canLoadMore: true });
  expect(windows(h.requests)).toEqual([10]);
  const child = nested("child", 100, parent.id);
  h.traffic.receive([child]);
  await vi.waitFor(() =>
    expect(view.snapshot()).toMatchObject({
      status: "ready",
      canLoadMore: false,
    }),
  );
  expect(windows(h.requests)).toEqual([10, 50]);
  expect(view.snapshot().replies.map((row) => row.id)).toEqual(
    expect.arrayContaining([parent.id, child.id]),
  );
  // A live reply to a loaded parent reads nothing.
  h.traffic.receive([nested("sibling", 101, parent.id)]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(windows(h.requests)).toHaveLength(2);
  view.dispose();
});

it("keeps a read view's rows through repeated transient failures and recovers under session recovery without an error", async () => {
  const rows = Array.from({ length: 70 }, (_, n) => filler(n));
  let down = false;
  const h = await setup((f) => {
    if (down && f.thread_window) throw new TypeError("offline");
    return serving(rows)(f);
  });
  // A stream still connecting keeps recovery busy on its own.
  h.traffic.state({ status: "connected", routes: [] });
  const view = h.session.thread(channel, root.id, { reading: true });
  await view.refresh();
  const loaded = view.snapshot().replies;
  expect(loaded).toHaveLength(10);
  expect(view.snapshot().canLoadMore).toBe(true);
  const statuses: string[] = [];
  view.subscribe(() => statuses.push(view.snapshot().status));
  const recovery = h.session.recovery;
  assert.exists(recovery);

  down = true;
  rows.push(filler(70));
  vi.spyOn(Math, "random").mockReturnValue(1);
  vi.useFakeTimers();
  try {
    const attempts = () => windows(h.requests).length - 1;
    void view.refresh();
    // An older page asked for behind the read that fails is still wanted.
    void view.loadMore();
    // One read and its three quick retries (1, 2 and 4 s), then recovery.
    await vi.advanceTimersByTimeAsync(7000);
    expect(attempts()).toBe(4);
    expect(view.snapshot()).toMatchObject({
      status: "loading",
      recovering: true,
      error: undefined,
    });
    expect(view.snapshot().replies).toBe(loaded);
    expect(recovery.snapshot()).toMatchObject({ recovering: true, attempt: 0 });
    // Recovery waits 1 s, then 2 s: no read starts in between, and demand
    // for older pages, here to the oldest reply, waits with it.
    void view.loadMore(() => 0);
    expect(view.snapshot().readKind).toBe("older");
    await vi.advanceTimersByTimeAsync(999);
    expect(attempts()).toBe(4);
    await vi.advanceTimersByTimeAsync(1);
    // The retry is the refresh's; the page asked for still shows as waiting.
    expect(attempts()).toBe(5);
    expect(view.snapshot().readKind).toBe("older");
    await vi.advanceTimersByTimeAsync(7000);
    expect(attempts()).toBe(8);
    expect(view.snapshot().readKind).toBe("older");
    expect(recovery.snapshot()).toMatchObject({ recovering: true, attempt: 1 });
    await vi.advanceTimersByTimeAsync(1999);
    expect(attempts()).toBe(8);
    down = false;
    await vi.advanceTimersByTimeAsync(1);
    // New rows are verified off the fake clock. The refresh shows the new
    // reply; the demand held across the failure then reads to its frontier.
    await vi.waitFor(() =>
      expect(view.snapshot()).toMatchObject({
        status: "ready",
        canLoadMore: false,
        recovering: undefined,
        error: undefined,
      }),
    );
    expect(view.snapshot().replies).toHaveLength(71);
    expect(recovery.snapshot()).toMatchObject({
      recovering: false,
      attempt: 0,
    });
    expect(statuses).not.toContain("error");
    // Settled: recovery holds no timer for the thread.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attempts()).toBe(11);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    view.dispose();
  }
});

it("recovers a failed read view at once when the stream is established, and stops retrying one that closed", async () => {
  let down = true;
  const h = await setup((f) => {
    if (down && f.thread_window) throw new TypeError("offline");
    return serving([filler(0)])(f);
  });
  h.traffic.state({ status: "connected", routes: [] });
  const recovery = h.session.recovery;
  assert.exists(recovery);
  vi.spyOn(Math, "random").mockReturnValue(1);
  vi.useFakeTimers();
  try {
    const view = h.session.thread(channel, root.id, { reading: true });
    void view.refresh();
    await vi.advanceTimersByTimeAsync(7000);
    expect(view.snapshot()).toMatchObject({
      status: "loading",
      error: undefined,
    });
    down = false;
    h.traffic.established(channel);
    // No recovery delay passes: establishment itself reads again.
    await vi.waitFor(() => expect(view.snapshot().replies).toHaveLength(1), {
      interval: 0,
    });
    expect(view.snapshot()).toMatchObject({ status: "ready" });
    expect(recovery.snapshot().recovering).toBe(false);

    down = true;
    void view.refresh();
    await vi.advanceTimersByTimeAsync(7000);
    expect(recovery.snapshot().recovering).toBe(true);
    const sent = h.requests.length;
    view.dispose();
    expect(recovery.snapshot().recovering).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.requests).toHaveLength(sent);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

it("still reports a failure of a read view that a retry cannot fix", async () => {
  const h = await setup((f) => (f.ids ? [] : serving([filler(0)])(f)));
  const view = h.session.thread(channel, root.id, { reading: true });
  await view.refresh();
  expect(view.snapshot().status).toBe("error");
  expect(view.snapshot().error).toContain("unavailable");
  expect(h.session.recovery?.snapshot().recovering).toBe(false);
  view.dispose();
});

it("keeps a read view ready while its read for a missing parent fails, and finishes it under session recovery", async () => {
  const parent = filler(0);
  const rows = [
    parent,
    ...Array.from({ length: 12 }, (_, n) => filler(n + 1)),
    nested("child", 100, parent.id),
  ];
  let down = true;
  const h = await setup((f) => {
    if (down && f.until !== undefined) throw new TypeError("offline");
    return serving(rows)(f);
  });
  h.traffic.state({ status: "connected", routes: [] });
  const recovery = h.session.recovery;
  assert.exists(recovery);
  vi.spyOn(Math, "random").mockReturnValue(1);
  vi.useFakeTimers();
  const view = h.session.thread(channel, root.id, { reading: true });
  try {
    const statuses: string[] = [];
    view.subscribe(() => statuses.push(view.snapshot().status));
    void view.refresh();
    await vi.waitFor(() => expect(view.snapshot().status).toBe("ready"));
    await vi.advanceTimersByTimeAsync(7000);
    expect(view.snapshot()).toMatchObject({
      status: "ready",
      seeking: true,
      recovering: true,
      error: undefined,
    });
    expect(view.snapshot().replies).toHaveLength(10);
    expect(recovery.snapshot().recovering).toBe(true);
    down = false;
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() =>
      expect(view.snapshot().replies.map((row) => row.id)).toContain(parent.id),
    );
    expect(view.snapshot().seeking).toBeUndefined();
    expect(statuses.slice(statuses.indexOf("ready"))).not.toContain("loading");
    expect(recovery.snapshot().recovering).toBe(false);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    view.dispose();
  }
});

it("ends a read view's wait on recovery once nothing is left to read", async () => {
  const child = nested("child", 100, filler(0).id);
  const rows = [...Array.from({ length: 13 }, (_, n) => filler(n)), child];
  const h = await setup((f) => {
    if (f.until !== undefined) throw new TypeError("offline");
    return serving(rows)(f);
  });
  h.traffic.state({ status: "connected", routes: [] });
  const recovery = h.session.recovery;
  assert.exists(recovery);
  vi.spyOn(Math, "random").mockReturnValue(1);
  vi.useFakeTimers();
  const view = h.session.thread(channel, root.id, { reading: true });
  try {
    void view.refresh();
    await vi.waitFor(() => expect(view.snapshot().status).toBe("ready"));
    await vi.advanceTimersByTimeAsync(7000);
    expect(view.snapshot()).toMatchObject({ seeking: true, recovering: true });
    const read = windows(h.requests).length;
    // The reply without its parent goes: no read is left to retry.
    h.traffic.receive([
      signed(author, {
        kind: 5,
        created_at: 500,
        content: "",
        tags: [["e", child.id]],
      }),
    ]);
    await vi.waitFor(() => expect(view.snapshot().seeking).toBeUndefined());
    await vi.advanceTimersByTimeAsync(1000);
    expect(view.snapshot().recovering).toBeUndefined();
    expect(recovery.snapshot().recovering).toBe(false);
    expect(windows(h.requests)).toHaveLength(read);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    view.dispose();
  }
});

it("reports a relay's rejection of a read view's read, and recovers quietly from its 502", async () => {
  let status = 0;
  const h = await setup(serving([filler(0)]));
  const answer = h.fetcher.getMockImplementation();
  assert.exists(answer);
  h.fetcher.mockImplementation(async (url, sent) =>
    status && String(sent?.body).includes("thread_window")
      ? new Response("{}", { status })
      : answer(url, sent),
  );
  h.traffic.state({ status: "connected", routes: [] });
  const recovery = h.session.recovery;
  assert.exists(recovery);
  vi.spyOn(Math, "random").mockReturnValue(1);
  vi.useFakeTimers();
  const view = h.session.thread(channel, root.id, { reading: true });
  try {
    status = 404;
    void view.refresh();
    await vi.advanceTimersByTimeAsync(7000);
    expect(view.snapshot().status).toBe("error");
    expect(recovery.snapshot().recovering).toBe(false);
    // The read and its three quick retries, and no more.
    const sent = h.fetcher.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.fetcher.mock.calls).toHaveLength(sent);

    status = 502;
    void view.refresh();
    await vi.advanceTimersByTimeAsync(7000);
    expect(view.snapshot()).toMatchObject({
      status: "loading",
      error: undefined,
    });
    expect(recovery.snapshot().recovering).toBe(true);
    status = 0;
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(view.snapshot().status).toBe("ready"));
    expect(recovery.snapshot().recovering).toBe(false);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    view.dispose();
  }
});

it("leaves a failed read view to its establishment refresh on reconnect, and to recovery's delay without one", async () => {
  let down = false;
  let held = false;
  let release = () => {};
  const h = await setup(async (f) => {
    if (down && f.thread_window) throw new TypeError("offline");
    if (held && f.thread_window)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return serving([filler(0)])(f);
  });
  h.traffic.state({ status: "connected", routes: [] });
  h.traffic.established(channel);
  const recovery = h.session.recovery;
  assert.exists(recovery);
  const view = h.session.thread(channel, root.id, { reading: true });
  await view.refresh();
  vi.spyOn(Math, "random").mockReturnValue(1);
  vi.useFakeTimers();
  try {
    const drop = async () => {
      down = true;
      h.traffic.state({ status: "retrying", routes: [] });
      void view.refresh();
      await vi.advanceTimersByTimeAsync(7000);
      expect(recovery.snapshot().recovering).toBe(true);
      down = false;
      const sent = windows(h.requests).length;
      // The socket is back: recovery retries its failed reads now.
      h.traffic.state({ status: "connected", routes: [] });
      await vi.advanceTimersByTimeAsync(0);
      return sent;
    };
    // The channel's establishment refreshes the view: one read, not two.
    let sent = await drop();
    h.traffic.established(channel);
    await vi.waitFor(() => expect(recovery.snapshot().recovering).toBe(false), {
      interval: 0,
    });
    expect(windows(h.requests)).toHaveLength(sent + 1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(windows(h.requests)).toHaveLength(sent + 1);

    // No establishment comes: recovery's first delay reads.
    sent = await drop();
    await vi.advanceTimersByTimeAsync(999);
    expect(windows(h.requests)).toHaveLength(sent);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(recovery.snapshot().recovering).toBe(false), {
      interval: 0,
    });
    expect(windows(h.requests)).toHaveLength(sent + 1);

    // The establishment comes while that delayed read runs. The read began
    // before the stream was live, so the establishment refresh follows it.
    sent = await drop();
    held = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(windows(h.requests)).toHaveLength(sent + 1);
    h.traffic.established(channel);
    held = false;
    release();
    await vi.waitFor(() => expect(recovery.snapshot().recovering).toBe(false), {
      interval: 0,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(windows(h.requests)).toHaveLength(sent + 2);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    view.dispose();
  }
});

it("reads a page a person asks for in place of a read view's read for a missing parent, once", async () => {
  const parent = filler(0);
  const rows = [
    parent,
    ...Array.from({ length: 12 }, (_, n) => filler(n + 1)),
    nested("child", 100, parent.id),
  ];
  let held = true;
  let release = () => {};
  const h = await setup(async (f) => {
    if (held && f.thread_window && f.until !== undefined)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return serving(rows)(f);
  });
  const view = h.session.thread(channel, root.id, { reading: true });
  await view.refresh();
  // The read for the child's parent is held behind the first window.
  await vi.waitFor(() => expect(windows(h.requests)).toEqual([10, 50]));
  expect(view.snapshot()).toMatchObject({ status: "ready", seeking: true });
  held = false;
  const sought = h.fetcher.mock.calls
    .map(([, sent]) => sent)
    .filter((sent) => String(sent?.body).includes("thread_window"))[1];
  expect(sought?.signal?.aborted).toBe(false);
  const asked = view.loadMore();
  // The ask ends the read for the parent and shows as its own.
  expect(sought?.signal?.aborted).toBe(true);
  expect(view.snapshot()).toMatchObject({
    status: "loading",
    readKind: "older",
  });
  await asked;
  expect(view.snapshot()).toMatchObject({
    status: "ready",
    canLoadMore: false,
    seeking: undefined,
  });
  expect(view.snapshot().replies).toHaveLength(14);
  // The page was read for the person, and neither read repeats it.
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(windows(h.requests)).toEqual([10, 50, 50]);
  const sent = h.fetcher.mock.calls
    .map(([, sent]) => sent)
    .filter((sent) => String(sent?.body).includes("thread_window"));
  expect(
    sent
      .map((sent) => new Headers(sent?.headers).get("X-Buzz-Read-Priority"))
      .slice(-2),
  ).toEqual(["background", "foreground"]);
  // The page was read from the cursor the read for the parent had: the
  // oldest reply of the first window.
  const cursors = h.requests
    .filter(([f]) => f?.thread_window)
    .map(([f]) => [f?.until, f?.before_id]);
  expect(cursors[1]).toEqual([24, filler(4).id]);
  expect(cursors[2]).toEqual(cursors[1]);
  // Each of the three runs read the root once.
  expect(h.requests.filter(([f]) => f?.ids)).toHaveLength(3);
  view.dispose();
});

it("waits for a reopened read view's first read before reading for a missing parent", async () => {
  const parent = filler(0);
  const rows = [parent, ...Array.from({ length: 12 }, (_, n) => filler(n + 1))];
  const child = nested("child", 100, parent.id);
  const h = await setup((f) => serving(rows)(f));
  h.traffic.state({ status: "connected", routes: [] });
  h.traffic.established(channel);
  const first = h.session.thread(channel, root.id, { reading: true });
  await first.refresh();
  expect(first.snapshot().seeking).toBeUndefined();
  first.dispose();
  // A reply to a parent outside the loaded page arrives while it is closed,
  // beside the root: the reopened view takes both before it reads.
  rows.push(child);
  h.traffic.receive([root, child]);
  const before = h.requests.length;
  const view = h.session.thread(channel, root.id, { reading: true });
  expect(view.snapshot()).toMatchObject({
    status: "ready",
    resumed: true,
    seeking: true,
  });
  // It has no page of its own to read on from: nothing is sent.
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(windows(h.requests.slice(before))).toEqual([]);
  await view.refresh();
  await vi.waitFor(() =>
    expect(view.snapshot().replies.map((row) => row.id)).toContain(parent.id),
  );
  expect(windows(h.requests.slice(before))).toEqual([10, 50]);
  view.dispose();
});

it.each([
  ["a deeper frontier asked for behind it", () => 75, () => 0],
  ["its frontier under a page asked for behind it", () => 0, undefined],
])("keeps %s when a page's read fails", async (_name, running, queued) => {
  const rows = Array.from({ length: 70 }, (_, n) => filler(n));
  let down = false;
  const h = await setup((f) => {
    if (down && f.thread_window) throw new TypeError("offline");
    return serving(rows)(f);
  });
  h.traffic.state({ status: "connected", routes: [] });
  const view = h.session.thread(channel, root.id, { reading: true });
  await view.refresh();
  vi.spyOn(Math, "random").mockReturnValue(1);
  vi.useFakeTimers();
  try {
    down = true;
    void view.loadMore(running);
    void view.loadMore(queued);
    await vi.advanceTimersByTimeAsync(7000);
    expect(view.snapshot()).toMatchObject({ recovering: true });
    down = false;
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() =>
      expect(view.snapshot()).toMatchObject({
        status: "ready",
        canLoadMore: false,
      }),
    );
    expect(view.snapshot().replies).toHaveLength(70);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    view.dispose();
  }
});

it("reports a root that a read view's read for a missing parent finds gone, and recovers on refresh", async () => {
  const parent = filler(0);
  const rows = [
    parent,
    ...Array.from({ length: 12 }, (_, n) => filler(n + 1)),
    nested("child", 100, parent.id),
  ];
  // The relay holds the root for the first window, then not for the read
  // that follows it.
  let roots = 0;
  let gone = true;
  const h = await setup((f) =>
    f.ids && gone && ++roots > 1 ? [] : serving(rows)(f),
  );
  const view = h.session.thread(channel, root.id, { reading: true });
  await view.refresh();
  expect(view.snapshot().replies).toHaveLength(10);
  // The thread's failure shows, with its retry, and not as a missing parent.
  await vi.waitFor(() =>
    expect(view.snapshot()).toMatchObject({
      status: "error",
      root: undefined,
      seeking: undefined,
    }),
  );
  gone = false;
  await view.refresh();
  await vi.waitFor(() =>
    expect(view.snapshot()).toMatchObject({
      status: "ready",
      error: undefined,
      canLoadMore: false,
    }),
  );
  expect(view.snapshot().root?.id).toBe(root.id);
  expect(view.snapshot().replies).toHaveLength(14);
  view.dispose();
});

it("ends a read view's read for a missing parent quietly when the relay rejects it, and still reports a page a person asks for", async () => {
  const parent = filler(0);
  const rows = [
    parent,
    ...Array.from({ length: 12 }, (_, n) => filler(n + 1)),
    nested("child", 100, parent.id),
  ];
  const h = await setup(serving(rows));
  const answer = h.fetcher.getMockImplementation();
  assert.exists(answer);
  h.fetcher.mockImplementation(async (url, sent) =>
    String(sent?.body).includes('"until"')
      ? new Response("{}", { status: 404 })
      : answer(url, sent),
  );
  h.traffic.state({ status: "connected", routes: [] });
  const recovery = h.session.recovery;
  assert.exists(recovery);
  vi.spyOn(Math, "random").mockReturnValue(1);
  vi.useFakeTimers();
  const view = h.session.thread(channel, root.id, { reading: true });
  try {
    const statuses: string[] = [];
    view.subscribe(() => statuses.push(view.snapshot().status));
    void view.refresh();
    await vi.waitFor(
      () =>
        expect(view.snapshot()).toMatchObject({
          status: "ready",
          seeking: true,
        }),
      { interval: 0 },
    );
    // The read and its three quick retries, and no more: the note may show.
    await vi.advanceTimersByTimeAsync(7000);
    expect(view.snapshot()).toMatchObject({
      status: "ready",
      canLoadMore: true,
      error: undefined,
      seeking: undefined,
      recovering: undefined,
    });
    expect(statuses).not.toContain("error");
    expect(recovery.snapshot().recovering).toBe(false);
    const sent = h.fetcher.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.fetcher.mock.calls).toHaveLength(sent);

    void view.loadMore();
    await vi.advanceTimersByTimeAsync(7000);
    expect(view.snapshot()).toMatchObject({
      status: "error",
      readKind: "older",
    });
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    view.dispose();
  }
});

it("reads nothing for a parent a read view holds but does not show", async () => {
  const parent = filler(20);
  const child = nested("child", 100, parent.id);
  const rows = [
    ...Array.from({ length: 12 }, (_, n) => filler(n)),
    parent,
    child,
  ];
  const h = await setup(serving(rows));
  const view = h.session.thread(channel, root.id, { reading: true });
  await view.refresh();
  expect(view.snapshot()).toMatchObject({ status: "ready", canLoadMore: true });
  h.traffic.receive([
    signed(author, {
      kind: 5,
      created_at: 500,
      content: "",
      tags: [["e", parent.id]],
    }),
  ]);
  await vi.waitFor(() =>
    expect(view.snapshot().replies.map((row) => row.id)).not.toContain(
      parent.id,
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  // The deletion is the answer: no older page is read, and the note may show.
  expect(
    view.snapshot().replies.find((row) => row.id === child.id)?.replyParentId,
  ).toBe(parent.id);
  expect(view.snapshot()).toMatchObject({ canLoadMore: true });
  expect(view.snapshot().seeking).toBeUndefined();
  expect(windows(h.requests)).toEqual([10]);
  view.dispose();
});

it("keeps the newest replies of an oversized page past the memory budget while a quiet failure still recovers", async () => {
  const rows = Array.from({ length: 12 }, (_, n) => filler(n));
  let down = false;
  const h = await setup((f) => {
    if (down && f.thread_window) throw new TypeError("offline");
    return serving(rows)(f);
  });
  h.traffic.state({ status: "connected", routes: [] });
  const view = h.session.thread(channel, root.id, { reading: true });
  await view.refresh();
  const recovery = h.session.recovery;
  assert.exists(recovery);
  down = true;
  vi.spyOn(Math, "random").mockReturnValue(1);
  vi.useFakeTimers();
  try {
    void view.loadMore();
    await vi.advanceTimersByTimeAsync(7000);
    expect(recovery.snapshot().recovering).toBe(true);
    h.traffic.receive(
      Array.from({ length: 9 }, (_, n) =>
        message(author, channel, "x".repeat(4 << 20), 1000 + n, [
          ["e", root.id, "", "reply"],
        ]),
      ),
    );
    // Live growth divides the lone page, keeping its newest replies; its
    // failed read is still retried.
    expect(view.snapshot()).toMatchObject({
      status: "loading",
      recovering: true,
      error: undefined,
    });
    expect(view.snapshot().replies.at(-1)?.createdAt).toBe(1008);
    expect(view.snapshot().replies[0]?.createdAt).toBeGreaterThanOrEqual(1000);
    expect(recovery.snapshot().recovering).toBe(true);
    down = false;
    await vi.advanceTimersByTimeAsync(2000);
    await vi.waitFor(() =>
      expect(view.snapshot()).toMatchObject({
        status: "ready",
        recovering: undefined,
        error: undefined,
      }),
    );
    expect(recovery.snapshot()).toMatchObject({ recovering: false });
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    view.dispose();
  }
});

it("pages a 2,050-reply strict thread all the way to its oldest reply", async () => {
  const rows: RelayEvent[] = Array.from({ length: 2050 }, (_, n) => ({
    id: n.toString(16).padStart(64, "0"),
    pubkey: author.pubkey,
    created_at: 20 + n,
    kind: 9,
    tags: [
      ["h", channel],
      ["e", root.id, "", "reply"],
    ],
    content: `reply ${n}`,
    sig: "0".repeat(128),
    [verifiedSymbol]: true,
  }));
  const serve = serving(rows);
  let windowReads = 0;
  const thread = createThreadView({
    channelId: channel,
    messageId: root.id,
    relayAuthor: relay.pubkey,
    reader: {
      read: async (filters) => {
        if (filters.some((f) => f.thread_window)) windowReads++;
        return filters.flatMap(serve);
      },
    },
    seed: root,
    local: undefined,
    canAccess: () => true,
    visible: (events) => events,
    notify: () => {},
  });
  try {
    await thread.view.refresh();
    while (thread.view.snapshot().canLoadMore) await thread.view.loadMore();
    const snapshot = thread.view.snapshot();
    expect(snapshot).toMatchObject({
      status: "ready",
      canLoadMore: false,
      limited: false,
    });
    expect(windowReads).toBe(42);
    expect(snapshot.replies).toHaveLength(2050);
    expect(snapshot.replies[0]?.id).toBe(rows[0]?.id);
    expect(snapshot.replies.at(-1)?.id).toBe(rows.at(-1)?.id);
  } finally {
    thread.view.dispose();
  }
});

/** A relay serving `rows` newest first, with the overlays of each page. */
const pager =
  (
    rows: RelayEvent[],
    overlays: RelayEvent[] = [],
    strictPageSize = Infinity,
  ) =>
  (filter: ReadFilter) => {
    if (filter.ids)
      return [root, ...rows].filter((event) => filter.ids?.includes(event.id));
    if (!filter.thread_window && filter.depth_limit) {
      const legacy = [...rows]
        .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
        .filter(
          (row) =>
            filter.thread_cursor === undefined ||
            row.created_at > filter.thread_cursor ||
            (row.created_at === filter.thread_cursor &&
              row.id > (filter.thread_cursor_id ?? "")),
        );
      return legacy.slice(0, filter.limit);
    }
    if (!filter.thread_window && filter["#e"])
      return overlays.filter((event) =>
        event.tags.some(
          ([k, id]) => k === "e" && filter["#e"]?.includes(id ?? ""),
        ),
      );
    const eligible = [...rows]
      .filter((row) => !filter.kinds || filter.kinds.includes(row.kind))
      .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))
      .filter(
        (row) =>
          filter.until === undefined ||
          row.created_at < filter.until ||
          (row.created_at === filter.until &&
            row.id > (filter.before_id ?? "")),
      );
    const page = eligible.slice(
      0,
      Math.min(filter.limit ?? Infinity, strictPageSize),
    );
    const last = page.at(-1);
    return [
      ...page,
      ...overlays.filter((event) =>
        event.tags.some(
          ([k, id]) => k === "e" && page.some((r) => r.id === id),
        ),
      ),
      bounds(
        filter,
        eligible.length > page.length && last ? cursorOf(last) : null,
      ),
    ];
  };
const ids = (h: {
  view: { snapshot(): { replies: readonly { id: string }[] } };
}) => new Set(h.view.snapshot().replies.map((row) => row.id));

it("slides past fifty pages, gating live replies above the window, repairing only resident pages, and reopening at the newest", async () => {
  const rows = Array.from({ length: 620 }, (_, n) => at(n + 1));
  const h = await setup(pager(rows, [], 10));
  await h.view.refresh();
  for (let page = 1; page < 50; page++) await h.view.loadMore();
  expect(h.view.snapshot()).toMatchObject({
    canLoadMore: true,
    canLoadBack: false,
    limited: true,
  });
  expect(h.view.snapshot().replies).toHaveLength(500);
  // The fifty-first page evicts the newest: the window holds pages 1–50.
  await h.view.loadMore();
  expect(h.view.snapshot()).toMatchObject({
    status: "ready",
    canLoadMore: true,
    canLoadBack: true,
    limited: true,
  });
  expect(h.view.snapshot().replies).toHaveLength(500);
  expect(ids(h).has(at(620).id)).toBe(false);
  expect(ids(h).has(at(111).id)).toBe(true);
  // A live reply above the window would show past its gap.
  const live = at(700);
  rows.push(live);
  h.traffic.receive([live]);
  expect(ids(h).has(live.id)).toBe(false);
  // Repair re-reads the resident pages from the window's own start.
  let before = h.requests.length;
  await h.view.refresh();
  const repair = h.requests.slice(before);
  expect(repair).toHaveLength(51);
  expect(repair[1]?.[0]).toMatchObject({
    until: at(611).created_at,
    before_id: at(611).id,
    limit: 50,
  });
  expect(h.view.snapshot().replies).toHaveLength(500);
  // Jump to latest reads the newest page and drops the old window.
  before = h.requests.length;
  await h.view.latest();
  expect(h.requests.slice(before)).toHaveLength(2);
  expect(h.view.snapshot()).toMatchObject({
    status: "ready",
    canLoadMore: true,
    canLoadBack: false,
    limited: false,
  });
  expect(ids(h)).toEqual(
    new Set([live, ...rows.slice(611, 620)].map((row) => row.id)),
  );
});

it("re-reads an evicted page without resurrecting a deletion or detaching a resident reply from its parent", async () => {
  const rows = Array.from({ length: 620 }, (_, n) => at(n + 1));
  // The newest reply answers one that sits in the oldest resident page once
  // the window returns to the newest end.
  const parent = at(112);
  const child = message(author, channel, "child", 7000, [
    ["e", root.id, "", "root"],
    ["e", parent.id, "", "reply"],
  ]);
  rows.push(child);
  const h = await setup(pager(rows, [], 10));
  await h.view.refresh();
  const deleted = at(615);
  h.traffic.receive([
    signed(author, {
      kind: 5,
      content: "",
      created_at: 8000,
      tags: [["e", deleted.id]],
    }),
  ]);
  expect(ids(h).has(deleted.id)).toBe(false);
  for (let page = 1; page <= 50; page++) await h.view.loadMore();
  expect(ids(h).has(child.id)).toBe(false);
  // A lagging replica still serves the deleted reply when its page is read
  // again; the deletion outlived its eviction.
  const before = h.requests.length;
  await h.view.loadBack();
  expect(h.requests.slice(before)).toHaveLength(2);
  expect(h.requests.at(-1)?.[0]).toMatchObject({ limit: 10 });
  expect(h.requests.at(-1)?.[0]).not.toHaveProperty("until");
  expect(ids(h).has(child.id)).toBe(true);
  expect(ids(h).has(deleted.id)).toBe(false);
  // Page 50 went with the return, all but the resident child's parent.
  expect(h.view.snapshot()).toMatchObject({
    canLoadMore: true,
    canLoadBack: false,
  });
  expect(ids(h).has(parent.id)).toBe(true);
  expect(ids(h).has(at(113).id)).toBe(false);
  expect(ids(h).has(at(162).id)).toBe(true);
});

it("applies a live deletion of a reply evicted earlier when its page is read again", async () => {
  const rows = Array.from({ length: 620 }, (_, n) => at(n + 1));
  const h = await setup(pager(rows, [], 10));
  await h.view.refresh();
  for (let page = 1; page <= 50; page++) await h.view.loadMore();
  const deleted = at(615);
  expect(ids(h).has(deleted.id)).toBe(false);
  h.traffic.receive([
    signed(author, {
      kind: 5,
      content: "",
      created_at: 8000,
      tags: [["e", deleted.id]],
    }),
  ]);
  await h.view.loadBack();
  expect(ids(h).has(at(614).id)).toBe(true);
  expect(ids(h).has(deleted.id)).toBe(false);
});

it("keeps the window when reading back never reaches its boundary, leaving Jump to latest available", async () => {
  const rows = Array.from({ length: 620 }, (_, n) => at(n + 1));
  const h = await setup(pager(rows, [], 10));
  await h.view.refresh();
  for (let page = 1; page <= 50; page++) await h.view.loadMore();
  const resident = ids(h);
  rows.push(...Array.from({ length: 500 }, (_, n) => at(621 + n)));
  const before = h.requests.length;
  await h.view.loadBack();
  expect(h.requests.slice(before)).toHaveLength(51);
  expect(h.view.snapshot()).toMatchObject({
    status: "ready",
    canLoadBack: true,
    error: undefined,
  });
  expect(ids(h)).toEqual(resident);
  await h.view.latest();
  expect(h.view.snapshot()).toMatchObject({ canLoadBack: false });
  expect(ids(h).has(at(1120).id)).toBe(true);
}, 30_000);

it("keeps rejected loadBack pages out of other session observers and admits accepted pages after overlap", async () => {
  const rows = Array.from({ length: 310 }, (_, n) => at(n + 1));
  const h = await setup(pager(rows, [], 5));
  await h.view.refresh();
  for (let page = 1; page <= 50; page++) await h.view.loadMore();
  const resident = ids(h);
  const burst = Array.from({ length: 275 }, (_, n) => at(311 + n));
  rows.push(...burst);
  const burstIds = new Set(burst.map((row) => row.id));
  const seen = new Set<string>();
  const observer = h.session.observe([
    { "#h": [channel], kinds: [9], limit: 2000 },
  ]);
  const record = () => {
    for (const event of observer.snapshot().events) seen.add(event.id);
  };
  const stop = observer.subscribe(record);
  try {
    await h.view.loadBack();
    record();
    expect(h.view.snapshot()).toMatchObject({
      status: "ready",
      canLoadBack: true,
      error: undefined,
    });
    expect(ids(h)).toEqual(resident);
    expect([...seen].filter((id) => burstIds.has(id))).toEqual([]);

    rows.length = 310;
    const accepted = Array.from({ length: 10 }, (_, n) => at(600 + n));
    rows.push(...accepted);
    while (h.view.snapshot().canLoadBack) await h.view.loadBack();
    record();
    expect(h.view.snapshot()).toMatchObject({
      status: "ready",
      canLoadBack: false,
    });
    for (const row of accepted) expect(seen.has(row.id)).toBe(true);
  } finally {
    stop();
    observer.dispose();
  }
});

it("resumes an unreached loadBack where the previous read stopped without repeating requests", async () => {
  const rows = Array.from({ length: 310 }, (_, n) => at(n + 1));
  const h = await setup(pager(rows, [], 5));
  await h.view.refresh();
  for (let page = 1; page <= 50; page++) await h.view.loadMore();
  const resident = ids(h);
  rows.push(...Array.from({ length: 250 }, (_, n) => at(311 + n)));

  const beforeFirst = h.requests.length;
  await h.view.loadBack();
  const firstWindows = h.requests
    .slice(beforeFirst)
    .flat()
    .filter((filter) => filter.thread_window);
  expect(firstWindows).toHaveLength(50);
  expect(ids(h)).toEqual(resident);
  const firstCursors = new Set(
    firstWindows.map(
      (filter) => `${filter.until ?? "head"}:${filter.before_id ?? ""}`,
    ),
  );

  const beforeSecond = h.requests.length;
  await h.view.loadBack();
  const secondWindows = h.requests
    .slice(beforeSecond)
    .flat()
    .filter((filter) => filter.thread_window);
  expect(secondWindows).toHaveLength(1);
  const secondKey = `${secondWindows[0]?.until ?? "head"}:${secondWindows[0]?.before_id ?? ""}`;
  expect(firstCursors.has(secondKey)).toBe(false);
  expect(h.view.snapshot()).toMatchObject({
    status: "ready",
    canLoadBack: true,
  });
  expect(ids(h).has(at(306).id)).toBe(true);
  expect(ids(h).has(at(310).id)).toBe(true);
  while (h.view.snapshot().canLoadBack) await h.view.loadBack();
  expect(ids(h).has(at(560).id)).toBe(true);
});

it("divides the only resident page when live replies outgrow the budget, then reads its evicted half again", async () => {
  const rows = Array.from({ length: 12 }, (_, n) => at(n + 1));
  const h = await setup(pager(rows));
  await h.view.refresh();
  for (let n = 0; n < 5; n++) {
    const big = message(author, channel, "x".repeat(7 << 20), 1000 + n, [
      ["e", root.id, "", "reply"],
    ]);
    rows.push(big);
    h.traffic.receive([big]);
  }
  const kept = h.view.snapshot().replies;
  expect(kept.length).toBeLessThan(15);
  expect(kept.at(-1)?.createdAt).toBe(1004);
  expect(h.view.snapshot()).toMatchObject({ canLoadMore: true });
  const cut = kept[0];
  assert.exists(cut);
  const before = h.requests.length;
  await h.view.loadMore();
  expect(h.requests.at(-1)?.[0]).toMatchObject({
    until: cut.createdAt,
    before_id: cut.id,
  });
  expect(h.requests.length - before).toBe(2);
  for (const row of rows.slice(0, 12)) expect(ids(h).has(row.id)).toBe(true);
}, 30_000);

it("keeps the page being read when a live overlay fills a detached window", async () => {
  const rows = Array.from({ length: 620 }, (_, n) => at(n + 1));
  const h = await setup(pager(rows, [], 10));
  await h.view.refresh();
  for (let page = 1; page <= 50; page++) await h.view.loadMore();
  expect(ids(h).has(at(111).id)).toBe(true);
  expect(ids(h).has(at(610).id)).toBe(true);
  h.traffic.receive([
    signed(author, {
      kind: 40003,
      created_at: 9000,
      content: "x".repeat(32 * 1024 * 1024 - 100_000),
      tags: [["e", at(300).id]],
    }),
  ]);
  expect(ids(h).has(at(111).id)).toBe(true);
  expect(ids(h).has(at(610).id)).toBe(false);
  expect(h.view.snapshot()).toMatchObject({ canLoadBack: true });
}, 30_000);

it("admits a live reply that arrives while Jump to latest reads the newest page", async () => {
  const rows = Array.from({ length: 620 }, (_, n) => at(n + 1));
  const serve = pager(rows, [], 10);
  let hold: Promise<void> | undefined;
  const h = await setup(async (f) => {
    const page = serve(f);
    if (hold && f.thread_window && f.until === undefined) await hold;
    return page;
  });
  await h.view.refresh();
  for (let page = 1; page <= 50; page++) await h.view.loadMore();
  let release!: () => void;
  hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const before = h.requests.length;
  const jump = h.view.latest();
  await vi.waitFor(() => expect(h.requests.length).toBe(before + 2));
  const late = at(700);
  rows.push(late);
  h.traffic.receive([late]);
  release();
  await jump;
  expect(h.view.snapshot()).toMatchObject({ canLoadBack: false });
  expect(ids(h).has(late.id)).toBe(true);
  expect(ids(h).has(at(620).id)).toBe(true);
}, 30_000);

it("reopens at the newest page after a failed page read that Jump to latest waited behind", async () => {
  const rows = Array.from({ length: 620 }, (_, n) => at(n + 1));
  let down = false;
  const serve = pager(rows, [], 10);
  const h = await setup((f) => {
    if (down && f.thread_window) throw new TypeError("offline");
    return serve(f);
  });
  h.traffic.state({ status: "connected", routes: [] });
  const view = h.session.thread(channel, root.id, { reading: true });
  await view.refresh();
  for (let page = 1; page <= 50; page++) await view.loadMore();
  expect(view.snapshot()).toMatchObject({ canLoadBack: true });
  vi.spyOn(Math, "random").mockReturnValue(1);
  vi.useFakeTimers();
  try {
    down = true;
    void view.loadBack();
    void view.latest();
    await vi.advanceTimersByTimeAsync(7000);
    expect(view.snapshot()).toMatchObject({ recovering: true });
    down = false;
    await vi.advanceTimersByTimeAsync(2000);
    await vi.waitFor(() =>
      expect(view.snapshot()).toMatchObject({
        status: "ready",
        canLoadBack: false,
        recovering: undefined,
      }),
    );
    expect(view.snapshot().replies).toHaveLength(10);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    view.dispose();
  }
}, 30_000);

it("keeps a reply being answered loaded through eviction until the target clears", async () => {
  const rows = Array.from({ length: 620 }, (_, n) => at(n + 1));
  const h = await setup(pager(rows, [], 10));
  await h.view.refresh();
  h.view.pin(at(615).id);
  expect(h.view.snapshot().pinnedTarget?.id).toBe(at(615).id);
  for (let page = 1; page <= 50; page++) await h.view.loadMore();
  expect(h.view.snapshot().pinnedTarget?.id).toBe(at(615).id);
  expect(ids(h).has(at(615).id)).toBe(false);
  expect(ids(h).has(at(618).id)).toBe(false);
  h.view.pin(undefined);
  expect(h.view.snapshot().pinnedTarget).toBeUndefined();
  expect(ids(h).has(at(615).id)).toBe(false);

  const anchor = message(author, channel, "branch anchor", 5, [
    ["e", root.id, "", "reply"],
  ]);
  const mid1 = message(author, channel, "branch mid 1", 6210, [
    ["e", root.id, "", "root"],
    ["e", anchor.id, "", "reply"],
  ]);
  const mid2 = message(author, channel, "branch mid 2", 6220, [
    ["e", root.id, "", "root"],
    ["e", mid1.id, "", "reply"],
  ]);
  const deepPin = message(author, channel, "branch deep pin", 6230, [
    ["e", root.id, "", "root"],
    ["e", mid2.id, "", "reply"],
  ]);
  const branchRows = [anchor, ...rows, mid1, mid2, deepPin];
  const serveBranch = pager(branchRows, [], 10);
  const branchH = await setup((filter) => {
    if (filter.ids)
      return [root, ...branchRows].filter((event) =>
        filter.ids?.includes(event.id),
      );
    if (!filter.thread_window && filter["#e"]) return [];
    return serveBranch(filter);
  });
  const branch = branchH.session.thread(channel, anchor.id, {
    exact: true,
    subthread: true,
  });
  await branch.refresh();
  branch.pin(deepPin.id);
  expect(branch.snapshot().pinnedTarget?.id).toBe(deepPin.id);
  for (let page = 1; page <= 50; page++) await branch.loadMore();
  expect(branch.snapshot().pinnedTarget?.id).toBe(deepPin.id);
  const branchIds = new Set(branch.snapshot().replies.map((row) => row.id));
  expect(branchIds.has(deepPin.id)).toBe(false);
  expect(branchIds.has(mid2.id)).toBe(false);
  expect(branchIds.has(mid1.id)).toBe(false);
  branch.pin(undefined);
  expect(branch.snapshot().pinnedTarget).toBeUndefined();
  branch.dispose();
});

it("withdraws a pinned reply once its deletion arrives", async () => {
  const rows = Array.from({ length: 620 }, (_, n) => at(n + 1));
  const h = await setup(pager(rows, [], 10));
  await h.view.refresh();
  h.view.pin(at(615).id);
  for (let page = 1; page <= 50; page++) await h.view.loadMore();
  expect(h.view.snapshot().pinnedTarget?.id).toBe(at(615).id);
  h.traffic.receive([
    signed(author, {
      kind: 5,
      content: "",
      created_at: 8000,
      tags: [["e", at(615).id]],
    }),
  ]);
  expect(h.view.snapshot().pinnedTarget).toBeUndefined();
  expect(ids(h).has(at(615).id)).toBe(false);
});

it("retains deletions for replies held outside a detached window", async () => {
  const rows = Array.from({ length: 620 }, (_, n) => at(n + 1));
  const serve = pager(rows, [], 10);
  let hold: Promise<void> | undefined;
  let started!: () => void;
  const latestStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const h = await setup(async (f) => {
    const page = serve(f);
    if (hold && f.thread_window && f.until === undefined) {
      started();
      await hold;
    }
    return page;
  });
  await h.view.refresh();
  for (let page = 1; page <= 50; page++) await h.view.loadMore();
  let release!: () => void;
  hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const jump = h.view.latest();
  await latestStarted;
  const late = at(700);
  rows.push(late);
  h.traffic.receive([late]);
  h.traffic.receive([
    signed(author, {
      kind: 5,
      content: "",
      created_at: 8000,
      tags: [["e", late.id]],
    }),
  ]);
  hold = undefined;
  release();
  await jump;
  expect(ids(h).has(late.id)).toBe(false);
  await h.view.refresh();
  expect(ids(h).has(late.id)).toBe(false);

  for (let page = 1; page <= 50; page++) await h.view.loadMore();
  const idleLate = at(701);
  rows.push(idleLate);
  h.traffic.receive([idleLate]);
  h.traffic.receive([
    signed(author, {
      kind: 5,
      content: "",
      created_at: 8001,
      tags: [["e", idleLate.id]],
    }),
  ]);
  await h.view.latest();
  expect(ids(h).has(idleLate.id)).toBe(false);
});

it("fills an evicted page that a backdated reply grew, leaving no gap before the window", async () => {
  const rows = Array.from({ length: 620 }, (_, n) => at(n + 1));
  const h = await setup(pager(rows, [], 10));
  await h.view.refresh();
  for (let page = 1; page <= 50; page++) await h.view.loadMore();
  const backdated = message(author, channel, "backdated", 10 * 615 + 5, [
    ["e", root.id, "", "reply"],
  ]);
  rows.push(backdated);
  const before = h.requests.length;
  await h.view.loadBack();
  // The re-read ends a reply short of the window, so it reads on from there.
  expect(h.requests.slice(before)).toMatchObject([
    [{ ids: [root.id] }],
    [{ limit: 10 }],
    [{ limit: 50, until: at(612).created_at, before_id: at(612).id }],
  ]);
  for (const row of [backdated, at(620), at(612), at(611)])
    expect(ids(h).has(row.id)).toBe(true);
});

it("keeps every reply of a busy second when a page boundary falls inside it", async () => {
  const rows = Array.from({ length: 620 }, (_, n) =>
    message(author, channel, `reply ${n}`, 10 + Math.floor(n / 3), [
      ["e", root.id, "", "reply"],
      ["ms", String((2 - (n % 3)) * 300)],
    ]),
  );
  const newest = [...rows].sort(
    (a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id),
  );
  const boundary = newest[9];
  assert(boundary);
  const cutSecond = boundary.created_at;
  const expectedDetached = new Set(
    newest
      .slice(10, 510)
      .filter((row) => row.created_at !== cutSecond)
      .map((row) => row.id),
  );
  const h = await setup(pager(rows, [], 10));
  await h.view.refresh();
  for (let page = 1; page <= 50; page++) await h.view.loadMore();
  expect(ids(h)).toEqual(expectedDetached);
  const bottomBeforeBack = h.view.snapshot().replies.at(-1)?.id;
  await h.view.refresh();
  expect(ids(h)).toEqual(expectedDetached);
  await h.view.loadBack();
  expect(ids(h)).toEqual(new Set(newest.slice(0, 500).map((row) => row.id)));
  const afterBack = h.view.snapshot().replies;
  const boundaryIndex = afterBack.findIndex(
    (row) => row.id === bottomBeforeBack,
  );
  expect(boundaryIndex).toBeGreaterThan(-1);
  for (const row of newest.filter((item) => item.created_at === cutSecond)) {
    expect(afterBack.findIndex((item) => item.id === row.id)).toBeGreaterThan(
      boundaryIndex,
    );
  }
});

it("anchors exact links in a 1000-reply thread around reply 1, 342 and 500 and pages both ways past 10 pages", async () => {
  const rows = Array.from({ length: 1000 }, (_, n) => at(n + 1));
  const h = await setup(pager(rows));

  const first = h.session.thread(channel, at(1).id, {
    exact: true,
    reading: true,
  });
  await first.refresh();
  expect(first.snapshot()).toMatchObject({
    status: "ready",
    targetStatus: "ready",
    target: { id: at(1).id },
    canLoadMore: false,
    canLoadBack: true,
  });
  const firstIds = first.snapshot().replies.map((row) => row.id);
  expect(firstIds.slice(0, 3)).toEqual([at(1).id, at(2).id, at(3).id]);
  expect(
    h.requests
      .flat()
      .filter((filter) => filter.thread_window && filter.include_aux === false),
  ).toHaveLength(0);
  expect(
    h.requests
      .flat()
      .some(
        (filter) =>
          !filter.thread_window &&
          filter.depth_limit === 100 &&
          filter.include_aux === false,
      ),
  ).toBe(true);
  const beforeBack = h.requests.length;
  await first.loadBack();
  expect(
    h.requests
      .slice(beforeBack)
      .flat()
      .filter((filter) => filter.thread_window),
  ).toHaveLength(1);
  while (first.snapshot().canLoadBack) await first.loadBack();
  expect(first.snapshot().replies.at(-1)?.id).toBe(at(1000).id);
  expect(first.snapshot().canLoadMore).toBe(false);
  first.dispose();

  const middle = h.session.thread(channel, at(342).id, {
    exact: true,
    reading: true,
  });
  await middle.refresh();
  const midIds = middle.snapshot().replies.map((row) => row.id);
  const idx342 = midIds.indexOf(at(342).id);
  expect(idx342).toBeGreaterThan(0);
  expect(midIds[idx342 - 1]).toBe(at(341).id);
  expect(midIds[idx342 + 1]).toBe(at(343).id);
  while (middle.snapshot().canLoadMore) await middle.loadMore();
  expect(middle.snapshot().replies[0]?.id).toBe(at(1).id);
  middle.dispose();

  const center = h.session.thread(channel, at(500).id, {
    exact: true,
    reading: true,
  });
  await center.refresh();
  const centerIds = center.snapshot().replies.map((row) => row.id);
  const idx500 = centerIds.indexOf(at(500).id);
  expect(idx500).toBeGreaterThan(0);
  expect(centerIds[idx500 - 1]).toBe(at(499).id);
  expect(centerIds[idx500 + 1]).toBe(at(501).id);
  for (let step = 0; step < 11 && center.snapshot().canLoadMore; step++)
    await center.loadMore();
  expect(center.snapshot().replies[0]?.id).toBe(at(1).id);
  expect(center.snapshot().canLoadBack).toBe(true);
  await center.loadBack();
  expect(center.snapshot().canLoadMore).toBe(false);
  expect(center.snapshot().canLoadBack).toBe(true);
  await center.latest();
  expect(center.snapshot()).toMatchObject({
    canLoadBack: false,
    targetStatus: "ready",
    target: { id: at(500).id },
  });
  expect(center.snapshot().replies).toHaveLength(10);
  expect(center.snapshot().replies.map((row) => row.id)).toEqual(
    rows.slice(990).map((row) => row.id),
  );
  center.dispose();
});

it("keeps newest-page exact links fast, anchors out-of-window retarget, and isolates failed index anchors", async () => {
  const rows = Array.from({ length: 1000 }, (_, n) => at(n + 1));
  let failIndex = false;
  const h = await setup(pager(rows), (filters) => {
    if (
      failIndex &&
      filters.some(
        (filter) =>
          !filter.thread_window &&
          filter.depth_limit === 100 &&
          filter.include_aux === false,
      )
    )
      return new Response("{}", { status: 400 });
    return undefined;
  });

  const recent = h.session.thread(channel, at(995).id, {
    exact: true,
    reading: true,
  });
  await recent.refresh();
  expect(
    h.requests
      .flat()
      .filter((filter) => filter.depth_limit && filter.include_aux === false),
  ).toHaveLength(0);
  expect(recent.snapshot().replies).toHaveLength(10);
  expect(recent.snapshot().canLoadBack).toBe(false);
  recent.dispose();

  const beforePreview = h.requests.length;
  const preview = h.session.thread(channel, at(1).id, { exact: true });
  await preview.refresh();
  expect(preview.snapshot()).toMatchObject({
    status: "ready",
    targetStatus: "ready",
    target: { id: at(1).id },
  });
  expect(
    h.requests
      .slice(beforePreview)
      .flat()
      .filter((filter) => filter.depth_limit && filter.include_aux === false),
  ).toHaveLength(0);
  preview.dispose();

  const seeded = h.session.thread(channel, root.id);
  expect(seeded.snapshot().root?.id).toBe(root.id);
  expect(await seeded.retarget(at(1).id, new AbortController().signal)).toBe(
    "selected",
  );
  expect(
    seeded
      .snapshot()
      .replies.slice(0, 3)
      .map((row) => row.id),
  ).toEqual([at(1).id, at(2).id, at(3).id]);
  expect(seeded.snapshot().canLoadBack).toBe(true);
  seeded.dispose();

  const view = h.session.thread(channel, root.id);
  await view.refresh();
  const beforeInWindow = h.requests.length;
  expect(await view.retarget(at(995).id, new AbortController().signal)).toBe(
    "selected",
  );
  expect(
    h.requests
      .slice(beforeInWindow)
      .flat()
      .filter((filter) => filter.thread_window),
  ).toHaveLength(0);

  vi.useFakeTimers();
  try {
    failIndex = true;
    const failing = view.retarget(at(1).id, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await failing).toBe("error");
  } finally {
    failIndex = false;
    vi.useRealTimers();
  }
  expect(view.snapshot().status).toBe("ready");
  expect(view.snapshot().replies.map((row) => row.id)).toEqual(
    rows.slice(990).map((row) => row.id),
  );

  expect(await view.retarget(at(1).id, new AbortController().signal)).toBe(
    "selected",
  );
  expect(
    view
      .snapshot()
      .replies.slice(0, 3)
      .map((row) => row.id),
  ).toEqual([at(1).id, at(2).id, at(3).id]);
  expect(view.snapshot().canLoadBack).toBe(true);
  expect(await view.retarget(at(500).id, new AbortController().signal)).toBe(
    "selected",
  );
  expect(view.snapshot().replies.some((row) => row.id === at(1).id)).toBe(
    false,
  );
  expect(view.snapshot().replies.some((row) => row.id === at(500).id)).toBe(
    true,
  );
  view.dispose();
});

it("keeps mode, admission, and active reads intact until an anchored retarget commits", async () => {
  const rows = Array.from({ length: 100 }, (_, n) => at(n + 1));
  const serve = pager(rows);
  let legacy = false;
  let holdFull: (() => void) | undefined;
  let fullRequested = false;
  const h = await setup(async (filter) => {
    if (filter.thread_window && legacy) {
      return [...rows].slice(0, filter.limit);
    }
    if (filter.thread_window && filter.include_aux === true) {
      fullRequested = true;
      await new Promise<void>((resolve) => {
        holdFull = resolve;
      });
    }
    return serve(filter);
  });

  const seeded = h.session.thread(channel, root.id);
  const cancel = new AbortController();
  const pending = seeded.retarget(at(1).id, cancel.signal);
  await vi.waitFor(() => expect(fullRequested).toBe(true));
  cancel.abort();
  holdFull?.();
  expect(await pending).toBe("cancelled");

  legacy = true;
  await seeded.refresh();
  expect(seeded.snapshot()).toMatchObject({
    status: "ready",
    direction: "forward",
  });
  seeded.dispose();

  let dropRootOnAdmit = false;
  let admittedFull = 0;
  let holdLoadMore: (() => void) | undefined;
  let loadMoreSignal: AbortSignal | undefined;
  let holdAnchorFull: (() => void) | undefined;
  let anchorFullRequested = false;
  const view = createThreadView({
    channelId: channel,
    messageId: root.id,
    relayAuthor: relay.pubkey,
    reader: {
      async read(filters, settings) {
        const [f] = filters;
        assert.exists(f);
        if (f.thread_window && f.include_aux === true && f.until) {
          if (!loadMoreSignal) {
            loadMoreSignal = settings?.signal;
            await new Promise<void>((resolve) => {
              holdLoadMore = resolve;
            });
          } else {
            anchorFullRequested = true;
            await new Promise<void>((resolve) => {
              holdAnchorFull = resolve;
            });
          }
        }
        return serve(f);
      },
    },
    seed: root,
    local: undefined,
    canAccess: () => true,
    visible: (events) => events,
    admit(events) {
      if (events.some((event) => event.id === at(2).id)) admittedFull++;
      return dropRootOnAdmit
        ? events.filter((event) => event.id !== root.id)
        : events;
    },
    notify: () => {},
  });
  await view.view.refresh();
  const loadingOlder = view.view.loadMore();
  await vi.waitFor(() => expect(loadMoreSignal).toBeDefined());
  const abortRetarget = new AbortController();
  const cancelledRetarget = view.view.retarget(at(1).id, abortRetarget.signal);
  await vi.waitFor(() => expect(anchorFullRequested).toBe(true));
  abortRetarget.abort();
  holdAnchorFull?.();
  expect(await cancelledRetarget).toBe("cancelled");
  expect(admittedFull).toBe(0);
  expect(loadMoreSignal?.aborted).toBe(false);

  anchorFullRequested = false;
  dropRootOnAdmit = true;
  const failingRetarget = view.view.retarget(
    at(1).id,
    new AbortController().signal,
  );
  await vi.waitFor(() => expect(anchorFullRequested).toBe(true));
  holdAnchorFull?.();
  expect(await failingRetarget).toBe("unavailable");
  expect(loadMoreSignal?.aborted).toBe(true);
  expect(view.view.snapshot()).toMatchObject({
    status: "error",
    root: undefined,
    canLoadMore: false,
    canLoadBack: false,
  });
  holdLoadMore?.();
  await loadingOlder;
  view.view.dispose();
});

it("aborts an exact retarget without writing state when a session observer cancels during admission", async () => {
  const rows = Array.from({ length: 100 }, (_, n) => at(n + 1));
  const h = await setup(pager(rows));
  const view = h.session.thread(channel, at(100).id, {
    exact: true,
    reading: true,
  });
  await view.refresh();
  const initialIds = view.snapshot().replies.map((row) => row.id);
  expect(view.snapshot().target?.id).toBe(at(100).id);

  const cancel = new AbortController();
  const observer = h.session.observe([
    { "#h": [channel], kinds: [9], limit: 200 },
  ]);
  const unsubscribe = observer.subscribe(() => {
    if (observer.snapshot().events.some((event) => event.id === at(2).id))
      cancel.abort();
  });
  try {
    expect(await view.retarget(at(1).id, cancel.signal)).toBe("cancelled");
    expect(view.snapshot().target?.id).toBe(at(100).id);
    expect(view.snapshot().replies.map((row) => row.id)).toEqual(initialIds);
    expect(view.snapshot().canLoadBack).toBe(false);
  } finally {
    unsubscribe();
    observer.dispose();
    view.dispose();
  }
});

it("keeps speculative anchor reads out of other session observers when an ordinary thread cancels", async () => {
  const rows = Array.from({ length: 100 }, (_, n) => at(n + 1));
  const serve = pager(rows);
  let holdFull: (() => void) | undefined;
  let fullRequested = false;
  const h = await setup(async (filter) => {
    if (filter.thread_window && filter.include_aux === true && filter.until) {
      fullRequested = true;
      await new Promise<void>((resolve) => {
        holdFull = resolve;
      });
    }
    return serve(filter);
  });
  const view = h.session.thread(channel, root.id);
  await view.refresh();

  const seen = new Set<string>();
  const observer = h.session.observe([
    { "#h": [channel], kinds: [9], limit: 200 },
  ]);
  const record = () => {
    for (const event of observer.snapshot().events) seen.add(event.id);
  };
  const unsubscribe = observer.subscribe(record);
  try {
    const cancel = new AbortController();
    const pending = view.retarget(at(1).id, cancel.signal);
    await vi.waitFor(() => expect(fullRequested).toBe(true));
    cancel.abort();
    holdFull?.();
    expect(await pending).toBe("cancelled");
    record();
    expect(seen.has(at(15).id)).toBe(false);
    expect(seen.has(at(50).id)).toBe(false);
    expect(seen.has(at(2).id)).toBe(false);
  } finally {
    unsubscribe();
    observer.dispose();
    view.dispose();
  }
});

it("handles same-second ties, non-row events in the index, and unreached newer boundaries without gaps or leaking index rows", async () => {
  const tied = [
    ...Array.from({ length: 5 }, (_, i) =>
      message(author, channel, `early ${i}`, 100 + i, [
        ["e", root.id, "", "reply"],
      ]),
    ),
    ...Array.from({ length: 12 }, (_, i) =>
      message(author, channel, `tied ${i}`, 200, [["e", root.id, "", "reply"]]),
    ),
    ...Array.from({ length: 2 }, (_, i) =>
      message(author, channel, `edge ${i}`, 201, [["e", root.id, "", "reply"]]),
    ),
    ...Array.from({ length: 28 }, (_, i) =>
      message(author, channel, `after ${i}`, 202 + i, [
        ["e", root.id, "", "reply"],
      ]),
    ),
  ];
  const nonRowDiffs = Array.from({ length: 6 }, (_, i) =>
    signed(author, {
      kind: 40008,
      created_at: 200,
      content: `diff ${i}`,
      tags: [
        ["h", channel],
        ["e", root.id, "", "reply"],
      ],
    }),
  );
  const nonReplyReaction = signed(author, {
    kind: 7,
    created_at: 200,
    content: "+",
    tags: [
      ["h", channel],
      ["e", root.id],
    ],
  });
  const indexOnly = message(author, channel, "index-only-ghost", 250, [
    ["e", root.id, "", "reply"],
  ]);
  const strictRows = [...tied];
  const h = await setup((filter) => {
    if (filter.ids)
      return [root, ...strictRows].filter((event) =>
        filter.ids?.includes(event.id),
      );
    if (!filter.thread_window && filter.depth_limit) {
      const legacy = [...strictRows, ...nonRowDiffs, indexOnly]
        .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
        .filter(
          (row) =>
            filter.thread_cursor === undefined ||
            row.created_at > filter.thread_cursor ||
            (row.created_at === filter.thread_cursor &&
              row.id > (filter.thread_cursor_id ?? "")),
        );
      return [nonReplyReaction, ...legacy.slice(0, filter.limit)];
    }
    return pager(strictRows)(filter);
  });

  const observer = h.session.observe([
    { "#h": [channel], kinds: [9, 40008], limit: 200 },
  ]);
  const observed = new Set<string>();
  const stopObserving = observer.subscribe(() => {
    for (const event of observer.snapshot().events) observed.add(event.id);
  });
  const firstTied = tied[0];
  assert.exists(firstTied);
  const exactView = h.session.thread(channel, firstTied.id, {
    exact: true,
    reading: true,
  });
  try {
    await exactView.refresh();
    expect(exactView.snapshot()).toMatchObject({
      status: "ready",
      targetStatus: "ready",
      direction: "older",
      canLoadMore: false,
      canLoadBack: true,
    });
    const landedIds = new Set(
      exactView.snapshot().replies.map((row) => row.id),
    );
    for (const row of tied.slice(0, 17))
      expect(landedIds.has(row.id)).toBe(true);
    for (const diff of nonRowDiffs) {
      expect(landedIds.has(diff.id)).toBe(false);
      expect(observed.has(diff.id)).toBe(false);
    }
    expect(landedIds.has(indexOnly.id)).toBe(false);
    expect(observed.has(indexOnly.id)).toBe(false);
    expect(landedIds.has(nonReplyReaction.id)).toBe(false);
    while (exactView.snapshot().canLoadBack) await exactView.loadBack();
    expect(exactView.snapshot()).toMatchObject({
      status: "ready",
      canLoadBack: false,
    });
    const allIds = new Set(exactView.snapshot().replies.map((row) => row.id));
    for (const row of tied) expect(allIds.has(row.id)).toBe(true);
    expect(observed.has(indexOnly.id)).toBe(false);
  } finally {
    stopObserving();
    observer.dispose();
    exactView.dispose();
  }
});

it.each([
  [
    "180-of-700 tied burst",
    () => [
      ...Array.from({ length: 180 }, (_, n) =>
        message(author, channel, `tied180-${n}`, 200, [
          ["e", root.id, "", "reply"],
        ]),
      ),
      ...Array.from({ length: 520 }, (_, n) =>
        message(author, channel, `after180-${n}`, 201 + n, [
          ["e", root.id, "", "reply"],
        ]),
      ),
    ],
    [0, 90],
  ],
  [
    "700 all-tied burst without ms",
    () =>
      Array.from({ length: 700 }, (_, n) =>
        message(author, channel, `tied700-${n}`, 200, [
          ["e", root.id, "", "reply"],
        ]),
      ),
    [0, 350, 500],
  ],
  [
    "700 all-tied burst with distinct ms",
    () =>
      Array.from({ length: 700 }, (_, n) =>
        message(author, channel, `tied700ms-${n}`, 200, [
          ["e", root.id, "", "reply"],
          ["ms", String((n * 37) % 700)],
        ]),
      ),
    [0, 350],
  ],
] as const)(
  "anchors cold exact links across %s in one contiguous rendered run",
  async (_label, buildRows, picks) => {
    const rows = buildRows();
    const ordered = [...rows]
      .sort((a, b) =>
        compareMessages(
          { id: a.id, createdAt: a.created_at, createdAtMs: eventMs(a) },
          { id: b.id, createdAt: b.created_at, createdAtMs: eventMs(b) },
        ),
      )
      .map((event) => event.id);
    const h = await setup(pager(rows));
    for (const pick of picks) {
      const targetId = ordered[pick];
      assert.exists(targetId);
      const view = h.session.thread(channel, targetId, {
        exact: true,
        reading: true,
      });
      await view.refresh();
      expect(view.snapshot()).toMatchObject({
        status: "ready",
        targetStatus: "ready",
        target: { id: targetId },
      });
      const shownIds = view.snapshot().replies.map((row) => row.id);
      expect(shownIds).toContain(targetId);
      const firstIdx = ordered.indexOf(shownIds[0] ?? "");
      expect(firstIdx).toBeGreaterThan(-1);
      expect(shownIds).toEqual(
        ordered.slice(firstIdx, firstIdx + shownIds.length),
      );
      view.dispose();
    }
  },
);

it("fails without committing ready or leaking rows when a same-second burst exceeds the anchor cap", async () => {
  const burst = Array.from({ length: 52 }, (_, n) =>
    message(author, channel, `overflow-${n}`, 200, [
      ["e", root.id, "", "reply"],
    ]),
  ).sort((a, b) => a.id.localeCompare(b.id));
  const deepTarget = burst[5];
  const leakedRow = burst[1];
  assert.exists(deepTarget);
  assert.exists(leakedRow);
  const h = await setup((filter) => {
    if (filter.ids)
      return [root, ...burst].filter((event) => filter.ids?.includes(event.id));
    if (!filter.thread_window && filter.depth_limit) return [];
    if (!filter.thread_window && filter["#e"]) return [];
    const eligible = burst.filter(
      (row) =>
        filter.until === undefined ||
        row.created_at < filter.until ||
        (row.created_at === filter.until && row.id > (filter.before_id ?? "")),
    );
    const next = eligible[0];
    assert.exists(next);
    return [next, bounds(filter, eligible.length > 1 ? cursorOf(next) : null)];
  });
  const seen = new Set<string>();
  const observer = h.session.observe([
    { "#h": [channel], kinds: [9], limit: 100 },
  ]);
  const stop = observer.subscribe(() => {
    for (const event of observer.snapshot().events) seen.add(event.id);
  });
  const view = h.session.thread(channel, deepTarget.id, {
    exact: true,
    reading: true,
  });
  try {
    await view.refresh();
    expect(view.snapshot().status).toBe("error");
    expect(view.snapshot().targetStatus).not.toBe("ready");
    expect(view.snapshot().replies).toHaveLength(0);
    expect(seen.has(leakedRow.id)).toBe(false);
  } finally {
    stop();
    observer.dispose();
    view.dispose();
  }
});

it("loads reply 50 above reply 51 on an exact link and retarget to reply 51 of 60", async () => {
  const rows = Array.from({ length: 60 }, (_, n) => at(n + 1));
  const h = await setup(pager(rows));
  const cold = h.session.thread(channel, at(51).id, {
    exact: true,
    reading: true,
  });
  await cold.refresh();
  expect(cold.snapshot()).toMatchObject({
    status: "ready",
    targetStatus: "ready",
    target: { id: at(51).id },
  });
  const coldIds = cold.snapshot().replies.map((row) => row.id);
  const coldIdx = coldIds.indexOf(at(51).id);
  expect(coldIdx).toBeGreaterThan(0);
  expect(coldIds[coldIdx - 1]).toBe(at(50).id);
  cold.dispose();

  const open = h.session.thread(channel, root.id, { reading: true });
  await open.refresh();
  expect(open.snapshot().replies.map((row) => row.id)).toEqual(
    rows.slice(50).map((row) => row.id),
  );
  expect(await open.retarget(at(51).id, new AbortController().signal)).toBe(
    "selected",
  );
  const openIds = open.snapshot().replies.map((row) => row.id);
  const openIdx = openIds.indexOf(at(51).id);
  expect(openIdx).toBeGreaterThan(0);
  expect(openIds[openIdx - 1]).toBe(at(50).id);
  open.dispose();
});

it("pages detached windows in one round trip per page past 500 replies", async () => {
  const rows = Array.from({ length: 900 }, (_, n) => at(n + 1));
  let wave = 0;
  let activeInWave = 0;
  let loadBackWaves = 0;
  let tracking = false;
  const serve = pager(rows);
  const h = await setup(async (filter) => {
    if (tracking) {
      if (activeInWave === 0) {
        wave++;
        loadBackWaves++;
      }
      activeInWave++;
      await Promise.resolve();
      await Promise.resolve();
      activeInWave--;
    }
    return serve(filter);
  });

  const mid = h.session.thread(channel, at(342).id, {
    exact: true,
    reading: true,
  });
  await mid.refresh();
  expect(mid.snapshot().replies).toHaveLength(50);
  mid.dispose();

  const view = h.session.thread(channel, at(1).id, {
    exact: true,
    reading: true,
  });
  await view.refresh();
  const seen = new Set(view.snapshot().replies.map((row) => row.id));
  let pagesRead = 0;
  while (view.snapshot().canLoadBack) {
    loadBackWaves = 0;
    tracking = true;
    await view.loadBack();
    tracking = false;
    pagesRead++;
    expect(loadBackWaves).toBe(1);
    for (const row of view.snapshot().replies) seen.add(row.id);
  }
  expect(pagesRead).toBeGreaterThan(15);
  expect(wave).toBe(pagesRead);
  expect(seen.size).toBe(900);
  expect(view.snapshot().replies.at(-1)?.id).toBe(at(900).id);
  view.dispose();
});

it("resumes unreached backFromIndex reads from saved intermediate checkpoints without repeating index scans", async () => {
  const rows = [
    ...Array.from({ length: 90 }, (_, n) => at(n + 1)),
    message(author, channel, "tie-91", 910, [["e", root.id, "", "reply"]]),
    message(author, channel, "tie-92", 910, [["e", root.id, "", "reply"]]),
    ...Array.from({ length: 45 }, (_, n) => at(n + 93)),
  ];
  const overflowArrivals = Array.from({ length: 520 }, (_, i) =>
    message(author, channel, `backdated-${i}`, 500 + Math.floor(i / 2), [
      ["e", root.id, "", "reply"],
    ]),
  );
  let injectAfterNextIndex = false;
  const serve = pager(rows);
  const h = await setup((filter) => {
    const result = serve(filter);
    if (injectAfterNextIndex && !filter.thread_window && filter.depth_limit) {
      injectAfterNextIndex = false;
      rows.push(...overflowArrivals);
    }
    return result;
  });
  const view = h.session.thread(channel, at(15).id, {
    exact: true,
    reading: true,
  });
  await view.refresh();
  expect(view.snapshot().canLoadBack).toBe(true);

  const collected = new Set(view.snapshot().replies.map((row) => row.id));
  injectAfterNextIndex = true;
  await view.loadBack();
  expect(injectAfterNextIndex).toBe(false);
  for (const row of view.snapshot().replies) collected.add(row.id);
  const afterFirstBack = h.requests.length;
  let steps = 0;
  while (view.snapshot().canLoadBack && steps < 25) {
    steps++;
    await view.loadBack();
    const pageIds = view.snapshot().replies.map((row) => row.id);
    expect(new Set(pageIds).size).toBe(pageIds.length);
    for (const id of pageIds) collected.add(id);
  }
  const laterIndexReads = h.requests
    .slice(afterFirstBack)
    .flat()
    .filter((filter) => !filter.thread_window && filter.depth_limit);
  expect(laterIndexReads).toHaveLength(0);
  expect(view.snapshot().canLoadBack).toBe(false);
  for (const row of overflowArrivals) expect(collected.has(row.id)).toBe(true);
  for (const row of rows.filter((r) => r.created_at >= at(15).created_at))
    expect(collected.has(row.id)).toBe(true);
  view.dispose();
});

it("lands with a 77-row one-page-ahead index preserving 318-367 and handles row 76-77 ties and edits in one landing index read", async () => {
  const baseRows = Array.from({ length: 640 }, (_, n) => at(n + 1));
  const expectedLanding = baseRows.slice(317, 367).map((row) => row.id);
  const check = async (
    rows: RelayEvent[],
    extraIndex: RelayEvent[] = [],
    expectOneWavePage1 = false,
  ) => {
    const serve = pager(rows);
    const h = await setup((filter) => {
      if (!filter.thread_window && filter.depth_limit && extraIndex.length) {
        return [...rows, ...extraIndex]
          .filter(
            (event) =>
              filter.thread_cursor === undefined ||
              event.created_at > filter.thread_cursor ||
              (event.created_at === filter.thread_cursor &&
                event.id > (filter.thread_cursor_id ?? "")),
          )
          .sort(
            (a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id),
          )
          .slice(0, filter.limit);
      }
      return serve(filter);
    });
    const target = rows[341];
    assert.exists(target);
    const view = h.session.thread(channel, target.id, {
      exact: true,
      reading: true,
    });
    await view.refresh();
    const landingIndex = h.requests
      .flat()
      .filter((filter) => !filter.thread_window && filter.depth_limit);
    expect(landingIndex).toHaveLength(1);
    expect(landingIndex[0]?.limit).toBe(77);
    expect(view.snapshot().replies.map((row) => row.id)).toEqual(
      expectedLanding,
    );
    const beforePage1 = h.requests.length;
    await view.loadBack();
    const page1Reqs = h.requests.slice(beforePage1);
    if (expectOneWavePage1) {
      expect(
        page1Reqs.flat().some((f) => !f.thread_window && f.depth_limit),
      ).toBe(true);
      expect(page1Reqs.flat().filter((f) => f.thread_window)).toHaveLength(1);
    }
    const seen = new Set(view.snapshot().replies.map((row) => row.id));
    while (view.snapshot().canLoadBack) {
      await view.loadBack();
      for (const row of view.snapshot().replies) seen.add(row.id);
    }
    for (const row of rows.slice(341)) expect(seen.has(row.id)).toBe(true);
    view.dispose();
  };

  await check(baseRows, [], true);

  const row417 = baseRows[417];
  const row350 = baseRows[350];
  assert.exists(row417);
  assert.exists(row350);
  const tied76_77 = baseRows.map((row, i) =>
    i === 418
      ? message(author, channel, "reply 419 tie", row417.created_at, [
          ["e", root.id, "", "reply"],
        ])
      : row,
  );
  await check(tied76_77);

  const editInFirst77 = signed(author, {
    kind: 40003,
    created_at: row350.created_at,
    content: "edited body",
    tags: [
      ["h", channel],
      ["e", root.id, "", "root"],
      ["e", row350.id, "", "reply"],
    ],
  });
  await check(baseRows, [editInFirst77]);
});

it("counts raw index rows so a reply-marked edit in a full index batch does not cause premature exhaustion", async () => {
  const rows = Array.from({ length: 900 }, (_, n) => at(n + 1));
  const row0 = rows[0];
  const row110 = rows[110];
  assert.exists(row0);
  assert.exists(row110);
  const markedEdit = signed(author, {
    kind: 40003,
    created_at: row110.created_at,
    content: "edited body",
    tags: [
      ["h", channel],
      ["e", root.id, "", "root"],
      ["e", row110.id, "", "reply"],
    ],
  });
  const serve = pager(rows);
  const h = await setup((filter) => {
    if (!filter.thread_window && filter.depth_limit) {
      return [...rows, markedEdit]
        .filter(
          (event) =>
            filter.thread_cursor === undefined ||
            event.created_at > filter.thread_cursor ||
            (event.created_at === filter.thread_cursor &&
              event.id > (filter.thread_cursor_id ?? "")),
        )
        .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
        .slice(0, filter.limit);
    }
    return serve(filter);
  });
  const view = h.session.thread(channel, row0.id, {
    exact: true,
    reading: true,
  });
  await view.refresh();
  let maxSignedPerBack = 0;
  const seen = new Set(view.snapshot().replies.map((row) => row.id));
  while (view.snapshot().canLoadBack) {
    const before = h.requests.length;
    await view.loadBack();
    const signedReads = h.requests
      .slice(before)
      .flat()
      .filter((filter) => filter.thread_window).length;
    maxSignedPerBack = Math.max(maxSignedPerBack, signedReads);
    for (const row of view.snapshot().replies) seen.add(row.id);
  }
  expect(maxSignedPerBack).toBe(1);
  expect(seen.size).toBe(900);
  view.dispose();
});

it("retains older branch anchors through strict-window eviction and renders verified off-page subthread selections", async () => {
  const olderAnchor = message(author, channel, "older anchor", 101, [
    ["e", root.id, "", "reply"],
  ]);
  const olderChild = message(author, channel, "older child", 102, [
    ["e", root.id, "", "root"],
    ["e", olderAnchor.id, "", "reply"],
  ]);
  const recentAnchor = message(author, channel, "recent anchor", 300, [
    ["e", root.id, "", "reply"],
  ]);
  const offPageChild = message(author, channel, "off-page child", 103, [
    ["e", root.id, "", "root"],
    ["e", recentAnchor.id, "", "reply"],
  ]);
  const newer = Array.from({ length: 15 }, (_, i) =>
    message(author, channel, `new ${i}`, 200 + i, [
      ["e", root.id, "", "reply"],
    ]),
  );
  const rows = [olderAnchor, olderChild, offPageChild, ...newer, recentAnchor];
  const h = await setup(pager(rows));

  const olderBranch = h.session.thread(channel, olderAnchor.id, {
    exact: true,
    subthread: true,
    reading: true,
  });
  await olderBranch.refresh({
    messageId: olderChild.id,
    sourceThreadId: root.id,
  });
  expect(olderBranch.snapshot().root?.id).toBe(olderAnchor.id);
  expect(olderBranch.snapshot().targetStatus).toBe("ready");
  expect(olderBranch.snapshot().replies.map((r) => r.id)).toContain(
    olderChild.id,
  );
  olderBranch.dispose();

  const recentBranch = h.session.thread(channel, recentAnchor.id, {
    exact: true,
    subthread: true,
    reading: true,
  });
  await recentBranch.refresh({
    messageId: offPageChild.id,
    sourceThreadId: root.id,
  });
  expect(recentBranch.snapshot().root?.id).toBe(recentAnchor.id);
  expect(recentBranch.snapshot().targetStatus).toBe("ready");
  expect(recentBranch.snapshot().replies.map((r) => r.id)).toContain(
    offPageChild.id,
  );
  recentBranch.dispose();
});

it("anchors and pages threads of 64,000-byte replies within the relay read budget", async () => {
  const body = "x".repeat(64_000);
  const rows = Array.from({ length: 220 }, (_, i) =>
    message(author, channel, body, 200 + i, [["e", root.id, "", "reply"]]),
  );
  const h = await setup(pager(rows));
  const first = rows[0];
  assert.exists(first);
  const view = h.session.thread(channel, first.id, {
    exact: true,
    reading: true,
  });
  await view.refresh();
  expect(view.snapshot().status).toBe("ready");
  expect(view.snapshot().targetStatus).toBe("ready");
  await view.loadBack();
  expect(view.snapshot().status).toBe("ready");
  view.dispose();
});

it("preserves exact navigation and retarget to older kind 40008 legacy diff replies", async () => {
  const diff = signed(author, {
    kind: 40008,
    created_at: 101,
    content: "@@ -1 +1 @@\n-a\n+b",
    tags: [
      ["h", channel],
      ["e", root.id, "", "reply"],
    ],
  });
  const newer = Array.from({ length: 20 }, (_, i) =>
    message(author, channel, `new ${i}`, 200 + i, [
      ["e", root.id, "", "reply"],
    ]),
  );
  const h = await setup(pager([diff, ...newer]));

  const cold = h.session.thread(channel, diff.id, {
    exact: true,
    reading: true,
  });
  await cold.refresh();
  expect(cold.snapshot().status).toBe("ready");
  expect(cold.snapshot().targetStatus).toBe("ready");
  expect(cold.snapshot().replies.map((row) => row.id)).toContain(diff.id);
  cold.dispose();

  const open = h.session.thread(channel, root.id, { reading: true });
  await open.refresh();
  expect(await open.retarget(diff.id, new AbortController().signal)).toBe(
    "selected",
  );
  expect(open.snapshot().status).toBe("ready");
  expect(open.snapshot().targetStatus).toBe("ready");
  expect(open.snapshot().replies.map((row) => row.id)).toContain(diff.id);
  open.dispose();
});

it("preserves an anchored same-second burst window across refresh", async () => {
  const burst = Array.from({ length: 120 }, (_, i) =>
    message(author, channel, `burst-${i}`, 1001, [["e", root.id, "", "reply"]]),
  );
  const after = Array.from({ length: 30 }, (_, i) =>
    message(author, channel, `after-${i}`, 1002 + i, [
      ["e", root.id, "", "reply"],
    ]),
  );
  const h = await setup(pager([...burst, ...after]));
  const target = [...burst].sort((a, b) => a.id.localeCompare(b.id))[0];
  assert.exists(target);
  const view = h.session.thread(channel, target.id, {
    exact: true,
    reading: true,
  });
  await view.refresh();
  expect(view.snapshot().replies).toHaveLength(120);
  await view.refresh();
  expect(view.snapshot().replies).toHaveLength(120);
  const refreshedIds = new Set(view.snapshot().replies.map((row) => row.id));
  for (const row of burst) expect(refreshedIds.has(row.id)).toBe(true);
  view.dispose();
});

it("hydrates every reaction when a plugin slice crosses the overlay limit", async () => {
  const rows = Array.from({ length: 30 }, (_, index) => at(index + 1));
  const readers = Array.from({ length: 21 }, () => keypair());
  const reactions = rows.flatMap((row) =>
    readers.map((reader) =>
      signed(reader, {
        kind: 7,
        created_at: 1000,
        content: "+",
        tags: [["e", row.id]],
      }),
    ),
  );
  const serve = pager(rows, reactions);
  const h = await setup((filter) => {
    const response = serve(filter);
    if (filter.thread_window || !filter["#e"]) return response;
    return [...response]
      .filter(
        (event) =>
          filter.until === undefined ||
          event.created_at < filter.until ||
          (event.created_at === filter.until &&
            event.id > (filter.before_id ?? "")),
      )
      .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))
      .slice(0, filter.limit);
  });
  await h.view.refresh();
  const settled = new Promise<void>((resolve) => {
    const off = h.view.subscribe(() => {
      if (h.view.snapshot().status === "loading") return;
      off();
      resolve();
    });
  });
  const order = rows.map((row) => row.id).reverse();
  expect(
    h.view.setOrder(
      {},
      {
        ids: order,
        complete: true,
        order: "ranked",
        place: order[15],
      },
    ),
  ).toBeTypeOf("number");
  await settled;

  expect(h.view.snapshot()).toMatchObject({ status: "ready" });
  expect(h.view.snapshot().displayReplies?.map((row) => row.id)).toEqual(order);
  for (const row of h.view.snapshot().replies)
    expect(row.reactions[0]?.events).toHaveLength(readers.length);
});

function readGate() {
  let resolve = () => {};
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}

function nextThreadRead(view: ReturnType<typeof createThreadView>["view"]) {
  return new Promise<void>((resolve) => {
    const off = view.subscribe(() => {
      if (view.snapshot().status === "loading") return;
      off();
      resolve();
    });
  });
}

it("positions a ranked branch by its highest-ranking matching descendant", async () => {
  const parent = at(1);
  const child = message(author, channel, "ranked child", 103, [
    ["e", root.id, "", "root"],
    ["e", parent.id, "", "reply"],
  ]);
  const other = at(2);
  const h = await setup(pager([parent, child, other]));
  await h.view.refresh();
  const settled = nextThreadRead(h.view);
  h.view.setOrder(
    {},
    { ids: [child.id, other.id], complete: true, order: "ranked" },
  );
  await settled;
  const snapshot = h.view.snapshot();
  expect(snapshot.replies.map((row) => row.id)).toEqual([
    parent.id,
    other.id,
    child.id,
  ]);
  expect(snapshot.displayReplies?.map((row) => row.id)).toEqual([
    parent.id,
    child.id,
    other.id,
  ]);
});

it.each(["root", "retained parent"] as const)(
  "repairs the ordered thread's %s overlays on refresh",
  async (context) => {
    const parent = at(1);
    const child = message(author, channel, "ordered child", 20, [
      ["e", root.id, "", "root"],
      ["e", parent.id, "", "reply"],
    ]);
    const target = context === "root" ? root : parent;
    const overlays: RelayEvent[] = [];
    const h = await setup(pager([parent, child], overlays));
    await h.view.refresh();
    const installed = nextThreadRead(h.view);
    h.view.setOrder(
      {},
      { ids: [child.id], complete: true, order: "ascending" },
    );
    await installed;
    expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([
      parent.id,
      child.id,
    ]);

    overlays.push(
      signed(viewer, {
        kind: 7,
        created_at: 500,
        content: "+",
        tags: [["e", target.id]],
      }),
    );
    await h.view.refresh();
    const snapshot = h.view.snapshot();
    const updated =
      context === "root"
        ? snapshot.root
        : snapshot.replies.find((row) => row.id === target.id);
    expect(updated?.reactions[0]?.events.map((event) => event.id)).toEqual([
      overlays[0]?.id,
    ]);
  },
);

it.each([false, true])(
  "removes a deleted resident on ordered refresh (surviving sibling: %s)",
  async (hasSibling) => {
    const deleted = at(1);
    const siblings = hasSibling ? [at(2)] : [];
    const overlays: RelayEvent[] = [];
    const rows = [deleted, ...siblings];
    const h = await setup((filter) => pager(rows, overlays)(filter));
    await h.view.refresh();
    const installed = nextThreadRead(h.view);
    h.view.setOrder(
      {},
      {
        ids: rows.map((row) => row.id),
        complete: true,
        order: "ascending",
      },
    );
    await installed;
    expect(h.view.snapshot().replies.map((row) => row.id)).toContain(
      deleted.id,
    );

    rows.shift();
    overlays.push(
      signed(author, {
        kind: 5,
        created_at: 500,
        content: "",
        tags: [["e", deleted.id]],
      }),
    );
    await h.view.refresh();
    expect(h.view.snapshot().status).toBe("ready");
    expect(h.view.snapshot().replies.map((row) => row.id)).toEqual(
      siblings.map((row) => row.id),
    );
  },
);

it("rejects an ordered landing when admission discards the previously verified root", async () => {
  const row = at(1);
  const serve = pager([row]);
  let admitRoot = true;
  const { view } = createThreadView({
    channelId: channel,
    messageId: root.id,
    relayAuthor: relay.pubkey,
    reader: {
      async read(filters) {
        return filters.flatMap(serve);
      },
    },
    admitTarget: (events) =>
      admitRoot ? events : events.filter((event) => event.id !== root.id),
    seed: root,
    local: undefined,
    canAccess: () => true,
    visible: (events) => events,
    admit: (events) => events,
    notify: (listener) => listener(),
  });
  await view.refresh();
  expect(view.snapshot().root?.id).toBe(root.id);
  admitRoot = false;
  const settled = nextThreadRead(view);
  view.setOrder({}, { ids: [row.id], complete: true, order: "ranked" });
  await settled;

  expect(view.snapshot()).toMatchObject({
    status: "error",
    root: undefined,
    replies: [],
    ordered: undefined,
    canLoadMore: false,
    canLoadBack: false,
  });
  view.dispose();
});

it("clears an empty ordered list into the newest native page", async () => {
  const rows = Array.from({ length: 60 }, (_, index) => at(index + 1));
  const h = await setup(pager(rows));
  const view = h.view;
  await view.refresh();
  const owner = {};
  const installed = nextThreadRead(view);
  view.setOrder(owner, { ids: [], complete: true, order: "ascending" });
  await installed;
  expect(view.snapshot().replies).toHaveLength(0);

  const cleared = nextThreadRead(view);
  view.setOrder(owner, null);
  await cleared;
  expect(view.snapshot().ordered).toBeUndefined();
  expect(view.snapshot().replies.map((row) => row.id)).toEqual(
    rows.slice(-10).map((row) => row.id),
  );
  view.dispose();
});

it("restores the native thread around the reply held when an order clears", async () => {
  const rows = Array.from({ length: 60 }, (_, index) => at(index + 1));
  const held = at(24);
  const { view } = await setup(pager(rows));
  await view.refresh();
  const owner = {};
  const installed = nextThreadRead(view);
  view.setOrder(owner, {
    ids: [held.id],
    complete: true,
    order: "ascending",
  });
  await installed;
  expect(view.snapshot().replies.map((row) => row.id)).toEqual([held.id]);

  const cleared = nextThreadRead(view);
  view.setOrder(owner, null, held.id);
  await cleared;
  expect(view.snapshot().status).toBe("ready");
  expect(view.snapshot().ordered).toBeUndefined();
  const ids = view.snapshot().replies.map((row) => row.id);
  const index = ids.indexOf(held.id);
  expect(ids.slice(index - 1, index + 2)).toEqual(
    rows.slice(22, 25).map((row) => row.id),
  );
  view.dispose();
});

it.each([false, true])(
  "restores native paging for a link outside a complete order (legacy relay: %s)",
  async (legacy) => {
    const diff = signed(author, {
      kind: 40008,
      created_at: 5,
      content: "@@ -1 +1 @@\n-a\n+b",
      tags: [
        ["h", channel],
        ["e", root.id, "", "reply"],
      ],
    });
    const rows = Array.from({ length: 85 }, (_, index) => at(index + 1));
    const serve = pager([diff, ...rows]);
    const h = await setup((filter) =>
      legacy && filter.thread_window
        ? serve({ ...filter, thread_window: false })
        : serve(filter),
    );
    await h.view.refresh();
    const installed = nextThreadRead(h.view);
    h.view.setOrder(
      {},
      {
        ids: rows.slice(-3).map((row) => row.id),
        complete: true,
        order: "ascending",
      },
    );
    await installed;
    expect(h.view.snapshot().canLoadMore).toBe(false);

    expect(await h.view.retarget(diff.id, new AbortController().signal)).toBe(
      "selected",
    );
    expect(h.view.snapshot().target?.id).toBe(diff.id);
    expect(h.view.snapshot().ordered).toBeUndefined();
    expect(h.view.snapshot().canLoadMore).toBe(true);
    expect(h.view.snapshot().waitingForLegacyWalk).toBe(legacy || undefined);
    const seen = ids(h);
    for (let page = 0; page < 4 && h.view.snapshot().canLoadMore; page++) {
      await h.view.loadMore();
      for (const id of ids(h)) seen.add(id);
    }
    expect(seen).toEqual(new Set([diff, ...rows].map((row) => row.id)));
    expect(h.view.snapshot().waitingForLegacyWalk).toBeUndefined();
  },
);

it("jumps to the newest matching slice even after an ordered list was placed at an older reply", async () => {
  const rows = Array.from({ length: 70 }, (_, index) => at(index + 1));
  const h = await setup(pager(rows));
  await h.view.refresh();
  const installed = nextThreadRead(h.view);
  h.view.setOrder(
    {},
    {
      ids: rows.map((row) => row.id),
      complete: true,
      order: "ascending",
      place: at(20).id,
    },
  );
  await installed;
  expect(h.view.snapshot().canLoadMore).toBe(true);

  await h.view.latest();
  expect(h.view.snapshot().replies.at(-1)?.id).toBe(at(70).id);
  expect(h.view.snapshot().canLoadMore).toBe(false);
});

it("selects an already resident ordered reply without replacing the resident page", async () => {
  const rows = Array.from({ length: 65 }, (_, index) => at(index + 1));
  const h = await setup(pager(rows));
  await h.view.refresh();
  const installed = nextThreadRead(h.view);
  h.view.setOrder(
    {},
    { ids: rows.map((row) => row.id), complete: true, order: "ascending" },
  );
  await installed;
  const before = h.view.snapshot().replies.map((row) => row.id);

  expect(await h.view.retarget(at(60).id, new AbortController().signal)).toBe(
    "selected",
  );
  expect(h.view.snapshot().target?.id).toBe(at(60).id);
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual(before);
});

it("leaves the committed ordered page unchanged when an unloaded in-list retarget is cancelled", async () => {
  const rows = Array.from({ length: 65 }, (_, index) => at(index + 1));
  const serve = pager(rows);
  const batchRequested = readGate();
  const release = readGate();
  const h = await setup(async (filter) => {
    if (filter.ids?.includes(at(2).id) && filter.ids.length > 1) {
      batchRequested.resolve();
      await release.promise;
    }
    return serve(filter);
  });
  await h.view.refresh();
  const installed = nextThreadRead(h.view);
  h.view.setOrder(
    {},
    { ids: rows.map((row) => row.id), complete: true, order: "ascending" },
  );
  await installed;
  const before = h.view.snapshot().replies.map((row) => row.id);
  const cancel = new AbortController();
  const pending = h.view.retarget(at(2).id, cancel.signal);
  await batchRequested.promise;
  cancel.abort();
  release.resolve();
  expect(await pending).toBe("cancelled");
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual(before);
});

it("does not revive a withdrawn order after a held link lookup", async () => {
  const rows = Array.from({ length: 120 }, (_, index) => at(index + 1));
  const included = rows.filter((_, index) => index % 2 === 0);
  const target = included[0];
  assert.exists(target);
  const serve = pager(rows);
  const lookupStarted = readGate();
  const restoreStarted = readGate();
  const releaseLookup = readGate();
  const releaseRestore = readGate();
  let hold = false;
  const h = await setup(async (filter) => {
    if (hold && filter.ids?.length === 1 && filter.ids[0] === target.id) {
      lookupStarted.resolve();
      await releaseLookup.promise;
    }
    if (hold && filter.thread_window) {
      restoreStarted.resolve();
      await releaseRestore.promise;
    }
    return serve(filter);
  });
  await h.view.refresh();
  const owner = {};
  const installed = nextThreadRead(h.view);
  h.view.setOrder(owner, {
    ids: included.map((row) => row.id),
    complete: true,
    order: "ascending",
  });
  await installed;
  expect(h.view.snapshot().replies.some((row) => row.id === target.id)).toBe(
    false,
  );
  hold = true;
  const selection = h.view.retarget(target.id, new AbortController().signal);
  await lookupStarted.promise;

  const cleared = nextThreadRead(h.view);
  h.view.setOrder(owner, null);
  await restoreStarted.promise;
  releaseLookup.resolve();
  const outcome = await selection;
  releaseRestore.resolve();
  await cleared;
  expect(outcome).toBe("cancelled");
  expect(h.view.snapshot().ordered).toBeUndefined();
  expect(h.view.snapshot().replies.map((row) => row.id)).toContain(at(120).id);
});

it("settles a failed linked anchor with its selection instead of queuing it", async () => {
  const rows = Array.from({ length: 65 }, (_, index) => at(index + 1));
  const linked = at(2);
  const resident = at(60);
  let down = false;
  const requested = readGate();
  const h = await setup(pager(rows), (filters) => {
    if (
      down &&
      filters.some(
        (filter) =>
          filter.ids && filter.ids.length > 1 && filter.ids.includes(linked.id),
      )
    ) {
      requested.resolve();
      return Response.json({}, { status: 502 });
    }
  });
  h.traffic.state({ status: "connected", routes: [] });
  const view = h.session.thread(channel, root.id, { reading: true });
  await view.refresh();
  const installed = nextThreadRead(view);
  view.setOrder(
    {},
    { ids: rows.map((row) => row.id), complete: true, order: "ascending" },
  );
  await installed;
  vi.useFakeTimers();
  try {
    down = true;
    const selection = view.retarget(linked.id, new AbortController().signal);
    await requested.promise;
    for (let retry = 0; retry < 3; retry++)
      await vi.advanceTimersToNextTimerAsync();
    const outcome = await selection;
    down = false;
    expect(await view.retarget(resident.id, new AbortController().signal)).toBe(
      "selected",
    );
    await vi.advanceTimersToNextTimerAsync();
    expect(outcome).toBe("error");
    expect(view.snapshot().recovering).toBeUndefined();
    expect(
      view.snapshot().replies.find((row) => row.id === resident.id)?.id,
    ).toBe(resident.id);
  } finally {
    view.dispose();
    vi.useRealTimers();
  }
});

it("does not deliver a rejected ordered ID's overlays to another session observer", async () => {
  const otherRoot = at(1);
  const foreign = message(author, channel, "other thread reply", 103, [
    ["e", otherRoot.id, "", "reply"],
  ]);
  const accepted = at(2);
  const reaction = signed(viewer, {
    kind: 7,
    created_at: 104,
    content: "+",
    tags: [["e", foreign.id]],
  });
  const serve = pager([accepted]);
  const h = await setup((filter) => {
    if (filter.ids?.includes(foreign.id)) return [foreign, ...serve(filter)];
    if (filter["#e"]?.includes(foreign.id)) return [reaction];
    return serve(filter);
  });
  await h.view.refresh();
  h.traffic.receive([foreign]);
  const observer = h.session.observe([
    { kinds: [7], "#e": [foreign.id], limit: 1 },
  ]);
  const installed = nextThreadRead(h.view);
  h.view.setOrder(
    {},
    { ids: [foreign.id, accepted.id], complete: true, order: "ranked" },
  );
  await installed;
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([accepted.id]);
  expect(observer.snapshot().events).not.toContainEqual(reaction);
  observer.dispose();
});

it("keeps the old committed order revision and rows until a replacement succeeds", async () => {
  const old = at(1);
  const replacement = at(2);
  const serve = pager([old, replacement]);
  let rejected = false;
  const readStarted = readGate();
  const release = readGate();
  const h = await setup(serve, async (filters) => {
    if (
      !rejected ||
      !filters.some((filter) => filter.ids?.includes(replacement.id))
    )
      return;
    readStarted.resolve();
    await release.promise;
    return Response.json({ invalid: true });
  });
  await h.view.refresh();
  const owner = {};
  const initial = nextThreadRead(h.view);
  const originalRevision = h.view.setOrder(owner, {
    ids: [old.id],
    complete: true,
    order: "descending",
  });
  await initial;
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([old.id]);

  rejected = true;
  const settled = nextThreadRead(h.view);
  const replacementRevision = h.view.setOrder(owner, {
    ids: [replacement.id],
    complete: true,
    order: "ascending",
  });
  await readStarted.promise;
  const registered = h.view.snapshot().ordered;
  const before = h.view.snapshot().replies.map((row) => row.id);
  release.resolve();
  await settled;
  expect(h.view.snapshot().status).toBe("error");
  expect(before).toEqual([old.id]);
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([old.id]);
  expect(replacementRevision).not.toBe(originalRevision);
  expect(registered).toMatchObject({ revision: originalRevision });
  expect(h.view.snapshot().ordered).toMatchObject({
    revision: originalRevision,
  });

  rejected = false;
  await h.view.refresh();
  expect(h.view.snapshot().ordered).toMatchObject({
    revision: replacementRevision,
  });
  expect(h.view.snapshot().replies.map((row) => row.id)).toEqual([
    replacement.id,
  ]);
});

it.each([
  { name: "applying an order without a resident match", clear: false },
  { name: "clearing an order without a place", clear: true },
])(
  "settles the requested thread view after relay recovery when $name",
  async ({ clear }) => {
    const rows = Array.from({ length: 80 }, (_, index) => at(index + 1));
    const first = at(1);
    const spec = {
      ids: [first.id],
      complete: true,
      order: "ascending" as const,
    };
    const owner = {};

    async function openView(read?: Parameters<typeof setup>[1]) {
      const h = await setup(pager(rows), read);
      h.traffic.state({ status: "connected", routes: [] });
      const view = h.session.thread(channel, root.id, { reading: true });
      await view.refresh();
      if (clear) {
        const installed = nextThreadRead(view);
        view.setOrder(owner, spec);
        await installed;
      }
      return { h, view };
    }

    const healthy = await openView();
    const ready = nextThreadRead(healthy.view);
    healthy.view.setOrder(owner, clear ? null : spec);
    await ready;
    const expected = healthy.view.snapshot();
    expect(expected.status).toBe("ready");
    healthy.view.dispose();
    healthy.h.dispose();

    let down = false;
    const sent = readGate();
    const { h, view } = await openView((filters) => {
      if (
        down &&
        filters.some((filter) =>
          clear ? filter.thread_window : filter.ids?.includes(first.id),
        )
      ) {
        sent.resolve();
        return Response.json({}, { status: 502 });
      }
    });
    const before = view.snapshot().replies;
    const recovery = h.session.recovery;
    assert.exists(recovery);

    const settled = readGate();
    const unsubscribe = recovery.subscribe(() => {
      if (!recovery.snapshot().recovering) settled.resolve();
    });
    vi.useFakeTimers();
    try {
      down = true;
      expect(view.setOrder(owner, clear ? null : spec)).toBeTypeOf("number");
      await sent.promise;
      for (let retry = 0; retry < 3; retry++)
        await vi.advanceTimersToNextTimerAsync();
      expect(recovery.snapshot().recovering).toBe(true);
      expect(view.snapshot().replies).toBe(before);

      down = false;
      await vi.advanceTimersToNextTimerAsync();
      await settled.promise;
      const after = view.snapshot();
      expect(after.status).toBe(expected.status);
      expect(after.ordered?.revision).toBe(expected.ordered?.revision);
      expect(after.replies.map((row) => row.id)).toEqual(
        expected.replies.map((row) => row.id),
      );
    } finally {
      unsubscribe();
      view.dispose();
      vi.useRealTimers();
    }
  },
);
