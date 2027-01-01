-- Whether All Mail shows the thread: some message of it is outside Spam and Trash. Its labels
-- can't say: an archived conversation with one trashed message carries only TRASH, as a wholly
-- trashed one does, so All Mail left it out of its list and its count.
ALTER TABLE threads ADD COLUMN in_all_mail INTEGER NOT NULL DEFAULT 1;

UPDATE threads SET in_all_mail = 0
WHERE EXISTS (
    SELECT 1 FROM thread_labels e
    WHERE e.account_id = threads.account_id AND e.thread_id = threads.id
      AND e.label_id IN ('SPAM', 'TRASH'))
  AND NOT EXISTS (
    SELECT 1 FROM messages m
    WHERE m.account_id = threads.account_id AND m.thread_id = threads.id
      AND NOT EXISTS (
        SELECT 1 FROM json_each(CASE WHEN json_valid(m.label_ids) THEN m.label_ids ELSE '[]' END)
        WHERE value IN ('SPAM', 'TRASH')));

-- `ALL` counted threads in neither Spam nor Trash (migration 020): add those partly in them.
INSERT INTO label_thread_counts (account_id, label_id, total, unread)
SELECT t.account_id, 'ALL', COUNT(*),
       COALESCE(SUM(t.unread_count > 0 AND EXISTS (
         SELECT 1 FROM thread_labels u
         WHERE u.account_id = t.account_id AND u.thread_id = t.id AND u.label_id = 'UNREAD')), 0)
FROM threads t
WHERE t.in_all_mail = 1 AND EXISTS (
  SELECT 1 FROM thread_labels e
  WHERE e.account_id = t.account_id AND e.thread_id = t.id AND e.label_id IN ('SPAM', 'TRASH'))
GROUP BY t.account_id
ON CONFLICT (account_id, label_id) DO UPDATE SET
  total = total + excluded.total, unread = unread + excluded.unread;
