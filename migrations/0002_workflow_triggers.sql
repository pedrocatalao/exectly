-- What triggers each workflow ({ "events": [...], "crons": [...] }), for the
-- workflows overview. NULL on rows cached before this column existed; those
-- are re-read from GitHub on the next load.
ALTER TABLE workflow_cache ADD COLUMN triggers_json TEXT;
