import {
  useEffect,
  useEffectEvent,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  TIME_PRESETS,
  dueDateLabel,
  formatDue,
  presetHint,
  shiftedFrom,
  todayDateString,
} from "../../bundled/reminders/model";
import type {
  ScheduledSend,
  ScheduledSendReason,
  ScheduledSends,
} from "../relay/scheduled-sends";
import { writeClipboardText } from "../../shared/clipboard";
import {
  ClockIcon,
  ClockUpIcon,
  DotsThreeIcon,
} from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import { Field } from "../../shared/design-system/ui/Field";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Input } from "../../shared/design-system/ui/Input";
import {
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuSection,
  MenuTrailing,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import type { RelaySession } from "../relay/session";
import { CollapsibleMessage } from "./CollapsibleMessage";
import { ScheduledMessages } from "./ScheduledMessages";
import styles from "./ScheduleSend.module.css";

const nowSeconds = () => Math.floor(Date.now() / 1000);
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Local `YYYY-MM-DD` and `HH:MM` for a time, for the native inputs. */
function localParts(at: number) {
  const date = new Date(at * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return {
    date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
  };
}

/** A local date and time in unix seconds, inside `(now, now + maxAhead]`. */
function parseWithin(date: string, time: string, maxAhead: number) {
  if (!date || !time) return null;
  const at = Math.floor(new Date(`${date}T${time}`).getTime() / 1000);
  const now = nowSeconds();
  return Number.isNaN(at) || at <= now || at > now + maxAhead ? null : at;
}

/** Choose a local date and time within the community's limit. */
export function ScheduleTimeDialog({
  title,
  confirmLabel,
  initial,
  maxAhead,
  close,
  confirm,
}: {
  title: string;
  confirmLabel: string;
  initial?: number;
  maxAhead: number;
  close(): void;
  confirm(at: number): Promise<void>;
}) {
  const start = localParts(initial ?? nowSeconds() + 3600);
  const [date, setDate] = useState(start.date);
  const [time, setTime] = useState(start.time);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const parsed = parseWithin(date, time, maxAhead);
  // Untouched fields keep the exact initial time, not its minute.
  const at =
    parsed !== null &&
    initial !== undefined &&
    date === start.date &&
    time === start.time &&
    initial <= nowSeconds() + maxAhead
      ? initial
      : parsed;
  const days = Math.floor(maxAhead / 86_400);
  const submit = async () => {
    if (at === null || pending) return;
    setPending(true);
    setError(undefined);
    try {
      await confirm(at);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setPending(false);
    }
  };
  return (
    <Dialog
      size="compact"
      open
      dismissOnOutsideClick={false}
      onOpenChange={(open) => !open && close()}
      preventClose={pending}
      title={title}
      description={`Times are in your time zone (${zone()}).`}
      actions={
        <>
          <Button disabled={pending} onClick={close}>
            Cancel
          </Button>
          <Button
            variant="prominent"
            loading={pending}
            disabled={pending || at === null}
            onClick={() => void submit()}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <form
        className={styles.form}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className={styles.custom}>
          <Field label="Date">
            <Input
              type="date"
              min={todayDateString()}
              max={localParts(nowSeconds() + maxAhead).date}
              value={date}
              disabled={pending}
              onChange={(event) => setDate(event.target.value)}
            />
          </Field>
          <Field label="Time">
            <Input
              type="time"
              value={time}
              disabled={pending}
              onChange={(event) => setTime(event.target.value)}
            />
          </Field>
        </div>
        {at === null && (
          <p role="status" className="text-body-sm text-subtle">
            Choose a time in the future, within {days} days.
          </p>
        )}
        {at !== null && shiftedFrom(time, at) && (
          <p role="status" className="text-body-sm text-subtle">
            That time is skipped by daylight saving. The message will be
            scheduled for {formatDue(at)}.
          </p>
        )}
        {error && (
          <p role="alert" className="text-body text-subtle">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}

export function useScheduled(scheduled: ScheduledSends) {
  return useSyncExternalStore(scheduled.subscribe, scheduled.snapshot);
}

/** The first read of a session's schedules happens once, on demand. */
const loaded = new WeakSet<ScheduledSends>();

const REASONS: Record<ScheduledSendReason, string> = {
  not_permitted: "You can no longer post in this conversation.",
  restricted: "You were timed out when it was due.",
  archived: "The conversation was archived.",
  attachment: "An attachment was no longer available.",
  rejected: "The community refused it.",
  banned: "You were banned from this community.",
  disconnected: "Your access to this community ended.",
  channel_deleted: "The conversation was deleted.",
};

/** Still to send, or ended without sending and not yet recovered. */
export function needsAttention(item: ScheduledSend) {
  return (
    (["pending", "overdue", "failed", "missed"].includes(item.state) ||
      (item.state === "unknown" && !!item.message)) &&
    !item.recovered
  );
}

/** Soonest first; those without a send time last. */
export function bySendTime(a: ScheduledSend, b: ScheduledSend) {
  return (
    (a.sendAt ?? Number.MAX_SAFE_INTEGER) -
      (b.sendAt ?? Number.MAX_SAFE_INTEGER) || b.createdAt - a.createdAt
  );
}

/** Rows already in send order, under their local day ("Today", "Friday"). */
function byDay(items: ScheduledSend[], now: number) {
  const groups: { day: string; items: ScheduledSend[] }[] = [];
  for (const item of items) {
    const day =
      item.sendAt === undefined
        ? "No send time"
        : dueDateLabel(item.sendAt, now).replace(/ at .*$/, "");
    const last = groups.at(-1);
    if (last?.day === day) last.items.push(item);
    else groups.push({ day, items: [item] });
  }
  return groups;
}

function outcome(item: ScheduledSend, now: number) {
  switch (item.state) {
    case "pending":
      if (item.sendAt === undefined) return "Scheduled";
      if (item.sendAt <= now) return "Sending now…";
      return `Sends at ${new Date(item.sendAt * 1000).toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
      })}`;
    case "overdue":
      return "Sending… The community hasn't reported the result yet.";
    case "sent":
      return "Sent";
    case "missed":
      return "Not sent: the community couldn't send it on time.";
    case "failed":
      return `Not sent. ${item.reason ? REASONS[item.reason] : ""}`.trim();
    case "cancelled":
      return item.byRelay
        ? `Cancelled. ${item.reason ? REASONS[item.reason] : ""}`.trim()
        : "Cancelled";
    case "unknown":
      return "Ended. The community no longer reports the result.";
  }
}

/** Prefix a reminder time preset so every menu item reads as a send action. */
function schedulePresetLabel(label: string) {
  return label ? `Send ${label[0]?.toLowerCase() ?? ""}${label.slice(1)}` : "";
}

function conversationSchedules(
  schedules: readonly ScheduledSend[],
  channelId: string,
  rootId?: string,
) {
  return schedules
    .filter(
      (item) =>
        item.channelId === channelId &&
        (rootId ? item.rootId === rootId : !item.rootId),
    )
    .sort(bySendTime);
}

/**
 * The schedule-send trigger in the composer toolbar: preset times or a custom
 * one, each clearly framed as sending the current draft.
 */
export function ScheduleSend({
  scheduled,
  channelId,
  rootId,
  disabled,
  onSchedule,
}: {
  scheduled: ScheduledSends;
  channelId: string;
  rootId?: string;
  /** Scheduling the current draft is not possible right now. */
  disabled: boolean;
  onSchedule(at: number): void;
}) {
  const state = useScheduled(scheduled);
  const [custom, setCustom] = useState(false);
  const { limits } = scheduled;
  const [, tick] = useState(0);
  const here = conversationSchedules(state.schedules, channelId, rootId);
  const accepting = scheduled.limits.accepting;
  useEffect(() => {
    if (!loaded.has(scheduled)) {
      loaded.add(scheduled);
      void scheduled.refresh();
      return;
    }
    if (channelId && !scheduled.limits.accepting) void scheduled.refresh();
  }, [scheduled, channelId]);
  useEffect(() => {
    if (accepting) return;
    const onFocus = () => void scheduled.refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") void scheduled.refresh();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [scheduled, accepting]);
  // Fallback poll a minute after a message here is due, then on each minute
  // after that until its release window has passed, in case a live status
  // frame is missed. The times follow from the rows, so re-renders never
  // postpone one.
  const at = nowSeconds();
  const next = here.reduce((soonest, item) => {
    if (
      (item.state !== "pending" && item.state !== "overdue") ||
      item.sendAt === undefined
    )
      return soonest;
    const due = item.sendAt + 60;
    const read = at < due ? due : due + 60 * (Math.floor((at - due) / 60) + 1);
    return read <= due + scheduled.limits.window
      ? Math.min(soonest, read)
      : soonest;
  }, Number.POSITIVE_INFINITY);
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const delay = Math.min(
      Math.max((next - nowSeconds()) * 1000, 1000),
      2 ** 31 - 1,
    );
    const timer = setTimeout(() => {
      tick((value) => value + 1);
      void scheduled.refresh();
    }, delay);
    return () => clearTimeout(timer);
  }, [next, scheduled]);
  const pendingCount = state.schedules.filter(
    (item) => item.state === "pending",
  ).length;
  const full = pendingCount >= limits.maxPending;
  const now = nowSeconds();
  const presets = TIME_PRESETS.flatMap((preset) => {
    const presetAt = preset.at();
    return presetAt <= now + limits.maxAhead ? [{ preset, at: presetAt }] : [];
  });
  const blocked = !limits.accepting
    ? "Scheduling is turned off in this community right now."
    : full
      ? `You have the most scheduled messages this community allows (${limits.maxPending}).`
      : undefined;
  const cannotSchedule = disabled || !!blocked;
  return (
    <>
      <span className={styles.divider} aria-hidden="true" />
      <MenuRoot>
        <MenuTrigger
          disabled={cannotSchedule}
          render={
            <IconButton
              size="sm"
              aria-label="Schedule send"
              title={blocked ?? "Schedule send"}
              focusableWhenDisabled={!!blocked || undefined}
              icon={<ClockUpIcon size={16} />}
            />
          }
        />
        <MenuPopup align="start">
          <MenuGroup>
            <MenuGroupLabel>Schedule send</MenuGroupLabel>
            {presets.map(({ preset, at: presetAt }) => (
              <MenuItem
                key={preset.label}
                disabled={cannotSchedule}
                onClick={() => onSchedule(preset.at())}
              >
                {schedulePresetLabel(preset.label)}
                <MenuTrailing>{presetHint(presetAt, now)}</MenuTrailing>
              </MenuItem>
            ))}
            <MenuItem disabled={cannotSchedule} onClick={() => setCustom(true)}>
              Send at custom time…
            </MenuItem>
          </MenuGroup>
        </MenuPopup>
      </MenuRoot>
      {custom && (
        <ScheduleTimeDialog
          title="Schedule send"
          confirmLabel="Schedule send"
          maxAhead={limits.maxAhead}
          close={() => setCustom(false)}
          confirm={async (scheduledAt) => {
            setCustom(false);
            onSchedule(scheduledAt);
          }}
        />
      )}
    </>
  );
}

/**
 * Compact line above the composer when this conversation has pending or
 * attention-needing scheduled messages, with a direct trigger to view them.
 */
export function ComposerScheduledBar({
  scheduled,
  channelId,
  rootId,
  notify,
  session,
  scope,
  onOpenLink,
}: {
  scheduled: ScheduledSends;
  session: RelaySession;
  scope: string;
  onOpenLink(url: string): boolean;
  channelId: string;
  rootId?: string;
  notify(title: string): void;
}) {
  const state = useScheduled(scheduled);
  const [open, setOpen] = useState(false);
  const here = conversationSchedules(state.schedules, channelId, rootId);
  const visible = here.filter(needsAttention);
  if (!visible.length && !open) return null;
  const nextPending = visible.find(
    (item) => item.state === "pending" && item.sendAt !== undefined,
  );
  const countLabel =
    visible.length === 1
      ? "1 scheduled message"
      : `${visible.length} scheduled messages`;
  const summary = nextPending?.sendAt
    ? `${countLabel} · ${visible.length === 1 ? "Sends" : "Next"} ${formatDue(nextPending.sendAt)}`
    : countLabel;
  const openList = () => {
    setOpen(true);
    void scheduled.refresh();
  };
  return (
    <>
      {visible.length > 0 && (
        <div className={`${styles.bar} text-caption`} data-scheduled-bar="">
          <ClockIcon size={12} aria-hidden="true" />
          <span className={styles.barText}>{summary}</span>
          <Button
            type="button"
            variant="link"
            size="caption"
            aria-label="View scheduled messages"
            onClick={openList}
          >
            View
          </Button>
        </div>
      )}
      {open && (
        <Dialog
          open
          onOpenChange={(nextOpen) => {
            setOpen(nextOpen);
            if (nextOpen) void scheduled.refresh();
          }}
          title="Scheduled messages"
          description="Only you can see these until they're sent."
        >
          {state.error && (
            <p role="alert" className="text-body-sm text-subtle">
              {state.error}
            </p>
          )}
          <ScheduledMessages
            session={session}
            scope={scope}
            onOpenLink={(url) => {
              const opened = onOpenLink(url);
              if (opened) setOpen(false);
              return opened;
            }}
            // Sent and cancelled are final. Others stay, even mid-retry, so a
            // failed retry can still show its error.
            items={here.filter(
              (item) => item.state !== "sent" && item.state !== "cancelled",
            )}
            scheduled={scheduled}
            unavailable={state.unavailable === true}
            loading={state.status === "loading"}
            empty="No scheduled messages here."
            notify={notify}
            edit={(item) => {
              setOpen(false);
              requestScheduledEdit(item);
            }}
          />
        </Dialog>
      )}
    </>
  );
}

let editRequest: ScheduledSend | undefined;
const editListeners = new Set<() => void>();
/** How long a request waits for its conversation's composer to mount. */
const EDIT_REQUEST_MS = 5_000;

/** Asks the composer of the message's conversation to load it for editing.
 * A request no composer takes soon is dropped, so it never takes over a
 * composer opened later. */
export function requestScheduledEdit(item: ScheduledSend) {
  editRequest = item;
  for (const listener of editListeners) listener();
  if (editRequest === item)
    setTimeout(() => {
      if (editRequest === item) editRequest = undefined;
    }, EDIT_REQUEST_MS);
}

/** The composer for this conversation takes a waiting edit request, now or
 * once it mounts. */
export function useScheduledEditRequest(
  channelId: string,
  rootId: string | undefined,
  start: (item: ScheduledSend) => void,
) {
  const take = useEffectEvent(() => {
    const item = editRequest;
    if (!item || item.channelId !== channelId || item.rootId !== rootId) return;
    editRequest = undefined;
    start(item);
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: A composer that moves to the requested conversation takes its edit.
  useEffect(() => {
    const listener = () => take();
    listener();
    editListeners.add(listener);
    return () => {
      editListeners.delete(listener);
    };
  }, [channelId, rootId]);
}

/** Rows in send order, grouped under their local day. */
export function ScheduledList({
  items,
  scheduled,
  unavailable,
  loading,
  empty,
  notify,
  place,
  body,
  attachments,
  open,
  edit,
}: {
  items: ScheduledSend[];
  scheduled: ScheduledSends;
  unavailable: boolean;
  loading: boolean;
  empty: string;
  notify(title: string): void;
  /** Where each row goes, when the list spans conversations. */
  place?(item: ScheduledSend): ReactNode;
  /** The message as a conversation shows it; plain text without it. */
  body?(item: ScheduledSend): ReactNode;
  /** Its files, below the message rather than inside its collapse. */
  attachments?(item: ScheduledSend): ReactNode;
  open?(item: ScheduledSend): void;
  /** Loads the message into its conversation's composer. */
  edit(item: ScheduledSend): void;
}) {
  if (!items.length)
    return (
      <p className="text-body text-subtle">
        {loading ? "Loading scheduled messages…" : empty}
      </p>
    );
  return (
    <div className={styles.groups}>
      {byDay(items, nowSeconds()).map(({ day, items }) => (
        <section key={day}>
          <InlineHeader title={day} />
          <ul className={styles.list}>
            {items.map((item) => (
              <ScheduledRow
                key={item.id}
                item={item}
                scheduled={scheduled}
                unavailable={unavailable}
                notify={notify}
                place={place?.(item)}
                body={body?.(item)}
                attachments={attachments?.(item)}
                {...(open ? { open: () => open(item) } : {})}
                edit={() => edit(item)}
              />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function ScheduledRow({
  item,
  scheduled,
  unavailable,
  notify,
  place,
  body,
  attachments,
  open,
  edit,
}: {
  item: ScheduledSend;
  scheduled: ScheduledSends;
  unavailable: boolean;
  notify(title: string): void;
  place?: ReactNode;
  body?: ReactNode;
  attachments?: ReactNode;
  open?(): void;
  edit(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [picking, setPicking] = useState<"reschedule" | "again">();
  const now = nowSeconds();
  const { accepting } = scheduled.limits;
  const run = async (action: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      if (done) notify(done);
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const text = item.message?.content;
  const pending = item.state === "pending" && !item.unconfirmed;
  // The relay decides whether one past due, or of unknown outcome, still holds.
  // Without a valid NIP-SL descriptor, no kind:30360 (including cancel) may be sent.
  const cancellable =
    !unavailable &&
    (pending ||
      ((item.state === "overdue" || item.state === "unknown") &&
        !item.unconfirmed));
  const recoverable =
    accepting &&
    (item.state === "failed" ||
      item.state === "missed" ||
      item.state === "unknown") &&
    !item.recovered &&
    !!text;
  return (
    <li className={styles.row} aria-busy={busy || undefined}>
      <CollapsibleMessage>
        {text === undefined ? (
          <p className={`text-body ${styles.preview}`}>
            Message text is no longer available.
          </p>
        ) : (
          (body ?? <p className={`text-body ${styles.preview}`}>{text}</p>)
        )}
      </CollapsibleMessage>
      {attachments}
      {/* Only the outcome is live: a DM's place changes as names load. */}
      <p className={`text-caption text-subtle ${styles.status}`}>
        {place && (
          <>
            {place}
            {" · "}
          </>
        )}
        <span role="status">
          {item.unconfirmed
            ? "Checking whether your last change was saved…"
            : outcome(item, now)}
        </span>
      </p>
      {(cancellable || recoverable || text || open) && (
        <div className={styles.more}>
          <MenuRoot>
            <MenuTrigger
              disabled={busy}
              render={
                <IconButton
                  size="sm"
                  aria-label="Message actions"
                  title="Message actions"
                  icon={<DotsThreeIcon size={16} />}
                />
              }
            />
            <MenuPopup align="end">
              <MenuSection>
                {open && <MenuItem onClick={open}>Open conversation</MenuItem>}
                {pending && accepting && (
                  <>
                    {item.message && <MenuItem onClick={edit}>Edit</MenuItem>}
                    <MenuItem onClick={() => setPicking("reschedule")}>
                      Reschedule
                    </MenuItem>
                    <MenuItem
                      onClick={() =>
                        void run(
                          () => scheduled.sendNow(item.id),
                          "Sending now",
                        )
                      }
                    >
                      Send now
                    </MenuItem>
                  </>
                )}
                {recoverable && (
                  <>
                    <MenuItem onClick={() => setPicking("again")}>
                      Schedule again
                    </MenuItem>
                    <MenuItem
                      onClick={() =>
                        void run(
                          () => scheduled.scheduleAgain(item.id, nowSeconds()),
                          "Sending now",
                        )
                      }
                    >
                      Send now
                    </MenuItem>
                  </>
                )}
                {text && !pending && (
                  <MenuItem
                    onClick={() =>
                      void run(() => writeClipboardText(text), "Copied")
                    }
                  >
                    Copy text
                  </MenuItem>
                )}
              </MenuSection>
              {cancellable && (
                <MenuSection>
                  <MenuItem
                    tone="danger"
                    onClick={() =>
                      void run(
                        () => scheduled.cancel(item.id),
                        "Scheduled message cancelled",
                      )
                    }
                  >
                    Cancel scheduled message
                  </MenuItem>
                </MenuSection>
              )}
            </MenuPopup>
          </MenuRoot>
        </div>
      )}
      {error && (
        <p role="alert" className="text-body-sm text-subtle">
          {error}
        </p>
      )}
      {picking && (
        <ScheduleTimeDialog
          title={picking === "again" ? "Schedule again" : "Reschedule"}
          confirmLabel={picking === "again" ? "Schedule" : "Reschedule"}
          {...(item.sendAt !== undefined && item.sendAt > now
            ? { initial: item.sendAt }
            : {})}
          maxAhead={scheduled.limits.maxAhead}
          close={() => setPicking(undefined)}
          confirm={async (at) => {
            if (picking === "again") await scheduled.scheduleAgain(item.id, at);
            else await scheduled.reschedule(item.id, at);
            setPicking(undefined);
            notify(`Scheduled for ${formatDue(at)}`);
          }}
        />
      )}
    </li>
  );
}
