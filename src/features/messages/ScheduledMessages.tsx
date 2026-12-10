import { useMemo, type ComponentProps } from "react";
import { useChannelLabels } from "../../bundled/channels/useChannelLabels";
import { channelIcon } from "../channels/channel-icon";
import { MessageLink } from "../conversation/MessageLink";
import { foldMessages } from "../relay/fold";
import { useChannelList } from "../relay/react";
import type { ScheduledSend } from "../relay/scheduled-sends";
import type { ChannelMessage } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import { MessageAttachments, useReaderAttachments } from "./MessageAttachments";
import { MessageMarkdown } from "./MessageMarkdown";
import { useReferenceDirectory } from "./ReferenceText";
import { ScheduledList } from "./ScheduleSend";
import styles from "./ScheduleSend.module.css";

/** Scheduled messages rendered as their conversations will show them: one
 * list for the Scheduled page and the composer's dialog, which passes only
 * its conversation's items. */
export function ScheduledMessages({
  session,
  scope,
  onOpenLink,
  ...list
}: {
  session: RelaySession;
  scope: string | undefined;
  onOpenLink(url: string): boolean;
} & Omit<ComponentProps<typeof ScheduledList>, "place" | "body">) {
  const roster = useChannelList(session.channels);
  // DMs are named by their people, as in the sidebar.
  const { joined: channels } = useChannelLabels(
    roster.channels,
    session.profiles,
    session.names,
  );
  const directory = useReferenceDirectory(session);
  const rows = useMemo(
    () =>
      new Map(
        list.items.flatMap((item) => {
          const row =
            item.message &&
            item.channelId &&
            foldMessages(item.channelId, "", [item.message], {
              includeReplies: true,
            })[0];
          return row ? [[item.id, row] as const] : [];
        }),
      ),
    [list.items],
  );
  const place = (item: ScheduledSend) => {
    const channel = channels.find((entry) => entry.id === item.channelId);
    if (!channel) return undefined;
    const where = channel.name || "Direct message";
    const Icon = channelIcon(channel);
    const query = new URLSearchParams({ channel: channel.id });
    if (item.rootId) {
      query.set("id", item.rootId);
      query.set("thread", item.rootId);
    }
    return (
      <span className={styles.place}>
        <Icon size={12} aria-hidden="true" />
        <MessageLink
          url={
            item.rootId
              ? `buzz://message?${query}`
              : `buzz://channel/${encodeURIComponent(channel.id)}`
          }
          label={item.rootId ? `Thread in ${where}` : where}
          registry={undefined}
          onOpenLink={onOpenLink}
          session={session}
          scope={scope}
          channelPrivate={!!channel.private}
        />
      </span>
    );
  };
  const body = (item: ScheduledSend) => {
    const row = rows.get(item.id);
    return (
      row && (
        <div className="text-body">
          <MessageMarkdown
            row={row}
            directory={directory}
            session={session}
            scope={scope}
            media={session.media}
            onOpenLink={onOpenLink}
          />
        </div>
      )
    );
  };
  const attachments = (item: ScheduledSend) => {
    const row = rows.get(item.id);
    return (
      row && (
        <ScheduledAttachments
          row={row}
          session={session}
          onOpenLink={onOpenLink}
        />
      )
    );
  };
  return (
    <ScheduledList
      {...list}
      place={place}
      body={body}
      attachments={attachments}
    />
  );
}

/** Its files, as its conversation will list them. */
function ScheduledAttachments({
  row,
  session,
  onOpenLink,
}: {
  row: ChannelMessage;
  session: RelaySession;
  onOpenLink(url: string): boolean;
}) {
  const { groups, drawn } = useReaderAttachments(row, undefined, false);
  return (
    <MessageAttachments
      row={row}
      groups={groups}
      drawn={drawn}
      session={session}
      media={(url, size) => session.media(url, size, row.channelId)}
      onOpenLink={onOpenLink}
    />
  );
}
