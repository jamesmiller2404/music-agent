import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  createDownloadJob,
  estimateMp3SizeMb,
  fetchAlbumEditions,
  fetchAlbumTracklist,
  fetchJobState,
  formatDuration,
  formatEstimatedMb,
  formatViews,
  getJobDownloadUrl,
  isLiveTrackTitle,
  matchAlbumTracks,
  sumEstimatedMp3SizeMb,
} from "../api/client";
import type {
  AlbumMatchResponse,
  ConversationTurn,
  DbEditionOption,
  EditionsResponse,
  JobStateResponse,
  VerifiedTracklist,
} from "../types";
import {
  formatExpiryCountdown,
  getPrimaryDownloadTarget,
  saveJobToLocalFolder,
  supportsDirectFolderSave,
  triggerBrowserDownload,
} from "../utils/downloadHelper";

export interface AlbumLaunchSeed {
  query: string;
  preselectedRgId?: string | null;
  preselectedArtist?: string | null;
  nonce: number;
}

interface AlbumWizardProps {
  seed: AlbumLaunchSeed | null;
  runnerOnline: boolean;
  runnerPaused: boolean;
  allowLong: boolean;
  autoDownload: boolean;
  showDebug: boolean;
  savedJobIds: Set<string>;
  onMarkJobSaved: (jobId: string) => void;
  onJobsChanged: () => void;
  onOpenDownloads: () => void;
}

export default function AlbumWizard({
  seed,
  runnerOnline,
  runnerPaused,
  allowLong,
  autoDownload,
  showDebug,
  savedJobIds,
  onMarkJobSaved,
  onJobsChanged,
  onOpenDownloads,
}: AlbumWizardProps) {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [query, setQuery] = useState("");
  const [conversation, setConversation] = useState<ConversationTurn[]>([]);
  const [clarifyInput, setClarifyInput] = useState("");
  const [editionsData, setEditionsData] = useState<EditionsResponse | null>(null);
  const [tracklist, setTracklist] = useState<VerifiedTracklist | null>(null);
  const [selectedTracks, setSelectedTracks] = useState<Set<number>>(new Set());
  const [excludeLiveTracks, setExcludeLiveTracks] = useState(false);
  const [ignoreHistory, setIgnoreHistory] = useState(false);

  const [matchResult, setMatchResult] = useState<AlbumMatchResponse | null>(null);
  const [chosenVideoByTrack, setChosenVideoByTrack] = useState<Record<number, string>>({});
  const [skippedTracks, setSkippedTracks] = useState<Set<number>>(new Set());
  const [excludeLiveMatched, setExcludeLiveMatched] = useState(false);

  const [jobId, setJobId] = useState<string | null>(null);
  const [jobState, setJobState] = useState<JobStateResponse | null>(null);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [autoDownloadNotice, setAutoDownloadNotice] = useState<string | null>(null);
  const [folderSaving, setFolderSaving] = useState(false);
  const [folderStatusMsg, setFolderStatusMsg] = useState<string | null>(null);

  const [loadingMsg, setLoadingMsg] = useState<string | null>(null);
  const [canCancelLoading, setCanCancelLoading] = useState(false);
  const [cancelledNotice, setCancelledNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestAbortRef = useRef<AbortController | null>(null);
  const autoDownloadedJobsRef = useRef<Set<string>>(new Set());
  const canPickFolder = supportsDirectFolderSave();

  useEffect(() => {
    return () => {
      requestAbortRef.current?.abort();
    };
  }, []);

  function handleCancelRequest() {
    if (requestAbortRef.current) {
      requestAbortRef.current.abort();
      requestAbortRef.current = null;
    }
    setLoadingMsg(null);
    setCanCancelLoading(false);
    setCancelledNotice(true);
  }

  // Triggered when jumping here from Discography or Track Search banner
  useEffect(() => {
    if (!seed) return;
    setQuery(seed.query);
    setStep(1);
    setConversation([]);
    setEditionsData(null);
    setTracklist(null);
    setMatchResult(null);
    setJobId(null);
    setJobState(null);
    setConfirmingReset(false);
    setAutoDownloadNotice(null);
    setFolderStatusMsg(null);
    void runEditionLookup(seed.query, [], seed.preselectedRgId, seed.preselectedArtist);
  }, [seed]);

  // Poll active job progress every 0.8s until completed/failed
  useEffect(() => {
    if (!jobId) return;
    let active = true;

    const poll = async () => {
      try {
        const state = await fetchJobState(jobId);
        if (!active) return;
        setJobState(state);
        if (state.status === "completed" || state.status === "failed") {
          active = false;
          onJobsChanged();
          if (
            state.status === "completed" &&
            autoDownload &&
            (state.zip_ready || state.tracks.some((t) => t.status === "done")) &&
            !autoDownloadedJobsRef.current.has(state.job_id)
          ) {
            autoDownloadedJobsRef.current.add(state.job_id);
            const target = getPrimaryDownloadTarget(state);
            triggerBrowserDownload(target.url, target.filename);
            setAutoDownloadNotice(
              `Automatic download started for "${target.filename}". Check your Downloads folder (extracting the .zip creates an organized album folder). If your browser blocked the automatic download, tap the green Download button above.`
            );
          }
        }
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : String(e));
      }
    };

    void poll();
    const timer = window.setInterval(() => {
      if (active) void poll();
    }, 800);

    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [jobId, autoDownload, onJobsChanged]);

  async function runEditionLookup(
    searchText: string,
    conv: ConversationTurn[],
    preselectedRgId?: string | null,
    preselectedArtist?: string | null
  ) {
    const clean = searchText.trim();
    if (!clean) return;
    requestAbortRef.current?.abort();
    const controller = new AbortController();
    requestAbortRef.current = controller;

    setError(null);
    setCancelledNotice(false);
    setCanCancelLoading(true);
    setLoadingMsg("Searching MusicBrainz & iTunes for verified editions...");
    try {
      const data = await fetchAlbumEditions(
        {
          query: clean,
          conversation: conv,
          preselected_rg_id: preselectedRgId || null,
          preselected_artist: preselectedArtist || null,
        },
        controller.signal
      );
      if (controller.signal.aborted) return;
      setEditionsData(data);
      setStep(1);
    } catch (e) {
      if (controller.signal.aborted || (e instanceof DOMException && e.name === "AbortError")) {
        return;
      }
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (requestAbortRef.current === controller) {
        requestAbortRef.current = null;
        setLoadingMsg(null);
        setCanCancelLoading(false);
      }
    }
  }

  async function handleSearchSubmit(e: React.FormEvent) {
    e.preventDefault();
    setConversation([]);
    setTracklist(null);
    setMatchResult(null);
    setJobId(null);
    setJobState(null);
    await runEditionLookup(query, []);
  }

  async function handleClarifySubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!clarifyInput.trim() || !editionsData) return;
    const shownSummary = editionsData.options
      .map((ed, i) => `${i + 1}. [${ed.year ?? "????"}] ${ed.album} - ${ed.edition_label || ed.edition} (${ed.artist}, ${ed.track_count} tracks)`)
      .join(", ");
    const nextConv: ConversationTurn[] = [
      ...conversation,
      { role: "Agent", content: `Presented verified editions: ${shownSummary}` },
      { role: "User", content: clarifyInput.trim() },
    ];
    setConversation(nextConv);
    setClarifyInput("");
    await runEditionLookup(query, nextConv);
  }

  async function handleSelectEdition(option: DbEditionOption) {
    requestAbortRef.current?.abort();
    const controller = new AbortController();
    requestAbortRef.current = controller;

    setError(null);
    setCancelledNotice(false);
    setCanCancelLoading(true);
    setLoadingMsg(`Loading official tracklist from ${option.source}...`);
    try {
      const data = await fetchAlbumTracklist(option, controller.signal);
      if (controller.signal.aborted) return;
      setTracklist(data);
      setExcludeLiveTracks(false);
      setSelectedTracks(new Set(data.tracks.map((t) => t.track)));
      setStep(2);
    } catch (e) {
      if (controller.signal.aborted || (e instanceof DOMException && e.name === "AbortError")) {
        return;
      }
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (requestAbortRef.current === controller) {
        requestAbortRef.current = null;
        setLoadingMsg(null);
        setCanCancelLoading(false);
      }
    }
  }

  async function handleFindYouTubeMatches() {
    if (!tracklist) return;
    const subset = tracklist.tracks.filter((t) => selectedTracks.has(t.track));
    if (subset.length === 0) {
      setError("Select at least one track.");
      return;
    }
    requestAbortRef.current?.abort();
    const controller = new AbortController();
    requestAbortRef.current = controller;

    setError(null);
    setCancelledNotice(false);
    setCanCancelLoading(true);
    setLoadingMsg(`Searching YouTube & verifying ${subset.length} tracks with Gemini...`);
    try {
      const res = await matchAlbumTracks({ ...tracklist, tracks: subset }, ignoreHistory, controller.signal);
      if (controller.signal.aborted) return;
      setMatchResult(res);
      const initialChoices: Record<number, string> = {};
      const initialSkipped = new Set<number>();
      for (const t of res.tracks) {
        if (t.selected_id) {
          initialChoices[t.track] = t.selected_id;
          if (!allowLong && t.is_long) {
            initialSkipped.add(t.track);
          }
        }
      }
      setChosenVideoByTrack(initialChoices);
      setSkippedTracks(initialSkipped);
      setExcludeLiveMatched(false);
      setStep(3);
    } catch (e) {
      if (controller.signal.aborted || (e instanceof DOMException && e.name === "AbortError")) {
        return;
      }
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (requestAbortRef.current === controller) {
        requestAbortRef.current = null;
        setLoadingMsg(null);
        setCanCancelLoading(false);
      }
    }
  }

  function buildAlbumLabel(tl: VerifiedTracklist): string {
    const ed = (tl.edition || "").trim();
    const skipNames = new Set([
      "standard",
      "standard edition",
      "original",
      "original release",
      "official release",
      "digital release",
    ]);
    if (ed && !skipNames.has(ed.toLowerCase())) {
      if (tl.year && ed.includes(String(tl.year))) return `${tl.album} (${ed})`;
      if (tl.year) return `${tl.album} (${tl.year} - ${ed})`;
      return `${tl.album} (${ed})`;
    }
    return tl.year ? `${tl.album} (${tl.year})` : tl.album;
  }

  async function handleStartDownload(useFullAlbumFallback = false) {
    if (!tracklist || !matchResult) return;
    setError(null);
    const albumLabel = buildAlbumLabel(tracklist);

    let jobTracks: Array<{
      track?: number | null;
      title: string;
      artist?: string;
      album?: string;
      year?: number | null;
      urls: string[];
      video_ids: string[];
    }> = [];

    if (useFullAlbumFallback && matchResult.full_album_option) {
      const c = matchResult.full_album_option.candidate;
      jobTracks = [
        {
          track: null,
          title: albumLabel,
          artist: tracklist.artist,
          album: albumLabel,
          year: tracklist.year,
          urls: [c.url],
          video_ids: [c.id],
        },
      ];
    } else {
      for (const item of matchResult.tracks) {
        if (item.status !== "matched" || skippedTracks.has(item.track)) continue;
        const primaryId = chosenVideoByTrack[item.track] || item.selected_id;
        if (!primaryId) continue;
        const primary = item.candidates.find((c) => c.id === primaryId);
        if (!primary) continue;
        const fallbacks = item.candidates.filter((c) => c.id !== primary.id).slice(0, 2);
        const ordered = [primary, ...fallbacks];
        jobTracks.push({
          track: item.track,
          title: item.title,
          artist: item.artist || tracklist.artist,
          album: albumLabel,
          year: tracklist.year,
          urls: ordered.map((o) => o.url),
          video_ids: ordered.map((o) => o.id),
        });
      }
    }

    if (jobTracks.length === 0) {
      setError("No tracks selected to download.");
      return;
    }

    setLoadingMsg("Starting download job on host PC...");
    try {
      const created = await createDownloadJob({
        mode: "album",
        album_label: albumLabel,
        artist: tracklist.artist,
        year: tracklist.year,
        artwork_url: tracklist.artwork_url,
        tracks: jobTracks,
      });
      setJobId(created.job_id);
      setJobState(null);
      setConfirmingReset(false);
      setAutoDownloadNotice(null);
      setFolderStatusMsg(null);
      setStep(4);
      onJobsChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingMsg(null);
    }
  }

  const readyToDownloadCount = matchResult
    ? matchResult.tracks.filter(
        (t) => t.status === "matched" && !skippedTracks.has(t.track) && Boolean(chosenVideoByTrack[t.track] || t.selected_id)
      ).length
    : 0;

  const step2LiveTrackSet = useMemo(() => {
    if (!tracklist) return new Set<number>();
    return new Set(tracklist.tracks.filter((t) => isLiveTrackTitle(t.title)).map((t) => t.track));
  }, [tracklist]);

  const step2SizeSummary = useMemo(() => {
    if (!tracklist) return { totalMb: 0, knownCount: 0, totalCount: 0 };
    return sumEstimatedMp3SizeMb(
      tracklist.tracks.filter((t) => selectedTracks.has(t.track)).map((t) => t.duration_sec)
    );
  }, [tracklist, selectedTracks]);

  const step3LiveTrackSet = useMemo(() => {
    if (!matchResult) return new Set<number>();
    const liveSet = new Set<number>();
    for (const item of matchResult.tracks) {
      const selectedId = chosenVideoByTrack[item.track] || item.selected_id || "";
      const currentCand = item.candidates.find((c) => c.id === selectedId);
      if (isLiveTrackTitle(item.title) || Boolean(currentCand?.is_live)) {
        liveSet.add(item.track);
      }
    }
    return liveSet;
  }, [matchResult, chosenVideoByTrack]);

  const step3SizeSummary = useMemo(() => {
    if (!matchResult) return { totalMb: 0, knownCount: 0, totalCount: 0 };
    const durations: Array<number | null | undefined> = [];
    for (const item of matchResult.tracks) {
      if (item.status !== "matched" || skippedTracks.has(item.track)) continue;
      const selectedId = chosenVideoByTrack[item.track] || item.selected_id;
      if (!selectedId) continue;
      const currentCand = item.candidates.find((c) => c.id === selectedId);
      durations.push(currentCand?.duration ?? item.duration_sec);
    }
    return sumEstimatedMp3SizeMb(durations);
  }, [matchResult, skippedTracks, chosenVideoByTrack]);

  return (
    <div>
      <div className="stepper">
        {[
          { n: 1, label: "1. Choose Edition" },
          { n: 2, label: "2. Confirm Tracklist" },
          { n: 3, label: "3. Verify Matches" },
          { n: 4, label: "4. Download" },
        ].map((s) => (
          <span
            key={s.n}
            className={`step-chip ${step === s.n ? "current" : step > s.n ? "done" : ""}`}
          >
            {s.label}
          </span>
        ))}
      </div>

      {error && <div className="banner error">{error}</div>}
      {loadingMsg && (
        <div
          className="loading-banner"
          role="status"
          aria-live="polite"
          style={{ justifyContent: "space-between", flexWrap: "wrap" }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 12 }}>
            <span className="spinner" />
            <span>{loadingMsg}</span>
          </span>
          {canCancelLoading && (
            <button className="btn danger small" type="button" onClick={handleCancelRequest}>
              Cancel
            </button>
          )}
        </div>
      )}
      {cancelledNotice && !loadingMsg && (
        <div className="banner info">Search cancelled.</div>
      )}

      {/* STEP 1: Album Search & Edition Clarification */}
      {step === 1 && (
        <div className="card">
          <h2>Find a Complete Album or Soundtrack</h2>
          <p className="muted" style={{ marginTop: -6, marginBottom: 14 }}>
            Searches MusicBrainz &amp; iTunes to identify exact official editions (Original, Collector&apos;s, Anniversary, Deluxe, etc.).
          </p>
          <form className="search-row" onSubmit={handleSearchSubmit}>
            <input
              className="input"
              placeholder="e.g. Close Encounters of the Third Kind, Star Wars A New Hope, Dune, Boston..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button className="btn" type="submit" disabled={Boolean(loadingMsg)}>
              {loadingMsg && <span className="spinner sm" />}
              {loadingMsg ? "Searching..." : "Search Editions"}
            </button>
          </form>

          {editionsData && (
            <div style={{ marginTop: 18 }}>
              {editionsData.clarifying_question && (
                <div className="banner info">{editionsData.clarifying_question}</div>
              )}

              {editionsData.options.length > 0 && (
                <div className="edition-grid">
                  {editionsData.options.map((ed) => (
                    <button
                      key={ed.option_id}
                      type="button"
                      className="edition-card"
                      onClick={() => handleSelectEdition(ed)}
                      disabled={Boolean(loadingMsg)}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
                        <span className="badge">{ed.year ?? "????"}</span>
                        <span className="badge">{ed.source}</span>
                      </div>
                      <div style={{ fontWeight: 700, fontSize: "1rem", marginBottom: 4 }}>{ed.album}</div>
                      <div style={{ color: "#a5b4fc", fontSize: "0.88rem", marginBottom: 6 }}>
                        {ed.edition_label || ed.edition} · {ed.track_count} tracks
                      </div>
                      <div className="muted" style={{ marginBottom: 6 }}>
                        by {ed.artist}
                      </div>
                      {ed.notes && <div className="muted" style={{ fontSize: "0.82rem" }}>{ed.notes}</div>}
                    </button>
                  ))}
                </div>
              )}

              <form className="search-row" onSubmit={handleClarifySubmit} style={{ marginTop: 14 }}>
                <input
                  className="input"
                  placeholder="Not the edition you meant? Type a clarification (e.g. '1998 Collector's Edition' or '1984 Toto')..."
                  value={clarifyInput}
                  onChange={(e) => setClarifyInput(e.target.value)}
                />
                <button className="btn secondary" type="submit" disabled={Boolean(loadingMsg) || !clarifyInput.trim()}>
                  Clarify with AI
                </button>
              </form>

              {showDebug && editionsData.raw_db && (
                <details style={{ marginTop: 14 }}>
                  <summary className="muted" style={{ cursor: "pointer" }}>
                    Raw DB Editions ({editionsData.raw_count} found)
                  </summary>
                  <pre className="debug-json">{JSON.stringify(editionsData.raw_db, null, 2)}</pre>
                </details>
              )}
            </div>
          )}
        </div>
      )}

      {/* STEP 2: Official Tracklist Confirmation & Subset Picker */}
      {step === 2 && tracklist && (
        <div className="card">
          <div className="album-header">
            {tracklist.artwork_url && (
              <img className="album-cover" src={tracklist.artwork_url} alt={tracklist.album} />
            )}
            <div style={{ flex: 1 }}>
              <div style={{ display: "flex", gap: 8, marginBottom: 6, flexWrap: "wrap" }}>
                <span className="badge official">Verified via {tracklist.source}</span>
                {tracklist.year && <span className="badge">{tracklist.year}</span>}
                <span className="badge">{tracklist.tracks.length} tracks</span>
                {step2SizeSummary.totalMb > 0 && (
                  <span className="badge">
                    Est. {formatEstimatedMb(step2SizeSummary.totalMb)} ({selectedTracks.size} selected)
                  </span>
                )}
              </div>
              <h2 style={{ margin: "0 0 4px" }}>{tracklist.album}</h2>
              <div className="muted">
                {tracklist.artist} · {tracklist.edition}
              </div>
            </div>
          </div>

          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 10,
              flexWrap: "wrap",
              marginBottom: 12,
            }}
          >
            <div style={{ display: "flex", gap: 8 }}>
              <button
                className="btn secondary small"
                type="button"
                onClick={() => {
                  const all = tracklist.tracks
                    .filter((t) => !excludeLiveTracks || !step2LiveTrackSet.has(t.track))
                    .map((t) => t.track);
                  setSelectedTracks(new Set(all));
                }}
              >
                Select All
              </button>
              <button
                className="btn secondary small"
                type="button"
                onClick={() => setSelectedTracks(new Set())}
              >
                Clear All
              </button>
            </div>
            <div style={{ display: "flex", gap: 16, flexWrap: "wrap", alignItems: "center" }}>
              <label className="muted" style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={excludeLiveTracks}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setExcludeLiveTracks(checked);
                    setSelectedTracks((prev) => {
                      const next = new Set(prev);
                      if (checked) {
                        for (const trk of step2LiveTrackSet) next.delete(trk);
                      } else {
                        for (const trk of step2LiveTrackSet) next.add(trk);
                      }
                      return next;
                    });
                  }}
                />
                Exclude live tracks ({step2LiveTrackSet.size} detected)
              </label>
              <label className="muted" style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={ignoreHistory}
                  onChange={(e) => setIgnoreHistory(e.target.checked)}
                />
                Allow re-downloading tracks already in my history
              </label>
            </div>
          </div>

          <div className="track-list" style={{ maxHeight: 420, overflowY: "auto", marginBottom: 16 }}>
            {tracklist.tracks.map((t) => {
              const estSize = formatEstimatedMb(estimateMp3SizeMb(t.duration_sec));
              const isLive = step2LiveTrackSet.has(t.track);
              return (
                <label key={t.track} className="track-row" style={{ cursor: "pointer" }}>
                  <span className="track-left">
                    <input
                      type="checkbox"
                      checked={selectedTracks.has(t.track)}
                      onChange={(e) => {
                        const next = new Set(selectedTracks);
                        if (e.target.checked) next.add(t.track);
                        else next.delete(t.track);
                        setSelectedTracks(next);
                      }}
                    />
                    <span className="muted" style={{ width: 26 }}>
                      {String(t.track).padStart(2, "0")}.
                    </span>
                    <span>{t.title}</span>
                    {isLive && <span className="badge warn">Live</span>}
                  </span>
                  <span className="muted">
                    {formatDuration(t.duration_sec)}
                    {estSize ? ` · ${estSize}` : ""}
                  </span>
                </label>
              );
            })}
          </div>

          <div style={{ display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <button className="btn secondary" type="button" onClick={() => setStep(1)}>
              Change Edition
            </button>
            <button
              className="btn"
              type="button"
              onClick={handleFindYouTubeMatches}
              disabled={Boolean(loadingMsg) || selectedTracks.size === 0 || !runnerOnline || runnerPaused}
            >
              {loadingMsg && <span className="spinner sm" />}
              {loadingMsg
                ? "Searching YouTube..."
                : `Find & Verify YouTube Audio (${selectedTracks.size} tracks${step2SizeSummary.totalMb > 0 ? ` · ${formatEstimatedMb(step2SizeSummary.totalMb)}` : ""})`}
            </button>
          </div>

          {showDebug && (
            <details style={{ marginTop: 14 }}>
              <summary className="muted" style={{ cursor: "pointer" }}>Raw Tracklist JSON</summary>
              <pre className="debug-json">{JSON.stringify(tracklist, null, 2)}</pre>
            </details>
          )}
        </div>
      )}

      {/* STEP 3: YouTube Match Review & Override Table */}
      {step === 3 && tracklist && matchResult && (
        <div className="card">
          <h2 style={{ marginBottom: 6 }}>Review Verified YouTube Matches</h2>
          <p className="muted" style={{ marginTop: 0, marginBottom: 12 }}>
            Official channels are prioritized automatically. You can swap any track to an alternate upload or skip it before downloading.
          </p>

          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 10,
              flexWrap: "wrap",
              marginBottom: 14,
            }}
          >
            <span className="badge">
              Selected: {readyToDownloadCount} track{readyToDownloadCount === 1 ? "" : "s"}
              {step3SizeSummary.totalMb > 0 ? ` · Est. total ${formatEstimatedMb(step3SizeSummary.totalMb)}` : ""}
            </span>
            {step3LiveTrackSet.size > 0 && (
              <label className="muted" style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={excludeLiveMatched}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setExcludeLiveMatched(checked);
                    setSkippedTracks((prev) => {
                      const next = new Set(prev);
                      if (checked) {
                        for (const trk of step3LiveTrackSet) next.add(trk);
                      } else {
                        for (const trk of step3LiveTrackSet) next.delete(trk);
                      }
                      return next;
                    });
                  }}
                />
                Exclude live tracks ({step3LiveTrackSet.size} detected)
              </label>
            )}
          </div>

          {matchResult.matched_count === 0 && matchResult.full_album_option && (
            <div className="banner warn" style={{ flexDirection: "column", alignItems: "flex-start" }}>
              <div>
                <strong>No individual tracks found — 1 full-album upload available:</strong>
                <div style={{ marginTop: 4 }}>
                  {matchResult.full_album_option.candidate.title} — {matchResult.full_album_option.candidate.channel} (
                  {formatDuration(matchResult.full_album_option.candidate.duration)}
                  {formatEstimatedMb(estimateMp3SizeMb(matchResult.full_album_option.candidate.duration))
                    ? ` · ${formatEstimatedMb(estimateMp3SizeMb(matchResult.full_album_option.candidate.duration))}`
                    : ""}
                  )
                </div>
                {matchResult.full_album_option.reason && (
                  <div className="muted">{matchResult.full_album_option.reason}</div>
                )}
              </div>
              <button
                className="btn success"
                type="button"
                onClick={() => handleStartDownload(true)}
                disabled={Boolean(loadingMsg) || !runnerOnline || runnerPaused}
              >
                Download Single Full-Album MP3
              </button>
            </div>
          )}

          <div className="track-list" style={{ marginBottom: 18 }}>
            {matchResult.tracks.map((item) => {
              const selectedId = chosenVideoByTrack[item.track] || item.selected_id || "";
              const currentCand = item.candidates.find((c) => c.id === selectedId);
              const isSkipped = skippedTracks.has(item.track);
              const displayDur = currentCand?.duration ?? item.duration_sec;
              const estTrackSize = formatEstimatedMb(estimateMp3SizeMb(displayDur));

              return (
                <div key={item.track} className="track-row" style={{ opacity: isSkipped ? 0.55 : 1 }}>
                  <div style={{ flex: 1, minWidth: 260 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong>
                        {String(item.track).padStart(2, "0")}. {item.title}
                      </strong>
                      <span className="muted">
                        ({formatDuration(displayDur)}
                        {estTrackSize ? ` · ${estTrackSize}` : ""})
                      </span>
                      {currentCand && (currentCand.is_art_track || (currentCand.auth_tier ?? 2) === 0) && (
                        <span
                          className="badge official"
                          title={
                            currentCand.art_track_album
                              ? `YouTube Music Studio Art Track · Album: ${currentCand.art_track_album}`
                              : "Official Topic / Studio Audio"
                          }
                        >
                          {currentCand.album_match ? "Studio Master" : "Studio Audio"}
                        </span>
                      )}
                      {currentCand && !currentCand.is_art_track && (currentCand.auth_tier ?? 2) === 1 && (
                        <span className="badge official">Official</span>
                      )}
                      {step3LiveTrackSet.has(item.track) && <span className="badge warn">Live</span>}
                      {item.is_long && <span className="badge warn">&gt;10 min</span>}
                    </div>

                    {item.status === "matched" && currentCand && (
                      <div className="muted" style={{ marginTop: 4 }}>
                        <a href={currentCand.url} target="_blank" rel="noreferrer">
                          {currentCand.title}
                        </a>{" "}
                        — {currentCand.channel} · {formatDuration(currentCand.duration)}
                        {formatEstimatedMb(estimateMp3SizeMb(currentCand.duration))
                          ? ` · ${formatEstimatedMb(estimateMp3SizeMb(currentCand.duration))}`
                          : ""}{" "}
                        {formatViews(currentCand.views)}
                      </div>
                    )}
                    {item.status === "already_downloaded" && (
                      <div className="muted" style={{ marginTop: 4 }}>
                        Already in your download history
                      </div>
                    )}
                    {item.status === "unmatched" && (
                      <div style={{ color: "#fca5a5", fontSize: "0.84rem", marginTop: 4 }}>
                        No valid upload found {item.reason ? `(${item.reason})` : ""}
                      </div>
                    )}
                  </div>

                  {item.status === "matched" && (
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      {item.candidates.length > 1 && (
                        <select
                          className="select"
                          value={selectedId}
                          onChange={(e) =>
                            setChosenVideoByTrack((prev) => ({ ...prev, [item.track]: e.target.value }))
                          }
                        >
                          {item.candidates.map((c, idx) => {
                            const candEst = formatEstimatedMb(estimateMp3SizeMb(c.duration));
                            return (
                              <option key={c.id} value={c.id}>
                                #{idx + 1}{" "}
                                {c.is_art_track || (c.auth_tier ?? 2) === 0
                                  ? "[Studio] "
                                  : (c.auth_tier ?? 2) === 1
                                    ? "[Official] "
                                    : ""}
                                {c.channel} ({formatDuration(c.duration)}
                                {candEst ? ` · ${candEst}` : ""})
                              </option>
                            );
                          })}
                        </select>
                      )}
                      <button
                        type="button"
                        className="btn secondary small"
                        onClick={() => {
                          const next = new Set(skippedTracks);
                          if (next.has(item.track)) next.delete(item.track);
                          else next.add(item.track);
                          setSkippedTracks(next);
                        }}
                      >
                        {isSkipped ? "Include" : "Skip"}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div style={{ display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <button className="btn secondary" type="button" onClick={() => setStep(2)}>
              Back to Tracklist
            </button>
            <button
              className="btn success"
              type="button"
              onClick={() => handleStartDownload(false)}
              disabled={Boolean(loadingMsg) || readyToDownloadCount === 0 || !runnerOnline || runnerPaused}
            >
              Start Downloading ({readyToDownloadCount} tracks
              {step3SizeSummary.totalMb > 0 ? ` · ${formatEstimatedMb(step3SizeSummary.totalMb)}` : ""})
            </button>
          </div>
        </div>
      )}

      {/* STEP 4: Live Progress & Direct Browser Downloads */}
      {step === 4 && !jobState && (
        <div className="card">
          <div className="loading-banner" role="status" aria-live="polite">
            <span className="spinner" />
            <span>Starting download job and connecting to host PC runner...</span>
          </div>
        </div>
      )}
      {step === 4 && jobState && (() => {
        const overallPct =
          jobState.overall_percent !== undefined
            ? jobState.overall_percent
            : jobState.total_tracks > 0
              ? Math.round((jobState.completed_tracks / jobState.total_tracks) * 100)
              : 0;
        const activeTrack = jobState.tracks.find((t) => t.status === "downloading");
        const stageText = (stage?: string) => {
          if (stage === "converting") return "Converting to 192 kbps MP3...";
          if (stage === "tagging") return "Writing ID3v2.3 metadata...";
          if (stage === "embedding_cover") return "Embedding official album cover...";
          if (stage === "downloading") return "Downloading audio...";
          return stage || "";
        };

        const primaryTarget = getPrimaryDownloadTarget(jobState);
        const isJobSaved = savedJobIds.has(jobState.job_id);
        const doneCount = jobState.tracks.filter((t) => t.status === "done").length;
        const expiryText = formatExpiryCountdown(jobState.expires_in_sec);
        const hasUnsavedFiles =
          jobState.status === "queued" ||
          jobState.status === "running" ||
          (jobState.status === "completed" && (jobState.zip_ready || doneCount > 0) && !isJobSaved);

        const resetToNewAlbum = () => {
          setConfirmingReset(false);
          setAutoDownloadNotice(null);
          setFolderStatusMsg(null);
          setStep(1);
          setJobId(null);
          setJobState(null);
          onJobsChanged();
        };

        const handleSaveToFolder = async () => {
          setFolderSaving(true);
          setFolderStatusMsg("Choose destination folder (an album subfolder will be created automatically)...");
          try {
            const res = await saveJobToLocalFolder(jobState, (saved, total, name) => {
              setFolderStatusMsg(`Saving ${saved + 1}/${total}: ${name}`);
            });
            onMarkJobSaved(jobState.job_id);
            setConfirmingReset(false);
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
          <div className="card">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
              <div>
                <h2 style={{ marginBottom: 4 }}>{jobState.album_label}</h2>
                <div className="muted">
                  Status: <strong>{jobState.stage === "zipping" ? "PACKAGING ZIP" : jobState.status.toUpperCase()}</strong> ·{" "}
                  {jobState.completed_tracks}/{jobState.total_tracks} tracks ·{" "}
                  <strong>{overallPct.toFixed(0)}%</strong>
                  {jobState.total_downloaded_mb ? ` · ${jobState.total_downloaded_mb.toFixed(2)} MB downloaded` : ""}
                  {expiryText ? ` · ${expiryText}` : ""}
                </div>
              </div>

              {(jobState.zip_ready || doneCount > 0) && (
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <a
                    className="btn success"
                    href={primaryTarget.url}
                    download={primaryTarget.filename}
                    onClick={() => {
                      onMarkJobSaved(jobState.job_id);
                      setConfirmingReset(false);
                    }}
                  >
                    {primaryTarget.isSingleMp3
                      ? "Download MP3"
                      : `Download Complete Album (.zip${jobState.zip_size_mb ? ` · ${jobState.zip_size_mb.toFixed(1)} MB` : ""})`}
                  </a>
                  {canPickFolder && doneCount > 0 && (
                    <button
                      type="button"
                      className="btn secondary"
                      disabled={folderSaving}
                      onClick={handleSaveToFolder}
                      title="Pick your Music or Downloads folder — creates an album subfolder and saves all MP3s inside automatically"
                    >
                      {folderSaving ? "Saving to Folder..." : "Save to Album Folder"}
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="progress-bar-bg">
              <div className="progress-bar-fill" style={{ width: `${overallPct}%` }} />
            </div>

            {(jobState.status === "queued" || jobState.status === "running") && (
              <div className="loading-banner" role="status" aria-live="polite" style={{ marginTop: 0 }}>
                <span className="spinner" />
                <span>
                  {jobState.status === "queued" && "Queued on host PC — waiting for current job to finish..."}
                  {jobState.stage === "zipping" && "Packaging completed MP3s into album .zip archive..."}
                  {jobState.status === "running" && jobState.stage !== "zipping" && activeTrack && (
                    <>
                      <strong>{activeTrack.title}</strong> — {stageText(activeTrack.stage)}{" "}
                      {activeTrack.stage === "downloading" && (
                        <>
                          <strong>{(activeTrack.percent ?? 0).toFixed(1)}%</strong>
                          {" · "}
                          {(activeTrack.downloaded_mb ?? 0).toFixed(2)}
                          {activeTrack.total_mb ? ` / ${activeTrack.total_mb.toFixed(2)} MB` : " MB"}
                          {activeTrack.speed_mbps ? ` · ${activeTrack.speed_mbps.toFixed(2)} MB/s` : ""}
                          {activeTrack.eta_sec !== null && activeTrack.eta_sec !== undefined
                            ? ` · ETA ${activeTrack.eta_sec}s`
                            : ""}
                        </>
                      )}
                    </>
                  )}
                  {jobState.status === "running" && jobState.stage !== "zipping" && !activeTrack && "Preparing next track..."}
                </span>
              </div>
            )}

            {jobState.status === "completed" && (
              <div className="banner success">
                <span>
                  Ready! All MP3s include official ID3v2.3 tags and embedded album artwork (extracting the .zip creates an
                  album folder automatically). Even if you leave this screen, you can re-download from{" "}
                  <strong>Downloads</strong> in the top bar for ~25 minutes.
                  {isJobSaved && " · Marked saved to your device."}
                </span>
                <button className="btn secondary small" type="button" onClick={onOpenDownloads}>
                  Open Ready Downloads
                </button>
              </div>
            )}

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

            <div className="track-list" style={{ marginBottom: 16 }}>
              {jobState.tracks.map((t) => {
                const isActive = t.status === "downloading";
                return (
                  <div key={t.index} className="track-row">
                    <div className="track-left" style={{ alignItems: "flex-start" }}>
                      <span className="muted" style={{ width: 26, paddingTop: 2 }}>
                        {t.track !== null ? `${String(t.track).padStart(2, "0")}.` : "•"}
                      </span>
                      <div style={{ flex: 1 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          {isActive && <span className="spinner sm" />}
                          <strong>{t.title}</strong>
                        </div>
                        {isActive && (
                          <>
                            <div className="track-progress-meta">
                              <span>{stageText(t.stage)}</span>
                              {t.stage === "downloading" && (
                                <>
                                  <strong>{(t.percent ?? 0).toFixed(1)}%</strong>
                                  <span>
                                    {(t.downloaded_mb ?? 0).toFixed(2)}
                                    {t.total_mb ? ` / ${t.total_mb.toFixed(2)} MB` : " MB"}
                                  </span>
                                  {t.speed_mbps ? <span>{t.speed_mbps.toFixed(2)} MB/s</span> : null}
                                  {t.eta_sec !== null && t.eta_sec !== undefined ? <span>ETA {t.eta_sec}s</span> : null}
                                </>
                              )}
                            </div>
                            <div className="mini-progress-bg">
                              <div
                                className="mini-progress-fill"
                                style={{ width: `${Math.min(100, t.percent ?? 0)}%` }}
                              />
                            </div>
                          </>
                        )}
                        {t.status === "done" && t.file_size_mb ? (
                          <div className="muted" style={{ fontSize: "0.78rem", marginTop: 2 }}>
                            MP3 ready · {t.file_size_mb.toFixed(2)} MB
                          </div>
                        ) : null}
                        {t.error && <div style={{ color: "#fca5a5", fontSize: "0.8rem", marginTop: 2 }}>{t.error}</div>}
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span
                        className={`badge ${
                          t.status === "done" ? "official" : t.status === "downloading" ? "warn" : ""
                        }`}
                      >
                        {isActive
                          ? t.stage === "downloading"
                            ? `${(t.percent ?? 0).toFixed(0)}%`
                            : t.stage === "converting"
                              ? "converting"
                              : "tagging"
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

            {confirmingReset ? (
              <div className="confirm-leave-box">
                <div style={{ fontWeight: 700, marginBottom: 4 }}>
                  {jobState.status === "completed"
                    ? `Confirm before leaving — did you save "${jobState.album_label}" to your device?`
                    : `"${jobState.album_label}" is still downloading on the host PC.`}
                </div>
                <div style={{ fontSize: "0.86rem", opacity: 0.95 }}>
                  {jobState.status === "completed"
                    ? autoDownloadNotice
                      ? "Auto-download was triggered, so check your device's Downloads folder first — or save it directly below. Even if you continue, the files remain accessible under Downloads in the top bar for ~25 minutes."
                      : "You haven't clicked Download yet. Save it now, or continue — the files will still remain accessible under Downloads in the top bar for ~25 minutes."
                    : "Leaving this view won't cancel the download — you can track progress and grab the files anytime from Downloads in the top bar."}
                </div>
                <div className="confirm-leave-actions">
                  {(jobState.zip_ready || doneCount > 0) && (
                    <a
                      className="btn success small"
                      href={primaryTarget.url}
                      download={primaryTarget.filename}
                      onClick={() => {
                        onMarkJobSaved(jobState.job_id);
                        setConfirmingReset(false);
                      }}
                    >
                      {primaryTarget.isSingleMp3 ? "Save MP3 Now" : "Save Album (.zip) Now"}
                    </a>
                  )}
                  {canPickFolder && doneCount > 0 && (
                    <button
                      type="button"
                      className="btn secondary small"
                      disabled={folderSaving}
                      onClick={handleSaveToFolder}
                    >
                      Save to Album Folder
                    </button>
                  )}
                  <button className="btn secondary small" type="button" onClick={resetToNewAlbum}>
                    Continue to Another Album
                  </button>
                  <button className="btn secondary small" type="button" onClick={() => setConfirmingReset(false)}>
                    Stay Here
                  </button>
                </div>
              </div>
            ) : (
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                <button
                  className="btn secondary"
                  type="button"
                  onClick={() => {
                    if (hasUnsavedFiles) {
                      setConfirmingReset(true);
                    } else {
                      resetToNewAlbum();
                    }
                  }}
                >
                  Download Another Album
                </button>
                <button className="btn secondary" type="button" onClick={onOpenDownloads}>
                  Ready Downloads
                </button>
              </div>
            )}
          </div>
        );
      })()}
    </div>
  );
}
