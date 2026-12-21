CREATE TABLE user_feedback (
    id BINARY(16) NOT NULL,
    submitter_id BINARY(16) NOT NULL,
    request_key BINARY(16) NOT NULL,
    content VARCHAR(2000) NOT NULL,
    created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (id),
    CONSTRAINT uq_feedback_submission UNIQUE (submitter_id, request_key),
    CONSTRAINT fk_feedback_submitter FOREIGN KEY (submitter_id) REFERENCES users (id),
    INDEX idx_feedback_order (created_at DESC, id DESC)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin;
