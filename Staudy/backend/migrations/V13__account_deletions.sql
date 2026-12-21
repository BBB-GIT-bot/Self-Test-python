ALTER TABLE users ADD COLUMN deleted_at DATETIME(6) NULL;

CREATE TABLE account_deletions (
    user_id BINARY(16) NOT NULL PRIMARY KEY,
    account VARCHAR(255) COLLATE utf8mb4_0900_bin NOT NULL UNIQUE,
    deleted_by BINARY(16) NOT NULL,
    deleted_at DATETIME(6) NOT NULL,
    journaled_at DATETIME(6) NULL
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin;
