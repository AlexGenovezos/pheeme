// Mail stats, shown in the Stats window (StatsDialog.tsx): how much mail arrives each day, where
// it lands, how much of it you engage with (open, reply to or star), and who sends the most, with
// Unsubscribe beside each sender.
// Counted from the mail on this computer (`mail_stats`); nothing goes to Gmail but an unsubscribe.
import { Info } from "lucide-react";
import { type KeyboardEvent, useEffect, useState } from "react";
import { Button } from "../components/ui/Button";
import { Skeleton } from "../components/ui/Skeleton";
import {
  getMailStats,
  type InboxTab,
  type MailCounts,
  type MailStats,
  type PlaceStats,
  type SenderStats,
  toCommandError,
} from "../lib/tauri";
import { messageKey, unsubscribeFrom, useUnsubscribeStore } from "../mail/unsubscribe";
import { useAccountStore } from "../store/accountStore";
import { type StatsShape, useStatsStore } from "./statsStore";

export const RANGES = ["7", "30", "90", "365"] as const;
export type Range = (typeof RANGES)[number];
export const RANGE_LABELS: Record<Range, string> = {
  "7": "7 days",
  "30": "30 days",
  "90": "90 days",
  "365": "1 year",
};
export const ALL = "all";
/** Rows drawn while loading, so the first frame has the shape of the answer. */
const PENDING_LABELS = 3;
const PENDING_SENDERS = 8;
/** How long the last answer stays on the page while the next count runs, before placeholders. */
export const HOLD_MS = 600;
/** Bar and meter heights for placeholders (in %), so loading reads as a chart, not a gap. */
const PENDING_BARS = [42, 58, 35, 66, 50, 28, 61, 47, 72, 39, 55, 44, 63, 31];

const TAB_NAMES: Record<InboxTab, string> = {
  primary: "Primary",
  promotions: "Promotions",
  social: "Social",
  updates: "Updates",
  forums: "Forums",
  spam: "Spam",
};

/** A local `YYYY-MM-DD`, as the backend names days. */
export const dayKey = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Local midnight `days - 1` days before `now`: the window covers today and the days before it. */
export function windowStart(days: number, now = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1));
}

export interface Bucket {
  /** The first day in it. */
  start: Date;
  /** How many days it covers (7 for a week, less for the last one). */
  length: number;
  received: number;
  engaged: number;
}

/**
 * One bar per day of the window, or per week for a year (365 bars would be hairlines). Days
 * without mail are empty bars, so the axis is time.
 */
export function buckets(stats: Pick<MailStats, "days"> | null, start: Date, days: number) {
  const byDay = new Map(stats?.days.map((d) => [d.day, d]));
  const size = days > 90 ? 7 : 1;
  const out: Bucket[] = [];
  for (let i = 0; i < days; i += size) {
    const first = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const bucket: Bucket = {
      start: first,
      length: Math.min(size, days - i),
      received: 0,
      engaged: 0,
    };
    for (let j = 0; j < bucket.length; j++) {
      const day = new Date(first.getFullYear(), first.getMonth(), first.getDate() + j);
      const d = byDay.get(dayKey(day));
      bucket.received += d?.received ?? 0;
      bucket.engaged += d?.engaged ?? 0;
    }
    out.push(bucket);
  }
  return out;
}

const count = (n: number) => n.toLocaleString();

/** A share as a whole percent ("<1%" for a sliver), or a dash when there's nothing to share. */
export function percent(part: number, whole: number): string {
  if (whole <= 0) return "–";
  const share = (part / whole) * 100;
  return share > 0 && share < 1 ? "<1%" : `${Math.round(share)}%`;
}

/** `n` over `days`, per `per` days: whole numbers from 10 up, one decimal below. */
export function rate(n: number, days: number, per = 1): string {
  const value = (n / days) * per;
  if (value === 0) return "0";
  if (value < 0.1) return "<0.1";
  return value >= 10 ? count(Math.round(value)) : value.toFixed(1).replace(/\.0$/, "");
}

const shortDate = (d: Date) => d.toLocaleDateString([], { month: "short", day: "numeric" });

/** Mail stats for a time range and an account (or all), asked again whenever either changes. */
export function useMailStats() {
  const accounts = useAccountStore((s) => s.accounts);
  const [range, setRange] = useState<Range>("30");
  const [account, setAccount] = useState<string>(ALL);
  // Each answer and failure is kept with the question it answers (and the window it covers), so
  // an old one only shows as itself.
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  // The question that has taken longer than HOLD_MS, so the old answer gives way to placeholders.
  const [slow, setSlow] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const shape = useStatsStore((s) => s.shape);
  const days = Number(range);
  // Recomputed on each change of range or account, so a window left open over midnight catches up.
  const [start, setStart] = useState(() => windowStart(days));
  // An account removed while chosen falls back to all of them.
  const chosen = accounts.some((a) => a.id === account) ? account : ALL;
  const key = `${chosen}|${start.getTime()}|${attempt}`;
  const error = failure?.key === key ? failure.message : null;
  const fresh = answer?.key === key;
  // While the next count runs, the last answer stays on the page (dimmed, see `stale`) for up to
  // HOLD_MS, so a quick count swaps its numbers in place instead of flashing placeholders.
  const stale = !fresh && answer !== null && slow !== key && error === null;
  const shown = fresh || stale ? answer : null;

  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      if (live) setSlow(key);
    }, HOLD_MS);
    getMailStats(chosen === ALL ? null : chosen, start.getTime()).then(
      (value) => {
        clearTimeout(timer);
        if (!live) return;
        // Settled: a later question, or a return to this one, holds again rather than skipping
        // straight to placeholders.
        setSlow(null);
        setAnswer({ key, stats: value, days, start });
        useStatsStore.setState({
          shape: { labels: value.labels.length, senders: value.senders.length },
        });
      },
      (raw: unknown) => {
        clearTimeout(timer);
        if (!live) return;
        setSlow(null);
        setFailure({ key, message: toCommandError(raw).message });
      },
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [chosen, start, key, days]);

  const choose = (next: { range?: Range; account?: string }) => {
    const r = next.range ?? range;
    setRange(r);
    if (next.account !== undefined) setAccount(next.account);
    setStart(windowStart(Number(r)));
  };
  /** Count again, e.g. after new mail arrived or a failure. */
  const refresh = () => {
    setStart(windowStart(days));
    setAttempt((n) => n + 1);
  };

  return {
    accounts,
    range,
    account: chosen,
    // The window of what's on the page: the old one while its answer is held.
    days: shown?.days ?? days,
    start: shown?.start ?? start,
    stats: shown?.stats ?? null,
    stale,
    shape,
    error,
    choose,
    refresh,
  };
}

interface Answer {
  key: string;
  stats: MailStats;
  days: number;
  start: Date;
}

/** What the numbers are counted from, or why they couldn't be. */
export function StatsNote({
  stats,
  error,
  onRetry,
}: {
  stats: MailStats | null;
  error: string | null;
  onRetry(): void;
}) {
  if (error) {
    return (
      <div className="stats__note" role="alert">
        <Info aria-hidden />
        <span>Couldn't count your mail: {error}</span>
        <Button size="sm" onClick={onRetry}>
          Try again
        </Button>
      </div>
    );
  }
  return (
    <p className="stats__note">
      <Info aria-hidden />
      <span>
        {stats && !stats.complete
          ? "Older mail is still downloading, so earlier days may count low."
          : "Counted from the mail on this computer. Opened means read anywhere, on any device."}
      </span>
    </p>
  );
}

export function Tiles({ totals, days }: { totals: MailCounts | null; days: number }) {
  const tiles: { label: string; value: (t: MailCounts) => string }[] = [
    { label: "received a day", value: (t) => rate(t.received, days) },
    { label: "opened", value: (t) => percent(t.opened, t.received) },
    { label: "replied to", value: (t) => percent(t.replied, t.received) },
    { label: "starred", value: (t) => percent(t.starred, t.received) },
  ];
  return (
    <div className="stats__tiles">
      {tiles.map((tile) => (
        <div key={tile.label} className="stats__tile">
          <span className="stats__tile-value">
            {totals ? tile.value(totals) : <Skeleton width="3ch" />}
          </span>
          <span className="stats__tile-label">{tile.label}</span>
        </div>
      ))}
    </div>
  );
}

/** One colour of a stacked bar, sized by `size` against its sibling; empty parts take no room. */
function Part({
  tag: Tag,
  kind,
  size,
}: {
  tag: "div" | "span";
  kind: "engaged" | "rest";
  size: number;
}) {
  return (
    <Tag
      className="stats__part"
      data-part={kind}
      data-empty={size <= 0 || undefined}
      style={{ flexGrow: Math.max(0, size) }}
    />
  );
}

export function DailyChart({
  stats,
  start,
  days,
}: {
  stats: MailStats | null;
  start: Date;
  days: number;
}) {
  const [active, setActive] = useState<number | null>(null);
  const bars = buckets(stats, start, days);
  const weekly = bars[0]?.length === 7;
  const top = Math.max(1, ...bars.map((b) => b.received));
  const total = stats?.totals.received ?? 0;
  const shown = active === null ? null : bars[active];
  const when = (b: Bucket) => (weekly ? `Week of ${shortDate(b.start)}` : shortDate(b.start));

  function onKeyDown(e: KeyboardEvent) {
    const step = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    if (!step) return;
    e.preventDefault();
    setActive((i) => Math.min(bars.length - 1, Math.max(0, (i ?? bars.length - 1) + step)));
  }

  return (
    <section className="stats__section" aria-label="Received over time">
      <div className="stats__heading">
        <h3>{weekly ? "Received each week" : "Received each day"}</h3>
        <span className="stats__detail">
          {!stats ? (
            <Skeleton width="22ch" />
          ) : shown ? (
            `${when(shown)}: ${count(shown.received)} received, ${count(shown.engaged)} engaged`
          ) : (
            `${count(total)} emails in ${days} days`
          )}
        </span>
      </div>
      <div className="stats__legend">
        <span>
          <i className="stats__swatch" data-part="engaged" />
          Engaged (opened, replied or starred)
        </span>
        <span>
          <i className="stats__swatch" data-part="rest" />
          Never opened
        </span>
      </div>
      <div
        className="stats__plot"
        role="img"
        tabIndex={0}
        aria-label={
          stats
            ? `${count(total)} emails received in the last ${days} days, ${percent(stats.totals.engaged, total)} engaged. Use the arrow keys to read each ${weekly ? "week" : "day"}.`
            : "Mail received over time, loading"
        }
        onKeyDown={onKeyDown}
        onFocus={() => setActive((i) => i ?? bars.length - 1)}
        onBlur={() => setActive(null)}
        onMouseLeave={() => setActive(null)}
      >
        {bars.map((b, i) => (
          <div
            key={b.start.getTime()}
            className="stats__column"
            data-active={active === i || undefined}
            onMouseEnter={() => setActive(i)}
          >
            {stats ? (
              <div className="stats__stack" style={{ height: `${(b.received / top) * 100}%` }}>
                <Part tag="div" kind="engaged" size={b.engaged} />
                <Part tag="div" kind="rest" size={b.received - b.engaged} />
              </div>
            ) : (
              <div
                className="stats__stack stats__pending"
                style={{ height: `${PENDING_BARS[i % PENDING_BARS.length]}%` }}
              />
            )}
          </div>
        ))}
      </div>
      <div className="stats__axis" aria-hidden>
        <span>{shortDate(bars[0].start)}</span>
        <span>{shortDate(bars[Math.floor(bars.length / 2)].start)}</span>
        <span>Today</span>
      </div>
    </section>
  );
}

function PlaceRow({
  name,
  place,
  days,
  top,
  index,
}: {
  /** Known before the counts for an inbox tab; a label's comes with them. */
  name: string | null;
  place: PlaceStats | null;
  days: number;
  top: number;
  /** Picks the placeholder meter's length, so rows loading don't all look alike. */
  index: number;
}) {
  return (
    <div className="stats__place">
      <span className="stats__place-name">{name ?? <Skeleton width="9ch" />}</span>
      <span
        className="stats__meter"
        title={place ? `${count(place.received)} received, ${count(place.engaged)} engaged` : ""}
      >
        {place ? (
          <span className="stats__meter-fill" style={{ width: `${(place.received / top) * 100}%` }}>
            <Part tag="span" kind="engaged" size={place.engaged} />
            <Part tag="span" kind="rest" size={place.received - place.engaged} />
          </span>
        ) : (
          <span
            className="stats__meter-fill stats__pending"
            style={{ width: `${PENDING_BARS[(index * 5) % PENDING_BARS.length] * 0.6}%` }}
          />
        )}
      </span>
      <span className="stats__num">
        {place ? rate(place.received, days) : <Skeleton width="3ch" />}
      </span>
      <span className="stats__num">
        {place ? percent(place.opened, place.received) : <Skeleton width="3ch" />}
      </span>
    </div>
  );
}

function PlaceHeader({ title }: { title: string }) {
  return (
    <div className="stats__place stats__place--head" aria-hidden>
      <span>{title}</span>
      <span />
      <span className="stats__num">a day</span>
      <span className="stats__num">opened</span>
    </div>
  );
}

export function Places({
  stats,
  days,
  shape = null,
}: {
  stats: MailStats | null;
  days: number;
  /** The last answer's rows, so placeholders draw as many labels. */
  shape?: StatsShape | null;
}) {
  const tabs = (Object.keys(TAB_NAMES) as InboxTab[]).map((id) => ({
    id,
    name: TAB_NAMES[id],
    place: stats?.tabs.find((t) => t.id === id) ?? null,
  }));
  const labels: (PlaceStats | null)[] =
    stats?.labels ?? Array.from({ length: shape?.labels ?? PENDING_LABELS }, () => null);
  const top = Math.max(
    1,
    ...(stats ? [...stats.tabs, ...stats.labels] : []).map((p) => p.received),
  );
  return (
    <section className="stats__section" aria-label="Where it lands">
      <div className="stats__heading">
        <h3>Where it lands</h3>
      </div>
      <div className="stats__places">
        <PlaceHeader title="Inbox tab" />
        {tabs.map((t, i) => (
          <PlaceRow key={t.id} name={t.name} place={t.place} days={days} top={top} index={i} />
        ))}
        {labels.length > 0 && <PlaceHeader title="Label" />}
        {labels.map((p, i) => (
          <PlaceRow
            key={p?.id ?? i}
            name={p?.name ?? null}
            place={p}
            days={days}
            top={top}
            index={tabs.length + i}
          />
        ))}
      </div>
    </section>
  );
}

export function Senders({
  stats,
  days,
  shape = null,
}: {
  stats: MailStats | null;
  days: number;
  /** The last answer's rows, so placeholders draw as many senders. */
  shape?: StatsShape | null;
}) {
  const rows: (SenderStats | null)[] =
    stats?.senders ?? Array.from({ length: shape?.senders || PENDING_SENDERS }, () => null);
  // No senders: the one-line note, its placeholder too when the last answer had none.
  const none = stats ? rows.length === 0 : shape?.senders === 0;
  return (
    <section className="stats__section" aria-label="Top senders">
      <div className="stats__heading">
        <h3>Top senders</h3>
      </div>
      {none ? (
        <p className="stats__empty">
          {stats ? `No mail received in these ${days} days.` : <Skeleton width="28ch" />}
        </p>
      ) : (
        <table className="stats__senders">
          <thead>
            <tr>
              <th scope="col">Sender</th>
              <th scope="col">Lands in</th>
              <th scope="col" className="stats__num">
                a week
              </th>
              <th scope="col" className="stats__num">
                opened
              </th>
              <th scope="col" className="stats__num">
                replied
              </th>
              <th scope="col">
                <span className="stats__sr">Unsubscribe</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s, i) => (
              <SenderRow key={s ? `${s.accountId}\n${s.sender}` : i} sender={s} days={days} />
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function SenderRow({ sender: s, days }: { sender: SenderStats | null; days: number }) {
  return (
    <tr>
      <td className="stats__who">
        <span className="stats__who-name">
          {s ? s.name || s.sender : <Skeleton width="14ch" />}
        </span>
        <span className="stats__who-address">
          {s ? s.name ? s.sender : "\u00a0" : <Skeleton width="20ch" />}
        </span>
      </td>
      <td>
        {s ? (
          <span className="stats__tab">{TAB_NAMES[s.tab] ?? s.tab}</span>
        ) : (
          <Skeleton width="8ch" />
        )}
      </td>
      <td className="stats__num">{s ? rate(s.received, days, 7) : <Skeleton width="3ch" />}</td>
      <td className="stats__num">{s ? percent(s.opened, s.received) : <Skeleton width="3ch" />}</td>
      <td className="stats__num">{s ? count(s.replied) : <Skeleton width="2ch" />}</td>
      <td className="stats__action">
        {s ? <UnsubscribeButton sender={s} /> : <Skeleton width="10ch" />}
      </td>
    </tr>
  );
}

function UnsubscribeButton({ sender }: { sender: SenderStats }) {
  // Senders unsubscribed from this session, so no page offers it again (the conversation's too).
  const state = useUnsubscribeStore((s) =>
    sender.messageId ? s.senders[messageKey(sender.accountId, sender.messageId)] : undefined,
  );
  const who = sender.name || sender.sender;

  if (sender.unsubscribe === "none" || !sender.threadId) {
    return (
      <span
        className="stats__no-unsubscribe"
        title="This sender's mail has no unsubscribe link. A sender rule or filter can file it instead."
      >
        No unsubscribe
      </span>
    );
  }
  if (state === "done" || state === "opened") {
    return (
      <span className="stats__no-unsubscribe">{state === "done" ? "Unsubscribed" : "Opened"}</span>
    );
  }

  async function unsubscribe() {
    const outcome = await unsubscribeFrom({
      accountId: sender.accountId,
      threadId: sender.threadId!,
      messageId: sender.messageId,
      who,
    });
    // A message to send opens over everything: this window would hide it.
    if (outcome === "email") useStatsStore.getState().close();
  }

  return (
    <Button
      size="sm"
      disabled={state === "busy"}
      aria-label={`Unsubscribe from ${who}`}
      onClick={() => void unsubscribe()}
    >
      Unsubscribe
    </Button>
  );
}
