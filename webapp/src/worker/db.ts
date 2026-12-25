export interface UserRow {
  id: string;
  username: string;
  username_normalized: string;
  display_name: string;
  password_hash: string;
  role: "admin" | "user";
  is_active: number;
  auth_version: number;
  created_at?: string;
}

export interface HistoryRow {
  video_id: string;
  title: string | null;
  artist: string | null;
  album: string | null;
  downloaded_at: string;
}

export async function getUserByUsername(db: D1Database, usernameNormalized: string): Promise<UserRow | null> {
  return db.prepare("SELECT id, username, username_normalized, display_name, password_hash, role, is_active, auth_version, created_at FROM users WHERE username_normalized = ?")
    .bind(usernameNormalized).first<UserRow>();
}

export async function getUserById(db: D1Database, userId: string): Promise<UserRow | null> {
  return db.prepare("SELECT id, username, username_normalized, display_name, password_hash, role, is_active, auth_version, created_at FROM users WHERE id = ?")
    .bind(userId).first<UserRow>();
}

export async function countUsers(db: D1Database): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS count FROM users").first<{ count: number }>();
  return Number(row?.count || 0);
}

export async function createUser(db: D1Database, user: {
  id: string; username: string; usernameNormalized: string; displayName: string;
  passwordHash: string; role: "admin" | "user";
}): Promise<void> {
  await db.prepare("INSERT INTO users (id, username, username_normalized, display_name, password_hash, role) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(user.id, user.username, user.usernameNormalized, user.displayName, user.passwordHash, user.role).run();
}

export async function updateUserPassword(db: D1Database, userId: string, passwordHash: string): Promise<void> {
  await db.prepare("UPDATE users SET password_hash = ?, auth_version = auth_version + 1 WHERE id = ?")
    .bind(passwordHash, userId).run();
}

export async function updateUserStatus(db: D1Database, userId: string, active: boolean): Promise<void> {
  await db.prepare("UPDATE users SET is_active = ?, auth_version = auth_version + 1 WHERE id = ?")
    .bind(active ? 1 : 0, userId).run();
}

export async function listUsers(db: D1Database): Promise<Array<{ id: string; username: string; display_name: string; role: "admin" | "user"; is_active: boolean; created_at: string }>> {
  const result = await db.prepare("SELECT id, username, display_name, role, is_active, created_at FROM users ORDER BY username_normalized").all<{
    id: string; username: string; display_name: string; role: "admin" | "user"; is_active: number; created_at: string;
  }>();
  return (result.results || []).map((user) => ({ ...user, is_active: user.is_active === 1 }));
}

export async function getUserHistoryIds(db: D1Database, userId: string): Promise<Set<string>> {
  const result = await db.prepare("SELECT video_id FROM download_history WHERE user_id = ?")
    .bind(userId).all<{ video_id: string }>();
  return new Set((result.results || []).map((r) => r.video_id));
}

export async function listUserHistory(db: D1Database, userId: string, limit = 200): Promise<HistoryRow[]> {
  const result = await db.prepare("SELECT video_id, title, artist, album, downloaded_at FROM download_history WHERE user_id = ? ORDER BY downloaded_at DESC LIMIT ?")
    .bind(userId, limit).all<HistoryRow>();
  return result.results || [];
}

export async function recordDownloadedTrack(db: D1Database, userId: string, track: {
  video_id: string; title?: string; artist?: string; album?: string;
}): Promise<void> {
  await db.prepare(`INSERT INTO download_history (user_id, video_id, title, artist, album, downloaded_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id, video_id) DO UPDATE SET title = excluded.title, artist = excluded.artist,
    album = excluded.album, downloaded_at = datetime('now')`)
    .bind(userId, track.video_id, track.title || null, track.artist || null, track.album || null).run();
}

export async function clearUserHistory(db: D1Database, userId: string): Promise<number> {
  const res = await db.prepare("DELETE FROM download_history WHERE user_id = ?").bind(userId).run();
  return res.meta?.changes ?? 0;
}

export async function createJobRecord(db: D1Database, job: {
  id: string; user_id: string; mode: string; album_label: string; total_tracks: number;
}): Promise<void> {
  await db.prepare("INSERT INTO download_jobs (id, user_id, mode, album_label, status, total_tracks, completed_tracks) VALUES (?, ?, ?, ?, 'queued', ?, 0)")
    .bind(job.id, job.user_id, job.mode, job.album_label, job.total_tracks).run();
}

export async function updateJobRecord(db: D1Database, jobId: string, status: string, completedTracks: number): Promise<void> {
  await db.prepare("UPDATE download_jobs SET status = ?, completed_tracks = ?, updated_at = datetime('now') WHERE id = ?")
    .bind(status, completedTracks, jobId).run();
}
