CREATE TABLE chat_turns (
    id BINARY(16) NOT NULL PRIMARY KEY,
    wrong_question_id BINARY(16) NOT NULL,
    attempt_id BINARY(16) NOT NULL,
    client_message_id BINARY(16) NOT NULL,
    turn_no INT UNSIGNED NOT NULL,
    user_text TEXT NOT NULL,
    assistant_text TEXT,
    status VARCHAR(16) NOT NULL,
    error_code VARCHAR(48),
    created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    active_slot TINYINT GENERATED ALWAYS AS (
        CASE WHEN status IN ('WAITING','RUNNING') THEN 1 END
    ) STORED,
    UNIQUE (wrong_question_id, client_message_id),
    UNIQUE (wrong_question_id, turn_no),
    UNIQUE (wrong_question_id, active_slot),
    FOREIGN KEY (wrong_question_id) REFERENCES wrong_questions (id),
    FOREIGN KEY (attempt_id) REFERENCES attempts (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
