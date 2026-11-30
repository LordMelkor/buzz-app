import type { ComposerAccessoryProps } from "../../src/features/conversation/contracts";
import type { BundledPlugin } from "../../src/plugins/manager";

declare global {
  interface Window {
    fixtureReaderOrder?: { rootId: string; ids: string[] };
  }
}

function ReaderOrderControl({ threadRootId, arrange }: ComposerAccessoryProps) {
  if (!arrange || threadRootId !== window.fixtureReaderOrder?.rootId)
    return null;
  return (
    <button
      type="button"
      onClick={() => {
        const request = window.fixtureReaderOrder;
        if (request && request.rootId === threadRootId) arrange(request.ids);
      }}
    >
      Apply reader order
    </button>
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
