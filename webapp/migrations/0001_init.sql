-- Per-user download history (replaces .download_history.txt for up to 5 private users)
CREATE TABLE IF NOT EXISTS download_history (
  user_email TEXT NOT NULL,
  video_id TEXT NOT NULL,
  title TEXT,
  artist TEXT,
  album TEXT,
  downloaded_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_email, video_id)
);

CREATE INDEX IF NOT EXISTS idx_history_user_date
  ON download_history (user_email, downloaded_at DESC);

-- Tracks download jobs submitted to the local Windows runner
CREATE TABLE IF NOT EXISTS download_jobs (
  id TEXT PRIMARY KEY,
  user_email TEXT NOT NULL,
  mode TEXT NOT NULL,
  album_label TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  total_tracks INTEGER NOT NULL DEFAULT 0,
  completed_tracks INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_jobs_user_created
  ON download_jobs (user_email, created_at DESC);
