CREATE TABLE provider_consents (
    user_id BINARY(16) NOT NULL,
    provider VARCHAR(16) NOT NULL,
    consent_version VARCHAR(24) NOT NULL,
    accepted_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (user_id, provider),
    FOREIGN KEY (user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE rounds (
    id BINARY(16) NOT NULL PRIMARY KEY,
    test_id BINARY(16) NOT NULL,
    kind VARCHAR(16) NOT NULL,
    round_no INT UNSIGNED,
    state VARCHAR(16) NOT NULL,
    current_position INT UNSIGNED,
    progress_version INT UNSIGNED NOT NULL DEFAULT 0,
    created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    started_at TIMESTAMP(6),
    finished_at TIMESTAMP(6),
    active_slot CHAR(1) GENERATED ALWAYS AS (
        CASE WHEN state IN ('GENERATING', 'ANSWERING', 'REVIEWING')
             THEN CASE WHEN kind = 'NORMAL' THEN 'N' ELSE 'P' END END
    ) STORED,
    UNIQUE (test_id, id),
    UNIQUE (test_id, active_slot),
    UNIQUE (test_id, kind, round_no),
    INDEX (test_id, kind, state, created_at),
    FOREIGN KEY (test_id) REFERENCES tests (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

ALTER TABLE jobs
    ADD COLUMN test_id BINARY(16),
    ADD FOREIGN KEY (owner_id, test_id) REFERENCES tests (user_id, id);

ALTER TABLE source_chunks ADD UNIQUE (file_id, id);

CREATE TABLE questions (
    id BINARY(16) NOT NULL PRIMARY KEY,
    test_id BINARY(16) NOT NULL,
    origin_round_id BINARY(16) NOT NULL,
    kind VARCHAR(16) NOT NULL,
    stem TEXT NOT NULL,
    options_json JSON NOT NULL,
    correct_bitmask TINYINT UNSIGNED NOT NULL CHECK (correct_bitmask BETWEEN 1 AND 15),
    explanation TEXT NOT NULL,
    UNIQUE (test_id, id),
    FOREIGN KEY (test_id, origin_round_id) REFERENCES rounds (test_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE question_sources (
    test_id BINARY(16) NOT NULL,
    question_id BINARY(16) NOT NULL,
    file_id BINARY(16) NOT NULL,
    chunk_id BINARY(16) NOT NULL,
    PRIMARY KEY (question_id, chunk_id),
    FOREIGN KEY (test_id, question_id) REFERENCES questions (test_id, id),
    FOREIGN KEY (test_id, file_id) REFERENCES files (test_id, id),
    FOREIGN KEY (file_id, chunk_id) REFERENCES source_chunks (file_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE round_items (
    id BINARY(16) NOT NULL PRIMARY KEY,
    test_id BINARY(16) NOT NULL,
    round_id BINARY(16) NOT NULL,
    question_id BINARY(16) NOT NULL,
    position INT UNSIGNED NOT NULL,
    UNIQUE (round_id, id),
    UNIQUE (round_id, position),
    UNIQUE (round_id, question_id),
    FOREIGN KEY (test_id, round_id) REFERENCES rounds (test_id, id),
    FOREIGN KEY (test_id, question_id) REFERENCES questions (test_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE attempts (
    id BINARY(16) NOT NULL PRIMARY KEY,
    round_id BINARY(16) NOT NULL,
    item_id BINARY(16) NOT NULL,
    selected_bitmask TINYINT UNSIGNED NOT NULL CHECK (selected_bitmask BETWEEN 1 AND 15),
    correct BOOLEAN NOT NULL,
    submitted_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    UNIQUE (round_id, item_id),
    FOREIGN KEY (round_id, item_id) REFERENCES round_items (round_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE wrong_questions (
    id BINARY(16) NOT NULL PRIMARY KEY,
    test_id BINARY(16) NOT NULL,
    question_id BINARY(16) NOT NULL,
    origin_attempt_id BINARY(16) NOT NULL UNIQUE,
    mastery_state VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    UNIQUE (test_id, question_id),
    FOREIGN KEY (test_id, question_id) REFERENCES questions (test_id, id),
    FOREIGN KEY (origin_attempt_id) REFERENCES attempts (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
