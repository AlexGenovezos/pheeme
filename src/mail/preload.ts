// Keep the conversations the reader is about to open loaded, so arrowing through a list never waits: the first rows
// of the list shown, a window ahead of the open one while navigating, and the first rows of Inbox and each category
// so switching is instant too (docs/superpowers/specs/2026-11-06-preload-ahead-design.md). Read-only: nothing here
// marks mail read.
import { listThreads, type ThreadSummary } from "../lib/tauri";
import { useAccountStore } from "../store/accountStore";
import { useMailStore } from "../store/mailStore";
import { useThreadStore } from "../store/threadStore";
import { useInboxTabs, visibleCategories } from "../store/inboxTabsStore";
import { unreadOnlyFor, useUiStore } from "../store/uiStore";
import {
  categoryMailbox,
  type MailboxRef,
  queryFor,
  resolveActiveAccount,
  threadKey,
  type ThreadKey,
} from "./mailboxes";
import { startImagePreloading } from "./preloadImages";

/** Rows preloaded when a list is shown, and per category. */
const FIRST = 20;
/** Around the open row: 3.2 s of runway at five arrows a second, and a few rows for turning back. */
const AHEAD = 16;
const BEHIND = 4;
/** Category lists read at once: a few at a time leave the database connections to the list being drawn. */
const CATEGORY_CONCURRENCY = 2;

let direction: 1 | -1 = 1;
/** j / k and the arrows say which way the reader is going; the window leans that way. */
export const setTravelDirection = (to: 1 | -1) => {
  direction = to;
};

const keyOf = (t: ThreadSummary) => threadKey(t.accountId, t.id);

/** The shown list's rows to preload: around the open one, else the first. None while the list is being replaced. */
function listWindow(): ThreadKey[] {
  const { threads, loading, query, loadedQuery } = useMailStore.getState();
  if (loading || JSON.stringify(query) !== JSON.stringify(loadedQuery)) return [];
  const keys = threads.map(keyOf);
  const open = useUiStore.getState().openThread;
  const at = open ? keys.indexOf(open) : -1;
  if (at < 0) return keys.slice(0, FIRST);
  const near = (step: number, count: number) =>
    Array.from({ length: count }, (_, i) => keys[at + step * (i + 1)]);
  return [...near(direction, AHEAD), ...near(-direction, BEHIND)].filter(
    (k): k is ThreadKey => k !== undefined,
  );
}

/** `run` over `items`, `limit` at a time, results in order; stops starting new ones once `live` says no. */
async function mapLimited<T, R>(
  items: T[],
  limit: number,
  live: () => boolean,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length && live()) {
      const at = next++;
      out[at] = await run(items[at]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** The mail store has shown a list (or failed to): its first load is over. */
const listArrived = () => {
  const { loadedQuery, loading, error } = useMailStore.getState();
  return !loading && (loadedQuery !== null || error !== null);
};

/** Preload for as long as the mail screen is up. Returns the stop function. */
export function startPreloading(): () => void {
  const images = startImagePreloading();
  let categories: ThreadKey[] = [];
  let categoryScope = "";
  /** One per batch of category reads: a scope that returns (Unread only off, on, off) is a new batch, not the old one. */
  let batch = 0;
  let published = "";
  let stopped = false;

  const publish = () => {
    const keys = [...new Set([...listWindow(), ...categories])];
    if (keys.join() === published) return;
    published = keys.join();
    useThreadStore.getState().prefetch(keys);
    images.update(keys);
  };

  /**
   * The first rows of Inbox and each category of the active account, with Unread only as the list has it. Waits for
   * the list on screen to arrive and for the account's tabs to be known (which categories exist): at launch,
   * asking sooner meant a dozen reads competing with the first paint, then some of them asked again.
   */
  const loadCategories = async () => {
    const ui = useUiStore.getState();
    const accountId = resolveActiveAccount(ui.activeAccountId, useAccountStore.getState().accounts);
    const hiddenTabs = accountId ? useInboxTabs.getState().hidden[accountId] : null;
    const scope = JSON.stringify([
      accountId,
      ui.unreadOnlyScope,
      ui.unreadOnly,
      ui.unreadOnlyMailboxes,
      hiddenTabs,
    ]);
    if (accountId && (!hiddenTabs || !listArrived())) {
      // Not ready to ask for the new scope, but the batch for the old one is stale now: stop it, and let any
      // scope (the old one again, too) start afresh once the list is there.
      if (scope !== categoryScope) {
        batch++;
        categoryScope = "";
      }
      return;
    }
    if (scope === categoryScope) return;
    categoryScope = scope;
    const mine = ++batch;
    const refs: MailboxRef[] = accountId
      ? [
          { accountId, labelId: "INBOX" },
          ...visibleCategories(accountId).map((c) => categoryMailbox(accountId, c.labelId)),
        ]
      : [];
    const pages = await mapLimited(
      refs,
      CATEGORY_CONCURRENCY,
      () => !stopped && mine === batch,
      (ref) =>
        listThreads({
          ...queryFor(ref, [accountId!]),
          unreadOnly: unreadOnlyFor(ui, ref),
          limit: FIRST,
        }).catch(() => null),
    );
    if (stopped || mine !== batch) return;
    categories = pages.flatMap((page) => page?.threads.map(keyOf) ?? []);
    publish();
  };

  const update = () => {
    void loadCategories();
    publish();
  };
  const unsubscribes = [
    useMailStore.subscribe(update),
    // Only what the windows and the category scope read: not a divider drag, a search keystroke or a selection.
    useUiStore.subscribe((ui, before) => {
      if (
        ui.openThread !== before.openThread ||
        ui.activeAccountId !== before.activeAccountId ||
        ui.unreadOnlyScope !== before.unreadOnlyScope ||
        ui.unreadOnly !== before.unreadOnly ||
        ui.unreadOnlyMailboxes !== before.unreadOnlyMailboxes
      )
        update();
    }),
    useAccountStore.subscribe(update),
    useInboxTabs.subscribe(update),
  ];
  update();
  return () => {
    stopped = true;
    unsubscribes.forEach((unsubscribe) => unsubscribe());
    images.stop();
    useThreadStore.getState().prefetch([]);
  };
}
