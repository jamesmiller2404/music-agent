import React, { useEffect, useRef, useState } from "react";
import {
  createDownloadJob,
  estimateMp3SizeMb,
  fetchJobState,
  formatDuration,
  formatEstimatedMb,
  formatUploadDate,
  formatViews,
  getJobDownloadUrl,
  searchCuratedTracks,
  sumEstimatedMp3SizeMb,
} from "../api/client";
import type { JobStateResponse, TrackSearchResponse } from "../types";
import {
  formatExpiryCountdown,
  getPrimaryDownloadTarget,
  saveJobToLocalFolder,
  supportsDirectFolderSave,
  triggerBrowserDownload,
} from "../utils/downloadHelper";

type DatePreset = "any" | "7d" | "30d" | "1y" | "custom";

function toLocalIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function getDaysAgoIso(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return toLocalIsoDate(d);
}

interface TrackSearchViewProps {
  runnerOnline: boolean;
  runnerPaused: boolean;
  autoDownload: boolean;
  showDebug: boolean;
  savedJobIds: Set<string>;
  onMarkJobSaved: (jobId: string) => void;
  onJobsChanged: () => void;
  onOpenDownloads: () => void;
  onSwitchToAlbumMode: (query: string) => void;
}

export default function TrackSearchView({
  runnerOnline,
  runnerPaused,
  autoDownload,
  showDebug,
  savedJobIds,
  onMarkJobSaved,
  onJobsChanged,
  onOpenDownloads,
  onSwitchToAlbumMode,
}: TrackSearchViewProps) {
  const [query, setQuery] = useState("");
  const [count, setCount] = useState(5);
  const [ignoreHistory, setIgnoreHistory] = useState(false);
  const [rawMode, setRawMode] = useState(false);
  const [preferStudio, setPreferStudio] = useState(true);
  const [datePreset, setDatePreset] = useState<DatePreset>("any");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [result, setResult] = useState<TrackSearchResponse | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [jobId, setJobId] = useState<string | null>(null);
  const [jobState, setJobState] = useState<JobStateResponse | null>(null);
  const [confirmingNewSearch, setConfirmingNewSearch] = useState(false);
  const [autoDownloadNotice, setAutoDownloadNotice] = useState<string | null>(null);
  const [folderSaving, setFolderSaving] = useState(false);
  const [folderStatusMsg, setFolderStatusMsg] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [searching, setSearching] = useState(false);
  const [cancelledNotice, setCancelledNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  const autoDownloadedJobsRef = useRef<Set<string>>(new Set());
  const canPickFolder = supportsDirectFolderSave();

  useEffect(() => {
    return () => {
      searchAbortRef.current?.abort();
    };
  }, []);

  const todayIso = toLocalIsoDate(new Date());

  function applyDatePreset(preset: DatePreset) {
    setDatePreset(preset);
    if (preset === "any") {
      setDateFrom("");
      setDateTo("");
    } else if (preset === "7d") {
      setDateFrom(getDaysAgoIso(7));
      setDateTo(todayIso);
    } else if (preset === "30d") {
      setDateFrom(getDaysAgoIso(30));
      setDateTo(todayIso);
    } else if (preset === "1y") {
      setDateFrom(getDaysAgoIso(365));
      setDateTo(todayIso);
    }
  }

  useEffect(() => {
    if (!jobId) return;
    let active = true;
    const poll = async () => {
      try {
        const s = await fetchJobState(jobId);
        if (!active) return;
        setJobState(s);
        if (s.status === "completed" || s.status === "failed") {
          active = false;
          onJobsChanged();
          if (
            s.status === "completed" &&
            autoDownload &&
            (s.zip_ready || s.tracks.some((t) => t.status === "done")) &&
            !autoDownloadedJobsRef.current.has(s.job_id)
          ) {
            autoDownloadedJobsRef.current.add(s.job_id);
            const target = getPrimaryDownloadTarget(s);
            triggerBrowserDownload(target.url, target.filename);
            setAutoDownloadNotice(
              `Automatic download started for "${target.filename}". Check your Downloads folder (if your browser blocked it, tap the green Download button above).`
            );
          }
        }
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : String(e));
      }
    };
    void poll();
    const t = window.setInterval(() => {
      if (active) void poll();
    }, 800);
    return () => {
      active = false;
      window.clearInterval(t);
    };
  }, [jobId, autoDownload, onJobsChanged]);

  function handleCancelSearch() {
    if (searchAbortRef.current) {
      searchAbortRef.current.abort();
      searchAbortRef.current = null;
    }
    setSearching(false);
    setLoading(false);
    setCancelledNotice(true);
  }

  async function executeSearch() {
    if (!query.trim()) return;
    if (dateFrom && dateTo && dateFrom > dateTo) {
      setError("Start date must be on or before end date.");
      return;
    }
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;

    setError(null);
    setCancelledNotice(false);
    setConfirmingNewSearch(false);
    setAutoDownloadNotice(null);
    setFolderStatusMsg(null);
    setLoading(true);
    setSearching(true);
    setJobId(null);
    setJobState(null);
    try {
      const res = await searchCuratedTracks(
        query.trim(),
        count,
        ignoreHistory,
        rawMode,
        dateFrom || undefined,
        dateTo || undefined,
        controller.signal,
        preferStudio
      );
      if (controller.signal.aborted) return;
      setResult(res);
      setSelectedIds(new Set());
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
      setResult(null);
    } finally {
      if (searchAbortRef.current === controller) {
        searchAbortRef.current = null;
        setSearching(false);
        setLoading(false);
      }
    }
  }

  async function handleSearch(e: React.FormEvent) {
    e.preventDefault();
    if (!query.trim()) return;
    const hasUnsaved =
      jobState &&
      (jobState.status === "queued" ||
        jobState.status === "running" ||
        (jobState.status === "completed" &&
          (jobState.zip_ready || jobState.tracks.some((t) => t.status === "done")) &&
          !savedJobIds.has(jobState.job_id)));
    if (hasUnsaved) {
      setConfirmingNewSearch(true);
      return;
    }
    await executeSearch();
  }

  async function handleDownloadSelected() {
    if (!result) return;
    const chosen = result.selected.filter((s) => selectedIds.has(s.id));
    if (chosen.length === 0) return;
    setError(null);
    setConfirmingNewSearch(false);
    setAutoDownloadNotice(null);
    setFolderStatusMsg(null);
    setLoading(true);
    try {
      const created = await createDownloadJob({
        mode: "tracks",
        album_label: query.trim() || "Tracks",
        tracks: chosen.map((c) => ({
          track: null,
          title: c.title,
          artist: c.channel,
          urls: [c.url],
          video_ids: [c.id],
        })),
      });
      setJobId(created.job_id);
      setJobState(null);
      onJobsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="card">
      <h2>YouTube Audio Search</h2>
      <p className="muted" style={{ marginTop: -6, marginBottom: 14 }}>
        Search for songs, interviews, podcasts, documentaries, or mixes.
      </p>

      <form className="search-row track-search-form" onSubmit={handleSearch}>
        <input
          className="input"
          placeholder="e.g. 60 Minutes, lo-fi chill beats, Interstellar theme, podcasts..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="track-search-controls">
          <select
            className="select"
            value={count}
            onChange={(e) => setCount(Number(e.target.value))}
            aria-label="Number of tracks"
          >
            {[3, 5, 8, 10, 15, 20].map((n) => (
              <option key={n} value={n}>
                {n} tracks
              </option>
            ))}
          </select>
          <button className="btn" type="submit" disabled={loading || !runnerOnline || runnerPaused}>
            {loading && <span className="spinner sm" />}
            {searching ? "Searching..." : loading ? "Working..." : "Search Tracks"}
          </button>
        </div>
      </form>

      <div className="date-filter-panel">
        <div className="date-filter-header">
          <span className="muted" style={{ fontWeight: 600 }}>Upload date (optional)</span>
          {(dateFrom || dateTo) && (
            <button
              type="button"
              className="btn secondary small"
              onClick={() => applyDatePreset("any")}
            >
              Clear dates
            </button>
          )}
        </div>
        <div className="date-chips" role="group" aria-label="Upload date presets">
          {(
            [
              ["any", "Any time"],
              ["7d", "Past 7 days"],
              ["30d", "Past 30 days"],
              ["1y", "Past year"],
              ["custom", "Custom range"],
            ] as Array<[DatePreset, string]>
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`date-chip ${datePreset === id ? "active" : ""}`}
              onClick={() => applyDatePreset(id)}
            >
              {label}
            </button>
          ))}
        </div>

        {(datePreset === "custom" || dateFrom || dateTo) && (
          <div className="date-range-grid">
            <label className="date-field">
              <span className="date-field-label">From</span>
              <input
                type="date"
                className="date-input"
                value={dateFrom}
                max={dateTo || todayIso}
                onChange={(e) => {
                  setDatePreset("custom");
                  setDateFrom(e.target.value);
                }}
              />
            </label>
            <label className="date-field">
              <span className="date-field-label">To</span>
              <input
                type="date"
                className="date-input"
                value={dateTo}
                min={dateFrom || undefined}
                max={todayIso}
                onChange={(e) => {
                  setDatePreset("custom");
                  setDateTo(e.target.value);
                }}
              />
            </label>
          </div>
        )}
      </div>

      {loading && (
        <div
          className="loading-banner"
          role="status"
          aria-live="polite"
          style={{ justifyContent: "space-between", flexWrap: "wrap" }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 12 }}>
            <span className="spinner" />
            <span>
              {searching
                ? rawMode
                  ? "Searching YouTube directly..."
                  : "Searching YouTube & curating results..."
                : "Starting download job..."}
            </span>
          </span>
          {searching && (
            <button className="btn danger small" type="button" onClick={handleCancelSearch}>
              Cancel
            </button>
          )}
        </div>
      )}

      {cancelledNotice && !loading && (
        <div className="banner info" style={{ marginTop: 12 }}>
          Search cancelled.
        </div>
      )}

      <div style={{ display: "flex", gap: 18, flexWrap: "wrap", marginTop: 10 }}>
        <label className="muted" style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={preferStudio}
            onChange={(e) => setPreferStudio(e.target.checked)}
          />
          Prefer studio recordings (exclude live versions)
        </label>
        <label className="muted" style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={ignoreHistory}
            onChange={(e) => setIgnoreHistory(e.target.checked)}
          />
          Include tracks already in my download history
        </label>
        <label className="muted" style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={rawMode}
            onChange={(e) => setRawMode(e.target.checked)}
          />
          Skip AI filter (show raw YouTube results)
        </label>
      </div>

      {error && (
        <div className="banner error" style={{ marginTop: 14 }}>
          {error}
        </div>
      )}

      {result && (
        <div style={{ marginTop: 16 }}>
          {result.dedup_note && <div className="banner info">{result.dedup_note}</div>}

          {(result.looks_like_album || result.selected.some((s) => s.is_full_album)) && (
            <div className="banner warn">
              <span>
                Looking for the complete album/soundtrack{" "}
                <strong>&quot;{result.album_suggestion || query}&quot;</strong> with verified editions &amp; individual tracks?
              </span>
              <button
                className="btn small"
                type="button"
                onClick={() => onSwitchToAlbumMode(result.album_suggestion || query)}
              >
                Switch to Complete Album Mode
              </button>
            </div>
          )}

          {result.selected.length === 0 && (
            <div className="banner info">
              No matching YouTube audio results were found
              {dateFrom || dateTo ? " in that upload date range" : ""} (try widening the date range, enabling &quot;Skip AI filter&quot;, or &quot;Include tracks already in my download history&quot;).
            </div>
          )}

          {result.selected.length > 0 && !jobState && (() => {
            const selectedSize = sumEstimatedMp3SizeMb(
              result.selected.filter((s) => selectedIds.has(s.id)).map((s) => s.duration)
            );
            const selectedSizeLabel =
              selectedIds.size > 0 && selectedSize.totalMb > 0
                ? ` · ${formatEstimatedMb(selectedSize.totalMb)}`
                : "";
            return (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, gap: 10, flexWrap: "wrap" }}>
                <span className="muted">
                  Showing {result.selected.length} result{result.selected.length === 1 ? "" : "s"} ({selectedIds.size} selected{selectedSizeLabel})
                </span>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    className="btn secondary small"
                    type="button"
                    onClick={() => setSelectedIds(new Set(result.selected.map((s) => s.id)))}
                  >
                    Select All
                  </button>
                  <button
                    className="btn secondary small"
                    type="button"
                    onClick={() => setSelectedIds(new Set())}
                  >
                    Clear
                  </button>
                </div>
              </div>
              <div className="track-list" style={{ marginBottom: 14 }}>
                {result.selected.map((item) => {
                  const isLong = Boolean(item.duration && item.duration > 600);
                  const estSize = formatEstimatedMb(estimateMp3SizeMb(item.duration));
                  return (
                    <label key={item.id} className="track-row" style={{ cursor: "pointer" }}>
                      <span className="track-left">
                        <input
                          type="checkbox"
                          checked={selectedIds.has(item.id)}
                          onChange={(e) => {
                            const next = new Set(selectedIds);
                            if (e.target.checked) next.add(item.id);
                            else next.delete(item.id);
                            setSelectedIds(next);
                          }}
                        />
                        <div>
                          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                            <strong>{item.title}</strong>
                            {item.is_art_track && (
                              <span
                                className="badge official"
                                title={item.art_track_album ? `Album: ${item.art_track_album}` : "Official Studio Audio"}
                              >
                                Studio Audio
                              </span>
                            )}
                            {item.is_full_album && <span className="badge warn">Full Album/OST</span>}
                            {isLong && <span className="badge warn">&gt;10 min</span>}
                          </div>
                          <div className="muted track-meta-row">
                            <span>{item.channel}</span>
                            {item.upload_date && (
                              <span className="track-date-pill">{formatUploadDate(item.upload_date)}</span>
                            )}
                            <span>{formatDuration(item.duration)}</span>
                            {estSize && <span>{estSize}</span>}
                            {item.views !== null && item.views !== undefined && (
                              <span>{formatViews(item.views)}</span>
                            )}
                          </div>
                        </div>
                      </span>
                      <a href={item.url} target="_blank" rel="noreferrer" className="muted" onClick={(e) => e.stopPropagation()}>
                        Preview
                      </a>
                    </label>
                  );
                })}
              </div>

              <button
                className="btn success"
                type="button"
                onClick={handleDownloadSelected}
                disabled={loading || selectedIds.size === 0 || !runnerOnline || runnerPaused}
              >
                Download Selected ({selectedIds.size} track{selectedIds.size === 1 ? "" : "s"}{selectedSizeLabel})
              </button>
            </>
            );
          })()}

          {jobState && (() => {
            const overallPct =
              jobState.overall_percent !== undefined
                ? jobState.overall_percent
                : jobState.total_tracks > 0
                  ? Math.round((jobState.completed_tracks / jobState.total_tracks) * 100)
                  : 0;
            const activeTrack = jobState.tracks.find((t) => t.status === "downloading");
            const doneCount = jobState.tracks.filter((t) => t.status === "done").length;
            const primaryTarget = getPrimaryDownloadTarget(jobState);
            const isJobSaved = savedJobIds.has(jobState.job_id);
            const expiryText = formatExpiryCountdown(jobState.expires_in_sec);

            const handleSaveToFolder = async () => {
              setFolderSaving(true);
              setFolderStatusMsg("Choose destination folder (a subfolder will be created automatically)...");
              try {
                const res = await saveJobToLocalFolder(jobState, (saved, total, name) => {
                  setFolderStatusMsg(`Saving ${saved + 1}/${total}: ${name}`);
                });
                onMarkJobSaved(jobState.job_id);
                setConfirmingNewSearch(false);
                setFolderStatusMsg(
                  `Created folder "${res.folderName}" and saved ${res.savedCount} MP3${res.savedCount === 1 ? "" : "s"} directly to your PC.`
                );
              } catch (err) {
                if (err instanceof DOMException && err.name === "AbortError") {
                  setFolderStatusMsg(null);
                } else {
                  setFolderStatusMsg(`${err instanceof Error ? err.message : String(err)}`);
                }
              } finally {
                setFolderSaving(false);
              }
            };

            return (
              <div style={{ marginTop: 14 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                  <div>
                    <strong>
                      Download Progress: {jobState.completed_tracks}/{jobState.total_tracks} · {overallPct.toFixed(0)}% (
                      {jobState.stage === "zipping" ? "PACKAGING ZIP" : jobState.status.toUpperCase()})
                    </strong>
                    <div className="muted" style={{ fontSize: "0.82rem" }}>
                      {jobState.total_downloaded_mb ? `${jobState.total_downloaded_mb.toFixed(2)} MB downloaded` : ""}
                      {expiryText ? `${jobState.total_downloaded_mb ? " · " : ""}${expiryText}` : ""}
                      {isJobSaved ? " · Saved to device" : ""}
                    </div>
                  </div>
                  {(jobState.zip_ready || doneCount > 0) && (
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <a
                        className="btn success small"
                        href={primaryTarget.url}
                        download={primaryTarget.filename}
                        onClick={() => {
                          onMarkJobSaved(jobState.job_id);
                          setConfirmingNewSearch(false);
                        }}
                      >
                        {primaryTarget.isSingleMp3
                          ? "Download MP3"
                          : `Download All (.zip${jobState.zip_size_mb ? ` · ${jobState.zip_size_mb.toFixed(1)} MB` : ""})`}
                      </a>
                      {canPickFolder && doneCount > 0 && (
                        <button
                          type="button"
                          className="btn secondary small"
                          disabled={folderSaving}
                          onClick={handleSaveToFolder}
                        >
                          {folderSaving ? "Saving..." : "Save to Folder"}
                        </button>
                      )}
                    </div>
                  )}
                </div>

                <div className="progress-bar-bg">
                  <div className="progress-bar-fill" style={{ width: `${overallPct}%` }} />
                </div>

                {autoDownloadNotice && (
                  <div className="banner info">
                    <span>{autoDownloadNotice}</span>
                  </div>
                )}

                {folderStatusMsg && (
                  <div className="banner info">
                    <span>{folderStatusMsg}</span>
                  </div>
                )}

                {confirmingNewSearch && (
                  <div className="confirm-leave-box" style={{ marginBottom: 12 }}>
                    <div style={{ fontWeight: 700, marginBottom: 4 }}>
                      Confirm before starting a new search — did you save these tracks?
                    </div>
                    <div style={{ fontSize: "0.86rem", opacity: 0.95 }}>
                      Save them now below, or continue — they remain accessible under <strong>Downloads</strong> in the top
                      bar for ~25 minutes.
                    </div>
                    <div className="confirm-leave-actions">
                      {(jobState.zip_ready || doneCount > 0) && (
                        <a
                          className="btn success small"
                          href={primaryTarget.url}
                          download={primaryTarget.filename}
                          onClick={() => {
                            onMarkJobSaved(jobState.job_id);
                            setConfirmingNewSearch(false);
                          }}
                        >
                          {primaryTarget.isSingleMp3 ? "Save MP3 Now" : "Save All (.zip) Now"}
                        </a>
                      )}
                      {canPickFolder && doneCount > 0 && (
                        <button
                          type="button"
                          className="btn secondary small"
                          disabled={folderSaving}
                          onClick={handleSaveToFolder}
                        >
                          Save to Folder
                        </button>
                      )}
                      <button className="btn secondary small" type="button" onClick={() => void executeSearch()}>
                        Continue New Search
                      </button>
                      <button
                        className="btn secondary small"
                        type="button"
                        onClick={() => setConfirmingNewSearch(false)}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {(jobState.status === "queued" || jobState.status === "running") && (
                  <div className="loading-banner" role="status" aria-live="polite" style={{ marginTop: 0 }}>
                    <span className="spinner" />
                    <span>
                      {jobState.status === "queued" && "Queued on host PC..."}
                      {jobState.stage === "zipping" && "Packaging MP3s into .zip..."}
                      {jobState.status === "running" && jobState.stage !== "zipping" && activeTrack && (
                        <>
                          <strong>{activeTrack.title}</strong> —{" "}
                          {activeTrack.stage === "downloading" ? (
                            <>
                              <strong>{(activeTrack.percent ?? 0).toFixed(1)}%</strong> ·{" "}
                              {(activeTrack.downloaded_mb ?? 0).toFixed(2)}
                              {activeTrack.total_mb ? ` / ${activeTrack.total_mb.toFixed(2)} MB` : " MB"}
                              {activeTrack.speed_mbps ? ` · ${activeTrack.speed_mbps.toFixed(2)} MB/s` : ""}
                              {activeTrack.eta_sec !== null && activeTrack.eta_sec !== undefined
                                ? ` · ETA ${activeTrack.eta_sec}s`
                                : ""}
                            </>
                          ) : activeTrack.stage === "converting" ? (
                            "Converting to 192 kbps MP3..."
                          ) : (
                            "Embedding tags & artwork..."
                          )}
                        </>
                      )}
                    </span>
                  </div>
                )}

                <div className="track-list">
                  {jobState.tracks.map((t) => {
                    const isActive = t.status === "downloading";
                    return (
                      <div key={t.index} className="track-row">
                        <div style={{ flex: 1 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            {isActive && <span className="spinner sm" />}
                            <span>{t.title}</span>
                          </div>
                          {isActive && (
                            <>
                              <div className="track-progress-meta">
                                {t.stage === "downloading" ? (
                                  <>
                                    <strong>{(t.percent ?? 0).toFixed(1)}%</strong>
                                    <span>
                                      {(t.downloaded_mb ?? 0).toFixed(2)}
                                      {t.total_mb ? ` / ${t.total_mb.toFixed(2)} MB` : " MB"}
                                    </span>
                                    {t.speed_mbps ? <span>{t.speed_mbps.toFixed(2)} MB/s</span> : null}
                                    {t.eta_sec !== null && t.eta_sec !== undefined ? <span>ETA {t.eta_sec}s</span> : null}
                                  </>
                                ) : (
                                  <span>{t.stage === "converting" ? "Converting MP3..." : "Embedding artwork..."}</span>
                                )}
                              </div>
                              <div className="mini-progress-bg">
                                <div className="mini-progress-fill" style={{ width: `${Math.min(100, t.percent ?? 0)}%` }} />
                              </div>
                            </>
                          )}
                          {t.status === "done" && t.file_size_mb ? (
                            <div className="muted" style={{ fontSize: "0.78rem", marginTop: 2 }}>
                              {t.file_size_mb.toFixed(2)} MB
                            </div>
                          ) : null}
                        </div>
                        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                          <span
                            className={`badge ${
                              t.status === "done" ? "official" : isActive ? "warn" : ""
                            }`}
                          >
                            {isActive
                              ? t.stage === "downloading"
                                ? `${(t.percent ?? 0).toFixed(0)}%`
                                : t.stage || "working"
                              : t.status}
                          </span>
                          {t.status === "done" && (
                            <a
                              className="btn secondary small"
                              href={getJobDownloadUrl(jobState.job_id, t.index)}
                              download={t.filename || undefined}
                              onClick={() => {
                                if (doneCount === 1) onMarkJobSaved(jobState.job_id);
                              }}
                            >
                              MP3
                            </a>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {jobState.status === "completed" && (
                  <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
                    <button className="btn secondary small" type="button" onClick={onOpenDownloads}>
                      Open Ready Downloads
                    </button>
                  </div>
                )}
              </div>
            );
          })()}

          {showDebug && result.raw_candidates && (
            <details style={{ marginTop: 14 }}>
              <summary className="muted" style={{ cursor: "pointer" }}>Raw YouTube Metadata</summary>
              <pre className="debug-json">{JSON.stringify(result.raw_candidates, null, 2)}</pre>
            </details>
          )}
        </div>
      )}
    </div>
  );
}
