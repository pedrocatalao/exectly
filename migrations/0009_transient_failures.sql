-- A dispatch that failed because GitHub (or the network) was having a moment, rather than because of the
-- schedule: no answer, a 5xx, or a rate limit. It's recorded like any failure but doesn't count toward
-- the 10-in-a-row pause, so a GitHub outage can't switch off per-minute schedules.
ALTER TABLE runs ADD COLUMN transient INTEGER NOT NULL DEFAULT 0;

DROP TRIGGER runs_after_insert;

-- Keeps the schedule's last run and failure streak current without extra queries from the tick. Ten
-- failed dispatches in a row pause the schedule; a transient one leaves the count as it was.
CREATE TRIGGER runs_after_insert AFTER INSERT ON runs
BEGIN
  UPDATE schedules SET
    last_run_id    = NEW.id,
    failure_streak = CASE WHEN NEW.error IS NULL THEN 0 WHEN NEW.transient THEN failure_streak ELSE failure_streak + 1 END,
    enabled        = CASE WHEN NEW.error IS NOT NULL AND NOT NEW.transient AND failure_streak + 1 >= 10 THEN 0 ELSE enabled END,
    next_run_at    = CASE WHEN NEW.error IS NOT NULL AND NOT NEW.transient AND failure_streak + 1 >= 10 THEN NULL ELSE next_run_at END,
    pause_kind     = CASE WHEN NEW.error IS NOT NULL AND NOT NEW.transient AND failure_streak + 1 >= 10 THEN 'failures' ELSE pause_kind END,
    paused_reason  = CASE WHEN NEW.error IS NOT NULL AND NOT NEW.transient AND failure_streak + 1 >= 10
                          THEN 'Paused after 10 failed dispatches: ' || NEW.error ELSE paused_reason END
  WHERE id = NEW.schedule_id;
END;
