import { fileURLToPath } from "node:url";
import { test as base, expect } from "./playwright-test.mjs";
import { createServer } from "./vite-server.mjs";

const test = base.extend({
  readerPage: async ({ page }, use) => {
    const server = await createServer({
      root: fileURLToPath(new URL("../../", import.meta.url)),
      configFile: false,
      envFile: false,
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0 },
    });
    await server.listen();
    try {
      const { port } = server.httpServer.address();
      await page.goto(
        `http://127.0.0.1:${port}/tests/fixtures/messages.html?threadWindow=1&replyCount=100&readerOrder=1&threadHeight=500`,
      );
      await use(page);
    } finally {
      await server.close();
    }
  },
});

test.use({
  viewport: { width: 1200, height: 900 },
  video: "on",
});

test("keeps the nearest surviving reply above the reading position when it becomes the first row", async ({
  readerPage: page,
}) => {
  const control = page.getByRole("button", { name: "Apply reader order" });
  const history = page.getByRole("region", { name: "Thread messages" });
  const replies = history.locator("ol [data-message-id]");
  await expect(control).toBeVisible();
  await expect(replies).toHaveCount(10);
  await history.hover();
  await page.mouse.wheel(0, -3000);
  await expect(replies).toHaveCount(60);
  await history.evaluate((element) => {
    element.scrollTop = (element.scrollHeight - element.clientHeight) / 2;
  });

  const { id, before } = await control.evaluate((button) => {
    const history = document.querySelector('[aria-label="Thread messages"]');
    const { top, bottom } = history.getBoundingClientRect();
    const middle = (top + bottom) / 2;
    const visible = [...history.querySelectorAll("ol [data-message-id]")]
      .map((row) => ({
        id: row.dataset.messageId,
        box: row.getBoundingClientRect(),
      }))
      .filter(({ box }) => box.bottom > top && box.top < bottom);
    const center = visible.reduce((best, row) =>
      Math.abs(best.box.top - middle) <= Math.abs(row.box.top - middle)
        ? best
        : row,
    );
    const request = window.fixtureReaderOrder;
    const ids = request.ids.slice(0, request.ids.indexOf(center.id)).reverse();
    const held = visible.find(({ id }) => id === ids[0]);
    if (!held || held.box.top <= top)
      throw new Error(
        "Expected a surviving reply above center and inside the viewport",
      );
    request.ids = ids;
    request.direction = "descending";
    button.click();
    return {
      id: held.id,
      before: held.box.top,
    };
  });

  await expect(replies.first()).toHaveAttribute("data-message-id", id);
  const after = await replies
    .first()
    .evaluate((row) => row.getBoundingClientRect().top);
  expect(Math.abs(after - before)).toBeLessThanOrEqual(0.5);
});

test("brings a held reply into view after an unmarked accessory read", async ({
  readerPage: page,
}) => {
  const history = page.getByRole("region", { name: "Thread messages" });
  const replies = history.locator("ol [data-message-id]");
  await expect(replies).toHaveCount(10);
  await expect(replies.last()).toBeInViewport();
  const hold = await page.evaluate(() => {
    const request = window.fixtureReaderOrder;
    request.ids = request.ids.slice(0, 50);
    request.hold = request.ids[0];
    request.load = "unmarked";
    return request.hold;
  });

  await page.getByRole("button", { name: "Apply reader order" }).click();
  await expect(replies).toHaveCount(50);
  await expect(replies.first()).toHaveAttribute("data-message-id", hold);
  await expect(replies.first()).toBeInViewport();
});
