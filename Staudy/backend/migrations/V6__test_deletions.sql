CREATE TABLE test_deletions (
    test_id BINARY(16) NOT NULL PRIMARY KEY,
    owner_id BINARY(16) NOT NULL,
    requested_at TIMESTAMP(6) NOT NULL,
    journaled_at TIMESTAMP(6),
    cleaned_at TIMESTAMP(6),
    last_error VARCHAR(48),
    FOREIGN KEY (owner_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
