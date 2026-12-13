-- Notifications: Slack and Google Chat channels an account's schedules can post to.

-- A channel, set up once per account (organization or user). url_sealed is the
-- incoming-webhook URL, sealed (AES-GCM) like the user tokens: whoever has the
-- URL can post to the channel, so the API never sends it back. url_hint is what
-- the UI shows instead (host and its last characters).
CREATE TABLE destinations (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id  INTEGER NOT NULL REFERENCES accounts(id),
  kind        TEXT NOT NULL,                  -- 'slack' | 'gchat'
  name        TEXT NOT NULL,
  url_sealed  TEXT NOT NULL,
  url_hint    TEXT NOT NULL,
  created_by  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_by  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX destinations_account ON destinations(account_id);

-- Which channels a schedule posts to, and on which events.
CREATE TABLE schedule_notify (
  schedule_id    INTEGER NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  destination_id INTEGER NOT NULL REFERENCES destinations(id) ON DELETE CASCADE,
  on_started     INTEGER NOT NULL DEFAULT 0,
  on_succeeded   INTEGER NOT NULL DEFAULT 0,
  on_failed      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (schedule_id, destination_id)
);
CREATE INDEX schedule_notify_destination ON schedule_notify(destination_id);

-- What a run has already been announced as (1 started, 2 succeeded, 4 failed),
-- so a webhook GitHub delivers twice posts once.
ALTER TABLE runs ADD COLUMN notified INTEGER NOT NULL DEFAULT 0;
