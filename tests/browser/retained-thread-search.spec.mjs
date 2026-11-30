import { expect, test } from "./fixture.mjs";
import { clickRow, open, settle } from "./timeline.mjs";

const channel = "22222222-2222-4222-8222-222222222222";
test.use({
  fixedKeys: true,
  channelIds: [channel, "beta"],
  channelNames: { [channel]: "Alpha" },
  historyCounts: { [channel]: 20, beta: 1 },
  productionBroker: true,
  readState: true,
  threadUnread: true,
  threadPlacement: "inline",
  pluginFixtures: true,
  video: "on",
});

for (const markedRead of [false, true]) {
  test(`Search shows the first unread reply's neighbors ${markedRead ? "after a marked read" : "without a plugin"}`, async ({
    page,
    app,
  }) => {
    await page.setViewportSize({ width: 1280, height: 650 });
    await open(page, app);
    const history = app.histories.get(`primary/${channel}`);
    const root = history.find(({ content }) => content === "Thread root 0");
    const replies = Array.from({ length: 140 }, (_, index) =>
      app.append(
        "primary",
        channel,
        index === 30 ? "Quartz lantern reply" : `Search witness ${index + 1}`,
        index === 29 || index === 30,
        false,
        root.id,
      ),
    );
    const [previous, target, next] = replies.slice(29, 32);
    const selection = {
      channel,
      previous: previous.id,
      target: target.id,
      root: root.id,
    };
    await expect
      .poll(() =>
        page.evaluate(
          ({ channel, target }) =>
            window.fixtureRelay
              .snapshot()
              .session.unread.attention(channel, target).unread,
          selection,
        ),
      )
      .toBe(true);
    await page.evaluate(
      ({ channel, root, previous }) =>
        window.fixtureRelay
          .snapshot()
          .session.unread.markThrough(
            { kind: "thread", channelId: channel, rootId: root },
            previous,
          ),
      selection,
    );
    await expect
      .poll(() =>
        page.evaluate(({ channel, previous, target, root }) => {
          const { unread } = window.fixtureRelay.snapshot().session;
          return {
            through: unread.threadReadThrough(channel, root),
            previous: unread.attention(channel, previous).unread,
            target: unread.attention(channel, target).unread,
          };
        }, selection),
      )
      .toEqual({ through: previous.created_at, previous: false, target: true });

    const openingStart = app.report.queries.length;
    await clickRow(
      page,
      page
        .locator(`[data-channel-timeline] [data-message-id="${root.id}"]`)
        .getByRole("button", { name: /^View thread:/ }),
    );
    const sheet = page.locator(
      "[data-details-sheet-surface][data-contained-composer]",
    );
    const reader = sheet.getByRole("region", { name: "Thread messages" });
    const released = new Set();
    function releaseThreadReplies() {
      for (const receipt of app.pending) {
        if (
          !released.has(receipt) &&
          receipt.filter.thread_window &&
          receipt.filter["#e"]?.includes(root.id)
        ) {
          released.add(receipt);
          receipt.release();
        }
      }
    }
    await expect
      .poll(async () => {
        releaseThreadReplies();
        return sheet.getAttribute("data-revealed");
      })
      .toBe("");
    const row = (id) => reader.locator(`ol [data-message-id="${id}"]`);
    const expected = [previous.id, target.id, next.id];

    await row(replies.at(-1).id).scrollIntoViewIfNeeded();
    await settle(page, reader);
    const openingReads = app.report.queries
      .slice(openingStart)
      .map(({ filter }) => filter)
      .filter(
        (filter) =>
          filter.ids?.includes(root.id) ||
          (filter.thread_window && filter["#e"]?.includes(root.id)),
      );
    expect(
      openingReads.map(({ limit, until, before_id }) => [
        limit,
        until,
        before_id,
      ]),
    ).toEqual([
      [1, undefined, undefined],
      [10, undefined, undefined],
      [50, replies[130].created_at, replies[130].id],
      [50, replies[80].created_at, replies[80].id],
    ]);
    if (markedRead) await readMarkedReplies(page, replies.slice(24, 36));
    await expect(row(target.id)).not.toBeInViewport();
    await page
      .getByRole("button", { name: "Search Buzz", exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: "Search Buzz" });
    await dialog.getByRole("combobox").fill(target.content);
    await dialog
      .locator("[data-search-result]")
      .filter({ hasText: target.content })
      .click();
    await expect(dialog).toBeHidden();
    await expect
      .poll(() => {
        releaseThreadReplies();
        return row(target.id).evaluateAll((rows) =>
          rows.some((row) => {
            const viewport = row
              .closest("[data-message-scroller]")
              .getBoundingClientRect();
            const { top, bottom } = row.getBoundingClientRect();
            return bottom > viewport.top && top < viewport.bottom;
          }),
        );
      })
      .toBe(true);
    await settle(page, reader);

    const neighbors = await reader
      .locator("ol [data-message-id]")
      .evaluateAll((rows, target) => {
        const index = rows.findIndex(
          ({ dataset }) => dataset.messageId === target,
        );
        return [
          rows[index - 1]?.dataset.messageId,
          rows[index]?.dataset.messageId,
          rows[index + 1]?.dataset.messageId,
        ];
      }, target.id);
    expect(neighbors).toEqual(expected);
  });
}

async function readMarkedReplies(page, replies) {
  const ids = replies.map(({ id }) => id);
  const read = await page.evaluate(
    ({ channel, ids }) =>
      window.fixtureRelay
        .snapshot()
        .session.read(
          [{ kinds: [9], "#h": [channel], ids, limit: ids.length }],
          { nativeRangeOnly: true },
        )
        .then((rows) => rows.map(({ id }) => id)),
    { channel, ids },
  );
  expect(read).toEqual(expect.arrayContaining(ids));
}
