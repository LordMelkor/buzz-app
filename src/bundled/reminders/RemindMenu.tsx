import { useSyncExternalStore } from "react";
import type { ChannelMessage } from "../../features/relay/contracts";
import type { Reminders } from "../../features/relay/reminders";
import type { RelaySession } from "../../features/relay/session";
import { messagePreview } from "../../features/notifications/content";
import { AlarmIcon } from "../../shared/design-system/icons/index";
import {
  MenuIcon,
  MenuItem,
  MenuSubmenu,
  MenuSubmenuPopup,
  MenuSubmenuTrigger,
  MenuTrailing,
} from "../../shared/design-system/ui/Menu";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { TIME_PRESETS, nowSeconds, presetHint } from "./model";

/** Messages with a save still in flight, per reminder store. The menu closes on
 * choice, so without this a reopened menu could save the same message twice.
 * Open menus subscribe, so the trigger comes back when a save settles. */
type Saving = { ids: Set<string>; listeners: Set<() => void> };
const saving = new WeakMap<Reminders, Saving>();
const noSaving: Saving = { ids: new Set(), listeners: new Set() };
function savingFor(reminders: Reminders | undefined) {
  if (!reminders) return noSaving;
  const entry = saving.get(reminders) ?? {
    ids: new Set(),
    listeners: new Set(),
  };
  saving.set(reminders, entry);
  return entry;
}
function setSaving(entry: Saving, id: string, active: boolean) {
  if (active) entry.ids.add(id);
  else entry.ids.delete(id);
  for (const listener of entry.listeners) listener();
}

/** "Remind me" for one message: a submenu of preset times, saved on choice. */
export function RemindMenu({
  message,
  session,
}: {
  message: ChannelMessage;
  session: RelaySession;
}) {
  const notify = useToastNotification();
  const reminders = session.reminders;
  const entry = savingFor(reminders);
  const pending = useSyncExternalStore(
    (listener) => {
      entry.listeners.add(listener);
      return () => entry.listeners.delete(listener);
    },
    () => entry.ids.has(message.id),
  );
  if (!reminders) return null;
  const now = nowSeconds();
  const remind = (at: number) => {
    if (entry.ids.has(message.id)) return;
    setSaving(entry, message.id, true);
    // The menu closes on choice, so a toast reports the outcome.
    void reminders
      .create(
        {
          eventId: message.id,
          channelId: message.channelId,
          preview: messagePreview(message.content),
          authorPubkey: message.authorId,
        },
        at,
      )
      .then(
        () =>
          notify(`Reminder set for ${presetHint(at, nowSeconds())}`, "success"),
        () => notify("The reminder could not be saved. Try again.", "error"),
      )
      .finally(() => setSaving(entry, message.id, false));
  };
  return (
    <MenuSubmenu>
      <MenuSubmenuTrigger disabled={pending}>
        <MenuIcon>
          <AlarmIcon size={16} aria-hidden="true" />
        </MenuIcon>
        Remind me
      </MenuSubmenuTrigger>
      <MenuSubmenuPopup aria-label="Remind me">
        {TIME_PRESETS.map((preset) => {
          // Save the time shown; recompute only if it has already passed.
          const at = preset.at();
          return (
            <MenuItem
              key={preset.label}
              onClick={() => remind(at > nowSeconds() ? at : preset.at())}
            >
              {preset.label}
              <MenuTrailing>{presetHint(at, now)}</MenuTrailing>
            </MenuItem>
          );
        })}
      </MenuSubmenuPopup>
    </MenuSubmenu>
  );
}
