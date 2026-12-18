import { emit, listen } from "@tauri-apps/api/event";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { act, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { expect, test, vi } from "vitest";
import AppRoot from "../App";
import { useComposeStore } from "../compose/composeStore";
import { SAVE_DRAFTS_EVENT, SAVED_DRAFTS_EVENT } from "../lib/tauri";

let finishLoading!: () => void;
vi.mock("./ThreadWindow", async () => {
  await new Promise<void>((resolve) => (finishLoading = resolve));
  return {
    ThreadWindow() {
      throw new Error("Conversation failed to render");
    },
  };
});

test("a loading or failed conversation still answers saves and checks any remaining draft", async () => {
  window.history.replaceState(null, "", "/?window=thread&account=a1&thread=t1");
  mockWindows("thread-1");
  mockIPC(
    (cmd) => {
      if (cmd === "save_draft") throw { code: "offline", message: "No connection." };
    },
    { shouldMockEvents: true },
  );
  const replies: unknown[] = [];
  await listen(SAVED_DRAFTS_EVENT, (event) => replies.push(event.payload));
  render(
    <StrictMode>
      <AppRoot />
    </StrictMode>,
    { onCaughtError: vi.fn() },
  );
  await vi.waitFor(() => expect(finishLoading).toBeDefined());
  await emit(SAVE_DRAFTS_EVENT, 1);
  await vi.waitFor(() =>
    expect(replies).toEqual([{ request: 1, window: "thread-1", saved: true }]),
  );

  await act(async () => finishLoading());
  expect(await screen.findByRole("alert")).toHaveTextContent("Pheeme stopped unexpectedly");
  await emit(SAVE_DRAFTS_EVENT, 2);
  await vi.waitFor(() =>
    expect(replies[1]).toEqual({ request: 2, window: "thread-1", saved: true }),
  );

  const store = useComposeStore.getState();
  store.update(store.compose("a1"), { subject: "Keep this draft" });
  await emit(SAVE_DRAFTS_EVENT, 3);
  await vi.waitFor(() =>
    expect(replies[2]).toEqual({ request: 3, window: "thread-1", saved: false }),
  );
  expect(useComposeStore.getState().windows[0].saveError).toBe("No connection.");
});
