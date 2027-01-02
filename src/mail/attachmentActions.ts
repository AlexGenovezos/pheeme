import { toast, toastFailure } from "../components/ui/Toast";
import { type AttachmentInfo, openAttachment, revealDownload, saveAttachment } from "../lib/tauri";

/** Say the file `name` is in Downloads, at `path`, with a way to show it in the file manager. */
export function toastSaved(path: string, name: string | null | undefined) {
  toast({
    title: "Saved to Downloads",
    description: name ?? undefined,
    action: {
      label: "Show in folder",
      run: () => void revealDownload(path).catch((e) => toastFailure("Couldn't show the file", e)),
    },
  });
}

/** Save a file to Downloads and say so, with a way to show it in the file manager. */
export async function downloadAttachment(
  accountId: string,
  messageId: string,
  file: AttachmentInfo,
): Promise<void> {
  try {
    const path = await saveAttachment(accountId, messageId, file.id);
    toastSaved(path, file.filename);
  } catch (error) {
    toastFailure("Couldn't save the attachment", error);
  }
}

/** Open a file in the default app for its type. */
export async function openAttachmentExternally(
  accountId: string,
  messageId: string,
  file: AttachmentInfo,
): Promise<void> {
  try {
    await openAttachment(accountId, messageId, file.id);
  } catch (error) {
    toastFailure("Couldn't open the attachment", error);
  }
}
