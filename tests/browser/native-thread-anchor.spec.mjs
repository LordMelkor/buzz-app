import { verifyEvent } from "nostr-tools";
import { expect, test } from "./fixture.mjs";
import { hoverMessage } from "./message-actions.mjs";
import {
  closeSettings,
  openSettings,
  selectSettingsSection,
} from "./navigation.mjs";
import { setPluginEnabled } from "./plugin-settings.mjs";
import { clickRow, open, settle } from "./timeline.mjs";

const channel = "22222222-2222-4222-8222-222222222222";
test.use({
  channelIds: [channel, "beta"],
  channelNames: { [channel]: "Alpha" },
  historyCounts: { [channel]: 20, beta: 1 },
  productionBroker: true,
  readState: true,
  threadUnread: true,
  threadPlacement: "side",
  pluginFixtures: true,
  enabledPlugins: ["fixture.reader-order"],
  video: "on",
});

async function signedPage(app, root, reply, cursor) {
  const pending = () =>
    app.pending.find(
      ({ filter, events }) =>
        filter.thread_window &&
        filter["#e"]?.[0] === root.id &&
        (!cursor || filter.before_id === cursor.id) &&
        events.some(({ id }) => id === reply.id),
    );
  await expect.poll(() => Boolean(pending())).toBe(true);
  return pending();
}

function pickedReply(reader, rootId) {
  return reader.evaluate((element, rootId) => {
    const { top, bottom, height } = element.getBoundingClientRect();
    const middle = (top + bottom) / 2;
    const visible = [...element.querySelectorAll("ol [data-message-id]")]
      .map((row) => ({ row, bounds: row.getBoundingClientRect() }))
      .filter(({ bounds }) => bounds.bottom > top && bounds.top < bottom)
      .sort(
        (a, b) =>
          Math.abs(a.bounds.top - middle) - Math.abs(b.bounds.top - middle),
      );
    const { row } = visible[0];
    const content = row.querySelector("[data-message-action-anchor]") ?? row;
    const y = content.getBoundingClientRect().top;
    const root = element.querySelector(`[data-message-id="${rootId}"]`);
    return {
      id: row.dataset.messageId,
      rootVisible: root.getBoundingClientRect().bottom > top,
      scrollTop: element.scrollTop,
      offset: y - top,
      y,
      height,
    };
  }, rootId);
}

function replyPosition(row) {
  return row.evaluate((element) => {
    const reader = element.closest("[data-message-scroller]");
    const { top, height } = reader.getBoundingClientRect();
    const content =
      element.querySelector("[data-message-action-anchor]") ?? element;
    const y = content.getBoundingClientRect().top;
    return {
      offset: y - top,
      rowOffset: element.getBoundingClientRect().top - top,
      y,
      height,
    };
  });
}

async function openArrangedThread(
  page,
  app,
  arrange,
  { count = 140, cold = false, openingSettled = false } = {},
) {
  await page.setViewportSize({ width: 1280, height: 650 });
  await open(page, app, { cold });
  const root = app.histories
    .get(`primary/${channel}`)
    .find((event) => event.content === "Thread root 0");
  const replies = Array.from({ length: count }, (_, index) =>
    app.append(
      "primary",
      channel,
      index === 30 ? "Quartz lantern reply" : `Anchor reply ${index + 1}`,
      openingSettled && index === count - 1,
      false,
      root.id,
    ),
  );
  const newest = replies.at(-1);
  if (openingSettled) {
    await expect
      .poll(() =>
        page.evaluate(
          ({ channel, id }) =>
            window.fixtureRelay.snapshot().session.unread.attention(channel, id)
              .unread,
          { channel, id: newest.id },
        ),
      )
      .toBe(true);
  }
  const { arranged, direction, hold, load } = arrange(replies);
  await page.evaluate(
    (request) => {
      window.fixtureReaderOrder = request;
    },
    {
      rootId: root.id,
      ids: arranged.map(({ id }) => id),
      direction,
      hold,
      load,
    },
  );
  const openingStart = app.report.queries.length;
  await clickRow(
    page,
    page
      .locator(`[data-channel-timeline] [data-message-id="${root.id}"]`)
      .getByRole("button", { name: /^View thread:/ }),
  );
  const reader = page.getByRole("region", { name: "Thread messages" });
  const row = ({ id }) => reader.locator(`ol [data-message-id="${id}"]`);
  const control = page.getByRole("button", { name: "Apply reader order" });
  await expect(row(newest)).toBeVisible();
  if (openingSettled) {
    const olderPage = await signedPage(app, root, replies.at(-11));
    const reads = app.report.queries
      .slice(openingStart)
      .map(({ filter }) => filter);
    const newestRead = reads.findIndex(
      (filter) => filter.thread_window && filter["#e"]?.[0] === root.id,
    );
    expect(reads[newestRead]).toMatchObject({ limit: 10 });
    expect(
      reads.slice(newestRead + 1, reads.indexOf(olderPage.filter)),
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ ids: [root.id] })]),
    );
  }
  await control.click();
  await expect(row(arranged[0])).toBeInViewport();
  await expect(row(arranged.at(-1))).toHaveCount(1);
  await settle(page, reader);
  return { root, replies, arranged, reader, row, control };
}

async function nativeNeighbors({ reader, row, replies }, target) {
  const index = replies.indexOf(target);
  await expect(row(target)).toBeInViewport();
  for (const reply of replies.slice(Math.max(0, index - 1), index + 2)) {
    await expect(row(reply)).toBeVisible();
  }
  await expect(row(replies.at(-1))).toHaveCount(0);
  await settle(reader.page(), reader);
  return replyPosition(row(target));
}

async function jumpToLatest({ reader, row, replies }) {
  await reader.getByRole("button", { name: "Jump to latest" }).click();
  await expect(row(replies.at(-1))).toBeInViewport();
}

async function scrollToNewer(reader) {
  await reader.hover();
  await reader.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await reader.page().mouse.wheel(0, 100);
}

function recordPositions(testInfo, before, pending, settled) {
  return testInfo.attach("positions", {
    body: JSON.stringify({ before, pending, settled }),
    contentType: "application/json",
  });
}

async function readToOldest({ root, replies, reader, row }, app) {
  const page = reader.page();
  (await signedPage(app, root, replies[129], replies[130])).release();
  await expect(row(replies[80])).toBeAttached();
  await settle(page, reader);

  const events = [];
  for (const index of [80, 30]) {
    await reader.hover();
    await reader.evaluate((element) => {
      element.scrollTop = 0;
    });
    await page.mouse.wheel(0, -100);
    const older = await signedPage(
      app,
      root,
      replies[index - 1],
      replies[index],
    );
    expect(older.filter.limit).toBe(50);
    events.push(...older.events);
    older.release();
    await expect(row(replies[index - 1])).toBeAttached();
    await settle(page, reader);
  }

  const broadcast = events.find(({ content }) => content === "Broadcast reply");
  const unread = events.find(({ content }) => content === "Unread reply 0");
  const listed = await reader
    .locator("ol [data-message-id]")
    .evaluateAll((rows) => rows.map((row) => row.dataset.messageId));
  expect(listed).toEqual(
    [broadcast, ...replies.slice(0, 8), unread, ...replies.slice(8)].map(
      ({ id }) => id,
    ),
  );
}

async function clearFilter({ page, app }, testInfo, openingSettled) {
  const thread = await openArrangedThread(
    page,
    app,
    (replies) => ({
      arranged: [replies[30]],
      direction: "ranked",
      load: true,
    }),
    { openingSettled },
  );
  const { root, replies, reader, row } = thread;
  const target = replies[30];
  const before = await pickedReply(reader, root.id);
  await page.getByRole("button", { name: "Restore Buzz order" }).click();
  const heldPage = await signedPage(app, root, target);
  await expect(row(target)).toBeInViewport();
  await expect(row(replies[29])).toHaveCount(0);
  await settle(page, reader);
  const pending = await replyPosition(row(target));
  heldPage.release();
  const settled = await nativeNeighbors(thread, target);
  await recordPositions(testInfo, before, pending, settled);
  expect(Math.abs(pending.offset - before.offset)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(settled.offset - before.offset)).toBeLessThanOrEqual(0.5);

  const next = replies[60];
  await expect(row(next)).toHaveCount(0);
  await scrollToNewer(reader);
  (await signedPage(app, root, next)).release();
  await expect(row(next)).toBeVisible();
  await expect(row(target)).toBeVisible();
  return thread;
}

async function jumpAfterClear(thread) {
  const { row, replies } = thread;
  const next = replies[60];
  await jumpToLatest(thread);
  await expect(row(next)).toHaveCount(0);
}

test.describe("filter clear", () => {
  test.use({ fixedKeys: true });

  test("restores native neighbors while the opening pages older", async ({
    page,
    app,
  }, testInfo) => {
    const thread = await clearFilter({ page, app }, testInfo, false);
    await jumpAfterClear(thread);
    await test.step("scroll to the oldest reply after Jump to latest", () =>
      readToOldest(thread, app));
  });

  test("restores native neighbors after the opening settles", async ({
    page,
    app,
  }, testInfo) => {
    const thread = await clearFilter({ page, app }, testInfo, true);
    await jumpAfterClear(thread);
  });

  test("shows an own reply at the latest end after a placed clear", async ({
    page,
    app,
  }, testInfo) => {
    const { reader, row } = await clearFilter({ page, app }, testInfo, true);
    const jump = reader.locator("[data-jump-to-latest]");
    await expect(jump).toHaveText("Jump to latest");

    const body = "Following up after clearing the filter";
    const input = page.getByRole("textbox", {
      name: "Reply to thread",
      exact: true,
    });
    await input.fill(body);
    await input.press("Enter");
    const published = (content) =>
      app.report.publications.find(({ event }) => event?.content === content)
        ?.event;
    await expect.poll(() => published(body)?.id).toBeDefined();
    await expect(row(published(body))).toBeInViewport();
    await expect
      .poll(() =>
        reader.evaluate(
          (element) =>
            element.scrollHeight - element.clientHeight - element.scrollTop,
        ),
      )
      .toBeLessThanOrEqual(1);
    await expect(jump).toBeHidden();

    const next = "Another reply without clicking the composer";
    await page.keyboard.type(next);
    await page.keyboard.press("Enter");
    await expect.poll(() => published(next)?.id).toBeDefined();
    await expect(row(published(next))).toBeInViewport();
  });

  test("keeps an own nested reply with its parent after a placed clear", async ({
    page,
    app,
  }, testInfo) => {
    const thread = await clearFilter({ page, app }, testInfo, true);
    const { root, replies, reader, row } = thread;
    (await signedPage(app, root, replies[6], replies[7])).release();
    await settle(page, reader);
    await reader.evaluate((element) => {
      element.scrollTop = (element.scrollHeight - element.clientHeight) / 2;
    });
    await reader.hover();
    await page.mouse.wheel(0, -100);
    await settle(page, reader);
    const picked = await pickedReply(reader, root.id);
    const parent = row(picked);
    await hoverMessage(parent);
    await parent.getByRole("button", { name: "Reply", exact: true }).click();
    const input = page.getByRole("textbox", {
      name: "Reply to thread",
      exact: true,
    });
    const body = "Nested own reply";
    await input.fill(body);
    await settle(page, reader);
    await expect(parent).toBeInViewport();
    const before = await replyPosition(parent);
    const listed = () =>
      reader
        .locator("ol [data-message-id]")
        .evaluateAll((rows) =>
          rows.map((element) => element.dataset.messageId),
        );
    const beforeIds = await listed();
    const edge = replies.findLast(({ id }) => beforeIds.includes(id));
    const edgeIndex = replies.indexOf(edge);
    const next = replies[edgeIndex + 1];
    expect(verifyEvent(edge)).toBe(true);
    expect(next).toBeDefined();
    expect(beforeIds).not.toContain(next.id);

    let sent;
    const { promise: hold, resolve: release } = Promise.withResolvers();
    await page.route("**/api/relay/**/publish", async (route) => {
      const event = route.request().postDataJSON();
      if (event.content === body) {
        sent = event;
        await hold;
      }
      await route.continue();
    });
    let pending;
    try {
      await input.press("Enter");
      await expect.poll(() => sent?.id).toBeDefined();
      expect(verifyEvent(sent)).toBe(true);
      expect(sent.tags.filter(([kind]) => kind === "e")).toEqual([
        ["e", root.id, "", "root"],
        ["e", picked.id, "", "reply"],
      ]);
      await expect(row(sent)).toBeInViewport();
      await settle(page, reader);
      pending = await replyPosition(parent);
      expect((await listed()).filter((id) => id !== sent.id)).toEqual(
        beforeIds,
      );
    } finally {
      release();
    }

    await expect
      .poll(() =>
        app.report.publications.some(({ event }) => event?.id === sent.id),
      )
      .toBe(true);
    const child = parent
      .locator("xpath=ancestor::li[1]")
      .locator(`[data-message-id="${sent.id}"]`);
    await settle(page, reader);
    const accepted = await replyPosition(parent);
    await recordPositions(testInfo, before, pending, accepted);
    await expect(child).toBeInViewport();
    await expect(parent).toBeInViewport();
    await expect(row(replies.at(-1))).toHaveCount(0);
    expect((await listed()).filter((id) => id !== sent.id)).toEqual(beforeIds);
    await expect(row(next)).toHaveCount(0);
    await page.evaluate(
      (request) => {
        window.fixtureReaderOrder = request;
      },
      { rootId: root.id, ids: [edge.id], direction: "ranked", hold: edge.id },
    );
    await page.getByRole("button", { name: "Apply reader order" }).click();
    await expect(row(edge)).toBeInViewport();
    const landingCursor = replies[edgeIndex + 26];
    const priorReads = new Set(app.report.queries);
    const restore = page.getByRole("button", { name: "Restore Buzz order" });
    await restore.click();
    let landing;
    await expect
      .poll(
        async () => {
          if (!landing) {
            // Release only the landing window for this clear. A newer page
            // at a different cursor can also contain the next reply.
            landing = app.pending.find(
              ({ filter, events }) =>
                filter.thread_window &&
                filter["#e"]?.[0] === root.id &&
                filter.before_id === landingCursor.id &&
                app.report.queries.some(
                  (query) => query.filter === filter && !priorReads.has(query),
                ) &&
                events.some(({ id }) => id === next.id),
            );
            landing?.release();
          }
          return row(next).count();
        },
        { message: "clearing at the signed edge lists the next reply" },
      )
      .toBe(1);
    const delivered = landing?.events.find(({ id }) => id === next.id);
    expect(delivered && verifyEvent(delivered)).toBe(true);
    await expect(restore).toBeHidden();

    const jump = reader.getByRole("button", {
      name: "Jump to latest",
      exact: true,
    });
    await expect(jump).toBeVisible();
    await jumpToLatest(thread);
    await expect(jump).toBeHidden();
  });

  test("keeps the jump label while paging to newest after a settled clear", async ({
    page,
    app,
  }, testInfo) => {
    const { root, replies, reader, row } = await clearFilter(
      { page, app },
      testInfo,
      true,
    );
    await test.step("page newer to the end without clicking Jump to latest", async () => {
      for (const index of [86, 112]) {
        await scrollToNewer(reader);
        (await signedPage(app, root, replies[index])).release();
        await expect(row(replies[index])).toBeAttached();
        await settle(page, reader);
      }
      await scrollToNewer(reader);
      await expect(row(replies.at(-1))).toBeAttached();
      await expect(
        reader.getByRole("button", { name: "Jump to latest", exact: true }),
      ).toBeVisible();
    });
  });
});

test("reconnecting a stale thread after a deep clear keeps the same reply in place", async ({
  page,
  app,
}, testInfo) => {
  await page.clock.install();
  const thread = await openArrangedThread(
    page,
    app,
    (replies) => ({
      arranged: [replies[438]],
      direction: "ranked",
      load: true,
    }),
    { count: 879, cold: true },
  );
  const { root, replies, reader, row } = thread;
  const target = replies[438];
  await page.getByRole("button", { name: "Restore Buzz order" }).click();
  (await signedPage(app, root, target)).release();
  const before = await nativeNeighbors(thread, target);
  const queryStart = app.report.queries.length;
  const requestStart = app.relay.requests.length;
  const replayFilter = (filter) =>
    filter["#h"]?.includes(channel) && filter.limit > 1;
  const replay = () =>
    app.relay.requests
      .slice(requestStart)
      .find(
        ({ community, filters }) =>
          community === "primary" && filters.some(replayFilter),
      );

  // Age the thread read and keep the socket current before dropping it.
  const agedTime = (await page.evaluate(() => Date.now())) + 16 * 60_000;
  await page.clock.setFixedTime(agedTime);
  const live = app.append(
    "primary",
    channel,
    "Live before the thread reconnect",
  );
  await expect(
    page.locator(`[data-channel-timeline] [data-message-id="${live.id}"]`),
  ).toBeAttached();

  app.relay.holdEose(channel);
  try {
    app.relay.replayNext("primary", channel, [root]);
    app.relay.disconnect("primary");
    await expect.poll(() => Boolean(replay())).toBe(true);
    await page.clock.setFixedTime(Date.now());
  } finally {
    app.relay.releaseEose(channel);
  }
  const { id, socket, filters } = replay();
  expect(filters.find(replayFilter).since).toBeLessThanOrEqual(
    Math.floor(agedTime / 1000) - 16 * 60,
  );
  expect(app.report.socketFrames).toEqual(
    expect.arrayContaining([
      { socket, frame: ["EVENT", id, root] },
      { socket, frame: ["EOSE", id] },
    ]),
  );
  await expect
    .poll(() =>
      app.report.queries
        .slice(queryStart)
        .some(
          ({ filter }) => filter.thread_window && filter["#e"]?.[0] === root.id,
        ),
    )
    .toBe(true);
  for (const repair of app.pending.filter(
    ({ filter }) => filter.thread_window && filter["#e"]?.[0] === root.id,
  ))
    repair.release();
  await settle(page, reader);
  const after =
    (await row(target).count()) === 1
      ? { id: target.id, ...(await replyPosition(row(target))) }
      : null;
  await testInfo.attach("reconnect-positions", {
    body: JSON.stringify({ before: { id: target.id, ...before }, after }),
    contentType: "application/json",
  });
  expect(after?.id).toBe(target.id);
  await expect(row(target)).toBeInViewport();
  expect(Math.abs(after.offset - before.offset)).toBeLessThanOrEqual(0.5);
});

test("an excluded Search reply lands at the reader top with its native neighbors", async ({
  page,
  app,
}, testInfo) => {
  const thread = await openArrangedThread(page, app, (replies) => ({
    arranged: [replies.at(-1)],
    direction: "ranked",
  }));
  const { root, replies, reader, row } = thread;
  const listed = replies.at(-1);
  const target = replies[30];
  const before = await pickedReply(reader, root.id);
  await expect(row(target)).toHaveCount(0);
  await page.getByRole("button", { name: "Search Buzz", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Search Buzz" });
  await dialog.getByRole("combobox").fill(target.content);
  await dialog
    .locator("[data-search-result]")
    .filter({ hasText: target.content })
    .click();

  const heldPage = await signedPage(app, root, target);
  await expect(row(listed)).toBeInViewport();
  await expect(row(target)).toHaveCount(0);
  await settle(page, reader);
  const pending = await replyPosition(row(listed));
  heldPage.release();
  await expect(row(target)).toBeFocused();
  const settled = await nativeNeighbors(thread, target);
  await recordPositions(testInfo, before, pending, {
    id: target.id,
    ...settled,
  });
  expect(Math.abs(pending.offset - before.offset)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(settled.rowOffset)).toBeLessThanOrEqual(0.5);
  await jumpToLatest(thread);
});

test("Try again keeps the reader in place after a newer page fails", async ({
  page,
  app,
}, testInfo) => {
  const thread = await openArrangedThread(page, app, (replies) => ({
    arranged: [replies[60]],
    direction: "ranked",
    load: true,
  }));
  const { root, reader, replies, row } = thread;
  await page.getByRole("button", { name: "Restore Buzz order" }).click();
  (await signedPage(app, root, replies[60])).release();
  await nativeNeighbors(thread, replies[60]);
  await reader.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await settle(page, reader);
  const { id, offset } = await pickedReply(reader, root.id);
  const target = row({ id });
  const retry = reader.getByRole("button", { name: "Try again" });

  await reader.hover();
  const queryStart = app.report.queries.length;
  app.relay.omitNextThreadBounds(root.id);
  await page.mouse.wheel(0, 100);
  await expect
    .poll(() =>
      app.report.queries
        .slice(queryStart)
        .some(
          ({ filter }) => filter.thread_window && filter["#e"]?.[0] === root.id,
        ),
    )
    .toBe(true);
  await expect(retry).toBeVisible();
  await expect(target).toBeInViewport();
  await retry.click();
  (await signedPage(app, root, { id })).release();
  await expect(retry).toHaveCount(0);
  await expect(target).toBeInViewport();
  await settle(page, reader);
  const after = await replyPosition(target);
  await testInfo.attach("retry-position", {
    body: JSON.stringify({ id, before: offset, after }),
    contentType: "application/json",
  });
  expect(Math.abs(after.offset - offset)).toBeLessThanOrEqual(0.5);
});

for (const position of ["top", "middle", "end"]) {
  test(`disable at ${position} keeps the picked reply through native restore`, async ({
    page,
    app,
  }, testInfo) => {
    const thread = await openArrangedThread(page, app, (replies) => ({
      arranged:
        position === "top" ? replies.slice(0, 60) : replies.slice(20, 80),
      direction: "ascending",
      hold: position === "top" ? replies[0].id : undefined,
      load: true,
    }));
    const { root, arranged, reader, row, control } = thread;
    await reader.evaluate(async (element, position) => {
      const end = element.scrollHeight - element.clientHeight;
      const top =
        position === "end" ? end : position === "middle" ? end / 2 : 0;
      if (Math.abs(element.scrollTop - top) <= 0.5) return;
      const scrolled = new Promise((resolve) => {
        element.addEventListener("scroll", resolve, { once: true });
      });
      element.scrollTop = top;
      await scrolled;
    }, position);
    await settle(page, reader);
    const before = await pickedReply(reader, root.id);
    expect(before.scrollTop === 0).toBe(position === "top");
    expect(before.rootVisible).toBe(position === "top");
    const target = arranged.find(({ id }) => id === before.id);
    const arrangementOnly =
      arranged.indexOf(target) > (arranged.length - 1) / 2
        ? arranged[0]
        : arranged.at(-1);

    await openSettings(page);
    await selectSettingsSection(page, "Manage plugins");
    await setPluginEnabled(page, "Reader order", false);
    await closeSettings(page);
    const heldPage = await signedPage(app, root, target);
    await expect(control).toHaveCount(0);
    await expect(row(target)).toBeInViewport();
    await expect(row(arrangementOnly)).toHaveCount(1);
    await settle(page, reader);
    const pending = await replyPosition(row(target));
    heldPage.release();

    await expect(row(arrangementOnly)).toHaveCount(0);
    const settled = await nativeNeighbors(thread, target);
    await recordPositions(testInfo, before, pending, settled);
    const tolerance = position === "end" ? pending.height - before.height : 0.5;
    expect(Math.abs(pending.offset - before.offset)).toBeLessThanOrEqual(
      tolerance,
    );
    expect(Math.abs(settled.offset - before.offset)).toBeLessThanOrEqual(
      tolerance,
    );
    await jumpToLatest(thread);
  });
}
