-- Which channels a chain's steps post to, and on which events (as schedule_notify has for schedules).
-- The trigger isn't one of them: its schedule posts it.
CREATE TABLE chain_notify (
  chain_id       INTEGER NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
  destination_id INTEGER NOT NULL REFERENCES destinations(id) ON DELETE CASCADE,
  on_started     INTEGER NOT NULL DEFAULT 0,
  on_succeeded   INTEGER NOT NULL DEFAULT 0,
  on_failed      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chain_id, destination_id)
);
CREATE INDEX chain_notify_destination ON chain_notify(destination_id);

-- What a step has already been announced as (1 started, 2 succeeded, 4 failed), as on runs.
ALTER TABLE chain_steps ADD COLUMN notified INTEGER NOT NULL DEFAULT 0;
