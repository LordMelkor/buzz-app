import { test, expect } from "./fixture.mjs";
import { open, clickRow } from "./timeline.mjs";

test.use({
  productionBroker: true,
  readState: true,
  threadUnread: true,
  threadPlacement: "inline",
  pluginFixtures: true,
  enabledPlugins: ["fixture.reader-order"],
  historyCounts: { alpha: 20, beta: 1 },
  video: "retain-on-failure",
});

test("accepts a pointer click on the inline reader slot", async ({
  app,
  page,
}) => {
  await open(page, app);
  const root = app.histories
    .get("primary/alpha")
    .find((row) => row.content.startsWith("Thread root"));
  const first = app.append(
    "primary",
    "alpha",
    "First inline witness",
    true,
    false,
    root.id,
  );
  const second = app.append(
    "primary",
    "alpha",
    "Second inline witness",
    true,
    false,
    root.id,
  );
  await page.evaluate(
    (request) => {
      window.fixtureReaderOrder = request;
    },
    { rootId: root.id, ids: [second.id, first.id], direction: "descending" },
  );

  await clickRow(
    page,
    page
      .locator(`[data-channel-timeline] [data-message-id="${root.id}"]`)
      .getByRole("button", { name: /^View thread:/ }),
  );
  const sheet = page.locator("[data-details-sheet-surface]").filter({
    has: page.getByRole("heading", { name: "Thread", exact: true }),
  });
  await sheet.getByRole("button", { name: "Apply reader order" }).click();
  const rows = sheet
    .getByRole("region", { name: "Thread messages" })
    .locator("ol [data-message-id]");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toHaveAttribute("data-message-id", second.id);
  await expect(rows.last()).toHaveAttribute("data-message-id", first.id);
});
