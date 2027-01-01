// "Create label…" from the command palette, and showing a label Gmail just made.
import type { LabelInfo } from "../lib/tauri";
import { resolveActiveAccount } from "../mail/mailboxes";
import { useLabelStore } from "../store/labelStore";
import { useAccountStore } from "../store/accountStore";
import { useUiStore } from "../store/uiStore";
import { openLabelDialog } from "./dialogStore";

/** Opens the new-label dialog for the account in view. */
export function openCreateLabel(): void {
  const { mailbox, activeAccountId } = useUiStore.getState();
  const accountId = resolveActiveAccount(
    mailbox.accountId ?? activeAccountId,
    useAccountStore.getState().accounts,
  );
  if (!accountId) return;
  openLabelDialog({ mode: "create", accountId });
}

/** Puts a label Gmail just made into the account's labels, so pickers show it before the next sync. */
export function addCreatedLabel(accountId: string, created: LabelInfo): void {
  useLabelStore.setState((s) => ({
    labels: {
      ...s.labels,
      [accountId]: [...(s.labels[accountId] ?? []).filter((l) => l.id !== created.id), created],
    },
  }));
}
