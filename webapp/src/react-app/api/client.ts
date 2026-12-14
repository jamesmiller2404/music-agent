import type {
  AlbumMatchResponse,
  ConversationTurn,
  DbEditionOption,
  DiscographyResponse,
  EditionsResponse,
  HistoryItem,
  JobStateResponse,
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
}

export function fetchAuthStatus(): Promise<AuthStatusResponse> {
  return apiJson<AuthStatusResponse>("/api/auth/status");
}

export function loginWithPasscode(name: string, passcode: string): Promise<{ authenticated: boolean; user_name: string }> {
  return apiJson("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ name, passcode }),
  });
}

export function logoutSession(): Promise<{ ok: boolean }> {
  return apiJson("/api/auth/logout", { method: "POST" });
}

export function fetchMe(): Promise<MeResponse> {
  return apiJson<MeResponse>("/api/me");
}

export function fetchDiscography(query: string): Promise<DiscographyResponse> {
  return apiJson<DiscographyResponse>(`/api/discography?q=${encodeURIComponent(query)}`);
}

export function fetchAlbumEditions(payload: {
  query: string;
  conversation?: ConversationTurn[];
  preselected_rg_id?: string | null;
  preselected_artist?: string | null;
}): Promise<EditionsResponse> {
  return apiJson<EditionsResponse>("/api/album/editions", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function fetchAlbumTracklist(option: DbEditionOption): Promise<VerifiedTracklist> {
  return apiJson<VerifiedTracklist>("/api/album/tracklist", {
    method: "POST",
    body: JSON.stringify(option),
  });
}

export function matchAlbumTracks(album: VerifiedTracklist, ignoreHistory: boolean): Promise<AlbumMatchResponse> {
  return apiJson<AlbumMatchResponse>("/api/album/match", {
    method: "POST",
    body: JSON.stringify({ album, ignore_history: ignoreHistory }),
  });
}

export function searchCuratedTracks(
  query: string,
  number: number,
  ignoreHistory: boolean
): Promise<TrackSearchResponse> {
  return apiJson<TrackSearchResponse>("/api/search/tracks", {
    method: "POST",
    body: JSON.stringify({ query, number, ignore_history: ignoreHistory }),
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
