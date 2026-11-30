import { expect, test } from "./fixture.mjs";
import {
  closeSettings,
  openSettings,
  selectSettingsSection,
} from "./navigation.mjs";
import { setPluginEnabled } from "./plugin-settings.mjs";
import { clickRow, open } from "./timeline.mjs";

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

async function signedPage(app, root, reply) {
  const pending = () =>
    app.pending.find(
      ({ filter, events }) =>
        filter.thread_window &&
        filter["#e"]?.[0] === root.id &&
        events.some(({ id }) => id === reply.id),
    );
  await expect.poll(() => Boolean(pending())).toBe(true);
  return pending();
}

const exits = {
  clear: {
    start: (page) =>
      page.getByRole("button", { name: "Restore Buzz order" }).click(),
    async check({ app, page, root, reader, row, target, next }) {
      await expect(row(next)).toHaveCount(0);
      await reader.hover();
      await reader.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      await page.mouse.wheel(0, 100);
      (await signedPage(app, root, next)).release();
      await expect(row(next)).toBeVisible();
      await expect(row(target)).toBeVisible();
    },
  },
  disable: {
    async start(page) {
      await openSettings(page);
      await selectSettingsSection(page, "Manage plugins");
      await setPluginEnabled(page, "Reader order", false);
      await closeSettings(page);
    },
    async check({ control }) {
      await expect(control).toHaveCount(0);
    },
  },
  search: {
    async start(page, target) {
      await page
        .getByRole("button", { name: "Search Buzz", exact: true })
        .click();
      const dialog = page.getByRole("dialog", { name: "Search Buzz" });
      await dialog.getByRole("combobox").fill(target.content);
      await dialog
        .locator("[data-search-result]")
        .filter({ hasText: target.content })
        .click();
    },
    async check({ row, target }) {
      await expect(row(target)).toBeFocused();
    },
  },
};

for (const [exit, journey] of Object.entries(exits)) {
  test(`${exit} restores native neighbors around the held reply`, async ({
    page,
    app,
  }) => {
    await page.setViewportSize({ width: 1280, height: 650 });
    await open(page, app);
    const root = app.histories
      .get(`primary/${channel}`)
      .find((event) => event.content === "Thread root 0");
    const replies = Array.from({ length: 140 }, (_, index) =>
      app.append(
        "primary",
        channel,
        index === 30 ? "Quartz lantern reply" : `Anchor reply ${index + 1}`,
        false,
        false,
        root.id,
      ),
    );
    const [before, target, after] = replies.slice(29, 32);
    await page.evaluate(
      (request) => {
        window.fixtureReaderOrder = request;
      },
      {
        rootId: root.id,
        ids: [exit === "search" ? replies.at(-1).id : target.id],
        direction: "ranked",
        load: exit !== "search",
      },
    );
    await clickRow(
      page,
      page
        .locator(`[data-channel-timeline] [data-message-id="${root.id}"]`)
        .getByRole("button", { name: /^View thread:/ }),
    );
    const reader = page.getByRole("region", { name: "Thread messages" });
    const row = ({ id }) => reader.locator(`ol [data-message-id="${id}"]`);
    const control = page.getByRole("button", { name: "Apply reader order" });
    await expect(row(replies.at(-1))).toBeVisible();
    await control.click();
    const listed = exit === "search" ? replies.at(-1) : target;
    await expect(row(listed)).toBeInViewport();
    await expect(row(before)).toHaveCount(0);
    await expect(row(after)).toHaveCount(0);
    await expect(row(exit === "search" ? target : replies.at(-1))).toHaveCount(
      0,
    );
    await journey.start(page, target);
    const heldPage = await signedPage(app, root, target);
    await expect(row(listed)).toBeInViewport();
    await expect(row(before)).toHaveCount(0);
    heldPage.release();
    await expect(row(target)).toBeInViewport();
    await expect(row(before)).toBeVisible();
    await expect(row(after)).toBeVisible();
    await expect(row(replies.at(-1))).toHaveCount(0);
    await journey.check({
      app,
      page,
      root,
      reader,
      row,
      target,
      control,
      next: replies[60],
    });
    await reader.getByRole("button", { name: "Jump to latest" }).click();
    await expect(row(replies.at(-1))).toBeInViewport();
  });
}
