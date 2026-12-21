CREATE TABLE account_bootstrap (
    id TINYINT NOT NULL PRIMARY KEY
) ENGINE=InnoDB;

INSERT INTO account_bootstrap (id) VALUES (1);

CREATE TABLE invitations (
    id BINARY(16) NOT NULL PRIMARY KEY,
    code_digest BINARY(32) NOT NULL UNIQUE,
    encrypted_code VARBINARY(128),
    issued_by BINARY(16) NOT NULL,
    issued_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    used_by BINARY(16) UNIQUE,
    used_at TIMESTAMP(6) NULL,
    CONSTRAINT fk_invitation_issuer FOREIGN KEY (issued_by) REFERENCES users (id),
    CONSTRAINT fk_invitation_user FOREIGN KEY (used_by) REFERENCES users (id),
    CONSTRAINT ck_invitation_state CHECK (
        (used_by IS NULL AND used_at IS NULL AND encrypted_code IS NOT NULL)
        OR (used_by IS NOT NULL AND used_at IS NOT NULL AND encrypted_code IS NULL)
    )
) ENGINE=InnoDB;

CREATE TABLE request_dedup (
    owner_id BINARY(16) NOT NULL,
    operation VARCHAR(48) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    request_key BINARY(16) NOT NULL,
    request_fingerprint BINARY(32) NOT NULL,
    result_ref BINARY(16) NOT NULL,
    PRIMARY KEY (owner_id, operation, request_key),
    CONSTRAINT fk_request_dedup_owner FOREIGN KEY (owner_id) REFERENCES users (id)
) ENGINE=InnoDB;
