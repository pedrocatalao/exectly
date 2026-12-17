-- Tags on schedules, and which of a schedule's inputs differ from the workflow's
-- defaults. Both tell apart schedules of one workflow, in the list and in
-- notifications.

-- JSON array of up to 5 tags, as typed (deduplicated ignoring case).
ALTER TABLE schedules ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';

-- JSON array of input names whose value isn't the workflow's default, in the
-- workflow's order. Worked out when the schedule's inputs are saved.
ALTER TABLE schedules ADD COLUMN changed_inputs_json TEXT NOT NULL DEFAULT '[]';
