CREATE DATABASE IF NOT EXISTS ocr_master;

USE ocr_master;

CREATE TABLE IF NOT EXISTS plates (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    plate VARCHAR(32) NOT NULL,
    confidence TINYINT UNSIGNED NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY unique_plate (plate),
    CONSTRAINT confidence_between_0_and_100
        CHECK (confidence >= 0 AND confidence <= 100)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
