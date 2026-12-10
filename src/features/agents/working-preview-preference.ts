import { useSyncExternalStore } from "react";
import type { DeviceSetting } from "../../shared/device-settings";

const preferenceKey = "buzz-channel-preview-working-agents.v1";
const changedEvent = "buzz-channel-preview-working-agents-changed";
let unsavedPreference: boolean | undefined;

/** Device-local choice to list the agents working in a channel in its sidebar
 * activity card. On unless turned off; the row's badge shows them either way. */
export function workingPreviewPreference(): boolean {
  if (unsavedPreference !== undefined) return unsavedPreference;
  try {
    return localStorage.getItem(preferenceKey) !== "off";
  } catch {
    return true;
  }
}
function subscribe(listener: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key !== preferenceKey && event.key !== null) return;
    unsavedPreference = undefined;
    listener();
  };
  window.addEventListener(changedEvent, listener);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(changedEvent, listener);
    window.removeEventListener("storage", storage);
  };
}
export function useWorkingPreviewPreference() {
  const enabled = useSyncExternalStore(subscribe, workingPreviewPreference);
  // Saving the same active choice changes recovery state, not its behavior.
  const unsaved = useSyncExternalStore(
    subscribe,
    () => unsavedPreference !== undefined,
  );
  return { enabled, unsaved };
}
export function setWorkingPreviewPreference(enabled: boolean): void {
  unsavedPreference = enabled;
  try {
    localStorage.setItem(preferenceKey, enabled ? "on" : "off");
    unsavedPreference = undefined;
  } catch {
    // Retain the active choice and its recovery state across settings remounts.
  }
  window.dispatchEvent(new Event(changedEvent));
}

/** Listing working agents in a channel's activity card, as a device setting. */
export const workingPreviewSetting = {
  key: "sidebar.working_agents_in_previews",
  description:
    "Lists the agents working in a channel when you hover its sidebar row, beside its unread mentions and threads.",
  schema: { type: "boolean" },
  read: () => ({
    value: workingPreviewPreference(),
    unsaved:
      unsavedPreference === undefined
        ? null
        : "This choice is active, but could not be saved on this device.",
  }),
  write: (value) => setWorkingPreviewPreference(value as boolean),
  subscribe,
} as const satisfies DeviceSetting;
