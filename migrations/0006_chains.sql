-- Chains: one workflow (the trigger) and what runs after it, as a tree:
-- each step runs when the one it follows succeeds, fails, or either way. An
-- chain belongs to an account; its steps can be in any of that account's
-- repos. It starts when the trigger workflow finishes, however that run was
-- started (except by a chain), or from Run now. It has no times of its
-- own: schedules stay in one place.

CREATE TABLE chains (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id          INTEGER NOT NULL REFERENCES accounts(id),
  name                TEXT NOT NULL,
  -- [{ repo_id, owner, repo, workflow_id, workflow_path, workflow_name, ref, inputs, parent, when }]
  -- Step 0 is the trigger; every other step names the earlier step it follows.
  steps_json          TEXT NOT NULL,
  -- Step 0's workflow and branch, to find the chains a finished run starts.
  trigger_repo_id     INTEGER NOT NULL,
  trigger_workflow_id INTEGER NOT NULL,
  trigger_branch      TEXT NOT NULL,
  tags_json           TEXT NOT NULL DEFAULT '[]',
  enabled             INTEGER NOT NULL DEFAULT 1,
  pause_kind          TEXT,
  paused_reason       TEXT,
  created_by          INTEGER NOT NULL,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX chains_trigger ON chains(trigger_repo_id, trigger_workflow_id) WHERE enabled = 1;
CREATE INDEX chains_account ON chains(account_id);

-- One row per time a chain started (or would have, but its previous run
-- was still going: then it's recorded as skipped).
CREATE TABLE chain_runs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  chain_id   INTEGER NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,             -- 'trigger' | 'manual'
  -- For 'trigger': the GitHub run (and attempt) that finished, so a second
  -- delivery of its webhook starts nothing, while a re-run can.
  trigger_run_id  INTEGER,
  trigger_attempt INTEGER,
  started_at      INTEGER NOT NULL,
  started_by      TEXT,                      -- GitHub login, for Run now
  steps_json      TEXT NOT NULL,             -- the steps as they were when it started
  status          TEXT NOT NULL,             -- running | succeeded | failed | cancelled | skipped
  error           TEXT,
  completed_at    INTEGER
);
CREATE UNIQUE INDEX chain_runs_trigger ON chain_runs(chain_id, trigger_run_id, trigger_attempt) WHERE trigger_run_id IS NOT NULL;
CREATE INDEX chain_runs_chain ON chain_runs(chain_id, id);
CREATE INDEX chain_runs_running ON chain_runs(chain_id) WHERE status = 'running';
CREATE INDEX chain_runs_started ON chain_runs(started_at);

-- One row per step of a run. A step Exectly dispatches is written before the
-- dispatch (dispatch_status 0), so two deliveries of the same webhook can't
-- start it twice. The trigger's row, when a finished run started the
-- chain, is written already completed, with triggered = 1. status and
-- conclusion arrive through the workflow_run webhook, or from the per-minute
-- check (checked_at) when a webhook never came.
CREATE TABLE chain_steps (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id          INTEGER NOT NULL REFERENCES chain_runs(id) ON DELETE CASCADE,
  step            INTEGER NOT NULL,          -- index into the run's steps
  triggered       INTEGER NOT NULL DEFAULT 0,
  dispatched_at   INTEGER NOT NULL,
  dispatch_status INTEGER NOT NULL DEFAULT 0,
  error           TEXT,
  workflow_run_id INTEGER,
  html_url        TEXT,
  status          TEXT,
  conclusion      TEXT,
  started_at      INTEGER,
  completed_at    INTEGER,
  checked_at      INTEGER,
  UNIQUE (run_id, step)
);
CREATE INDEX chain_steps_workflow_run ON chain_steps(workflow_run_id) WHERE workflow_run_id IS NOT NULL;
CREATE INDEX chain_steps_open ON chain_steps(dispatched_at) WHERE status IS NOT 'completed';
