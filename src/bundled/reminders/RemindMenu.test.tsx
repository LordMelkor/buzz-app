// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, assert, expect, it, vi } from "vitest";
import type { ChannelMessage } from "../../features/relay/contracts";
import { eventDto } from "../../features/relay/events";
import { foldMessages } from "../../features/relay/fold";
import type { RelaySession } from "../../features/relay/session";
import { keypair, signed } from "../../features/relay/testing";
import { MenuPopup, MenuRoot } from "../../shared/design-system/ui/Menu";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { RemindMenu } from "./RemindMenu";
import { nowSeconds } from "./model";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const message = (content: string) =>
  ({ id: "m", channelId: "c", authorId: "a", content }) as ChannelMessage;

/** Opens the message menu's Remind me submenu and chooses `preset`. */
async function remind(
  target: ChannelMessage,
  create: (...args: unknown[]) => Promise<void>,
  preset = "In 1 hour",
  beforeChoosing?: () => void,
) {
  const session = { reminders: { create } } as unknown as RelaySession;
  render(
    <ToastProvider>
      <MenuRoot open>
        <MenuPopup>
          <RemindMenu message={target} session={session} />
        </MenuPopup>
      </MenuRoot>
    </ToastProvider>,
  );
  const trigger = screen.getByRole("menuitem", { name: "Remind me" });
  act(() => trigger.focus());
  fireEvent.keyDown(trigger, { key: "ArrowRight" });
  const times = await screen.findByRole("menu", { name: "Remind me" });
  beforeChoosing?.();
  fireEvent.click(
    within(times).getByRole("menuitem", { name: new RegExp(`^${preset}`) }),
  );
}

async function savedPreview(target: ChannelMessage) {
  const create = vi.fn(async () => {});
  await remind(target, create);
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  const [{ preview }] = create.mock.calls[0] as unknown as [
    { preview: string },
  ];
  // No lone surrogate, which the native bridge's JSON parser rejects.
  expect(() => encodeURIComponent(preview)).not.toThrow();
  return preview;
}

it("saves the chosen preset for the message, with no note, and confirms", async () => {
  const create = vi.fn(async () => {});
  const before = nowSeconds();
  await remind(message("Review release"), create, "In 1 hour");
  expect(create).toHaveBeenCalledExactlyOnceWith(
    {
      eventId: "m",
      channelId: "c",
      authorPubkey: "a",
      preview: "Review release",
    },
    expect.any(Number),
  );
  const [, at] = create.mock.calls[0] as unknown as [unknown, number];
  expect(at - before).toBeGreaterThanOrEqual(3600);
  expect(at - before).toBeLessThanOrEqual(3602);
  expect(await screen.findByText(/^Reminder set for /)).toBeVisible();
});

it("ignores a second pick for the same message while the first save is in flight", async () => {
  let settle!: () => void;
  const create = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
  );
  const session = { reminders: { create } } as unknown as RelaySession;
  const open = () =>
    render(
      <ToastProvider>
        <MenuRoot open>
          <MenuPopup>
            <RemindMenu message={message("Review release")} session={session} />
          </MenuPopup>
        </MenuRoot>
      </ToastProvider>,
    );
  const pick = async () => {
    const trigger = screen.getByRole("menuitem", { name: "Remind me" });
    act(() => trigger.focus());
    fireEvent.keyDown(trigger, { key: "ArrowRight" });
    const times = await screen.findByRole("menu", { name: "Remind me" });
    fireEvent.click(
      within(times).getByRole("menuitem", { name: /^In 1 hour/ }),
    );
  };
  open();
  await pick();
  cleanup();
  // Reopened while the save is slow: the item is unavailable.
  open();
  expect(screen.getByRole("menuitem", { name: "Remind me" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  // Settling while that menu is open brings the item back in place.
  await act(async () => settle());
  expect(create).toHaveBeenCalledOnce();
  expect(
    screen.getByRole("menuitem", { name: "Remind me" }),
  ).not.toHaveAttribute("aria-disabled", "true");
  await pick();
  expect(create).toHaveBeenCalledTimes(2);
});

it("saves the time the menu showed, even after the clock passes midnight", async () => {
  vi.useFakeTimers({
    toFake: ["Date"],
    now: new Date(2030, 5, 19, 23, 59, 30),
  });
  const create = vi.fn(async () => {});
  await remind(message("Review release"), create, "Tomorrow at 9am", () =>
    vi.setSystemTime(new Date(2030, 5, 20, 0, 0, 30)),
  );
  const [, at] = create.mock.calls[0] as unknown as [unknown, number];
  expect(new Date(at * 1000)).toEqual(new Date(2030, 5, 20, 9, 0));
});

it("says so when the reminder can't be saved", async () => {
  await remind(
    message("Review release"),
    vi.fn(async () => {
      throw new Error("offline");
    }),
  );
  expect(
    await screen.findByText("The reminder could not be saved. Try again."),
  ).toBeVisible();
});

it("redacts spoilers before handing the preview to reminder storage", async () => {
  expect(await savedPreview(message("The answer is ||Rosebud||"))).toBe(
    "The answer is [Spoiler]",
  );
});

it("saves a preview that never splits an emoji at the cap", async () => {
  // The emoji straddle UTF-16 unit 280, which a unit-based cut would halve.
  const preview = await savedPreview(message(`x${"😀".repeat(150)}`));
  expect(preview.startsWith(`x${"😀".repeat(100)}`)).toBe(true);
});

it("saves a well-formed preview when an emoji lands on the source cut after a stripped link", async () => {
  const link = `[a](https://example.com/${"x".repeat(4000)})`;
  const content = `${link}${" ".repeat(4095 - link.length)}😀`;
  expect(await savedPreview(message(content))).toBe("a");
});

it("saves a well-formed preview from a signed agent message holding a lone surrogate", async () => {
  // The signed wire text is well formed; its JSON body escapes a lone half
  // emoji, which decoding turns into real message text.
  const key = keypair();
  const wire = eventDto(
    JSON.parse(
      JSON.stringify(
        signed(key, {
          kind: 40002,
          tags: [["h", "room"]],
          content: JSON.stringify({ content: "a \ud83d" }),
        }),
      ),
    ),
  );
  const [folded] = foldMessages("room", key.pubkey, [wire]);
  assert(folded);
  expect(folded.content).toBe("a \ud83d");
  expect(await savedPreview(folded)).toBe("a �");
});
