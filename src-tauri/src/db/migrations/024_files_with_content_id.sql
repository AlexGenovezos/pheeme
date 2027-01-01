-- A file sent with a Content-ID (a PDF, say) was stored as part of the body, so the reader didn't
-- list it. Only an image the body shows is now (`gmail/mime.rs`). Images already stored keep their
-- flag: the body that would tell may no longer be cached.
CREATE TEMP TABLE hidden_files AS
SELECT DISTINCT account_id, message_id FROM attachments
WHERE is_inline = 1 AND mime_type NOT LIKE 'image/%';

UPDATE attachments SET is_inline = 0
WHERE is_inline = 1 AND mime_type NOT LIKE 'image/%';

UPDATE messages SET has_attachment = 1
WHERE (account_id, id) IN (SELECT account_id, message_id FROM hidden_files);

-- As `threads::derive_thread` has it: from the messages outside Spam and Trash, unless none is.
UPDATE threads SET has_attachment = 1
WHERE (account_id, id) IN (
  SELECT t.account_id, t.id
  FROM hidden_files h
  JOIN messages m ON m.account_id = h.account_id AND m.id = h.message_id
  JOIN threads t ON t.account_id = m.account_id AND t.id = m.thread_id
  WHERE t.in_all_mail = 0 OR NOT EXISTS (
    SELECT 1 FROM json_each(CASE WHEN json_valid(m.label_ids) THEN m.label_ids ELSE '[]' END)
    WHERE value IN ('SPAM', 'TRASH')));

DROP TABLE hidden_files;
