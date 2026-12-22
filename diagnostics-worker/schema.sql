CREATE TABLE reports (
  code TEXT NOT NULL,
  browser TEXT NOT NULL,
  device TEXT NOT NULL,
  camera INTEGER CHECK (camera IN (0, 1)),
  muted INTEGER CHECK (muted IN (0, 1)),
  joined INTEGER CHECK (joined IN (0, 1)),
  crash TEXT,
  crash_group TEXT
);
