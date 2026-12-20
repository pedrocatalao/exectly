-- How long Exectly keeps things (see src/retention.ts and /privacy).

-- When the App was uninstalled from an account. A reinstall within 30 days
-- brings its schedules, chains and channels back; after that they're deleted.
ALTER TABLE accounts ADD COLUMN uninstalled_at INTEGER;
UPDATE accounts SET uninstalled_at = updated_at WHERE installation_id IS NULL;

-- When each cached GitHub answer was stored. After 30 days it's dropped, and
-- read from GitHub again if it's needed.
ALTER TABLE workflow_cache ADD COLUMN cached_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE workflow_jobs ADD COLUMN cached_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE run_jobs ADD COLUMN cached_at INTEGER NOT NULL DEFAULT 0;
UPDATE workflow_cache SET cached_at = unixepoch() * 1000;
UPDATE workflow_jobs SET cached_at = unixepoch() * 1000;
UPDATE run_jobs SET cached_at = unixepoch() * 1000;
CREATE INDEX workflow_cache_cached ON workflow_cache(cached_at);
CREATE INDEX workflow_jobs_cached ON workflow_jobs(cached_at);
CREATE INDEX run_jobs_cached ON run_jobs(cached_at);
CREATE INDEX users_last_login ON users(last_login_at);
