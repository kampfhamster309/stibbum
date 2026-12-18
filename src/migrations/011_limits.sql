-- Work-in-progress limit per user and ticket limit per sprint; NULL means no limit.
ALTER TABLE users ADD COLUMN wip_limit INTEGER;
ALTER TABLE sprints ADD COLUMN max_tickets INTEGER;
