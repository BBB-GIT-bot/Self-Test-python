ALTER TABLE user_feedback
    ADD COLUMN report_category VARCHAR(16),
    ADD COLUMN report_description VARCHAR(500),
    ADD COLUMN report_test_id BINARY(16),
    ADD COLUMN report_question_id BINARY(16),
    ADD COLUMN report_round_id BINARY(16),
    ADD COLUMN report_round_no INT UNSIGNED,
    ADD COLUMN report_position INT UNSIGNED;
