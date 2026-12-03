import { expect, test, vi } from "vitest";
import {
  applyComposeInsert,
  issueInsertToken,
  registerComposeTarget,
  revokeInsertToken,
} from "./composeBridge";

test("an insert lands only in the composer whose click issued its token, once", () => {
  const a = vi.fn();
  const b = vi.fn();
  const stopA = registerComposeTarget(1, a);
  const stopB = registerComposeTarget(2, b);
  const answer = (modId: string, insertToken: string) =>
    applyComposeInsert({ modId, insertToken, text: "Hi", replace: false });

  // Not in answer to a click, or with another mod's token: dropped.
  expect(answer("ai", "made-up")).toBe(false);
  const fromA = issueInsertToken("ai", 1);
  expect(answer("other", fromA)).toBe(false);

  // Run in A, A closes, run twice in B: A's late answer lands nowhere, B's land in B.
  stopA();
  const b1 = issueInsertToken("ai", 2);
  const b2 = issueInsertToken("ai", 2);
  expect(answer("ai", fromA)).toBe(false);
  expect(answer("ai", b1)).toBe(true);
  expect(answer("ai", b1)).toBe(false);
  expect(a).not.toHaveBeenCalled();
  expect(b).toHaveBeenCalledTimes(1);

  // A failed run's token is revoked.
  revokeInsertToken(b2);
  expect(answer("ai", b2)).toBe(false);
  stopB();
});
