-- Files on tickets (photos from the phone). The bytes live in DATA_DIR/files/<id>, not in the database.
CREATE TABLE attachments (
  id         INTEGER PRIMARY KEY,
  ticket_id  INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  type       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX attachments_ticket ON attachments(ticket_id);
