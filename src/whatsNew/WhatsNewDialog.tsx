import { useEffect } from "react";
import { version as appVersion } from "../../package.json";
import { Button } from "../components/ui/Button";
import { DetailDialog } from "../components/ui/DetailDialog";
import { displayVersion } from "../lib/updater";
import { ReleaseNotes } from "../settings/ReleaseNotes";
import { RELEASES } from "../settings/releases";
import { useSettingsStore } from "../settings/settingsStore";
import { releasesSince, useWhatsNewStore } from "./whatsNew";
import "./WhatsNew.css";

/** The notes of every release since the one last run, the first time Pheeme opens after an update. */
export function WhatsNewDialog() {
  const seen = useWhatsNewStore((s) => s.seen);
  const close = useWhatsNewStore((s) => s.close);
  const releases = releasesSince(RELEASES, seen, appVersion);
  const empty = releases.length === 0;
  // A version shipped without notes has nothing to show: remember it and stay closed.
  useEffect(() => {
    if (empty) close();
  }, [empty, close]);
  if (empty) return null;

  const allNotes = () => {
    close();
    useSettingsStore.getState().openSettings("about");
  };
  return (
    <DetailDialog
      title={`What's new in Pheeme ${displayVersion(appVersion)}`}
      onClose={close}
      className="whats-new"
    >
      <div className="detail-dialog__body">
        <ReleaseNotes releases={releases} current={appVersion} />
      </div>
      <div className="detail-dialog__actions">
        <Button onClick={allNotes}>All release notes</Button>
        <Button variant="primary" data-autofocus="" onClick={close}>
          Done
        </Button>
      </div>
    </DetailDialog>
  );
}
