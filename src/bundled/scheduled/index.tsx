import type { PluginModule } from "../../plugins/api";
import { needsAttention } from "../../features/messages/ScheduleSend";
import type { ScheduledSends } from "../../features/relay/scheduled-sends";
import { ScheduledBadge, ScheduledPage } from "./ScheduledPage";

export const inject = ["pages", "relay", "navigation"];

/** Every scheduled message in the community, listed in the sidebar while
 * there is one to show. The page itself stays, for an open page, a reload
 * before the first read, and Back. */
export const apply: PluginModule["apply"] = (ctx) => {
  const { relay, navigation } = ctx;
  const page = {
    id: "scheduled",
    title: "Scheduled",
    layout: "workspace",
    badge: () => <ScheduledBadge relay={relay} />,
    component: () => <ScheduledPage relay={relay} navigator={navigation} />,
  } as const;
  ctx.effect(() => {
    let bound: ScheduledSends | undefined;
    let unbind: (() => void) | undefined;
    let remove: (() => void) | undefined;
    let listed: boolean | undefined;
    const show = () => {
      const visible = !!bound?.snapshot().schedules.some(needsAttention);
      if (visible === listed) return;
      remove?.();
      remove = ctx.pages.register({ ...page, primary: visible });
      listed = visible;
    };
    const bind = () => {
      const connection = relay.snapshot();
      const next =
        connection.status === "ready"
          ? connection.session.scheduledSends
          : undefined;
      if (next !== bound) {
        unbind?.();
        bound = next;
        unbind = next?.subscribe(show);
        void next?.refresh();
      }
      show();
    };
    bind();
    const stop = relay.subscribe(bind);
    return () => {
      stop();
      unbind?.();
      remove?.();
    };
  });
};
