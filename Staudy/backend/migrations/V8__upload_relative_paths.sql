ALTER TABLE files
    ADD COLUMN relative_path VARCHAR(1024) NULL AFTER display_name;
