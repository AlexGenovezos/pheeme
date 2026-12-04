-- Stats and sender rules read one account's mail since a date. `idx_messages_date` holds
-- every account's mail in one date order, so those reads walked the other accounts' recent
-- mail too; this one seeks straight to the account's window.
--
-- Partial, so only a query that constrains `date` can use it. As a plain index SQLite chose it
-- over `idx_messages_thread` for a conversation's messages (`account_id = ? AND thread_id = ?
-- ORDER BY date`), reading the whole account to skip sorting a few rows.
CREATE INDEX IF NOT EXISTS idx_messages_account_date ON messages(account_id, date DESC)
  WHERE date IS NOT NULL;
