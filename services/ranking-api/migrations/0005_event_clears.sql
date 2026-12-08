-- Daily Cintia special event: who beat it. One row per (device, game, day).
-- Keyed by DEVICE (not @) so a rename keeps the badge. The badge is read through device_identities.
CREATE TABLE IF NOT EXISTS event_clears (
  device_id TEXT NOT NULL,
  game_id TEXT NOT NULL,
  play_date TEXT NOT NULL,
  cleared_at TEXT NOT NULL,
  PRIMARY KEY (device_id, game_id, play_date)
);
