import { useEffect, useState } from "react";
import { Skeleton } from "../components/ui/Skeleton";
import { getSyncProgress, type SyncProgress } from "../lib/tauri";

/** Poll only while Accounts settings is mounted; never overlap IPC requests. */
export function useSyncProgress() {
  const [progress, setProgress] = useState<SyncProgress[] | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    let stopped = false;
    const timer: { id?: ReturnType<typeof setTimeout> } = {};
    async function refresh() {
      try {
        const value = await getSyncProgress();
        if (!stopped) {
          setProgress(value);
          setUnavailable(false);
        }
      } catch {
        if (!stopped) setUnavailable(true);
      } finally {
        if (!stopped) timer.id = setTimeout(() => void refresh(), 2000);
      }
    }
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer.id);
    };
  }, []);
  return { progress, unavailable };
}

export function MailSyncProgress({
  email,
  progress,
  unavailable,
}: {
  email: string;
  progress?: SyncProgress;
  unavailable: boolean;
}) {
  // Re-checking the cache against Gmail (its change history ran out): how many cached messages are
  // re-read is what's left, so that is what the bar shows.
  const checked = progress?.resyncChecked ?? null;
  const share = (done: number, of: number) =>
    Math.min(99, Math.floor((done / Math.max(of, 1)) * 100));
  // Gmail's size is a snapshot: new mail may arrive during the backfill. Only
  // the final page can establish completion, even if every known id is cached.
  const percent =
    checked !== null
      ? share(checked, progress!.syncedMessages)
      : progress?.complete
        ? 100
        : progress?.totalMessages
          ? share(progress.syncedMessages, progress.totalMessages)
          : undefined;
  const count = !progress
    ? "Preparing mail sync…"
    : checked !== null
      ? `${checked.toLocaleString()} of ${progress.syncedMessages.toLocaleString()} messages checked against Gmail`
      : progress.totalMessages !== null
        ? `${progress.syncedMessages.toLocaleString()} of ${progress.totalMessages.toLocaleString()} messages synced`
        : `${progress.syncedMessages.toLocaleString()} messages synced · Counting mail…`;
  const heading =
    checked !== null
      ? "Checking mail with Gmail"
      : progress?.complete
        ? "Mailbox synced"
        : "Mail sync";
  return (
    <div className="settings-sync">
      <div className="settings-sync__heading">
        <span>{heading}</span>
        {percent !== undefined ? (
          <span>{percent}%</span>
        ) : (
          !progress && <Skeleton className="settings-sync__pending" width="4ch" />
        )}
      </div>
      <progress
        className="settings-sync__bar"
        aria-label={`Mail sync for ${email}`}
        aria-valuetext={unavailable ? "Sync progress unavailable" : count}
        max={100}
        value={percent}
      />
      <span className="settings-sync__detail">
        {unavailable ? "Sync progress unavailable. Retrying…" : count}
      </span>
      {/* Always rendered, so the card keeps its height when progress arrives. */}
      <span className="settings-sync__detail">
        {progress ? (
          progress.downloadedMessages.toLocaleString()
        ) : (
          <Skeleton className="settings-sync__pending" width="5ch" />
        )}{" "}
        message bodies available offline. Bodies from the last 180 days download automatically;
        older bodies and attachments download when opened.
      </span>
    </div>
  );
}
