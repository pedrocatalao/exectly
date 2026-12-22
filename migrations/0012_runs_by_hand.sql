-- Runs someone started from Exectly with a workflow's or a chain's Run now, while its workflow has a
-- schedule that posts somewhere: they post to the same channels. A row goes once its run has ended.
CREATE TABLE runs_by_hand (
  workflow_run_id INTEGER PRIMARY KEY,  -- GitHub's
  repo_id         INTEGER NOT NULL,
  workflow_id     INTEGER NOT NULL,
  started_by      TEXT NOT NULL,        -- login
  started_at      INTEGER NOT NULL,
  notified        INTEGER NOT NULL DEFAULT 0  -- 1 once "started" was posted
);
