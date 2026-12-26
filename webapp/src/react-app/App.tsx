import React, { useEffect, useState } from "react";
import { fetchAuthStatus, fetchJobs, fetchMe, logoutSession } from "./api/client";
import AlbumWizard, { type AlbumLaunchSeed } from "./components/AlbumWizard";
import DiscographyView from "./components/DiscographyView";
import DownloadsDrawer from "./components/DownloadsDrawer";
import HistoryDrawer from "./components/HistoryDrawer";
import LoginScreen from "./components/LoginScreen";
import AdminUsersPanel from "./components/AdminUsersPanel";
import TrackSearchView from "./components/TrackSearchView";
import VideoDownloader from "./components/VideoDownloader";
import type { DiscographyAlbum, DownloadJobStateResponse, MeResponse } from "./types";
import {
  loadAutoDownloadPref,
  loadSavedJobIds,
  persistSavedJobId,
  saveAutoDownloadPref,
} from "./utils/downloadHelper";

type ActiveTab = "album" | "discography" | "tracks" | "video";

export default function App() {
  const [authChecked, setAuthChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [authRequired, setAuthRequired] = useState(true);
  const [authMisconfigured, setAuthMisconfigured] = useState(false);
  const [setupRequired, setSetupRequired] = useState(false);
  const [setupEnabled, setSetupEnabled] = useState(false);
  const [userRole, setUserRole] = useState<"admin" | "user" | null>(null);
  const [adminPanelOpen, setAdminPanelOpen] = useState(false);
  const [userName, setUserName] = useState<string | null>(null);

  const [tab, setTab] = useState<ActiveTab>("album");
  const [me, setMe] = useState<MeResponse | null>(null);
  const [checkingHealth, setCheckingHealth] = useState(false);
  const [showHealthPanel, setShowHealthPanel] = useState(false);
  const [stagedJobs, setStagedJobs] = useState<DownloadJobStateResponse[]>([]);
  const [downloadsOpen, setDownloadsOpen] = useState(false);
  const [savedJobIds, setSavedJobIds] = useState<Set<string>>(() => loadSavedJobIds());
  const [autoDownload, setAutoDownloadState] = useState<boolean>(() => loadAutoDownloadPref());
  const [albumSeed, setAlbumSeed] = useState<AlbumLaunchSeed | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [allowLong, setAllowLong] = useState(false);
  const [showDebug, setShowDebug] = useState(false);

  const setAutoDownload = React.useCallback((v: boolean) => {
    setAutoDownloadState(v);
    saveAutoDownloadPref(v);
  }, []);

  const handleMarkJobSaved = React.useCallback((jobId: string) => {
    setSavedJobIds(persistSavedJobId(jobId));
  }, []);

  const refreshJobs = React.useCallback(() => {
    fetchJobs()
      .then((res) => setStagedJobs(res.jobs || []))
      .catch(() => {});
  }, []);

  const refreshHealth = React.useCallback(() => {
    setCheckingHealth(true);
    fetchMe()
      .then(setMe)
      .catch(() =>
        setMe((prev) => ({
          user_email: prev?.user_email || userName || "connecting...",
          runner: {
            online: false,
            paused: false,
            error: "Could not reach the web app API (/api/me).",
            action: "Check that the web app server ('npm run dev') is running and reload the page.",
            checks: [
              {
                id: "runner",
                label: "Web App API",
                status: "error",
                summary: "Could not reach /api/me on the web app server.",
                action: "Make sure 'npm run dev' is running in webapp/ (or check your internet connection if deployed) and click Re-check.",
              },
            ],
          },
        }))
      )
      .finally(() => setCheckingHealth(false));
  }, [userName]);

  // Check authentication status once on load (never touches runner or Gemini until signed in)
  useEffect(() => {
    fetchAuthStatus()
      .then((data) => {
        setAuthenticated(data.authenticated);
        setAuthRequired(data.auth_required);
        setAuthMisconfigured(Boolean(data.misconfigured));
        setSetupRequired(Boolean(data.setup_required));
        setSetupEnabled(Boolean(data.setup_enabled));
        setUserName(data.user_name);
        setUserRole(data.role || null);
      })
      .catch(() => setAuthenticated(false))
      .finally(() => setAuthChecked(true));
  }, []);

  // Poll /api/me and /api/jobs only when authenticated
  useEffect(() => {
    if (!authenticated) return;
    refreshHealth();
    refreshJobs();
    const timer = window.setInterval(() => {
      refreshHealth();
      refreshJobs();
    }, 10000);
    return () => window.clearInterval(timer);
  }, [authenticated, refreshHealth, refreshJobs]);

  const activeJobsCount = stagedJobs.filter((j) => j.status === "queued" || j.status === "running").length;
  const readyJobs = stagedJobs.filter((j) =>
    j.status === "completed" &&
    ("file_ready" in j ? j.file_ready : j.zip_ready || j.tracks.some((t) => t.status === "done"))
  );
  const unsavedReadyCount = readyJobs.filter((j) => !savedJobIds.has(j.job_id)).length;

  // Warn before closing/reloading browser tab if a download is running or completed-but-unsaved
  useEffect(() => {
    if (!authenticated || (activeJobsCount === 0 && unsavedReadyCount === 0)) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [authenticated, activeJobsCount, unsavedReadyCount]);

  async function handleLogout() {
    await logoutSession().catch(() => {});
    setAuthenticated(false);
    setUserName(null);
    setUserRole(null);
    setAdminPanelOpen(false);
    setMe(null);
    setDrawerOpen(false);
    // Re-check auth status cleanly
    fetchAuthStatus()
      .then((s) => {
        setAuthenticated(s.authenticated);
        setAuthRequired(s.auth_required);
        setUserName(s.user_name);
        setUserRole(s.role || null);
        setSetupRequired(Boolean(s.setup_required));
        setSetupEnabled(Boolean(s.setup_enabled));
      })
      .catch(() => {});
  }

  if (!authChecked) {
    return (
      <div className="login-wrap">
        <div className="loading-banner">
          <span className="spinner" />
          <span>Loading YT Search Agent...</span>
        </div>
      </div>
    );
  }

  if (!authenticated) {
    return (
      <LoginScreen
        misconfigured={authMisconfigured}
        setupRequired={setupRequired}
        setupEnabled={setupEnabled}
        onSuccess={(name, role) => {
          setUserName(name);
          setUserRole(role);
          setSetupRequired(false);
          setAuthenticated(true);
        }}
      />
    );
  }

  const runnerOnline = Boolean(me?.runner.online);
  const runnerPaused = Boolean(me?.runner.paused);
  const runnerBusy = Boolean(me?.runner.active_user);
  const checks = me?.runner.checks || [];
  const errorChecks = checks.filter((c) => c.status === "error");
  const warnChecks = checks.filter((c) => c.status === "warn");
  const failingChecks = [...errorChecks, ...warnChecks];
  const ffmpegMissing = runnerOnline && me?.runner.ffmpeg_ready === false;
  const tunnelWarn = runnerOnline && warnChecks.some((c) => c.id === "tunnel");

  const statusDotClass = !runnerOnline || errorChecks.length > 0
    ? "offline"
    : runnerPaused
      ? "paused"
      : runnerBusy || warnChecks.length > 0
        ? "busy"
        : "online";

  const statusLabel = !runnerOnline
    ? "Host PC Offline"
    : ffmpegMissing
      ? "FFmpeg Missing"
      : errorChecks.length > 0
        ? "Setup Issue"
        : runnerPaused
          ? "Downloads Paused"
          : runnerBusy
            ? "Server Busy"
            : tunnelWarn
              ? "Local Online (Tunnel Off)"
              : "Server Online";

  function handlePickAlbumFromDisco(album: DiscographyAlbum, artistName: string) {
    setAlbumSeed({
      query: album.title,
      preselectedRgId: album.release_group_id || null,
      preselectedArtist: artistName,
      nonce: Date.now(),
    });
    setTab("album");
  }

  function handleSwitchToAlbumMode(albumQuery: string) {
    setAlbumSeed({
      query: albumQuery,
      nonce: Date.now(),
    });
    setTab("album");
  }

  const displayName = me?.user_email || userName || "User";

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-dot" />
          <span>YT Search Agent</span>
        </div>

        <div className="topbar-right">
          <button
            type="button"
            className="status-pill status-pill-btn"
            onClick={() => setShowHealthPanel((v) => !v)}
            title={me?.runner.active_label || "Click to view system health checks"}
          >
            <span className={`status-dot ${statusDotClass}`} />
            {statusLabel}
          </button>
          <button
            className={`btn small ${unsavedReadyCount > 0 ? "success" : "secondary"}`}
            type="button"
            onClick={() => {
              refreshJobs();
              setDownloadsOpen(true);
            }}
            title="View active and recently completed downloads (kept ready for ~25 min)"
          >
            Downloads
            {stagedJobs.length > 0 && (
              <span className="pill-count">
                {unsavedReadyCount > 0
                  ? `${unsavedReadyCount} new`
                  : activeJobsCount > 0
                    ? `${activeJobsCount} active`
                    : stagedJobs.length}
              </span>
            )}
          </button>
          {userRole === "admin" && <button className="btn secondary small" type="button" onClick={() => setAdminPanelOpen((v) => !v)}>Accounts</button>}
          <span className="user-pill">{displayName}</span>
          <button className="btn secondary small" type="button" onClick={() => setDrawerOpen(true)}>
            History &amp; Settings
          </button>
          {authRequired && (
            <button className="btn secondary small" type="button" onClick={handleLogout}>
              Sign Out
            </button>
          )}
        </div>
      </header>

      {adminPanelOpen && userRole === "admin" && <AdminUsersPanel onClose={() => setAdminPanelOpen(false)} />}

      {me && failingChecks.length > 0 && (
        <div className={`banner ${errorChecks.length > 0 ? "error" : "warn"} health-banner`}>
          <div className="health-banner-body">
            <div className="health-banner-title">
              {errorChecks.length > 0
                ? "Action needed — one or more services are not running properly"
                : "Service notice — app is running locally with a warning"}
            </div>
            <ul className="health-issue-list">
              {failingChecks.map((chk) => (
                <li key={chk.id}>
                  <strong>{chk.label}:</strong> {chk.summary}
                  {chk.action && (
                    <div className="health-action-hint">
                      <strong>What to do:</strong> {chk.action}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>
          <div className="health-banner-actions">
            <button
              className="btn secondary small"
              type="button"
              onClick={refreshHealth}
              disabled={checkingHealth}
            >
              {checkingHealth ? "Checking..." : "Re-check Now"}
            </button>
            <button
              className="btn secondary small"
              type="button"
              onClick={() => setShowHealthPanel((v) => !v)}
            >
              {showHealthPanel ? "Hide Details" : "All Checks"}
            </button>
          </div>
        </div>
      )}

      {me && failingChecks.length === 0 && !runnerOnline && (
        <div className="banner error">
          <span>
            {me.runner.error || "The download server on the host PC is currently offline."}
            {me.runner.action ? ` ${me.runner.action}` : ""}
          </span>
        </div>
      )}

      {showHealthPanel && me && (
        <div className="card health-card">
          <div className="health-card-header">
            <div>
              <h3 style={{ margin: 0 }}>System Health Checks</h3>
              <div className="muted" style={{ fontSize: "0.82rem", marginTop: 2 }}>
                Connection mode:{" "}
                <strong>
                  {me.runner.transport === "vpc"
                    ? "Cloudflare Workers VPC (Tunnel)"
                    : "Direct Local Loopback (127.0.0.1)"}
                </strong>
              </div>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                className="btn secondary small"
                type="button"
                onClick={refreshHealth}
                disabled={checkingHealth}
              >
                {checkingHealth ? "Checking..." : "Re-check"}
              </button>
              <button
                className="btn secondary small"
                type="button"
                onClick={() => setShowHealthPanel(false)}
              >
                Close
              </button>
            </div>
          </div>

          <div className="health-check-grid">
            {checks.map((chk) => (
              <div key={chk.id} className={`health-check-item ${chk.status}`}>
                <div className="health-check-top">
                  <span className={`status-dot ${chk.status === "ok" ? "online" : chk.status === "warn" ? "busy" : "offline"}`} />
                  <strong>{chk.label}</strong>
                  <span className={`badge ${chk.status === "ok" ? "official" : chk.status === "warn" ? "warn" : "danger"}`}>
                    {chk.status === "ok" ? "OK" : chk.status === "warn" ? "Warning" : "Not Running"}
                  </span>
                </div>
                <div className="muted" style={{ marginTop: 6, fontSize: "0.84rem" }}>
                  {chk.summary}
                </div>
                {chk.action && (
                  <div className="health-action-hint" style={{ marginTop: 6 }}>
                    <strong>What to do:</strong> {chk.action}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <nav className="tabs">
        <button
          type="button"
          className={`tab-btn ${tab === "album" ? "active" : ""}`}
          onClick={() => setTab("album")}
        >
          Complete Album
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === "discography" ? "active" : ""}`}
          onClick={() => setTab("discography")}
        >
          Artist Discography
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === "video" ? "active" : ""}`}
          onClick={() => setTab("video")}
        >
          Video Download
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === "tracks" ? "active" : ""}`}
          onClick={() => setTab("tracks")}
        >
          Track Search
        </button>
      </nav>

      <main>
        <div style={{ display: tab === "album" ? "block" : "none" }}>
          <AlbumWizard
            seed={albumSeed}
            runnerOnline={runnerOnline}
            runnerPaused={runnerPaused}
            allowLong={allowLong}
            autoDownload={autoDownload}
            showDebug={showDebug}
            savedJobIds={savedJobIds}
            onMarkJobSaved={handleMarkJobSaved}
            onJobsChanged={refreshJobs}
            onOpenDownloads={() => {
              refreshJobs();
              setDownloadsOpen(true);
            }}
          />
        </div>
        <div style={{ display: tab === "discography" ? "block" : "none" }}>
          <DiscographyView onPickAlbum={handlePickAlbumFromDisco} />
        </div>
        <div style={{ display: tab === "video" ? "block" : "none" }}>
          <VideoDownloader
            runnerOnline={runnerOnline}
            runnerPaused={runnerPaused}
            onJobsChanged={refreshJobs}
            onOpenDownloads={() => { refreshJobs(); setDownloadsOpen(true); }}
          />
        </div>
        <div style={{ display: tab === "tracks" ? "block" : "none" }}>
          <TrackSearchView
            runnerOnline={runnerOnline}
            runnerPaused={runnerPaused}
            autoDownload={autoDownload}
            showDebug={showDebug}
            savedJobIds={savedJobIds}
            onMarkJobSaved={handleMarkJobSaved}
            onJobsChanged={refreshJobs}
            onOpenDownloads={() => {
              refreshJobs();
              setDownloadsOpen(true);
            }}
            onSwitchToAlbumMode={handleSwitchToAlbumMode}
          />
        </div>
      </main>

      <DownloadsDrawer
        open={downloadsOpen}
        onClose={() => setDownloadsOpen(false)}
        jobs={stagedJobs}
        savedJobIds={savedJobIds}
        onMarkJobSaved={handleMarkJobSaved}
        onRefreshJobs={refreshJobs}
        runnerOnline={runnerOnline}
      />

      <HistoryDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        userEmail={displayName}
        allowLong={allowLong}
        setAllowLong={setAllowLong}
        autoDownload={autoDownload}
        setAutoDownload={setAutoDownload}
        showDebug={showDebug}
        setShowDebug={setShowDebug}
      />
    </div>
  );
}
