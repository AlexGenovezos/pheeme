// After an update, the first launch on the new version shows its release notes (WhatsNewDialog):
// which versions' notes, whether it opens at all, and the version it remembers having shown.
import { create } from "zustand";
import { version as appVersion } from "../../package.json";
import { isNewer } from "../../scripts/release-notes.mjs";
import { displayVersion } from "../lib/updater";
import { readItem, writeItem } from "../lib/storage";
import { isPreview } from "../preview/runtime";
import type { Release } from "../settings/releases";

/** localStorage: the last version (`X.Y`, or `X.Y.Z` for a patch release) whose notes were shown, or that was installed fresh. */
export const SEEN_KEY = "pheeme.whats-new.seen";

/**
 * Whether this launch shows what's new: only over the mail, never behind the welcome screen (a fresh
 * install, or every account removed). Nothing remembered with an account connected is an update from
 * a version before this was remembered. A version older than the one remembered (a downgrade) shows
 * nothing.
 */
export function shouldShow(seen: string | null, current: string, hasAccounts: boolean): boolean {
  return hasAccounts && (seen === null || isNewer(current, seen));
}

/**
 * The notes to show, newest first: every release after `seen` up to `current`, so skipping versions
 * misses none of them, or `current`'s alone when nothing was remembered.
 */
export function releasesSince(
  releases: Release[],
  seen: string | null,
  current: string,
): Release[] {
  const now = displayVersion(current);
  return releases.filter((r) =>
    seen === null ? r.version === now : isNewer(r.version, seen) && !isNewer(r.version, now),
  );
}

interface WhatsNewState {
  /** The dialog is wanted (it waits while Plan today is open). */
  open: boolean;
  /** The version remembered when it opened: the notes after it show. */
  seen: string | null;
  /** This launch has decided. */
  checked: boolean;
  /** Decide, once per launch, once the accounts are known. */
  check(hasAccounts: boolean): void;
  /** Close it and remember this version, so it doesn't open again until the next update. */
  close(): void;
}

export const useWhatsNewStore = create<WhatsNewState>((set) => ({
  open: false,
  seen: null,
  checked: false,
  check: (hasAccounts) => {
    if (useWhatsNewStore.getState().checked) return;
    set({ checked: true });
    // The browser preview opens it only on request: `?whatsNew=0.38` plays an update from 0.38.
    if (isPreview()) {
      const from = new URLSearchParams(location.search).get("whatsNew");
      if (from) set({ open: true, seen: from });
      return;
    }
    const current = displayVersion(appVersion);
    const seen = readItem(SEEN_KEY);
    if (shouldShow(seen, current, hasAccounts)) set({ open: true, seen });
    // Behind the welcome screen it would open once the first account connects: skip this version's.
    else if (seen === null || isNewer(current, seen)) writeItem(SEEN_KEY, current);
  },
  close: () => {
    if (!isPreview()) writeItem(SEEN_KEY, displayVersion(appVersion));
    set({ open: false });
  },
}));
