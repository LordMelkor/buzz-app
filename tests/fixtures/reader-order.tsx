import type {
  ComposerAccessoryProps,
  ReaderList,
} from "../../src/features/conversation/contracts";
import type { BundledPlugin } from "../../src/plugins/manager";

declare global {
  interface Window {
    fixtureReaderOrder?: {
      rootId: string;
      ids: string[];
      direction: ReaderList["direction"];
      hold?: string;
      load?: boolean;
    };
  }
}

function ReaderOrderControl({
  threadRootId,
  arrange,
  arranged,
  session,
  channelId,
}: ComposerAccessoryProps) {
  if (!arrange || threadRootId !== window.fixtureReaderOrder?.rootId)
    return null;
  return (
    <>
      <button
        type="button"
        onClick={async () => {
          const request = window.fixtureReaderOrder;
          if (!request || request.rootId !== threadRootId) return;
          if (request.load)
            await session.read(
              [
                {
                  kinds: [9, 40002],
                  "#h": [channelId],
                  ids: request.ids,
                  limit: request.ids.length,
                },
              ],
              { nativeRangeOnly: true },
            );
          arrange(request, request.hold ? { hold: request.hold } : undefined);
        }}
      >
        Apply reader order
      </button>
      {arranged && (
        <button
          type="button"
          onClick={() =>
            arrange(null, { hold: window.fixtureReaderOrder?.ids[0] })
          }
        >
          Restore Buzz order
        </button>
      )}
    </>
  );
}

export const readerOrderFixture: BundledPlugin = {
  manifest: { id: "fixture.reader-order", name: "Reader order", apiVersion: 1 },
  enabledByDefault: false,
  module: {
    inject: ["conversation"],
    apply(ctx) {
      ctx.reflect.get("conversation")?.registerAccessory({
        id: "reader-order",
        title: "Reader order",
        placement: "reader",
        component: ReaderOrderControl,
      });
    },
  },
};
