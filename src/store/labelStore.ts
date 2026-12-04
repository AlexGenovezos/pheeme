// Labels and the counts the sidebar shows, all read from the local cache and refreshed on sync events.
import { create } from "zustand";
import { coalesce, type Coalesced } from "../lib/coalesce";
import { subscribeAll } from "../lib/subscriptions";
import {
  listen,
  type LabelInfo,
  labelCounts,
  listLabels,
  mailboxCounts,
  SYNC_EVENTS,
} from "../lib/tauri";

export interface LabelCountEntry {
  unread: number;
  total: number;
}

export interface UnreadCountChange {
  accountId: string;
  delta: number;
  labelIds: string[];
  categoryIds: string[];
}

interface LabelState {
  labels: Record<string, LabelInfo[]>;
  /** Per account, per label: conversations unread and in total (`label_counts`). */
  counts: Record<string, Record<string, LabelCountEntry>>;
  /** Per account: unread for INBOX and each category (`mailbox_counts`, so Primary excludes the other four). */
  categoryCounts: Record<string, Record<string, number>>;
  /** Unread inbox conversations across every account. */
  allInboxUnread: number;
  /** Fetch everything for `accountIds`; accounts not listed are dropped. */
  load(accountIds: string[]): Promise<void>;
  /**
   * Re-read what changed for one account (or every known one): its counts, and its labels too when `labels`. New
   * mail and reads change only counts, which is far cheaper than a labels read (`listLabels`) on top.
   */
  refresh(accountId?: string, options?: { labels?: boolean }): Promise<void>;
  /** Update known mailbox counts with the rows, holding cache refreshes until all read commands settle. */
  patchUnread(op: number, changes: UnreadCountChange[]): void;
  settleUnread(op: number): void;
  /**
   * Shows a change to an account's labels before Gmail confirms it: `apply` runs now, and the fields it changed are
   * set again over every reload until `settleLabels`. Returns the change's id.
   */
  patchLabels(accountId: string, apply: (labels: LabelInfo[]) => LabelInfo[]): number;
  /** Ends a `patchLabels` change: with the labels Gmail returned, or null when it refused (the change is undone). */
  settleLabels(change: number, changed: LabelInfo[] | null): void;
  /** Reload on label and message sync events. Resolves to the unsubscribe function. */
  subscribe(signal?: AbortSignal): Promise<() => void>;
  /** An account's own labels, sorted by name. The array is stable until the labels change. */
  userLabels(accountId: string): LabelInfo[];
  /** An account's labels by id, for rows that look labels up. The map is stable until the labels change. */
  labelsById(accountId: string): ReadonlyMap<string, LabelInfo>;
  /** The label's display name, or its id when unknown. */
  labelName(accountId: string, labelId: string): string;
}

// Each load takes a ticket; only the latest may write its result.
let latest = 0;
// The accounts of the last `load`, which sync events refresh.
let knownIds: string[] = [];
// The store's `load`, run once at a time (made with the store, which it writes to).
let loadKnown: Coalesced<[]> | null = null;
// What the next run of `loadKnown` has to read: accounts whose labels and counts, or only counts, are wanted.
// Calls made while a run is out add to it; the follow-up run takes all of it (see `coalesce`).
const wantLabels = new Set<string>();
const wantCounts = new Set<string>();
/** Read/unread changes waiting for their commands, by op: the accounts whose counts they patched. */
const pendingReads = new Map<number, Set<string>>();
/** Accounts whose counts a pending read has patched: a refresh keeps their counts until it settles. */
const heldAccounts = () => new Set([...pendingReads.values()].flatMap((ids) => [...ids]));

interface PendingLabelChange {
  accountId: string;
  /** The labels it changed, as they were before it. */
  before: Map<string, LabelInfo>;
  /** Per label, the fields it changed, as it set them: set again over reloads until Gmail answers. */
  after: Map<string, Partial<LabelInfo>>;
}
/** Label changes waiting for Gmail, oldest first. */
const pendingLabels = new Map<number, PendingLabelChange>();
let nextLabelChange = 0;

/** `labels` with every change still waiting for Gmail applied, in order. */
function withPending(accountId: string, labels: LabelInfo[]): LabelInfo[] {
  let out = labels;
  for (const change of pendingLabels.values())
    if (change.accountId === accountId) out = patchById(out, change.after);
  return out;
}

/** `labels` with `patches` (per id, fields to set) applied. */
function patchById(labels: LabelInfo[], patches: ReadonlyMap<string, Partial<LabelInfo>>) {
  return labels.map((l) => (patches.has(l.id) ? { ...l, ...patches.get(l.id) } : l));
}

/**
 * The per-label counters (`threadsUnread`…) change with every message sync, and nothing reads them from the
 * labels: the sidebar and pickers show `counts`. Leaving them out of the comparison keeps the array, and so
 * `userLabels`/`labelsById` and every row memoized on them, the same until a name, colour or visibility changes.
 */
const COUNTERS = new Set<keyof LabelInfo>([
  "messagesTotal",
  "messagesUnread",
  "threadsTotal",
  "threadsUnread",
]);

function sameLabel(a: LabelInfo, b: LabelInfo) {
  for (const key of Object.keys(a) as (keyof LabelInfo)[])
    if (!COUNTERS.has(key) && a[key] !== b[key]) return false;
  return Object.keys(a).length === Object.keys(b).length;
}

/** `next`, reusing `previous` (the array and each label) wherever nothing but the counters changed. */
function stable(previous: LabelInfo[] | undefined, next: LabelInfo[]): LabelInfo[] {
  if (!previous) return next;
  const old = new Map(previous.map((l) => [l.id, l]));
  const reused = next.map((l) => {
    const was = old.get(l.id);
    return was && sameLabel(was, l) ? was : l;
  });
  return reused.length === previous.length && reused.every((l, i) => l === previous[i])
    ? previous
    : reused;
}

/** `labels` with `change` undone, except fields a later change has set since. */
function undo(labels: LabelInfo[], { before, after }: PendingLabelChange): LabelInfo[] {
  return labels.map((l) => {
    const set = after.get(l.id);
    const old = before.get(l.id);
    if (!set || !old) return l;
    const back: Record<string, unknown> = {};
    for (const key of Object.keys(set) as (keyof LabelInfo)[])
      if (l[key] === set[key]) back[key] = old[key];
    return { ...l, ...back };
  });
}

const NO_LABELS: LabelInfo[] = [];
const sortedUserLabels = new WeakMap<LabelInfo[], LabelInfo[]>();
const labelMaps = new WeakMap<LabelInfo[], Map<string, LabelInfo>>();
const NO_LABEL_MAP: ReadonlyMap<string, LabelInfo> = new Map();

const byName = (a: LabelInfo, b: LabelInfo) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

interface AccountData {
  /** Null when only the counts were read. */
  labels: LabelInfo[] | null;
  counts: Record<string, LabelCountEntry>;
  categories: Record<string, number>;
}

async function fetchAccount(accountId: string, withLabels: boolean): Promise<AccountData | null> {
  try {
    const [labels, counts, categories] = await Promise.all([
      withLabels ? listLabels(accountId) : Promise.resolve(null),
      labelCounts(accountId),
      mailboxCounts([accountId]),
    ]);
    return {
      labels: withLabels ? (labels ?? []) : null,
      counts: Object.fromEntries(
        (counts ?? []).map((c) => [c.labelId, { unread: c.unread, total: c.total }]),
      ),
      categories: Object.fromEntries((categories ?? []).map((c) => [c.labelId, c.unread])),
    };
  } catch (error) {
    console.warn(`couldn't load labels for ${accountId}`, error);
    return null;
  }
}

export const useLabelStore = create<LabelState>((set, get) => {
  // One load at a time, plus one more for every call made while it ran: reads, sync events and outbox
  // changes each ask for one, and in a large mailbox each takes seconds (`coalesce`).
  const loader = coalesce(async () => {
    const ticket = ++latest;
    const accountIds = knownIds;
    const labelIds = new Set([...wantLabels].filter((id) => accountIds.includes(id)));
    const countIds = new Set([...wantCounts, ...labelIds].filter((id) => accountIds.includes(id)));
    const taken = { labels: [...wantLabels], counts: [...wantCounts] };
    wantLabels.clear();
    wantCounts.clear();
    // One account at a time. Every sync reloads its account, and reading several at once (three reads each,
    // plus a count across accounts) filled the database's ten connections, so the mail list and the tray queued
    // behind the sidebar (diagnostics report, v0.30, three accounts).
    const fetched = new Map<string, AccountData | null>();
    for (const id of accountIds) {
      if (!countIds.has(id)) continue;
      // An account with no labels yet (just added) needs them whatever was asked.
      fetched.set(id, await fetchAccount(id, labelIds.has(id) || !get().labels[id]));
      if (ticket !== latest) {
        // Dropped for a newer read or change: what it was asked for is still wanted.
        taken.labels.forEach((id) => wantLabels.add(id));
        taken.counts.forEach((id) => wantCounts.add(id));
        return;
      }
    }
    // A count query can include some pending writes and miss others, so the counts a pending read patched stay as
    // they are (and the All Inboxes total with them) until every read settles and `settleUnread` queries again.
    // Everything else, labels and other accounts (one just added, say), refreshes as usual.
    const held = heldAccounts();
    // A failed account keeps whatever it had before, as does one this run didn't read.
    set((s) => {
      const labels: LabelState["labels"] = {};
      const counts: LabelState["counts"] = {};
      const categoryCounts: LabelState["categoryCounts"] = {};
      for (const id of accountIds) {
        const data = fetched.get(id);
        if (data) {
          if (data.labels) labels[id] = stable(s.labels[id], withPending(id, data.labels));
          else if (s.labels[id]) labels[id] = s.labels[id];
          counts[id] = held.has(id) && s.counts[id] ? s.counts[id] : data.counts;
          categoryCounts[id] =
            held.has(id) && s.categoryCounts[id] ? s.categoryCounts[id] : data.categories;
        } else {
          if (s.labels[id]) labels[id] = s.labels[id];
          if (s.counts[id]) counts[id] = s.counts[id];
          if (s.categoryCounts[id]) categoryCounts[id] = s.categoryCounts[id];
        }
      }
      // Inbox tabs don't change an account's Inbox count, so All Inboxes is their sum.
      const inbox = accountIds.reduce((sum, id) => sum + (categoryCounts[id]?.INBOX ?? 0), 0);
      // The record itself stays when every account kept its array, so `ThreadList` (subscribed to it) doesn't render.
      const sameLabels =
        Object.keys(labels).length === Object.keys(s.labels).length &&
        Object.keys(labels).every((id) => labels[id] === s.labels[id]);
      return {
        labels: sameLabels ? s.labels : labels,
        counts,
        categoryCounts,
        allInboxUnread: held.size > 0 ? s.allInboxUnread : inbox,
      };
    });
  });

  loadKnown = loader;
  return {
    labels: {},
    counts: {},
    categoryCounts: {},
    allInboxUnread: 0,
    load: (accountIds) => {
      // Another set of accounts: a load still running for the old set mustn't publish its answer.
      if (accountIds.join("\n") !== knownIds.join("\n")) ++latest;
      knownIds = accountIds;
      accountIds.forEach((id) => wantLabels.add(id));
      return loader();
    },
    refresh: (accountId, options) => {
      for (const id of accountId ? [accountId] : knownIds)
        (options?.labels ? wantLabels : wantCounts).add(id);
      return loader();
    },
    patchUnread: (op, changes) => {
      if (changes.length === 0) return;
      pendingReads.set(
        op,
        new Set([...(pendingReads.get(op) ?? []), ...changes.map((c) => c.accountId)]),
      );
      ++latest; // A refresh started before this read mustn't put the old counts back.
      set((s) => {
        const counts = { ...s.counts };
        const categoryCounts = { ...s.categoryCounts };
        let allInboxUnread = s.allInboxUnread;
        for (const { accountId, delta, labelIds, categoryIds } of changes) {
          const labels = { ...counts[accountId] };
          for (const id of new Set(labelIds)) {
            const entry = labels[id];
            if (entry) labels[id] = { ...entry, unread: Math.max(0, entry.unread + delta) };
          }
          counts[accountId] = labels;
          const categories = { ...categoryCounts[accountId] };
          for (const id of new Set(categoryIds))
            categories[id] = Math.max(0, (categories[id] ?? 0) + delta);
          categoryCounts[accountId] = categories;
          if (categoryIds.includes("INBOX")) allInboxUnread = Math.max(0, allInboxUnread + delta);
        }
        return { counts, categoryCounts, allInboxUnread };
      });
    },
    settleUnread: (op) => {
      if (!pendingReads.delete(op) || pendingReads.size > 0) return;
      // Success, failure and cancelled automatic reads all reconcile against the cache. A load still running
      // may have read the counts before the change reached the cache, so its answer is dropped for the next one.
      ++latest;
      void get().refresh();
    },
    patchLabels: (accountId, apply) => {
      const id = ++nextLabelChange;
      set((s) => {
        const current = s.labels[accountId] ?? NO_LABELS;
        const next = apply(current);
        const was = new Map(current.map((l) => [l.id, l]));
        const before = new Map<string, LabelInfo>();
        const after = new Map<string, Partial<LabelInfo>>();
        for (const l of next) {
          const old = was.get(l.id);
          if (!old || old === l) continue;
          const fields: Record<string, unknown> = {};
          for (const key of Object.keys(l) as (keyof LabelInfo)[])
            if (l[key] !== old[key]) fields[key] = l[key];
          before.set(l.id, old);
          after.set(l.id, fields);
        }
        pendingLabels.set(id, { accountId, before, after });
        return { labels: { ...s.labels, [accountId]: next } };
      });
      return id;
    },
    settleLabels: (change, changed) => {
      const done = pendingLabels.get(change);
      if (!done) return;
      pendingLabels.delete(change);
      const { accountId } = done;
      // Gmail took it: an older change still waiting no longer owns the fields this one set.
      if (changed)
        for (const [older, waiting] of pendingLabels)
          if (older < change && waiting.accountId === accountId)
            for (const [labelId, fields] of done.after)
              for (const key of Object.keys(fields))
                delete waiting.after.get(labelId)?.[key as keyof LabelInfo];
      set((s) => {
        const current = s.labels[accountId] ?? NO_LABELS;
        // Gmail's copy (or, refused, the labels as they were), then later changes still waiting on top.
        const base = changed
          ? patchById(current, new Map(changed.map((l) => [l.id, l])))
          : undo(current, done);
        return { labels: { ...s.labels, [accountId]: withPending(accountId, base) } };
      });
      // A refusal can come after Gmail took part of it (a rename stopped half-way): read back what it holds.
      if (!changed && knownIds.length > 0) void get().load(knownIds);
    },
    subscribe: (signal) => {
      // Sync bursts (initial sync, backfill) emit often; a refresh runs once more at most while one is running.
      // Each reads only the account that synced, and only its counts unless its labels changed.
      return subscribeAll(
        [
          () =>
            listen(
              SYNC_EVENTS.labelsUpdated,
              ({ payload }) => void get().refresh(payload?.accountId, { labels: true }),
            ),
          () =>
            listen(
              SYNC_EVENTS.messagesUpdated,
              ({ payload }) => void get().refresh(payload?.accountId),
            ),
          () =>
            listen(SYNC_EVENTS.completed, ({ payload }) => void get().refresh(payload?.accountId)),
        ],
        signal,
      );
    },
    userLabels: (accountId) => {
      const labels = get().labels[accountId];
      if (!labels) return NO_LABELS;
      let sorted = sortedUserLabels.get(labels);
      if (!sorted) {
        sorted = labels.filter((l) => l.type === "user").sort(byName);
        sortedUserLabels.set(labels, sorted);
      }
      return sorted;
    },
    labelsById: (accountId) => {
      const labels = get().labels[accountId];
      if (!labels) return NO_LABEL_MAP;
      let map = labelMaps.get(labels);
      if (!map) {
        map = new Map(labels.map((l) => [l.id, l]));
        labelMaps.set(labels, map);
      }
      return map;
    },
    labelName: (accountId, labelId) =>
      get().labels[accountId]?.find((l) => l.id === labelId)?.name ?? labelId,
  };
});

/** Test helper. */
export function __resetLabelStoreForTests() {
  latest++;
  knownIds = [];
  loadKnown?.reset();
  pendingReads.clear();
  pendingLabels.clear();
  useLabelStore.setState({ labels: {}, counts: {}, categoryCounts: {}, allInboxUnread: 0 });
}
