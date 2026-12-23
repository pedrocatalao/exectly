-- A schedule's runs on their way to GitHub. A row is written in the same transaction that moves the schedule to
-- its next time, and goes once GitHub's answer is recorded in runs. One still here a minute later was cut off, or
-- GitHub had no answer: src/pendingRuns.ts looks on GitHub whether it started, and sends it again if it didn't.
CREATE TABLE pending_runs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id   INTEGER NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  scheduled_for INTEGER NOT NULL,            -- when it was due
  claimed_at    INTEGER NOT NULL,            -- when it was first sent
  tried_at      INTEGER NOT NULL,            -- when it was last sent, or looked for
  tries         INTEGER NOT NULL DEFAULT 1,
  retry_at      INTEGER NOT NULL,            -- when to look at it (again)
  give_up_at    INTEGER NOT NULL,            -- it isn't sent any more from here on
  last_status   INTEGER NOT NULL DEFAULT 0,  -- GitHub's last answer (HTTP status, 0 for none), and what it said
  last_error    TEXT
);
CREATE INDEX pending_runs_retry ON pending_runs(retry_at);
CREATE INDEX pending_runs_schedule ON pending_runs(schedule_id);
