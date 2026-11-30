import { expect, test } from "vitest";
import { heldReplyTarget } from "./thread-arrangement";

test.each([
  ["unmounted", undefined, { top: 200, offset: undefined }],
  [
    "above",
    { top: 60, bottom: 100, contentTop: 65 },
    { top: 200, offset: undefined },
  ],
  [
    "below",
    { top: 300, bottom: 340, contentTop: 305 },
    { top: 200, offset: undefined },
  ],
  [
    "partly above",
    { top: 60, bottom: 101, contentTop: 65 },
    { top: 65, offset: -47 },
  ],
  [
    "partly below",
    { top: 299, bottom: 340, contentTop: 305 },
    { top: 305, offset: 193 },
  ],
  [
    "visible",
    { top: 150, bottom: 180, contentTop: 155 },
    { top: 155, offset: 43 },
  ],
] as const)("places a held reply that is %s", (_, reply, target) => {
  expect(
    heldReplyTarget({ top: 100, bottom: 300, paddingTop: 12 }, reply),
  ).toEqual(target);
});
