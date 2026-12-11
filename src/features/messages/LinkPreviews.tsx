import {
  type ReactNode,
  type SyntheticEvent,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { resolveMatch, type Contribution } from "../../plugins/contributions";
import {
  ContributionBoundary,
  contributionKey,
} from "../conversation/ContributionBoundary";
import { LinkDismissContext } from "../conversation/LinkLabelContext";
import type {
  ContributionReader,
  LinkPreviewContent,
  LinkPreviewRenderer,
  LinkPreviewSettings,
  LinkPreviewStatus,
} from "../conversation/contracts";
import { useTargetOpener } from "../conversation/opener";
import { ScrollRow } from "../../shared/design-system/ui/ScrollRow";
import { combineStatuses, linkPreviewStatus } from "./link-preview-status";
import type { PreviewLink } from "./preview-links";
import { briefOf } from "./live-media";
import styles from "./LinkPreviews.module.css";

/** A message previews this many of its links; the rest stay plain links. */
const MAX_PREVIEWS = 5;

const none: readonly Contribution<LinkPreviewRenderer>[] = [];
const noSubscribe = () => () => {};
const noSnapshot = () => none;
const noStatuses = combineStatuses([]);
const noRegistry: ContributionReader<LinkPreviewRenderer> = {
  snapshot: noSnapshot,
  subscribe: noSubscribe,
};

/** The small slot of a preview rail, which clips the card it holds. */
export function RailSlot({
  hidden,
  children,
}: {
  hidden?: boolean | undefined;
  children: ReactNode;
}) {
  return (
    <div hidden={hidden} className={styles.slot} data-rail-slot="small">
      {children}
    </div>
  );
}

/** One card, with the host's opener for targets other than its link. */
function LinkPreviewCard({
  url,
  messageId,
  registry,
  renderer,
  open,
  dismiss,
  report,
}: {
  url: string;
  messageId: string | undefined;
  registry: ContributionReader<LinkPreviewRenderer>;
  renderer: Contribution<LinkPreviewRenderer>;
  open(): boolean;
  dismiss: (() => Promise<void>) | undefined;
  report(content: LinkPreviewContent): void;
}) {
  const opener = useTargetOpener<LinkPreviewRenderer>(registry, renderer);
  const props = {
    url,
    open,
    opener,
    dismiss,
    report,
    ...(renderer.rail ? { size: "small" as const } : {}),
  };
  if (renderer.drafts) {
    const Preview = renderer.component;
    return <Preview {...props} messageId={messageId} />;
  }
  if (messageId === undefined) return null;
  const Preview = renderer.component;
  return <Preview {...props} messageId={messageId} />;
}

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Drawn by the host while a renderer reports `needs-setup`. It passes no
 * message content to the plugin and runs nothing; setup happens in Settings. */
function LinkPreviewSetup({
  url,
  title,
  onOpenSettings,
  onFocusedRemoval,
}: {
  url: string;
  title: string;
  onOpenSettings(): void;
  onFocusedRemoval(): void;
}) {
  const host = hostOf(url);
  const button = useRef<HTMLButtonElement>(null);
  const removed = useRef(onFocusedRemoval);
  removed.current = onFocusedRemoval;
  // Layout cleanup runs while the button is still attached, so it can tell
  // whether a status change is about to take keyboard focus with it.
  useLayoutEffect(() => {
    const node = button.current;
    return () => {
      if (node && node.ownerDocument.activeElement === node) removed.current();
    };
  }, []);
  return (
    <button
      ref={button}
      type="button"
      className={styles.setup}
      onClick={onOpenSettings}
      data-link-preview-setup
    >
      <span className={styles.setupTitle}>Set up {title} for previews</span>{" "}
      <span className={styles.setupDetail}>{host} · Open Settings</span>
    </button>
  );
}

/** Whether a card's wrapper holds anything but hidden elements. */
function draws(card: Element) {
  return [...card.childNodes].some((node) =>
    node instanceof HTMLElement ? !node.hidden : !!node.textContent?.trim(),
  );
}

function shownWithin(element: HTMLElement, root: HTMLElement): boolean {
  if (element.closest("[inert], [aria-hidden='true']")) return false;
  const view = root.ownerDocument.defaultView;
  if (!view) return false;
  const { visibility } = view.getComputedStyle(element);
  if (visibility === "hidden" || visibility === "collapse") return false;
  for (
    let node: HTMLElement | null = element;
    node && node !== root;
    node = node.parentElement
  ) {
    if (node.hidden || view.getComputedStyle(node).display === "none")
      return false;
  }
  return true;
}

export function LinkPreviews({
  links,
  messageId,
  registry,
  onOpenLink,
  settings,
  align = "start",
  attachments,
  list,
  onMedia,
  brief,
  onDrawn,
}: {
  links: readonly PreviewLink[];
  /** Absent for a draft's links, which draw only renderers that set `drafts`. */
  messageId?: string | undefined;
  registry: ContributionReader<LinkPreviewRenderer> | undefined;
  onOpenLink(url: string): boolean;
  /** Plugin Settings cards; without them, renderers that need setup draw no card. */
  settings?: LinkPreviewSettings | undefined;
  /** The edge the cards line up with: a viewer's own message ends at the end. */
  align?: "start" | "end";
  /** The message's file and audio cards, keyed, ahead of its links: what the
   * message carries beyond its text comes first. */
  attachments?: readonly ReactNode[] | undefined;
  /** Makes the rail the row's attachment list, which its action bar and its
   * media tracking find, while it holds attachments. */
  list?: ((node: HTMLDivElement) => () => void) | undefined;
  /** Media events from the attachments' players, plugin ones included. */
  onMedia?: ((event: SyntheticEvent<HTMLDivElement>) => void) | undefined;
  /** The message whose reader pauses these players; see `quietBriefs`. */
  brief?: string | undefined;
  /** Told whether any card draws, for a host that lays out around the row. */
  onDrawn?: ((drawn: boolean) => void) | undefined;
}) {
  const renderers = useSyncExternalStore(
    registry?.subscribe ?? noSubscribe,
    registry?.snapshot ?? noSnapshot,
    registry?.snapshot ?? noSnapshot,
  );
  // Cards whose renderer currently draws nothing; they take no place in the row.
  const [blank, setBlank] = useState("");
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const dismissLink = useContext(LinkDismissContext);
  const matched = links
    .flatMap(({ url, at }) => {
      const renderer = resolveMatch(renderers, url);
      return renderer ? [{ url, at, renderer }] : [];
    })
    // Links, not drawn cards, fill the places, so an empty card never pulls
    // in a later link and the row stays as it first drew.
    .slice(0, MAX_PREVIEWS)
    // The draft shows the card the sent message will, or none: a renderer
    // that skips drafts must not hand its link to a catch-all behind it.
    .filter(({ renderer }) => messageId !== undefined || renderer.drafts);
  const distinct = [...new Set(matched.map(({ renderer }) => renderer))];
  const identity = distinct.map(contributionKey).join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: identity names exactly the registrations in distinct.
  const statuses = useMemo(
    () =>
      registry
        ? combineStatuses(
            distinct.map((renderer) => linkPreviewStatus(registry, renderer)),
          )
        : noStatuses,
    [registry, identity],
  );
  const snapshot = useSyncExternalStore(
    statuses.subscribe,
    statuses.get,
    statuses.get,
  );
  const read = snapshot.split(",");
  const statusOf = new Map(
    distinct.map((renderer, index) => [
      renderer,
      (read[index] ?? "checking") as LinkPreviewStatus,
    ]),
  );
  const sections = distinct.map((renderer) =>
    renderer.settings ? `${renderer.pluginId}/${renderer.settings}` : "",
  );
  const readSettings = () =>
    sections
      .map((section) => (section && settings?.has(section) ? "1" : "0"))
      .join("");
  const available = useSyncExternalStore(
    settings?.subscribe ?? noSubscribe,
    readSettings,
    readSettings,
  );
  const sectionOf = new Map(
    distinct.flatMap((renderer, index) => {
      const section = sections[index];
      return section && available[index] === "1" ? [[renderer, section]] : [];
    }),
  );
  const cards = matched.flatMap(({ url, at, renderer }) => {
    const status = statusOf.get(renderer) ?? "checking";
    if (status === "checking") return [];
    if (status === "needs-setup" && !sectionOf.has(renderer)) return [];
    return [
      { url, at, renderer, status, key: `${contributionKey(renderer)}:${url}` },
    ];
  });
  const [contents, setContents] = useState<
    ReadonlyMap<string, LinkPreviewContent>
  >(() => new Map());
  const reporters = useRef(
    new Map<string, (content: LinkPreviewContent) => void>(),
  );
  const reporter = (id: string) => {
    let report = reporters.current.get(id);
    if (!report) {
      report = (content) =>
        setContents((all) =>
          all.get(id) === content ? all : new Map(all).set(id, content),
        );
      reporters.current.set(id, report);
    }
    return report;
  };
  // Blank cards stay mounted, so a card that draws again is seen at once.
  const blanks = new Set(blank.split("\n"));
  const shown = cards.flatMap(({ key: id, status }) => {
    if (blanks.has(id)) return [];
    const content = status === "ready" ? contents.get(id) : undefined;
    return [{ id, content: content ?? "found" }];
  });
  // Links with nothing to show keep one card between them, and none beside a
  // card that found something. A card still loading hides nothing.
  const found = shown.some(({ content }) => content === "found");
  const firstEmpty = shown.find(({ content }) => content === "empty");
  const hidden = new Set(
    shown
      .filter(
        ({ id, content }) =>
          content === "empty" && (found || id !== firstEmpty?.id),
      )
      .map(({ id }) => id),
  );
  const container = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = container.current;
    if (!root) return;
    const measure = () =>
      setBlank(
        [
          ...root.querySelectorAll<HTMLElement>(
            ":scope > [data-link-preview-card]",
          ),
        ]
          .filter((card) => !draws(card))
          .map((card) => card.dataset.linkPreviewCard)
          .join("\n"),
      );
    measure();
    const observer = new MutationObserver(measure);
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden"],
    });
    return () => observer.disconnect();
  });
  const held = !!attachments?.length;
  const listed = held ? list : undefined;
  const rail = useCallback(
    (node: HTMLDivElement) => {
      container.current = node;
      const release = listed?.(node);
      return () => {
        container.current = null;
        release?.();
      };
    },
    [listed],
  );
  const focusLost = useRef(false);
  // A card that leaves while focused hands focus back here.
  const [guardFocus] = useState(() => (node: HTMLElement | null) => () => {
    if (node?.contains(node.ownerDocument.activeElement))
      focusLost.current = true;
  });
  useLayoutEffect(() => {
    if (!focusLost.current) return;
    focusLost.current = false;
    const root = container.current;
    if (!root) return;
    const active = root.ownerDocument.activeElement;
    if (active && active !== root.ownerDocument.body) return;
    const candidates = [
      ...root.querySelectorAll<HTMLElement>("[data-link-preview-setup]"),
      ...root.querySelectorAll<HTMLElement>(
        "a[href], button:not([disabled]), [tabindex]:not([tabindex='-1'])",
      ),
    ];
    for (const candidate of candidates) {
      if (!shownWithin(candidate, root)) continue;
      candidate.focus({ preventScroll: true });
      if (root.ownerDocument.activeElement === candidate) return;
    }
    root.focus({ preventScroll: true });
  });
  const drawn = held || cards.some(({ key }) => !blanks.has(key));
  useLayoutEffect(() => {
    if (!onDrawn) return;
    onDrawn(drawn);
    return () => onDrawn(false);
  }, [onDrawn, drawn]);
  if (!held && (!registry || !matched.length)) return null;
  const reader = registry ?? noRegistry;
  return (
    <ScrollRow
      ref={rail}
      className={`${styles.rail} ${styles.previews}`}
      role="group"
      aria-label={
        !held
          ? "Link previews"
          : cards.length
            ? "Link previews and attachments"
            : "Attachments"
      }
      tabIndex={-1}
      data-link-previews={cards.length ? "" : undefined}
      data-drawn={drawn ? "" : undefined}
      data-sent={messageId === undefined ? undefined : ""}
      data-align={align}
      data-message-attachments={listed ? true : undefined}
      {...(listed && brief ? { [briefOf]: brief } : {})}
      onPlay={onMedia}
      onPause={onMedia}
      onEnded={onMedia}
      onEmptied={onMedia}
      onError={onMedia}
    >
      {attachments}
      {cards.map(({ url, at, renderer, status, key: cardKey }) => {
        const key = contributionKey(renderer);
        const section = sectionOf.get(renderer);
        if (status === "needs-setup" && settings && section) {
          return (
            <LinkPreviewSetup
              key={`setup:${key}:${url}`}
              url={url}
              title={renderer.title}
              onFocusedRemoval={() => {
                focusLost.current = true;
              }}
              onOpenSettings={() => {
                if (
                  reader.snapshot().includes(renderer) &&
                  settings.has(section)
                )
                  settings.open(section);
              }}
            />
          );
        }
        return (
          // Kept mounted while hidden, so the card goes on reporting.
          <div
            key={cardKey}
            ref={guardFocus}
            className={
              renderer.rail ? `${styles.card} ${styles.slot}` : styles.card
            }
            hidden={blanks.has(cardKey) || hidden.has(cardKey)}
            data-link-preview-card={cardKey}
            data-rail-slot={renderer.rail ? "small" : undefined}
          >
            <ContributionBoundary fallback={null} resetIdentity={key}>
              <LinkPreviewCard
                url={url}
                messageId={messageId}
                registry={reader}
                renderer={renderer}
                open={() =>
                  live.current && reader.snapshot().includes(renderer)
                    ? onOpenLink(url)
                    : false
                }
                dismiss={
                  dismissLink && at !== undefined
                    ? () => dismissLink({ url, at })
                    : undefined
                }
                report={reporter(cardKey)}
              />
            </ContributionBoundary>
          </div>
        );
      })}
    </ScrollRow>
  );
}
