-- exectly schema. Times are milliseconds since the epoch (UTC).

-- People who signed in with GitHub. id is the GitHub user id.
CREATE TABLE users (
  id            INTEGER PRIMARY KEY,
  login         TEXT NOT NULL,
  name          TEXT,
  avatar_url    TEXT,
  created_at    INTEGER NOT NULL,
  last_login_at INTEGER NOT NULL
);

-- Browser sessions. id is the SHA-256 of the cookie value, never the value itself.
-- The GitHub user token is sealed (AES-GCM) and only used to ask GitHub what the
-- user can access; dispatches use installation tokens.
CREATE TABLE sessions (
  id                TEXT PRIMARY KEY,
  user_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_sealed      TEXT NOT NULL,
  token_expires_at  INTEGER NOT NULL,
  access_json       TEXT,
  access_checked_at INTEGER,
  created_at        INTEGER NOT NULL,
  expires_at        INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

-- "Organizations": GitHub accounts (orgs or users), keyed by GitHub's own
-- permanent account id. Same login as on GitHub; membership is whatever GitHub
-- says. installation_id is how we currently reach the account: it is NULL
-- while the App is not installed and changes if the App is reinstalled, and
-- the schedules stay attached to the account either way.
CREATE TABLE accounts (
  id              INTEGER PRIMARY KEY,        -- GitHub account id
  login           TEXT NOT NULL,
  type            TEXT NOT NULL,              -- 'Organization' | 'User'
  avatar_url      TEXT,
  installation_id INTEGER,
  suspended       INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE UNIQUE INDEX accounts_installation ON accounts(installation_id) WHERE installation_id IS NOT NULL;

CREATE TABLE schedules (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id      INTEGER NOT NULL REFERENCES accounts(id),
  repo_id         INTEGER NOT NULL,
  owner           TEXT NOT NULL,
  repo            TEXT NOT NULL,
  workflow_id     INTEGER NOT NULL,
  workflow_path   TEXT NOT NULL,
  workflow_name   TEXT NOT NULL,
  ref             TEXT NOT NULL,
  inputs_json     TEXT NOT NULL DEFAULT '{}',
  cron            TEXT NOT NULL,
  timezone        TEXT NOT NULL DEFAULT 'UTC',
  enabled         INTEGER NOT NULL DEFAULT 1,
  next_run_at     INTEGER,                    -- NULL while paused
  failure_streak  INTEGER NOT NULL DEFAULT 0,
  pause_kind      TEXT,                       -- NULL while running: user | failures | invalid | uninstalled | suspended
  paused_reason   TEXT,
  last_run_id     INTEGER,
  created_by      INTEGER NOT NULL,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
-- The only query the per-minute tick runs: due, enabled schedules.
CREATE INDEX schedules_due ON schedules(next_run_at) WHERE enabled = 1;
CREATE INDEX schedules_repo ON schedules(repo_id);
CREATE INDEX schedules_account ON schedules(account_id, pause_kind);

-- One row per dispatch. status/conclusion arrive later through the
-- workflow_run webhook, matched on workflow_run_id.
CREATE TABLE runs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id     INTEGER NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,              -- 'schedule' | 'manual'
  scheduled_for   INTEGER NOT NULL,           -- when it was due
  dispatched_at   INTEGER NOT NULL,
  dispatch_status INTEGER NOT NULL,           -- HTTP status from GitHub, 0 = network error
  error           TEXT,
  workflow_run_id INTEGER,
  html_url        TEXT,
  status          TEXT,                       -- queued | in_progress | completed
  conclusion      TEXT,                       -- success | failure | cancelled | ...
  started_at      INTEGER,
  completed_at    INTEGER
);
CREATE INDEX runs_schedule ON runs(schedule_id, id);
CREATE INDEX runs_dispatched ON runs(dispatched_at);
CREATE UNIQUE INDEX runs_workflow_run ON runs(workflow_run_id) WHERE workflow_run_id IS NOT NULL;

-- Keeps the schedule's last run and failure streak current without extra
-- queries from the tick. Ten dispatch failures in a row pause the schedule.
CREATE TRIGGER runs_after_insert AFTER INSERT ON runs
BEGIN
  UPDATE schedules SET
    last_run_id    = NEW.id,
    failure_streak = CASE WHEN NEW.error IS NULL THEN 0 ELSE failure_streak + 1 END,
    enabled        = CASE WHEN NEW.error IS NOT NULL AND failure_streak + 1 >= 10 THEN 0 ELSE enabled END,
    next_run_at    = CASE WHEN NEW.error IS NOT NULL AND failure_streak + 1 >= 10 THEN NULL ELSE next_run_at END,
    pause_kind     = CASE WHEN NEW.error IS NOT NULL AND failure_streak + 1 >= 10 THEN 'failures' ELSE pause_kind END,
    paused_reason  = CASE WHEN NEW.error IS NOT NULL AND failure_streak + 1 >= 10
                          THEN 'Paused after 10 failed dispatches: ' || NEW.error ELSE paused_reason END
  WHERE id = NEW.schedule_id;
END;

-- Parsed workflow files, keyed by blob sha so each file is parsed once.
CREATE TABLE workflow_cache (
  repo_id      INTEGER NOT NULL,
  path         TEXT NOT NULL,
  sha          TEXT NOT NULL,
  dispatchable INTEGER NOT NULL,
  inputs_json  TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (repo_id, path)
);
