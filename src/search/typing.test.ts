import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { afterTyping, consumeTyping, flushTyping, markTyping, TYPING_PAUSE_MS } from "./typing";

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));
afterEach(() => {
  flushTyping();
  vi.useRealTimers();
});

test("a change is typed only right after a keystroke, and only once", () => {
  expect(consumeTyping()).toBe(false);
  markTyping();
  expect(consumeTyping()).toBe(true);
  expect(consumeTyping()).toBe(false);
  markTyping();
  vi.advanceTimersByTime(500);
  expect(consumeTyping()).toBe(false);
});

test("the search waits out the pause, a cancel drops it, and flushing runs it now", () => {
  const run = vi.fn();
  afterTyping(run);
  vi.advanceTimersByTime(TYPING_PAUSE_MS - 1);
  expect(run).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(run).toHaveBeenCalledOnce();

  const cancelled = vi.fn();
  afterTyping(cancelled)();
  vi.advanceTimersByTime(1000);
  expect(cancelled).not.toHaveBeenCalled();

  const flushed = vi.fn();
  afterTyping(flushed);
  flushTyping();
  expect(flushed).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1000);
  expect(flushed).toHaveBeenCalledOnce();
});
