import { test, expect } from "./fixture.mjs";

// Left-side schedule-send flow: disabled until a draft exists, verbed menu
// options, inline scheduled bar above the composer, toast Edit recovery, and
// opening the conversation's scheduled list from the bar.
test.use({ productionBroker: true, scheduledSends: true });

test("scheduling a draft shows the inline bar and recovers via toast Edit", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await page.getByRole("button", { name: "Alpha", exact: true }).click();

  const composer = page.getByRole("textbox", { name: /^Message/ });
  const trigger = page.getByRole("button", { name: "Schedule send" });
  await expect(trigger).toBeDisabled();
  await expect(page.locator("[data-scheduled-bar]")).toBeHidden();

  await composer.click();
  await page.keyboard.type("Remember to cut the beta release before noon");
  await expect(trigger).toBeEnabled();

  await trigger.click();
  await page.getByRole("menuitem", { name: /^Send tomorrow at 9am/ }).click();

  const bar = page.locator("[data-scheduled-bar]");
  await expect(bar).toBeVisible();
  await expect(bar).toContainText("1 scheduled message");
  await expect(trigger).toBeDisabled();

  const editToastButton = page
    .locator("[data-sonner-toast]")
    .getByRole("button", { name: "Edit" });
  await expect(editToastButton).toBeVisible();
  await editToastButton.click();

  await expect(page.getByText(/^Editing message scheduled for /)).toBeVisible();
  await expect(composer).toBeFocused();
  await expect(composer).toContainText(
    "Remember to cut the beta release before noon",
  );
  await expect(bar).toBeHidden();

  await page.keyboard.type(" and ping the release channel");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Scheduled message updated")).toBeVisible();
  await expect(bar).toBeVisible();

  await bar.getByRole("button", { name: "View scheduled messages" }).click();
  const dialog = page.getByRole("dialog", { name: "Scheduled messages" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(
    "Remember to cut the beta release before noon and ping the release channel",
  );
});

test("toast Edit returns to the scheduled message's conversation after switching channels", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await page.getByRole("button", { name: "Alpha", exact: true }).click();

  const composer = page.getByRole("textbox", { name: /^Message/ });
  await composer.click();
  await page.keyboard.type("Follow up tomorrow morning");
  await page.getByRole("button", { name: "Schedule send" }).click();
  await page.getByRole("menuitem", { name: /^Send tomorrow at 9am/ }).click();

  await page.getByRole("button", { name: "Beta", exact: true }).click();
  await expect(page.getByRole("textbox", { name: /Beta/ })).toBeVisible();

  await page
    .locator("[data-sonner-toast]")
    .getByRole("button", { name: "Edit" })
    .click();

  await expect(page.getByText(/^Editing message scheduled for /)).toBeVisible();
  await expect(page.getByRole("textbox", { name: /Alpha/ })).toContainText(
    "Follow up tomorrow morning",
  );
});
