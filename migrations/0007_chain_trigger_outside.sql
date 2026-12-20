-- A chain starts only from its trigger's runs in its own repo, unless this is on: runs whose code
-- comes from another repo (pull requests from forks) start it too.
ALTER TABLE chains ADD COLUMN trigger_outside INTEGER NOT NULL DEFAULT 0;
