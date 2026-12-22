-- For the pre-crash schema only. Apply once before a separately approved rollout.
ALTER TABLE reports ADD COLUMN crash TEXT;
ALTER TABLE reports ADD COLUMN crash_group TEXT;
