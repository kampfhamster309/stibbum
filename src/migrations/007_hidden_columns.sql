-- Board columns a project does not use, comma separated statuses, e.g. "backlog,blocked".
ALTER TABLE projects ADD COLUMN hidden_statuses TEXT NOT NULL DEFAULT '';
