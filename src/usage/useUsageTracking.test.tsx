import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createRegistry } from "../keyboard/registry";
import type { UsageBatch } from "../lib/tauri";
import { useSettingsStore } from "../settings/settingsStore";
import { discardUsageCounts } from "./tracker";
import { useUsageTracking } from "./useUsageTracking";

const recordUsage = vi.hoisted(() => vi.fn<(batch: UsageBatch) => Promise<void>>(async () => {}));
vi.mock("../lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/tauri")>()),
  recordUsage,
}));

const noteAction = vi.hoisted(() => vi.fn<(action: string) => void>());
vi.mock("../lib/actionTrail", () => ({ noteAction }));

describe("useUsageTracking", () => {
  it("sends commands with how they ran, and nothing counted before the switch changed", () => {
    const reg = createRegistry();
    const { unmount } = renderHook(() => useUsageTracking(reg));
    reg.noteRun("go.inbox", "palette");
    discardUsageCounts(); // usage stats turned off (or back on)
    reg.noteRun("calendar.today", "button");
    reg.setOverrides({ "go.inbox": "g h", "mod:x:y": "q" });
    unmount();

    const calls = recordUsage.mock.calls;
    const batch = calls[calls.length - 1][0];
    expect(batch.commands).toEqual([{ id: "calendar.today", source: "button", count: 1 }]);
    expect(batch.rebound).toEqual([{ id: "go.inbox", key: "g h" }]);
  });

  it("notes commands and newly opened screens on the action trail", () => {
    const reg = createRegistry();
    const { unmount } = renderHook(() => useUsageTracking(reg));
    noteAction.mockClear();
    reg.noteRun("go.inbox", "key");
    reg.noteRun("mod:secret:thing", "palette");
    useSettingsStore.setState({ open: true, page: "about" });
    unmount();
    useSettingsStore.setState({ open: false });
    expect(noteAction.mock.calls).toEqual([
      ["go.inbox (key)"],
      ["mod (palette)"],
      ["screen settings.about"],
    ]);
  });
});
