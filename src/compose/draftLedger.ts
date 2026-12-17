// Which Gmail drafts each compose panel has been. Every save makes a new Drafts message, so a panel is known by
// several message ids over its life; a discard, Send later, Send on a draft card and an account switch all read
// these.

/** The Gmail draft a panel's last save made, and the account it was saved in. */
interface SavedDraft {
  accountId: string;
  draftId: string;
  messageId: string;
}

export class DraftLedger {
  /**
   * Each panel's last save. Closing the panel clears it, but a save still out when it closed puts it back on
   * landing: a discard that raced the save reads it then, and forgets it.
   */
  private readonly saved = new Map<number, SavedDraft>();
  /** Every Drafts message each panel's draft has been (the one it was opened from, then one per save). */
  private readonly messages = new Map<number, Set<string>>();
  /** Each panel's account switches, so a save can tell its panel moved meanwhile (even back again). */
  private readonly switches = new Map<number, number>();

  /** Panel `id` holds (or held) Drafts message `messageId`. */
  noteMessage(id: number, messageId: string) {
    const known = this.messages.get(id) ?? new Set<string>();
    this.messages.set(id, known.add(messageId));
  }

  /** Whether panel `id`'s draft has been Drafts message `messageId`. */
  hasMessage(id: number, messageId: string) {
    return this.messages.get(id)?.has(messageId) ?? false;
  }

  /** Every Drafts message panel `id`'s draft has been. */
  messagesOf(id: number): string[] {
    return [...(this.messages.get(id) ?? [])];
  }

  /** A save of panel `id` reached Gmail. */
  noteSaved(id: number, draft: SavedDraft) {
    this.saved.set(id, draft);
    this.noteMessage(id, draft.messageId);
  }

  lastSaved(id: number): SavedDraft | undefined {
    return this.saved.get(id);
  }

  /** How many times panel `id` changed account: a save that sees another count than it started with lost its draft. */
  switchCount(id: number) {
    return this.switches.get(id);
  }

  /** Panel `id` moved to another account: the drafts it was are the old account's, not for its discard or Send later. */
  switchedAccount(id: number) {
    this.switches.set(id, (this.switches.get(id) ?? 0) + 1);
    this.forget(id);
  }

  /** Forget panel `id`'s drafts (after a discard has read them, or when its account changes). */
  forget(id: number) {
    this.saved.delete(id);
    this.messages.delete(id);
  }

  /** Panel `id` closed. A discard that raced a save reads `lastSaved` once the save lands, and forgets it then. */
  close(id: number) {
    this.forget(id);
    this.switches.delete(id);
  }

  clear() {
    this.saved.clear();
    this.messages.clear();
    this.switches.clear();
  }
}
