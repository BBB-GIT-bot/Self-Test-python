ALTER TABLE rounds
    ADD COLUMN question_mode VARCHAR(20),
    ADD COLUMN round_difficulty VARCHAR(16),
    ADD COLUMN time_policy VARCHAR(16),
    ADD COLUMN planned_single TINYINT UNSIGNED,
    ADD COLUMN planned_multi TINYINT UNSIGNED,
    ADD COLUMN planned_subjective TINYINT UNSIGNED;

ALTER TABLE questions
    MODIFY COLUMN correct_bitmask TINYINT UNSIGNED NULL,
    ADD COLUMN reference_answer TEXT,
    ADD COLUMN required_points JSON,
    ADD CONSTRAINT ck_questions_answer_type CHECK (
        (kind = 'SUBJECTIVE' AND correct_bitmask IS NULL AND reference_answer IS NOT NULL AND required_points IS NOT NULL)
        OR (kind IN ('SINGLE', 'MULTI') AND correct_bitmask IS NOT NULL AND correct_bitmask BETWEEN 1 AND 15
            AND reference_answer IS NULL AND required_points IS NULL)
    );
