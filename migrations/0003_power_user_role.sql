-- Add the "power_user" role (between listener and contributor).
--
-- D1 keeps PRAGMA foreign_keys = ON and does not allow disabling it, so
-- dropping and recreating `users` would fire ON DELETE CASCADE / SET NULL on
-- devices, pairing_codes, media_progress, listening_daily, uploads, items,
-- podcast_feeds, item_edits and invites. Swapping only the `role` column via
-- ADD / UPDATE / DROP / RENAME updates the column-level CHECK constraint
-- without touching parent rows or triggering foreign-key actions.

ALTER TABLE users ADD COLUMN role_new TEXT NOT NULL DEFAULT 'listener'
  CHECK (role_new IN ('listener', 'power_user', 'contributor', 'admin'));
UPDATE users SET role_new = role;
ALTER TABLE users DROP COLUMN role;
ALTER TABLE users RENAME COLUMN role_new TO role;

ALTER TABLE invites ADD COLUMN role_new TEXT NOT NULL DEFAULT 'listener'
  CHECK (role_new IN ('listener', 'power_user', 'contributor', 'admin'));
UPDATE invites SET role_new = role;
ALTER TABLE invites DROP COLUMN role;
ALTER TABLE invites RENAME COLUMN role_new TO role;
