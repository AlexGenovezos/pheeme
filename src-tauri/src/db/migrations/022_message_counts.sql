-- How much mail each account has cached and how much of it has a body, kept as messages change
-- instead of counted on every read. The mailbox progress (`sync_state::progress`) is asked every
-- 2 s while a mailbox downloads or is re-checked, and counting `fully_fetched` read every message
-- row, bodies and all: on a 1.1 GB encrypted cache that decrypted the whole database each time
-- and kept a core busy for the hours a re-check takes (v0.41).
CREATE TABLE message_counts (
  account_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  messages INTEGER NOT NULL,
  downloaded INTEGER NOT NULL
) WITHOUT ROWID;

INSERT INTO message_counts (account_id, messages, downloaded)
SELECT account_id, COUNT(*), COALESCE(SUM(fully_fetched != 0), 0)
-- Read in table order: through an index, SQLCipher fetched the rows out of order, 3x slower.
FROM messages NOT INDEXED
GROUP BY account_id;

-- An upsert that finds the message cached is an UPDATE, so only new messages count here.
CREATE TRIGGER message_counts_insert AFTER INSERT ON messages
BEGIN
  INSERT INTO message_counts (account_id, messages, downloaded)
  VALUES (new.account_id, 1, new.fully_fetched != 0)
  ON CONFLICT (account_id) DO UPDATE SET
    messages = messages + 1,
    downloaded = downloaded + excluded.downloaded;
  -- Mail arriving above a resync's position counts as re-read, as it would have been counted.
  UPDATE app_settings SET value = CAST(value AS INTEGER) + 1
  WHERE key = 'resync_checked.' || new.account_id
    AND EXISTS (SELECT 1 FROM app_settings p
                WHERE p.key = 'resync.' || new.account_id AND p.value <> '' AND new.id >= p.value);
END;

-- Also runs for the messages of a removed account, whose row then goes with it.
CREATE TRIGGER message_counts_delete AFTER DELETE ON messages
BEGIN
  UPDATE message_counts
  SET messages = messages - 1, downloaded = downloaded - (old.fully_fetched != 0)
  WHERE account_id = old.account_id;
  UPDATE app_settings SET value = CAST(value AS INTEGER) - 1
  WHERE key = 'resync_checked.' || old.account_id
    AND EXISTS (SELECT 1 FROM app_settings p
                WHERE p.key = 'resync.' || old.account_id AND p.value <> '' AND old.id >= p.value);
END;

CREATE TRIGGER message_counts_downloaded AFTER UPDATE OF fully_fetched ON messages
WHEN (old.fully_fetched != 0) != (new.fully_fetched != 0)
BEGIN
  UPDATE message_counts
  SET downloaded = downloaded + (new.fully_fetched != 0) - (old.fully_fetched != 0)
  WHERE account_id = new.account_id;
END;

-- A resync (after Gmail's history expired) now keeps the count of cached ids at or above its
-- position beside it, instead of the progress counting them: each slice adds what it re-read
-- (`settings::advance_resync`), and the triggers above add and remove mail cached or deleted
-- above the position meanwhile. One in progress starts from that count, read from the primary
-- key alone (`+account_id`, as `messages::ids_below` does).
INSERT INTO app_settings (key, value)
SELECT 'resync_checked.' || substr(r.key, 8),
       CASE WHEN r.value = '' THEN 0 ELSE (
         SELECT COUNT(*) FROM messages m
         WHERE +m.account_id = substr(r.key, 8) AND m.id >= r.value
       ) END
FROM app_settings r
WHERE r.key LIKE 'resync.%';
