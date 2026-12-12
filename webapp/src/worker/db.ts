export interface HistoryRow {
  user_email: string;
  video_id: string;
  title: string | null;
  artist: string | null;
  album: string | null;
  downloaded_at: string;
}

export async function getUserHistoryIds(db: D1Database, userEmail: string): Promise<Set<string>> {
  const result = await db
    .prepare("SELECT video_id FROM download_history WHERE user_email = ?")
    .bind(userEmail)
    .all<{ video_id: string }>();
  return new Set((result.results || []).map((r) => r.video_id));
}

export async function listUserHistory(db: D1Database, userEmail: string, limit = 200): Promise<HistoryRow[]> {
  const result = await db
    .prepare(
      "SELECT user_email, video_id, title, artist, album, downloaded_at FROM download_history WHERE user_email = ? ORDER BY downloaded_at DESC LIMIT ?"
    )
    .bind(userEmail, limit)
    .all<HistoryRow>();
  return result.results || [];
}

export async function recordDownloadedTrack(
  db: D1Database,
  userEmail: string,
  track: { video_id: string; title?: string; artist?: string; album?: string }
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO download_history (user_email, video_id, title, artist, album, downloaded_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(user_email, video_id) DO UPDATE SET
         title = excluded.title,
         artist = excluded.artist,
         album = excluded.album,
         downloaded_at = datetime('now')`
    )
    .bind(userEmail, track.video_id, track.title || null, track.artist || null, track.album || null)
    .run();
}

export async function clearUserHistory(db: D1Database, userEmail: string): Promise<number> {
  const res = await db.prepare("DELETE FROM download_history WHERE user_email = ?").bind(userEmail).run();
  return res.meta?.changes ?? 0;
}

export async function createJobRecord(
  db: D1Database,
  job: { id: string; user_email: string; mode: string; album_label: string; total_tracks: number }
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO download_jobs (id, user_email, mode, album_label, status, total_tracks, completed_tracks)
       VALUES (?, ?, ?, ?, 'queued', ?, 0)`
    )
    .bind(job.id, job.user_email, job.mode, job.album_label, job.total_tracks)
    .run();
}

export async function updateJobRecord(
  db: D1Database,
  jobId: string,
  status: string,
  completedTracks: number
): Promise<void> {
  await db
    .prepare(
      `UPDATE download_jobs
       SET status = ?, completed_tracks = ?, updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(status, completedTracks, jobId)
    .run();
}
