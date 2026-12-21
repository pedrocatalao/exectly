-- What the hourly usage check (src/usage.ts) has already emailed about today, so each limit warns at
-- most once a day. `what` is a limit's key, or 'check-failed'. Rows older than a week are deleted.
CREATE TABLE usage_warnings (
  day  TEXT NOT NULL, -- YYYY-MM-DD, UTC
  what TEXT NOT NULL,
  PRIMARY KEY (day, what)
);
