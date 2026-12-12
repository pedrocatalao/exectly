-- The run flow's data, kept because it never changes.
-- The jobs of a workflow file at a commit (or at a blob, for the default branch).
CREATE TABLE workflow_jobs (
  repo_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  ref TEXT NOT NULL,
  jobs_json TEXT NOT NULL,
  PRIMARY KEY (repo_id, path, ref)
);
-- A finished run's flow (its jobs and steps as GitHub reported them), per attempt.
CREATE TABLE run_jobs (
  run_id INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  flow_json TEXT NOT NULL,
  PRIMARY KEY (run_id, attempt)
);
