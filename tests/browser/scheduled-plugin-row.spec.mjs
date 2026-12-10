import { test, expect } from "./fixture.mjs";
import { openPage } from "./navigation.mjs";

// Scheduled is a Plugins-card row while messages are scheduled, and reorders
// and unpins like the others.
test.use({ productionBroker: true, scheduledSends: 3, video: "on" });

test("the Scheduled row reorders and hides like other plugin rows", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await openPage(page, "Messages");
  const pages = page.getByRole("navigation", { name: "Pages" });
  const rowNames = async () =>
    (await pages.getByRole("button").allInnerTexts())
      .map((text) => text.split("\n")[0].replace(/\d+$/, "").trim())
      .filter((text) => text && text !== "All plugins");

  const scheduled = pages.getByRole("button", { name: /^Scheduled/ });
  await expect(scheduled).toBeVisible();
  await expect(scheduled).toContainText("3");
  await scheduled.click();
  await expect(page.getByText("Scheduled fixture message 1")).toBeVisible();
  const before = await rowNames();
  const others = before.filter((name) => name !== "Scheduled");
  console.log("ROWS before", before.join(", "));

  // Drag it to the top in All plugins.
  await pages
    .getByRole("button", { name: "All plugins", exact: true })
    .press("Enter");
  const popup = page.getByRole("dialog", { name: "Your plugins" });
  const from = await popup
    .getByRole("button", { name: "Scheduled", exact: true })
    .boundingBox();
  const to = await popup
    .getByRole("button", { name: others[0], exact: true })
    .boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + 2, { steps: 12 });
  await page.mouse.up();
  await expect.poll(rowNames).toEqual(["Scheduled", ...others]);
  console.log("ROWS after drag", (await rowNames()).join(", "));
  await page.keyboard.press("Escape");
  await expect(popup).toBeHidden();
  await pages
    .getByRole("button", { name: "All plugins", exact: true })
    .press("Enter");

  // Unpin hides it from the card once you leave it (the open page keeps its
  // row), and it stays hidden after a reload.
  await popup
    .getByRole("button", { name: "Unpin Scheduled", exact: true })
    .click();
  await page.keyboard.press("Escape");
  await expect(popup).toBeHidden();
  await page.getByRole("button", { name: "Alpha", exact: true }).click();
  await expect.poll(rowNames).toEqual(others);
  await page.reload();
  await openPage(page, "Messages");
  await expect(pages.getByRole("button", { name: others[0] })).toBeVisible();
  await expect.poll(rowNames).toEqual(others);
  console.log("ROWS after unpin+reload", (await rowNames()).join(", "));

  // Pinning it again brings it back.
  await pages
    .getByRole("button", { name: "All plugins", exact: true })
    .press("Enter");
  await page
    .getByRole("dialog", { name: "Your plugins" })
    .getByRole("button", { name: "Pin Scheduled", exact: true })
    .click();
  await expect.poll(rowNames).toContain("Scheduled");
  console.log("ROWS after re-pin", (await rowNames()).join(", "));
});

test.describe("with nothing scheduled", () => {
  test.use({ scheduledSends: 0 });
  test("there is no Scheduled row", async ({ page, app }) => {
    await page.goto(app.origin);
    await openPage(page, "Messages");
    const pages = page.getByRole("navigation", { name: "Pages" });
    await expect(pages.getByRole("button", { name: "Activity" })).toBeVisible();
    await expect(pages.getByRole("button", { name: /^Scheduled/ })).toHaveCount(
      0,
    );
  });
});
