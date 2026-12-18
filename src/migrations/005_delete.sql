-- Keep the search index in step when a comment is deleted.
CREATE TRIGGER ticket_search_comment_delete AFTER DELETE ON comments BEGIN
  UPDATE ticket_search SET comments = coalesce((SELECT group_concat(body, ' ') FROM comments WHERE ticket_id = old.ticket_id), '')
  WHERE rowid = old.ticket_id;
END;
