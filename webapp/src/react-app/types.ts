export type HealthCheckStatus = "ok" | "warn" | "error";

export interface SystemCheckItem {
  id: "runner" | "ffmpeg" | "tunnel" | "gemini" | "database";
  label: string;
  status: HealthCheckStatus;
  summary: string;
  action?: string;
}

export interface RunnerStatus {
  online: boolean;
  paused: boolean;
  ffmpeg_ready?: boolean;
  transport?: "local" | "vpc";
  active_user?: string | null;
  active_label?: string | null;
  queue_depth?: number;
  error?: string;
  action?: string;
  checks?: SystemCheckItem[];
}

export interface MeResponse {
  user_email: string;
  runner: RunnerStatus;
}

export interface DiscographyAlbum {
  title: string;
  year: number | null;
  release_group_id?: string;
  collection_id?: number;
  is_soundtrack: boolean;
}

export interface DiscographyResponse {
  source: string;
  artist_name: string;
  note?: string | null;
  albums: DiscographyAlbum[];
}

export interface DbEditionOption {
  option_id: string;
  source: "MusicBrainz" | "iTunes";
  release_id?: string;
  release_group_id?: string;
  collection_id?: number;
  artist: string;
  album: string;
  edition: string;
  edition_label?: string;
  notes?: string;
  search_qualifier?: string;
  year: number | null;
  track_count: number;
  disc_count: number;
  format: string;
  country: string;
}

export interface ConversationTurn {
  role: "User" | "Agent";
  content: string;
}

export interface EditionsResponse {
  clarifying_question: string | null;
  options: DbEditionOption[];
  raw_count: number;
  raw_db?: DbEditionOption[];
}

export interface VerifiedTrack {
  track: number;
  disc: number;
  title: string;
  artist: string;
  duration_sec: number | null;
}

export interface VerifiedTracklist {
  source: string;
  release_id?: string;
  release_group_id?: string;
  collection_id?: number;
  artwork_url?: string | null;
  album: string;
  edition: string;
  year: number | null;
  artist: string;
  search_qualifier?: string;
  tracks: VerifiedTrack[];
}

export interface YouTubeCandidate {
  id: string;
  title: string;
  channel: string;
  views: number | null;
  duration: number | null;
  upload_date?: string | null;
  url: string;
  auth_tier?: number;
  is_art_track?: boolean;
  art_track_album?: string | null;
  album_match?: boolean;
  is_live?: boolean;
}

export interface MatchedTrackPlanItem {
  track: number;
  title: string;
  artist: string;
  duration_sec: number | null;
  status: "matched" | "already_downloaded" | "unmatched";
  reason: string;
  selected_id: string | null;
  is_long: boolean;
  candidates: YouTubeCandidate[];
}

export interface AlbumMatchResponse {
  matched_count: number;
  tracks: MatchedTrackPlanItem[];
  full_album_option: { candidate: YouTubeCandidate; reason: string } | null;
}

export interface TrackSearchResponse {
  looks_like_album: boolean;
  album_suggestion: string | null;
  dedup_note: string | null;
  selected: Array<YouTubeCandidate & { is_full_album: boolean; reason: string }>;
  raw_candidates?: YouTubeCandidate[];
}

export interface JobTrackState {
  index: number;
  track: number | null;
  title: string;
  artist: string | null;
  album: string | null;
  status: "queued" | "downloading" | "done" | "failed";
  stage?: "queued" | "downloading" | "converting" | "tagging" | "embedding_cover" | "done" | "failed";
  percent?: number;
  downloaded_mb?: number;
  total_mb?: number | null;
  speed_mbps?: number | null;
  eta_sec?: number | null;
  file_size_mb?: number | null;
  filename: string | null;
  downloaded_video_id: string | null;
  error: string | null;
}

export interface VideoJobStateResponse {
  job_id: string;
  job_type: "video";
  mode: "video";
  album_label: string;
  status: "queued" | "running" | "completed" | "failed";
  stage?: string;
  overall_percent?: number;
  total_downloaded_mb?: number;
  downloaded_mb?: number;
  file_ready: boolean;
  filename: string | null;
  file_size_mb?: number | null;
  video_quality?: string;
  audio_enabled?: boolean;
  audio_quality?: string;
  speed_mbps?: number | null;
  eta_sec?: number | null;
  error?: string | null;
  created_at?: number | null;
  finished_at?: number | null;
  expires_in_sec?: number | null;
}
export type DownloadJobStateResponse = JobStateResponse | VideoJobStateResponse;

export interface JobStateResponse {
  job_id: string;
  job_type?: "album" | "tracks";
  mode?: "album" | "tracks";
  album_label: string;
  status: "queued" | "running" | "completed" | "failed";
  stage?: string;
  total_tracks: number;
  completed_tracks: number;
  overall_percent?: number;
  total_downloaded_mb?: number;
  zip_ready: boolean;
  zip_filename: string | null;
  zip_size_mb?: number | null;
  created_at?: number | null;
  finished_at?: number | null;
  expires_in_sec?: number | null;
  tracks: JobTrackState[];
}

export interface HistoryItem {
  video_id: string;
  title: string | null;
  artist: string | null;
  album: string | null;
  downloaded_at: string;
}
