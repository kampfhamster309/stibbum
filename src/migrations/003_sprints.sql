CREATE TABLE sprints (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL COLLATE NOCASE,
  goal       TEXT NOT NULL DEFAULT '',
  start_date TEXT NOT NULL,
  end_date   TEXT NOT NULL,
  state      TEXT NOT NULL DEFAULT 'planned' CHECK (state IN ('planned','active','closed')),
  closed_at  TEXT,
  UNIQUE (user_id, name)
);
-- At most one active sprint per user.
CREATE UNIQUE INDEX sprints_one_active ON sprints(user_id) WHERE state = 'active';

ALTER TABLE tickets ADD COLUMN sprint_id INTEGER REFERENCES sprints(id) ON DELETE SET NULL;
-- Manual order on the board and in planning; a dropped card gets the midpoint of its neighbours.
ALTER TABLE tickets ADD COLUMN rank REAL NOT NULL DEFAULT 0;
UPDATE tickets SET rank = id;
CREATE INDEX tickets_sprint ON tickets(sprint_id);
