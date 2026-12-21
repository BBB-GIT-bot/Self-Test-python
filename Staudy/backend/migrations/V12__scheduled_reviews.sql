ALTER TABLE rounds ADD COLUMN practice_purpose VARCHAR(16);

ALTER TABLE wrong_questions
    ADD COLUMN review_stage TINYINT UNSIGNED NOT NULL DEFAULT 0,
    ADD COLUMN due_on DATE,
    ADD INDEX ix_wrong_review_due (test_id, due_on, id);

UPDATE wrong_questions
SET due_on = DATE(UTC_TIMESTAMP() + INTERVAL 8 HOUR)
WHERE mastery_state = 'PENDING' AND due_on IS NULL;

CREATE TABLE scheduled_review_requests (
    owner_id BINARY(16) NOT NULL,
    request_key BINARY(16) NOT NULL,
    test_id BINARY(16) NOT NULL,
    response_status SMALLINT UNSIGNED NOT NULL,
    response_data JSON NOT NULL,
    PRIMARY KEY (owner_id, request_key),
    CONSTRAINT fk_scheduled_request_test FOREIGN KEY (owner_id, test_id)
        REFERENCES tests (user_id, id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
