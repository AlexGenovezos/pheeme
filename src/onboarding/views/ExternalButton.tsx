import { Button } from "../../components/ui/Button";
import { toastError } from "../../components/ui/Toast";
import { openExternal } from "../../lib/tauri";
import { useFlash } from "./useFlash";

export function ExternalButton({
  label,
  url,
  primary,
}: {
  label: string;
  url: string;
  primary?: boolean;
}) {
  const [failed, flash] = useFlash();
  return (
    <Button
      variant={primary ? "primary" : "secondary"}
      size={primary ? "lg" : "sm"}
      className="external"
      onClick={() =>
        void openExternal(url).catch((error: unknown) =>
          // No browser could be opened: hand the user the link instead.
          navigator.clipboard.writeText(url).then(flash, () => toastError(error)),
        )
      }
    >
      {failed ? "Link copied: paste it in your browser" : `${label} ↗`}
    </Button>
  );
}
