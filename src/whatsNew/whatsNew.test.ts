import { beforeEach, describe, expect, test, vi } from "vitest";
import { version } from "../../package.json";
import { displayVersion } from "../lib/updater";
import type { Release } from "../settings/releases";
import { releasesSince, SEEN_KEY, shouldShow, useWhatsNewStore } from "./whatsNew";

let preview = false;
vi.mock("../preview/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../preview/runtime")>()),
  isPreview: () => preview,
}));

const current = displayVersion(version);
const release = (v: string): Release => ({ version: v, date: null, blocks: [] });
const RELEASES = ["0.12", "0.11", "0.10", "0.9"].map(release);

describe("shouldShow", () => {
  test("after an update", () => {
    expect(shouldShow("0.9", "0.10", true)).toBe(true);
  });

  test("not again on the same version, nor after going back to an older one", () => {
    expect(shouldShow("0.10", "0.10", true)).toBe(false);
    expect(shouldShow("0.11", "0.10", true)).toBe(false);
  });

  test("with nothing remembered: an update when an account is connected, else a fresh install", () => {
    expect(shouldShow(null, "0.10", true)).toBe(true);
    expect(shouldShow(null, "0.10", false)).toBe(false);
  });

  test("after a patch release, and not on the minor it patches", () => {
    expect(shouldShow("0.10", "0.10.1", true)).toBe(true);
    expect(shouldShow("0.10.1", "0.10.1", true)).toBe(false);
    expect(shouldShow("0.10.1", "0.10", true)).toBe(false);
    expect(shouldShow("0.10.1", "0.11", true)).toBe(true);
  });

  test("not behind the welcome screen, with every account removed", () => {
    expect(shouldShow("0.9", "0.10", false)).toBe(false);
  });
});

describe("releasesSince", () => {
  test("every release after the one last seen, up to this one, newest first", () => {
    expect(releasesSince(RELEASES, "0.9", "0.11.0").map((r) => r.version)).toEqual([
      "0.11",
      "0.10",
    ]);
  });

  test("this release alone when nothing was remembered", () => {
    expect(releasesSince(RELEASES, null, "0.11.0").map((r) => r.version)).toEqual(["0.11"]);
  });

  test("a patch release shows only its own notes over the minor it patches", () => {
    const withPatch = ["0.11", "0.10.1", "0.10", "0.9"].map(release);
    expect(releasesSince(withPatch, "0.10", "0.10.1").map((r) => r.version)).toEqual(["0.10.1"]);
    expect(releasesSince(withPatch, "0.9", "0.11.0").map((r) => r.version)).toEqual([
      "0.11",
      "0.10.1",
      "0.10",
    ]);
    expect(releasesSince(withPatch, "0.10.1", "0.11.0").map((r) => r.version)).toEqual(["0.11"]);
    expect(releasesSince(withPatch, null, "0.10.1").map((r) => r.version)).toEqual(["0.10.1"]);
  });

  test("nothing when this version has no notes", () => {
    expect(releasesSince(RELEASES, "0.12", "0.13.0")).toEqual([]);
  });
});

describe("the launch check", () => {
  beforeEach(() => {
    preview = false;
    localStorage.clear();
    history.replaceState(null, "", "/");
    useWhatsNewStore.setState({ open: false, seen: null, checked: false });
  });
  const check = (hasAccounts: boolean) => useWhatsNewStore.getState().check(hasAccounts);

  test("opens after an update, and closing remembers this version", () => {
    localStorage.setItem(SEEN_KEY, "0.1");
    check(true);
    expect(useWhatsNewStore.getState()).toMatchObject({ open: true, seen: "0.1" });
    useWhatsNewStore.getState().close();
    expect(useWhatsNewStore.getState().open).toBe(false);
    expect(localStorage.getItem(SEEN_KEY)).toBe(current);
  });

  test("remembers nothing until closed, so a restart before then shows it again", () => {
    localStorage.setItem(SEEN_KEY, "0.1");
    check(true);
    expect(localStorage.getItem(SEEN_KEY)).toBe("0.1");
  });

  test("a fresh install stays closed and remembers this version", () => {
    check(false);
    expect(useWhatsNewStore.getState().open).toBe(false);
    expect(localStorage.getItem(SEEN_KEY)).toBe(current);
  });

  test("an update with no account connected stays closed and remembers this version", () => {
    localStorage.setItem(SEEN_KEY, "0.1");
    check(false);
    expect(useWhatsNewStore.getState().open).toBe(false);
    expect(localStorage.getItem(SEEN_KEY)).toBe(current);
  });

  test("decides once per launch: connecting the first account doesn't open it", () => {
    check(false);
    localStorage.removeItem(SEEN_KEY);
    check(true);
    expect(useWhatsNewStore.getState().open).toBe(false);
  });

  test("the browser preview opens it only for ?whatsNew=, and remembers nothing", () => {
    preview = true;
    check(true);
    expect(useWhatsNewStore.getState().open).toBe(false);

    useWhatsNewStore.setState({ checked: false });
    history.replaceState(null, "", "/?whatsNew=0.38");
    check(true);
    expect(useWhatsNewStore.getState()).toMatchObject({ open: true, seen: "0.38" });
    useWhatsNewStore.getState().close();
    expect(localStorage.getItem(SEEN_KEY)).toBeNull();
  });
});
