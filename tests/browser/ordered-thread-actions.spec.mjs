import { finalizeEvent, getPublicKey } from "nostr-tools";
import { expect, test } from "./fixture.mjs";
import { clickRow, open } from "./timeline.mjs";

test.use({
  productionBroker: true,
  readState: true,
  threadUnread: true,
  threadPlacement: "side",
  pluginFixtures: true,
  enabledPlugins: ["fixture.reader-order", "fixture.local-agent"],
  localAgentActivity: true,
  historyCounts: { alpha: 20, beta: 1 },
  video: "retain-on-failure",
});

async function orderedThread(page, root, ids, first = ids[0]) {
  await page.evaluate(
    ({ rootId, ids }) => {
      window.fixtureReaderOrder = { rootId, ids };
    },
    { rootId: root.id, ids },
  );
  const opener = page
    .locator(`[data-channel-timeline] [data-message-id="${root.id}"]`)
    .getByRole("button", { name: /^View thread:/ });
  await clickRow(page, opener);
  const thread = page
    .getByRole("complementary", { name: "Thread", exact: true })
    .last();
  await thread.getByRole("button", { name: "Apply reader order" }).click();
  await expect(thread.locator("ol [data-message-id]").first()).toHaveAttribute(
    "data-message-id",
    first,
  );
  return thread;
}

test("edit last opens the newest editable reply in a descending thread", async ({
  page,
  app,
}) => {
  await open(page, app);
  const root = app.histories
    .get("primary/alpha")
    .find((row) => row.content === "Thread root 0");
  const [earlier, later] = [
    "Earlier editable reply",
    "Later editable reply",
  ].map((content) =>
    app.append("primary", "alpha", content, false, true, root.id),
  );
  const thread = await orderedThread(page, root, [later.id, earlier.id]);
  await thread
    .getByRole("textbox", { name: "Reply to thread", exact: true })
    .press("Meta+ArrowUp");
  await expect(
    thread.getByRole("textbox", { name: "Edit message", exact: true }),
  ).toHaveJSProperty("value", later.content);
});

test.describe("remembered thread recipients", () => {
  test.use({ dmLabels: true, agentPeers: true });

  test("sorting replies keeps the latest own reply's recipient", async ({
    page,
    app,
  }) => {
    await page.addInitScript(() =>
      localStorage.setItem("buzz-remember-mentioned-agents.v1", "on"),
    );
    await open(page, app);
    const root = app.histories
      .get("primary/alpha")
      .find((row) => row.content === "Thread root 0");
    const [earlier, later] = app.participants
      .slice(1, 3)
      .map((recipient) =>
        app.append(
          "primary",
          "alpha",
          "A reply",
          false,
          true,
          root.id,
          undefined,
          [["p", recipient]],
        ),
      );
    const thread = await orderedThread(page, root, [later.id, earlier.id]);
    const composer = thread.getByRole("textbox", {
      name: "Reply to thread",
      exact: true,
    });
    await expect(composer.locator(".inline-chip")).toHaveText(/Carol Fixture/);
  });
});

for (const stopTurn of [false, true]) {
  test(
    stopTurn
      ? "the newest update can stop its active request"
      : "the newest update owns working status until the turn settles",
    async ({ page, app }) => {
      await open(page, app);
      const key = new Uint8Array(32);
      key[31] = 1;
      const agent = getPublicKey(key);
      const now = Math.floor(Date.now() / 1000);
      const request = app.sign({
        kind: 9,
        created_at: now,
        content: "Check the fixture",
        tags: [
          ["h", "alpha"],
          ["p", agent],
        ],
      });
      const history = app.histories.get("primary/alpha");
      history.push(request);
      app.relay.publish("primary", request);
      await expect
        .poll(() =>
          page.evaluate(
            (id) => window.localAgentFixture?.pending().includes(id),
            request.id,
          ),
        )
        .toBe(true);
      await page.evaluate(
        (id) => window.localAgentFixture.handover(id),
        request.id,
      );
      const [earlier, later] = [
        "Inspecting the first detail",
        "Checking the second detail",
      ].map((content, index) =>
        finalizeEvent(
          {
            kind: 9,
            created_at: now + index + 1,
            content,
            tags: [
              ["h", "alpha"],
              ["e", request.id, "", "reply"],
              ["buzz:request", request.id],
              ["audience", "agents"],
            ],
          },
          key,
        ),
      );
      history.push(earlier, later);
      app.relay.publish("primary", earlier);
      app.relay.publish("primary", later);
      app.threadSummary(request.id, [agent], 2);
      const response = finalizeEvent(
        {
          kind: 9,
          created_at: now + 3,
          content: "Public result",
          tags: [
            ["h", "alpha"],
            ["e", request.id, "", "reply"],
            ["buzz:request", request.id],
          ],
        },
        key,
      );
      const ids = [later.id, earlier.id];
      if (!stopTurn) ids.unshift(response.id);
      const thread = await orderedThread(page, request, ids, later.id);
      const newest = thread.locator(`[data-message-id="${later.id}"]`);
      const stops = thread.getByRole("button", {
        name: "Stop Local tester",
        exact: true,
      });
      await expect(newest.locator('[data-state="working"]')).toBeVisible();
      await expect(
        thread.locator(
          `[data-message-id="${earlier.id}"] [data-state="working"]`,
        ),
      ).toHaveCount(0);
      const stop = newest.getByRole("button", {
        name: "Stop Local tester",
        exact: true,
      });
      await expect(stops).toHaveCount(1);
      await expect(stop).toBeVisible();
      if (stopTurn) {
        await stop.click();
        await expect
          .poll(() => page.evaluate(() => window.localAgentFixture.stopped()))
          .toEqual([request.id]);
      } else {
        history.push(response);
        app.relay.publish("primary", response);
        await expect(
          thread.getByText(response.content, { exact: true }),
        ).toBeVisible();
        await expect(stops).toHaveCount(1);
        await expect(stop).toBeVisible();
        await expect(
          thread
            .locator(`[data-message-id="${request.id}"]`)
            .getByRole("region", { name: "Agent activity on this message" })
            .getByRole("button", { name: "Stop Local tester", exact: true }),
        ).toHaveCount(0);
        await page.evaluate(
          (id) => window.localAgentFixture.finish(id, true),
          request.id,
        );
      }
      await expect(stops).toHaveCount(0);
      await expect(newest.locator('[data-state="working"]')).toHaveCount(0);
    },
  );
}
