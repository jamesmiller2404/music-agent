import React, { useState } from "react";
import { getJobDownloadUrl } from "../api/client";
import type { DownloadJobStateResponse, JobStateResponse, VideoJobStateResponse } from "../types";
import { getVideoJobDownloadUrl } from "../api/client";
import {
  formatExpiryCountdown,
  getPrimaryDownloadTarget,
  saveJobToLocalFolder,
  supportsDirectFolderSave,
} from "../utils/downloadHelper";

interface DownloadsDrawerProps {
  open: boolean;
  onClose: () => void;
  jobs: DownloadJobStateResponse[];
  savedJobIds: Set<string>;
  onMarkJobSaved: (jobId: string) => void;
  onRefreshJobs: () => void;
  runnerOnline: boolean;
}

export default function DownloadsDrawer({
  open,
  onClose,
  jobs,
  savedJobIds,
  onMarkJobSaved,
  onRefreshJobs,
  runnerOnline,
}: DownloadsDrawerProps) {
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);
  const [folderStatusByJob, setFolderStatusByJob] = useState<Record<string, string>>({});
  const [folderSavingJobId, setFolderSavingJobId] = useState<string | null>(null);
  const canPickFolder = supportsDirectFolderSave();

  if (!open) return null;

  async function handleSaveFolder(job: JobStateResponse) {
    setFolderSavingJobId(job.job_id);
    setFolderStatusByJob((prev) => ({ ...prev, [job.job_id]: "Choose destination folder..." }));
    try {
      const res = await saveJobToLocalFolder(job, (saved, total, name) => {
        setFolderStatusByJob((prev) => ({
          ...prev,
          [job.job_id]: `Saving ${saved + 1}/${total}: ${name}`,
        }));
      });
      onMarkJobSaved(job.job_id);
      setFolderStatusByJob((prev) => ({
        ...prev,
        [job.job_id]: `Saved ${res.savedCount} MP3${res.savedCount === 1 ? "" : "s"} into folder "${res.folderName}"`,
      }));
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        setFolderStatusByJob((prev) => {
          const next = { ...prev };
          delete next[job.job_id];
          return next;
        });
      } else {
        setFolderStatusByJob((prev) => ({
          ...prev,
          [job.job_id]: `${err instanceof Error ? err.message : String(err)}`,
        }));
      }
    } finally {
      setFolderSavingJobId(null);
    }
  }

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div className="drawer downloads-drawer" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <div>
            <h2 style={{ margin: 0 }}>Ready Downloads</h2>
            <div className="muted" style={{ fontSize: "0.8rem", marginTop: 2 }}>
              Files stay downloadable here for ~25 min even if you switch tabs or start another album.
            </div>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button className="btn secondary small" type="button" onClick={onRefreshJobs}>
              Refresh
            </button>
            <button className="btn secondary small" type="button" onClick={onClose}>
              Close
            </button>
          </div>
        </div>

        {!runnerOnline && (
          <div className="banner warn" style={{ marginBottom: 12 }}>
            Host PC runner is currently offline. Any recently staged downloads will appear once it reconnects.
          </div>
        )}

        {jobs.length === 0 ? (
          <div className="card" style={{ padding: 16 }}>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>No active or staged downloads right now</div>
            <div className="muted" style={{ fontSize: "0.84rem" }}>
              When you download an album or tracks, they will remain accessible right here for ~25 minutes so you never
              lose track of your audio files.
            </div>
          </div>
        ) : (
          <div className="downloads-job-list">
            {jobs.map((job) => {
              const isVideo = job.job_type === "video";
              const videoJob = isVideo ? job as VideoJobStateResponse : null;
              const audioJob = isVideo ? null : job as JobStateResponse;
              const isSaved = savedJobIds.has(job.job_id);
              const doneTracks = audioJob?.tracks.filter((t) => t.status === "done") || [];
              const primary = audioJob ? getPrimaryDownloadTarget(audioJob) : null;
              const isWorking = job.status === "queued" || job.status === "running";
              const expiry = formatExpiryCountdown(job.expires_in_sec);
              const isExpanded = expandedJobId === job.job_id;
              const folderMsg = folderStatusByJob[job.job_id];
              const isSavingFolder = folderSavingJobId === job.job_id;

              return (
                <div
                  key={job.job_id}
                  className={`download-job-card ${
                    job.status === "completed" && !isSaved ? "unsaved" : ""
                  }`}
                >
                  <div className="download-job-head">
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontWeight: 700, fontSize: "0.95rem", wordBreak: "break-word" }}>
                        {job.album_label}
                      </div>
                      <div className="muted" style={{ fontSize: "0.8rem", marginTop: 2 }}>
                        {isVideo ? (videoJob?.file_size_mb ? `${videoJob.file_size_mb.toFixed(1)} MB` : "Single video") : `${audioJob?.completed_tracks || 0}/${audioJob?.total_tracks || 0} tracks${audioJob?.zip_size_mb ? ` · ${audioJob.zip_size_mb.toFixed(1)} MB` : ""}`}
                        {expiry ? ` · ${expiry}` : ""}
                      </div>
                    </div>

                    <span
                      className={`badge ${
                        isWorking
                          ? "warn"
                          : job.status === "failed"
                            ? "danger"
                            : isSaved
                              ? "official"
                              : "warn"
                      }`}
                    >
                      {isWorking
                        ? `${Math.round(job.overall_percent ?? 0)}%`
                        : job.status === "failed"
                          ? "Failed"
                          : isSaved
                            ? "Saved"
                            : "Not saved yet"}
                    </span>
                  </div>

                  {isWorking && (
                    <div className="progress-bar-bg" style={{ margin: "10px 0 8px", height: 7 }}>
                      <div
                        className="progress-bar-fill"
                        style={{ width: `${Math.min(100, job.overall_percent ?? 0)}%` }}
                      />
                    </div>
                  )}

                  {((isVideo && videoJob?.file_ready) || (!isVideo && (audioJob?.zip_ready || doneTracks.length > 0))) && (
                    <div className="download-job-actions">
                      {isVideo ? (
                        <a className="btn success small" href={getVideoJobDownloadUrl(job.job_id)} download={videoJob?.filename || undefined} onClick={() => onMarkJobSaved(job.job_id)}>
                          Download Video
                        </a>
                      ) : primary && (
                        <a className="btn success small" href={primary.url} download={primary.filename} onClick={() => onMarkJobSaved(job.job_id)}>
                          {primary.isSingleMp3 ? "Download MP3" : "Download Album (.zip)"}
                        </a>
                      )}

                      {!isVideo && canPickFolder && doneTracks.length > 0 && (
                        <button
                          type="button"
                          className="btn secondary small"
                          disabled={isSavingFolder}
                          onClick={() => audioJob && handleSaveFolder(audioJob)}
                          title="Choose a folder on your PC — automatically creates an album subfolder and saves all MP3s inside"
                        >
                          {isSavingFolder ? "Saving..." : "Save to Folder"}
                        </button>
                      )}

                      {!isVideo && doneTracks.length > 0 && (
                        <button
                          type="button"
                          className="btn secondary small"
                          onClick={() => setExpandedJobId(isExpanded ? null : job.job_id)}
                        >
                          {isExpanded ? "Hide Tracks" : `Tracks (${doneTracks.length})`}
                        </button>
                      )}
                    </div>
                  )}

                  {folderMsg && (
                    <div className="muted" style={{ fontSize: "0.8rem", marginTop: 8, color: "#e0e7ff" }}>
                      {folderMsg}
                    </div>
                  )}

                  {isExpanded && doneTracks.length > 0 && (
                    <div className="download-job-tracks">
                      {doneTracks.map((t) => (
                        <div key={t.index} className="download-job-track-row">
                          <span style={{ fontSize: "0.82rem", overflow: "hidden", textOverflow: "ellipsis" }}>
                            {t.track !== null ? `${String(t.track).padStart(2, "0")}. ` : ""}
                            {t.title}
                          </span>
                          <a
                            className="btn secondary small"
                            href={getJobDownloadUrl(job.job_id, t.index)}
                            download={t.filename || undefined}
                            onClick={() => {
                              if (doneTracks.length === 1) onMarkJobSaved(job.job_id);
                            }}
                          >
                            MP3
                          </a>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
