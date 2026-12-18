-- Optional time of day for a due date (HH:MM, local). reminded = the "date time" a reminder was sent for,
-- so moving the ticket to a new date or time reminds again.
ALTER TABLE tickets ADD COLUMN due_time TEXT;
ALTER TABLE tickets ADD COLUMN reminded TEXT;

-- Push notifications through the user's Gotify. digest_time NULL turns the morning digest off.
ALTER TABLE users ADD COLUMN gotify_url TEXT;
ALTER TABLE users ADD COLUMN gotify_token TEXT;
ALTER TABLE users ADD COLUMN digest_time TEXT DEFAULT '07:30';
ALTER TABLE users ADD COLUMN remind_minutes INTEGER NOT NULL DEFAULT 30;
ALTER TABLE users ADD COLUMN last_digest TEXT;
