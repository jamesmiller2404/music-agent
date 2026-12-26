import type {
  AlbumMatchResponse,
  ConversationTurn,
  DbEditionOption,
  DiscographyResponse,
  EditionsResponse,
  HistoryItem,
  JobStateResponse,
  DownloadJobStateResponse,
  VideoJobStateResponse,
  MeResponse,
  TrackSearchResponse,
  VerifiedTracklist,
} from "../types";

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers || {}),
    },
  });
  const text = await resp.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // non-json error
  }
  if (!resp.ok) {
    const parsedErr =
      parsed && typeof parsed === "object" && "error" in parsed
        ? String((parsed as { error: unknown }).error)
        : "";
    const errMsg: string = parsedErr || text || `Request failed (${resp.status})`;
    throw new Error(errMsg);
  }
  return parsed as T;
}

export interface AuthStatusResponse {
  authenticated: boolean;
  auth_required: boolean;
  user_name: string | null;
  misconfigured?: boolean;
  setup_required?: boolean;
  setup_enabled?: boolean;
  role?: "admin" | "user" | null;
}

export function fetchAuthStatus(): Promise<AuthStatusResponse> {
  return apiJson<AuthStatusResponse>("/api/auth/status");
}

export function loginWithPassword(username: string, password: string): Promise<{ authenticated: boolean; user_name: string; role: "admin" | "user" }> {
  return apiJson<{ authenticated: boolean; user_name: string; role: "admin" | "user" }>("/api/auth/login", { method: "POST", body: JSON.stringify({ username, password }) });
}

export function bootstrapAdmin(payload: { token: string; username: string; display_name: string; password: string }): Promise<{ authenticated: boolean; user_name: string; role: "admin" }> {
  return apiJson<{ authenticated: boolean; user_name: string; role: "admin" }>("/api/auth/bootstrap", { method: "POST", body: JSON.stringify(payload) });
}

export interface AdminUser {
  id: string; username: string; display_name: string; role: "admin" | "user"; is_active: boolean; created_at?: string | null;
}

export function fetchAdminUsers(): Promise<{ users: AdminUser[] }> {
  return apiJson<{ users: AdminUser[] }>("/api/admin/users");
}

export function createAdminUser(payload: { username: string; display_name: string; password: string; role: "admin" | "user" }): Promise<{ user: AdminUser }> {
  return apiJson<{ user: AdminUser }>("/api/admin/users", { method: "POST", body: JSON.stringify(payload) });
}

export function updateAdminUser(id: string, payload: { password?: string; is_active?: boolean; role?: "admin" | "user" }): Promise<{ user: AdminUser }> {
  return apiJson<{ user: AdminUser }>(`/api/admin/users/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(payload) });
}

export function logoutSession(): Promise<{ ok: boolean }> {
  return apiJson("/api/auth/logout", { method: "POST" });
}

export function fetchMe(): Promise<MeResponse> {
  return apiJson<MeResponse>("/api/me");
}

export function fetchDiscography(query: string, signal?: AbortSignal): Promise<DiscographyResponse> {
  return apiJson<DiscographyResponse>(`/api/discography?q=${encodeURIComponent(query)}`, { signal });
}

export function fetchAlbumEditions(
  payload: {
    query: string;
    conversation?: ConversationTurn[];
    preselected_rg_id?: string | null;
    preselected_artist?: string | null;
  },
  signal?: AbortSignal
): Promise<EditionsResponse> {
  return apiJson<EditionsResponse>("/api/album/editions", {
    method: "POST",
    signal,
    body: JSON.stringify(payload),
  });
}

export function fetchAlbumTracklist(option: DbEditionOption, signal?: AbortSignal): Promise<VerifiedTracklist> {
  return apiJson<VerifiedTracklist>("/api/album/tracklist", {
    method: "POST",
    signal,
    body: JSON.stringify(option),
  });
}

export function matchAlbumTracks(
  album: VerifiedTracklist,
  ignoreHistory: boolean,
  signal?: AbortSignal
): Promise<AlbumMatchResponse> {
  return apiJson<AlbumMatchResponse>("/api/album/match", {
    method: "POST",
    signal,
    body: JSON.stringify({ album, ignore_history: ignoreHistory }),
  });
}

export function searchCuratedTracks(
  query: string,
  number: number,
  ignoreHistory: boolean,
  rawMode = false,
  dateFrom?: string,
  dateTo?: string,
  signal?: AbortSignal,
  preferStudio = true
): Promise<TrackSearchResponse> {
  return apiJson<TrackSearchResponse>("/api/search/tracks", {
    method: "POST",
    signal,
    body: JSON.stringify({
      query,
      number,
      ignore_history: ignoreHistory,
      raw: rawMode,
      prefer_studio: preferStudio,
      date_from: dateFrom || null,
      date_to: dateTo || null,
    }),
  });
}

export function createDownloadJob(payload: {
  mode: "album" | "tracks";
  album_label: string;
  artist?: string;
  year?: number | null;
  artwork_url?: string | null;
  tracks: Array<{
    track?: number | null;
    title: string;
    artist?: string;
    album?: string;
    year?: number | null;
    urls: string[];
    video_ids: string[];
  }>;
}): Promise<{ job_id: string; status: string; queue_position: number; total_tracks: number }> {
  return apiJson("/api/jobs", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export interface CreateVideoJobPayload {
  url: string;
  video_quality: "best" | "2160" | "1440" | "1080" | "720" | "480" | "360";
  audio_enabled: boolean;
  audio_quality: "best" | "320" | "256" | "192" | "128";
}

export function createVideoDownloadJob(payload: CreateVideoJobPayload): Promise<{ job_id: string; status: string; queue_position: number }> {
  return apiJson("/api/video-jobs", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function getVideoJobDownloadUrl(jobId: string): string {
  return `/api/video-jobs/${encodeURIComponent(jobId)}/download`;
}

export async function fetchJobs(): Promise<{ jobs: DownloadJobStateResponse[]; runner_offline?: boolean }> {
  const [audio, video] = await Promise.all([
    apiJson<{ jobs: JobStateResponse[]; runner_offline?: boolean }>("/api/jobs"),
    apiJson<{ jobs: VideoJobStateResponse[]; runner_offline?: boolean }>("/api/video-jobs"),
  ]);
  return {
    jobs: [...(audio.jobs || []), ...(video.jobs || [])].sort((a, b) => (b.created_at || 0) - (a.created_at || 0)),
    runner_offline: Boolean(audio.runner_offline && video.runner_offline),
  };
}

export function fetchJobState(jobId: string): Promise<JobStateResponse> {
  return apiJson<JobStateResponse>(`/api/jobs/${encodeURIComponent(jobId)}`);
}

export function getJobDownloadUrl(jobId: string, trackIndex?: number): string {
  const base = `/api/jobs/${encodeURIComponent(jobId)}/download`;
  return trackIndex !== undefined ? `${base}?track=${trackIndex}` : base;
}

export function fetchHistory(): Promise<{ user_email: string; items: HistoryItem[] }> {
  return apiJson("/api/history");
}

export function clearHistory(): Promise<{ cleared: boolean; deleted: number }> {
  return apiJson("/api/history", { method: "DELETE" });
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || Number.isNaN(seconds) || seconds < 0) return "??:??";
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function formatViews(views: number | null | undefined): string {
  if (views === null || views === undefined) return "";
  if (views >= 1_000_000) return `${(views / 1_000_000).toFixed(1)}M views`;
  if (views >= 1_000) return `${(views / 1_000).toFixed(1)}K views`;
  return `${views} views`;
}

export function formatUploadDate(isoDate: string | null | undefined): string {
  if (!isoDate) return "";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate.trim());
  if (!m) return isoDate;
  const year = Number(m[1]);
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  if (monthIdx < 0 || monthIdx > 11) return isoDate;
  return `${months[monthIdx]} ${day}, ${year}`;
}

// Runner encodes audio to 192 kbps MP3 (24,000 bytes/sec).
const MP3_BYTES_PER_SEC = 24_000;

export function estimateMp3SizeMb(durationSeconds: number | null | undefined): number | null {
  if (
    durationSeconds === null ||
    durationSeconds === undefined ||
    Number.isNaN(durationSeconds) ||
    durationSeconds <= 0
  ) {
    return null;
  }
  return (durationSeconds * MP3_BYTES_PER_SEC) / (1024 * 1024);
}

export function formatEstimatedMb(sizeMb: number | null | undefined): string {
  if (sizeMb === null || sizeMb === undefined || Number.isNaN(sizeMb) || sizeMb <= 0) return "";
  return `~${Math.max(0.1, sizeMb).toFixed(1)} MB`;
}

export function sumEstimatedMp3SizeMb(durations: Array<number | null | undefined>): {
  totalMb: number;
  knownCount: number;
  totalCount: number;
} {
  let totalMb = 0;
  let knownCount = 0;
  for (const d of durations) {
    const est = estimateMp3SizeMb(d);
    if (est !== null) {
      totalMb += est;
      knownCount += 1;
    }
  }
  return { totalMb, knownCount, totalCount: durations.length };
}

const LIVE_TRACK_TITLE_RE =
  /(?:[\[(]\s*live(?:\b|[\])\-/:,])|(?:[-–—|/:])\s*live(?:\b|$)|\blive\s+(?:at|in|from|on|@|version|performance|sessions?|concert|tour|recording|lounge|(?:19|20)\d{2}|'\d{2})\b|\blive\s*$|\b(?:unplugged|in\s+concert|mtv\s+unplugged)\b)/i;

export function isLiveTrackTitle(title: string | null | undefined): boolean {
  return LIVE_TRACK_TITLE_RE.test(title || "");
}
