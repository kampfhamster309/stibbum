-- Where links in notifications point: the address the user had open when saving the reminder settings.
ALTER TABLE users ADD COLUMN link_base TEXT;
