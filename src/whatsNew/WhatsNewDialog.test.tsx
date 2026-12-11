import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, expect, test, vi } from "vitest";
import { version } from "../../package.json";
import { displayVersion } from "../lib/updater";
import { RELEASES } from "../settings/releases";
import { useSettingsStore } from "../settings/settingsStore";
import { SEEN_KEY, useWhatsNewStore } from "./whatsNew";
import { WhatsNewDialog } from "./WhatsNewDialog";

vi.mock("../preview/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../preview/runtime")>()),
  isPreview: () => false,
}));

const current = displayVersion(version);
// The two releases before this one, so the dialog has three versions' notes.
const before = RELEASES[2]!.version;

beforeEach(() => {
  localStorage.clear();
  useSettingsStore.setState({ open: false });
  useWhatsNewStore.setState({ open: true, seen: before, checked: true });
});

const dialog = () => screen.getByRole("dialog", { name: `What's new in Pheeme ${current}` });

test("shows the notes of every release since the one last run, newest first", () => {
  render(<WhatsNewDialog />);
  const cards = within(dialog()).getAllByRole("article");
  expect(cards.map((c) => c.getAttribute("aria-label"))).toEqual(
    RELEASES.slice(0, 2).map((r) => `Version ${r.version}`),
  );
  expect(within(dialog()).getByRole("button", { name: "Done" })).toHaveFocus();
});

test("Done closes it and remembers this version", () => {
  render(<WhatsNewDialog />);
  fireEvent.click(within(dialog()).getByRole("button", { name: "Done" }));
  expect(useWhatsNewStore.getState().open).toBe(false);
  expect(localStorage.getItem(SEEN_KEY)).toBe(current);
});

test("All release notes opens Settings › About", () => {
  render(<WhatsNewDialog />);
  fireEvent.click(within(dialog()).getByRole("button", { name: "All release notes" }));
  expect(useWhatsNewStore.getState().open).toBe(false);
  expect(useSettingsStore.getState()).toMatchObject({ open: true, page: "about" });
});

test("a version without notes shows nothing and is remembered", () => {
  useWhatsNewStore.setState({ seen: current });
  render(<WhatsNewDialog />);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(useWhatsNewStore.getState().open).toBe(false);
  expect(localStorage.getItem(SEEN_KEY)).toBe(current);
});
