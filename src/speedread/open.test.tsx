import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { MessageDetail, ThreadDetail } from "../lib/tauri";
import { __resetThreadStoreForTests, useThreadStore } from "../store/threadStore";
import { useUiStore } from "../store/uiStore";
import { useCanSpeedRead } from "./open";

const prose = Array.from({ length: 120 }, (_, i) => `word${i}`).join(" ");
const thread = (bodyHtml: string) =>
  ({
    thread: { id: "t1", accountId: "a1" },
    messages: [{ id: "m1", labelIds: ["INBOX"], bodyHtml } as unknown as MessageDetail],
  }) as unknown as ThreadDetail;

beforeEach(() => {
  vi.useFakeTimers();
  __resetThreadStoreForTests();
});
afterEach(() => vi.useRealTimers());

test("works out whether the conversation reads after the render, then answers from the cache", () => {
  const detail = thread(`<p>${prose}</p>`);
  useThreadStore.setState({ details: new Map([["a1:t1", detail]]) });
  useUiStore.setState({ openThread: "a1:t1" });
  const parse = vi.spyOn(DOMParser.prototype, "parseFromString");

  const first = renderHook(() => useCanSpeedRead());
  expect(first.result.current).toBe(false);
  expect(parse).not.toHaveBeenCalled();
  act(() => vi.runAllTimers());
  expect(first.result.current).toBe(true);
  expect(parse).toHaveBeenCalledTimes(1);

  // Opened again: known at once, without another parse.
  const second = renderHook(() => useCanSpeedRead());
  expect(second.result.current).toBe(true);
  expect(parse).toHaveBeenCalledTimes(1);
  parse.mockRestore();
});

test("a conversation that doesn't read stays without the button", () => {
  useThreadStore.setState({ details: new Map([["a1:t1", thread("<p>Short.</p>")]]) });
  useUiStore.setState({ openThread: "a1:t1" });
  const { result } = renderHook(() => useCanSpeedRead());
  act(() => vi.runAllTimers());
  expect(result.current).toBe(false);
});
