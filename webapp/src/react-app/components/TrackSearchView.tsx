import React, { useEffect, useRef, useState } from "react";
import {
  createDownloadJob,
  fetchJobState,
  formatDuration,
  formatUploadDate,
  formatViews,
  getJobDownloadUrl,
  searchCuratedTracks,
} from "../api/client";
import type { JobStateResponse, TrackSearchResponse } from "../types";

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
  showDebug: boolean;
  onSwitchToAlbumMode: (query: string) => void;
}

export default function TrackSearchView({
  runnerOnline,
  runnerPaused,
  showDebug,
  onSwitchToAlbumMode,
}: TrackSearchViewProps) {
  const [query, setQuery] = useState("");
  const [count, setCount] = useState(5);
  const [ignoreHistory, setIgnoreHistory] = useState(false);
  const [rawMode, setRawMode] = useState(false);
  const [datePreset, setDatePreset] = useState<DatePreset>("any");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [result, setResult] = useState<TrackSearchResponse | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [jobId, setJobId] = useState<string | null>(null);
  const [jobState, setJobState] = useState<JobStateResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [searching, setSearching] = useState(false);
  const [cancelledNotice, setCancelledNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);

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
        if (s.status === "completed" || s.status === "failed") active = false;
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
  }, [jobId]);

  function handleCancelSearch() {
    if (searchAbortRef.current) {
      searchAbortRef.current.abort();
      searchAbortRef.current = null;
    }
    setSearching(false);
    setLoading(false);
    setCancelledNotice(true);
  }

  async function handleSearch(e: React.FormEvent) {
    e.preventDefault();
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
        controller.signal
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

  async function handleDownloadSelected() {
    if (!result) return;
    const chosen = result.selected.filter((s) => selectedIds.has(s.id));
    if (chosen.length === 0) return;
    setError(null);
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
          {result.dedup_note && <div className="banner info">🧹 {result.dedup_note}</div>}

          {(result.looks_like_album || result.selected.some((s) => s.is_full_album)) && (
            <div className="banner warn">
              <span>
                💡 Looking for the complete album/soundtrack{" "}
                <strong>&quot;{result.album_suggestion || query}&quot;</strong> with verified editions &amp; individual tracks?
              </span>
              <button
                className="btn small"
                type="button"
                onClick={() => onSwitchToAlbumMode(result.album_suggestion || query)}
              >
                Switch to Complete Album Mode →
              </button>
            </div>
          )}

          {result.selected.length === 0 && (
            <div className="banner info">
              No matching YouTube audio results were found
              {dateFrom || dateTo ? " in that upload date range" : ""} (try widening the date range, enabling &quot;Skip AI filter&quot;, or &quot;Include tracks already in my download history&quot;).
            </div>
          )}

          {result.selected.length > 0 && !jobState && (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, gap: 10, flexWrap: "wrap" }}>
                <span className="muted">
                  Showing {result.selected.length} result{result.selected.length === 1 ? "" : "s"} ({selectedIds.size} selected)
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
                            {item.is_full_album && <span className="badge warn">Full Album/OST</span>}
                            {isLong && <span className="badge warn">&gt;10 min</span>}
                          </div>
                          <div className="muted track-meta-row">
                            <span>{item.channel}</span>
                            {item.upload_date && (
                              <span className="track-date-pill">📅 {formatUploadDate(item.upload_date)}</span>
                            )}
                            <span>{formatDuration(item.duration)}</span>
                            {item.views !== null && item.views !== undefined && (
                              <span>{formatViews(item.views)}</span>
                            )}
                          </div>
                        </div>
                      </span>
                      <a href={item.url} target="_blank" rel="noreferrer" className="muted" onClick={(e) => e.stopPropagation()}>
                        Preview ↗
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
                Download Selected ({selectedIds.size} track{selectedIds.size === 1 ? "" : "s"})
              </button>
            </>
          )}

          {jobState && (() => {
            const overallPct =
              jobState.overall_percent !== undefined
                ? jobState.overall_percent
                : jobState.total_tracks > 0
                  ? Math.round((jobState.completed_tracks / jobState.total_tracks) * 100)
                  : 0;
            const activeTrack = jobState.tracks.find((t) => t.status === "downloading");
            return (
              <div style={{ marginTop: 14 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                  <div>
                    <strong>
                      Download Progress: {jobState.completed_tracks}/{jobState.total_tracks} · {overallPct.toFixed(0)}% (
                      {jobState.stage === "zipping" ? "PACKAGING ZIP" : jobState.status.toUpperCase()})
                    </strong>
                    {jobState.total_downloaded_mb ? (
                      <div className="muted" style={{ fontSize: "0.82rem" }}>
                        {jobState.total_downloaded_mb.toFixed(2)} MB downloaded
                      </div>
                    ) : null}
                  </div>
                  {jobState.zip_ready && (
                    <a className="btn success small" href={getJobDownloadUrl(jobState.job_id)}>
                      ⬇ Download All (.zip{jobState.zip_size_mb ? ` · ${jobState.zip_size_mb.toFixed(1)} MB` : ""})
                    </a>
                  )}
                </div>

                <div className="progress-bar-bg">
                  <div className="progress-bar-fill" style={{ width: `${overallPct}%` }} />
                </div>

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
                            <a className="btn secondary small" href={getJobDownloadUrl(jobState.job_id, t.index)}>
                              ⬇ MP3
                            </a>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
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
