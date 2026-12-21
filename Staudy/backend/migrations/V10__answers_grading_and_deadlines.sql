ALTER TABLE rounds
    MODIFY COLUMN active_slot CHAR(1) GENERATED ALWAYS AS (
        CASE WHEN state IN ('GENERATING', 'ANSWERING', 'GRADING', 'REVIEWING')
             THEN CASE WHEN kind = 'NORMAL' THEN 'N' ELSE 'P' END
        END
    ) STORED;

ALTER TABLE jobs
    DROP INDEX kind,
    ADD COLUMN single_target BINARY(16) GENERATED ALWAYS AS (
        CASE WHEN kind<>'SUBJECTIVE_GRADING' THEN target_id END
    ) STORED,
    ADD UNIQUE INDEX ux_jobs_single_target (kind, single_target),
    ADD UNIQUE INDEX ux_jobs_target_attempt (kind, target_id, attempt_no);

ALTER TABLE round_items
    ADD COLUMN deadline_at TIMESTAMP(6) NULL,
    ADD INDEX ix_round_items_deadline (deadline_at, round_id, position);

ALTER TABLE attempts
    MODIFY COLUMN selected_bitmask TINYINT UNSIGNED NULL,
    MODIFY COLUMN correct BOOLEAN NULL,
    MODIFY COLUMN submitted_at TIMESTAMP(6) NULL DEFAULT CURRENT_TIMESTAMP(6),
    ADD COLUMN answer_text TEXT,
    ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT 'GRADED',
    ADD COLUMN settled_at TIMESTAMP(6) NULL,
    ADD COLUMN grading_job_id BINARY(16),
    ADD COLUMN grading_failure_code VARCHAR(64),
    ADD COLUMN grade_provider VARCHAR(16),
    ADD COLUMN grade_model VARCHAR(200),
    ADD COLUMN grading_reason TEXT;

UPDATE attempts SET settled_at=submitted_at WHERE status='GRADED';

ALTER TABLE attempts
    ADD CONSTRAINT ck_attempt_settlement CHECK (
        (status='GRADED' AND correct IS NOT NULL AND submitted_at IS NOT NULL
            AND ((selected_bitmask IS NOT NULL AND answer_text IS NULL)
                OR (selected_bitmask IS NULL AND answer_text IS NOT NULL AND grading_reason IS NOT NULL)))
        OR (status='TIMED_OUT' AND correct IS NOT NULL AND correct=FALSE
            AND selected_bitmask IS NULL AND submitted_at IS NULL AND answer_text IS NULL AND settled_at IS NOT NULL)
        OR (status IN ('NOT_STARTED','GRADING','GRADING_FAILED') AND correct IS NULL
            AND selected_bitmask IS NULL AND submitted_at IS NOT NULL AND answer_text IS NOT NULL AND settled_at IS NULL)
    );
