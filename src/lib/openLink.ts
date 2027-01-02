import { toast, toastError } from "../components/ui/Toast";
import { openExternal } from "./tauri";

/** Opens `url` in the browser. When that fails, copies it and says so, for pages that don't show the link. */
export function openOrCopy(url: string) {
  void openExternal(url).catch((error: unknown) =>
    navigator.clipboard.writeText(url).then(
      () =>
        toast({
          title: "Couldn't open the link",
          description: "Pheeme copied it instead. Paste it into your browser.",
          tone: "danger",
        }),
      () => toastError(error),
    ),
  );
}
