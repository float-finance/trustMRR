-- Contact email for the listing's owner. Private: never shown on public pages.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS email text;
