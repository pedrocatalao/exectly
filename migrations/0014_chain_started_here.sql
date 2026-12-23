-- A chain can start only from runs Exectly started itself, and only when they had certain inputs:
-- NULL: any run of the trigger; {}: only runs started here; {"target":"dev"}: only those with these inputs.
ALTER TABLE chains ADD COLUMN trigger_inputs TEXT;

-- What each run Exectly started was sent with, as GitHub doesn't tell a run's inputs. Not the runs a chain
-- started: they never start another.
CREATE TABLE started_here (
  workflow_run_id INTEGER PRIMARY KEY,  -- GitHub's
  inputs_json     TEXT NOT NULL,
  started_at      INTEGER NOT NULL
);
