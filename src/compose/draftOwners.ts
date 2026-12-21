import { setDraftOwner } from "../lib/tauri";

type Claim = { accountId: string; draftId: string; token: string };

// Local panel ids change on Undo. The native claim stays live across that handoff.
const owners = new Map<number, Claim>();

export async function claimDraft(id: number, accountId: string, draftId?: string | null) {
  if (!draftId) return;
  const current = owners.get(id);
  if (current?.accountId === accountId && current.draftId === draftId) return;
  const claim = { accountId, draftId, token: crypto.randomUUID() };
  await setDraftOwner(claim, false);
  releaseDraft(id);
  owners.set(id, claim);
}

export function transferDraft(from: number, to: number) {
  const claim = owners.get(from);
  if (!claim) return;
  owners.delete(from);
  owners.set(to, claim);
}

export function releaseDraft(id: number) {
  const claim = owners.get(id);
  if (!claim) return;
  owners.delete(id);
  void setDraftOwner(claim, true).catch((err) => console.warn("Couldn't release draft", err));
}

export function resetDraftOwnersForTests() {
  owners.clear();
}
