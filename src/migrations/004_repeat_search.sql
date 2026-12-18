-- Recurrence like "1d", "2w", "1m", "1y". Completing the ticket creates the next occurrence,
-- which then carries the recurrence; the completed one keeps NULL.
ALTER TABLE tickets ADD COLUMN repeat TEXT;
CREATE INDEX tickets_due ON tickets(due_date) WHERE due_date IS NOT NULL;

-- Full-text search over title, description and all comments of a ticket (rowid = tickets.id).
CREATE VIRTUAL TABLE ticket_search USING fts5(title, description, comments, tokenize = 'unicode61 remove_diacritics 2');

INSERT INTO ticket_search (rowid, title, description, comments)
  SELECT t.id, t.title, t.description, coalesce((SELECT group_concat(body, ' ') FROM comments c WHERE c.ticket_id = t.id), '')
  FROM tickets t;

CREATE TRIGGER ticket_search_insert AFTER INSERT ON tickets BEGIN
  INSERT INTO ticket_search (rowid, title, description, comments) VALUES (new.id, new.title, new.description, '');
END;
CREATE TRIGGER ticket_search_update AFTER UPDATE OF title, description ON tickets BEGIN
  UPDATE ticket_search SET title = new.title, description = new.description WHERE rowid = new.id;
END;
CREATE TRIGGER ticket_search_delete AFTER DELETE ON tickets BEGIN
  DELETE FROM ticket_search WHERE rowid = old.id;
END;
CREATE TRIGGER ticket_search_comment AFTER INSERT ON comments BEGIN
  UPDATE ticket_search SET comments = (SELECT group_concat(body, ' ') FROM comments WHERE ticket_id = new.ticket_id)
  WHERE rowid = new.ticket_id;
END;
