import { getJobDownloadUrl } from "../api/client";
import type { JobStateResponse } from "../types";

const SAVED_JOBS_KEY = "music_agent_saved_jobs_v1";
const AUTO_DOWNLOAD_KEY = "music_agent_auto_download_v1";

interface DirectoryPickerWindow extends Window {
  showDirectoryPicker?: (options?: { mode?: "read" | "readwrite"; startIn?: string }) => Promise<FileSystemDirectoryHandle>;
}

export function loadSavedJobIds(): Set<string> {
  try {
    const raw = window.localStorage.getItem(SAVED_JOBS_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return new Set();
    return new Set(arr.filter((v): v is string => typeof v === "string"));
  } catch {
    return new Set();
  }
}

export function persistSavedJobId(jobId: string): Set<string> {
  const next = loadSavedJobIds();
  next.add(jobId);
  try {
    const trimmed = Array.from(next).slice(-100);
    window.localStorage.setItem(SAVED_JOBS_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota / private-mode errors
  }
  return next;
}

export function loadAutoDownloadPref(): boolean {
  try {
    const raw = window.localStorage.getItem(AUTO_DOWNLOAD_KEY);
    if (raw === null) return true;
    return raw !== "false";
  } catch {
    return true;
  }
}

export function saveAutoDownloadPref(enabled: boolean): void {
  try {
    window.localStorage.setItem(AUTO_DOWNLOAD_KEY, enabled ? "true" : "false");
  } catch {
    // Ignore storage errors
  }
}

export function sanitizeFolderName(name: string): string {
  const cleaned = String(name || "")
    .replace(/[\\/*?:"<>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || "Music Agent Download";
}

export function triggerBrowserDownload(url: string, filename?: string | null): void {
  const a = document.createElement("a");
  a.href = url;
  if (filename) {
    a.download = filename;
  }
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  window.setTimeout(() => {
    a.remove();
  }, 1500);
}

export function getPrimaryDownloadTarget(job: JobStateResponse): {
  url: string;
  filename: string;
  isSingleMp3: boolean;
} {
  const doneTracks = job.tracks.filter((t) => t.status === "done");
  if (doneTracks.length === 1 && !job.zip_ready) {
    const only = doneTracks[0];
    return {
      url: getJobDownloadUrl(job.job_id, only.index),
      filename: only.filename || `${sanitizeFolderName(only.title)}.mp3`,
      isSingleMp3: true,
    };
  }
  if (doneTracks.length === 1 && job.total_tracks === 1) {
    const only = doneTracks[0];
    return {
      url: getJobDownloadUrl(job.job_id, only.index),
      filename: only.filename || `${sanitizeFolderName(only.title)}.mp3`,
      isSingleMp3: true,
    };
  }
  return {
    url: getJobDownloadUrl(job.job_id),
    filename: job.zip_filename || `${sanitizeFolderName(job.album_label)}.zip`,
    isSingleMp3: false,
  };
}

export function supportsDirectFolderSave(): boolean {
  return typeof window !== "undefined" && typeof (window as DirectoryPickerWindow).showDirectoryPicker === "function";
}

/**
 * Prompts the user to pick a base folder (e.g., Music or Downloads), automatically creates a
 * subfolder named after the album, and writes every completed MP3 directly into it.
 */
export async function saveJobToLocalFolder(
  job: JobStateResponse,
  onProgress?: (saved: number, total: number, currentName: string) => void
): Promise<{ folderName: string; savedCount: number }> {
  const picker = (window as DirectoryPickerWindow).showDirectoryPicker;
  if (!picker) {
    throw new Error("Direct folder saving is not supported in this browser. Use the .zip download instead.");
  }

  const doneTracks = job.tracks.filter((t) => t.status === "done");
  if (doneTracks.length === 0) {
    throw new Error("No completed MP3 tracks are ready to save yet.");
  }

  const parentDir = await picker({ mode: "readwrite", startIn: "music" });
  const folderName = sanitizeFolderName(job.album_label);
  const albumDir = await parentDir.getDirectoryHandle(folderName, { create: true });

  let savedCount = 0;
  for (const track of doneTracks) {
    const fileName = sanitizeFolderName(track.filename || `${track.title}.mp3`);
    const finalName = fileName.toLowerCase().endsWith(".mp3") ? fileName : `${fileName}.mp3`;
    onProgress?.(savedCount, doneTracks.length, finalName);

    const resp = await fetch(getJobDownloadUrl(job.job_id, track.index));
    if (!resp.ok) {
      throw new Error(`Failed to fetch "${finalName}" (HTTP ${resp.status}).`);
    }

    const fileHandle = await albumDir.getFileHandle(finalName, { create: true });
    const writable = await fileHandle.createWritable();
    try {
      if (resp.body && typeof resp.body.pipeTo === "function") {
        await resp.body.pipeTo(writable);
      } else {
        const blob = await resp.blob();
        await writable.write(blob);
        await writable.close();
      }
    } catch (err) {
      await writable.abort().catch(() => {});
      throw err;
    }

    savedCount += 1;
    onProgress?.(savedCount, doneTracks.length, finalName);
  }

  return { folderName, savedCount };
}

export function formatExpiryCountdown(expiresInSec?: number | null): string {
  if (expiresInSec === null || expiresInSec === undefined) return "";
  if (expiresInSec <= 0) return "Expiring soon";
  const mins = Math.ceil(expiresInSec / 60);
  return mins <= 1 ? "<1 min left" : `~${mins}m left`;
}
