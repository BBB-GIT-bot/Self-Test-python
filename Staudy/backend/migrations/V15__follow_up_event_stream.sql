ALTER TABLE jobs
    MODIFY COLUMN single_target BINARY(16) GENERATED ALWAYS AS (
        CASE WHEN kind NOT IN ('SUBJECTIVE_GRADING','FOLLOW_UP') THEN target_id END
    ) STORED;

ALTER TABLE chat_turns
    ADD COLUMN current_job_id BINARY(16),
    ADD COLUMN reply_seq INT UNSIGNED NOT NULL DEFAULT 0;

UPDATE chat_turns AS c JOIN jobs AS j ON j.kind='FOLLOW_UP' AND j.target_id=c.id
    SET c.current_job_id=j.id;
