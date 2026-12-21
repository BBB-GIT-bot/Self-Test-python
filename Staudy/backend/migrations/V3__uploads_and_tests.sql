CREATE TABLE tests (
    id BINARY(16) NOT NULL PRIMARY KEY,
    user_id BINARY(16) NOT NULL,
    name VARCHAR(120) NOT NULL,
    difficulty VARCHAR(16) NOT NULL,
    state VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
    active_name VARCHAR(120) GENERATED ALWAYS AS (CASE WHEN state = 'ACTIVE' THEN name END) STORED,
    created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    UNIQUE (user_id, id),
    UNIQUE (user_id, active_name),
    INDEX (user_id, state, created_at),
    FOREIGN KEY (user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE upload_batches (
    id BINARY(16) NOT NULL PRIMARY KEY,
    user_id BINARY(16) NOT NULL,
    name VARCHAR(120) NOT NULL,
    difficulty VARCHAR(16) NOT NULL,
    state VARCHAR(16) NOT NULL DEFAULT 'OPEN',
    test_id BINARY(16) UNIQUE,
    created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    last_activity_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    UNIQUE (user_id, id),
    INDEX (state, last_activity_at),
    FOREIGN KEY (user_id) REFERENCES users (id),
    FOREIGN KEY (user_id, test_id) REFERENCES tests (user_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE files (
    id BINARY(16) NOT NULL PRIMARY KEY,
    user_id BINARY(16) NOT NULL,
    batch_id BINARY(16) NOT NULL,
    test_id BINARY(16),
    upload_request_id BINARY(16) NOT NULL,
    display_name VARCHAR(255) NOT NULL,
    storage_key VARCHAR(120) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
    size_bytes BIGINT UNSIGNED NOT NULL,
    sha256 BINARY(32) NOT NULL,
    status VARCHAR(16) NOT NULL,
    stage VARCHAR(16) NOT NULL,
    error_code VARCHAR(48),
    retry_mode VARCHAR(12),
    charge VARCHAR(12) NOT NULL,
    created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    UNIQUE (batch_id, upload_request_id),
    UNIQUE (test_id, id),
    FOREIGN KEY (user_id, batch_id) REFERENCES upload_batches (user_id, id),
    FOREIGN KEY (user_id, test_id) REFERENCES tests (user_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE source_chunks (
    id BINARY(16) NOT NULL PRIMARY KEY,
    file_id BINARY(16) NOT NULL,
    ordinal INT UNSIGNED NOT NULL,
    body TEXT NOT NULL,
    page_number INT UNSIGNED,
    section_title VARCHAR(255),
    line_start INT UNSIGNED,
    line_end INT UNSIGNED,
    UNIQUE (file_id, ordinal),
    FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE jobs (
    id BINARY(16) NOT NULL PRIMARY KEY,
    owner_id BINARY(16) NOT NULL,
    kind VARCHAR(32) NOT NULL,
    target_id BINARY(16) NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'WAITING',
    error_code VARCHAR(48),
    retry_at TIMESTAMP(6),
    attempt_no INT UNSIGNED NOT NULL DEFAULT 0,
    updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    UNIQUE (kind, target_id),
    INDEX (kind, status, retry_at, updated_at),
    FOREIGN KEY (owner_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
