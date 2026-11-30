import { expect, test } from "./fixture.mjs";
import {
  closeSettings,
  openSettings,
  selectSettingsSection,
} from "./navigation.mjs";
import { setPluginEnabled } from "./plugin-settings.mjs";
import { clickRow, open, settle } from "./timeline.mjs";

const channel = "22222222-2222-4222-8222-222222222222";
test.use({
  fixedKeys: true,
  channelIds: [channel, "beta"],
  channelNames: { [channel]: "Alpha" },
  productionBroker: true,
  readState: true,
  threadUnread: true,
  threadPlacement: "inline",
  pluginFixtures: true,
  enabledPlugins: ["fixture.reader-order"],
  historyCounts: { [channel]: 20, beta: 1 },
  video: "on",
});

test("keeps the midpoint reply in view through plugin disable in the inline sheet", async ({
  app,
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 650 });
  await open(page, app);
  const root = app.histories
    .get(`primary/${channel}`)
    .find((row) => row.content === "Thread root 1");
  const replies = Array.from({ length: 320 }, (_, index) =>
    app.append(
      "primary",
      channel,
      `Inline reply ${index + 1}`,
      false,
      false,
      root.id,
    ),
  );
  const [previous, target, next] = replies.slice(29, 32);
  const ranked = [replies[110], target, ...replies.slice(115, 120)];
  await page.evaluate(
    (request) => {
      window.fixtureReaderOrder = request;
    },
    {
      rootId: root.id,
      ids: ranked.map(({ id }) => id),
      direction: "ranked",
      load: true,
    },
  );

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
  const rows = reader.locator("ol [data-message-id]");
  const row = ({ id }) => rows.and(reader.locator(`[data-message-id="${id}"]`));
  const released = new Set();
  await expect
    .poll(async () => {
      for (const receipt of app.pending) {
        if (receipt.filter.thread_window && !released.has(receipt)) {
          released.add(receipt);
          receipt.release();
        }
      }
      return sheet.getAttribute("data-revealed");
    })
    .toBe("");

  await sheet.getByRole("button", { name: "Apply reader order" }).click();
  await expect(rows).toHaveCount(ranked.length);
  await reader.evaluate((element) => {
    element.scrollTop = 0;
  });
  await settle(page, reader);
  const slot = reader.locator("xpath=../preceding-sibling::*[1]");
  const slotBox = await slot.boundingBox();
  const rootBox = await reader
    .locator(`[data-message-id="${root.id}"]`)
    .boundingBox();
  const slotBottom = slotBox.y + slotBox.height;
  expect(rootBox.y - slotBottom).toBeCloseTo(2, 0);

  await row(target).evaluate((message) => {
    const history = message.closest("[data-message-scroller]");
    const { top, height } = history.getBoundingClientRect();
    history.scrollTop +=
      message.getBoundingClientRect().top - (top + height / 2);
  });
  await expect(row(target)).toBeInViewport();
  await settle(page, reader);
  const content = row(target).locator("[data-message-action-anchor]");
  const before = (await content.boundingBox()).y - slotBottom;
  const queriesBeforeDisable = app.report.queries.length;
  await openSettings(page);
  await selectSettingsSection(page, "Manage plugins");
  await setPluginEnabled(page, "Reader order", false);
  await closeSettings(page);
  await expect(
    sheet.getByRole("button", { name: "Restore Buzz order" }),
  ).toHaveCount(0);

  const heldPage = () =>
    app.pending.find(
      (receipt) =>
        !released.has(receipt) &&
        receipt.filter.thread_window &&
        receipt.filter["#e"]?.includes(root.id),
    );
  const requestedAnchor = () =>
    app.report.queries
      .slice(queriesBeforeDisable)
      .find(
        ({ filter }) =>
          filter.thread_cursor_id && filter["#e"]?.includes(root.id),
      )?.filter.thread_cursor_id;
  await expect.poll(requestedAnchor).toBeDefined();
  expect(requestedAnchor()).toBe(target.id);
  await expect.poll(() => Boolean(heldPage())).toBe(true);
  const receipt = heldPage();
  expect(receipt.events.some(({ id }) => id === target.id)).toBe(true);
  const header = await sheet.locator(".buzz-dialog-header").boundingBox();
  const visibleTop = header.y + header.height;
  await settle(page, reader);
  expect((await content.boundingBox()).y - visibleTop - before).toBeCloseTo(
    -4,
    0,
  );
  receipt.release();
  await expect(row(previous)).toBeVisible();
  await expect(row(next)).toBeVisible();
  await expect(row(target)).toBeInViewport();
  await settle(page, reader);

  const settled = (await content.boundingBox()).y - visibleTop;
  expect(settled - before).toBeCloseTo(-4, 0);
});
