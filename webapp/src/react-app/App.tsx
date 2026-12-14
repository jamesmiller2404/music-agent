import React, { useEffect, useState } from "react";
import { fetchAuthStatus, fetchMe, logoutSession } from "./api/client";
import AlbumWizard, { type AlbumLaunchSeed } from "./components/AlbumWizard";
import DiscographyView from "./components/DiscographyView";
import HistoryDrawer from "./components/HistoryDrawer";
import LoginScreen from "./components/LoginScreen";
import TrackSearchView from "./components/TrackSearchView";
import type { DiscographyAlbum, MeResponse } from "./types";

type ActiveTab = "album" | "discography" | "tracks";

export default function App() {
  const [authChecked, setAuthChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [authRequired, setAuthRequired] = useState(true);
  const [authMisconfigured, setAuthMisconfigured] = useState(false);
  const [userName, setUserName] = useState<string | null>(null);

  const [tab, setTab] = useState<ActiveTab>("album");
  const [me, setMe] = useState<MeResponse | null>(null);
  const [albumSeed, setAlbumSeed] = useState<AlbumLaunchSeed | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [allowLong, setAllowLong] = useState(false);
  const [showDebug, setShowDebug] = useState(false);

  // Check authentication status once on load (never touches runner or Gemini until signed in)
  useEffect(() => {
    fetch("/api/auth/status")
      .then(async (r) => {
        const data = (await r.json().catch(() => ({}))) as {
          authenticated?: boolean;
          auth_required?: boolean;
          user_name?: string | null;
          misconfigured?: boolean;
        };
        setAuthenticated(Boolean(data.authenticated));
        setAuthRequired(data.auth_required !== false);
        setAuthMisconfigured(Boolean(data.misconfigured));
        setUserName(data.user_name || null);
      })
      .catch(() => {
        setAuthenticated(false);
      })
      .finally(() => setAuthChecked(true));
  }, []);

  // Poll /api/me only when authenticated
  useEffect(() => {
    if (!authenticated) return;
    const refresh = () => {
      fetchMe()
        .then(setMe)
        .catch(() =>
          setMe((prev) => ({
            user_email: prev?.user_email || userName || "connecting...",
            runner: { online: false, paused: false },
          }))
        );
    };
    refresh();
    const timer = window.setInterval(refresh, 10000);
    return () => window.clearInterval(timer);
  }, [authenticated, userName]);

  async function handleLogout() {
    await logoutSession().catch(() => {});
    setAuthenticated(false);
    setUserName(null);
    setMe(null);
    setDrawerOpen(false);
    // Re-check auth status cleanly
    fetchAuthStatus()
      .then((s) => {
        setAuthenticated(s.authenticated);
        setAuthRequired(s.auth_required);
        setUserName(s.user_name);
      })
      .catch(() => {});
  }

  if (!authChecked) {
    return (
      <div className="login-wrap">
        <div className="loading-banner">
          <span className="spinner" />
          <span>Loading Music Agent...</span>
        </div>
      </div>
    );
  }

  if (!authenticated) {
    return (
      <LoginScreen
        misconfigured={authMisconfigured}
        onSuccess={(name) => {
          setUserName(name);
          setAuthenticated(true);
        }}
      />
    );
  }

  const runnerOnline = Boolean(me?.runner.online);
  const runnerPaused = Boolean(me?.runner.paused);
  const runnerBusy = Boolean(me?.runner.active_user);

  const statusDotClass = !runnerOnline
    ? "offline"
    : runnerPaused
      ? "paused"
      : runnerBusy
        ? "busy"
        : "online";

  const statusLabel = !runnerOnline
    ? "Host PC Offline"
    : runnerPaused
      ? "Downloads Paused"
      : runnerBusy
        ? "Server Busy"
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
          <span>Music Agent</span>
        </div>

        <div className="topbar-right">
          <span className="status-pill" title={me?.runner.active_label || statusLabel}>
            <span className={`status-dot ${statusDotClass}`} />
            {statusLabel}
          </span>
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

      {me && !runnerOnline && (
        <div className="banner warn">
          <span>
            ⚠️ The download server on the host PC is currently offline. You can still browse artists, editions, and
            tracklists right now — check back when the host PC is awake to download MP3s.
          </span>
        </div>
      )}

      {me && runnerOnline && runnerPaused && (
        <div className="banner warn">
          <span>
            ⏸️ The host has temporarily paused remote downloads. You can browse albums now and download once resumed.
          </span>
        </div>
      )}

      <nav className="tabs">
        <button
          type="button"
          className={`tab-btn ${tab === "album" ? "active" : ""}`}
          onClick={() => setTab("album")}
        >
          💿 Complete Album
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === "discography" ? "active" : ""}`}
          onClick={() => setTab("discography")}
        >
          🎸 Artist Discography
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === "tracks" ? "active" : ""}`}
          onClick={() => setTab("tracks")}
        >
          🎵 Track Search
        </button>
      </nav>

      <main>
        {tab === "album" && (
          <AlbumWizard
            seed={albumSeed}
            runnerOnline={runnerOnline}
            runnerPaused={runnerPaused}
            allowLong={allowLong}
            showDebug={showDebug}
          />
        )}
        {tab === "discography" && <DiscographyView onPickAlbum={handlePickAlbumFromDisco} />}
        {tab === "tracks" && (
          <TrackSearchView
            runnerOnline={runnerOnline}
            runnerPaused={runnerPaused}
            allowLong={allowLong}
            showDebug={showDebug}
            onSwitchToAlbumMode={handleSwitchToAlbumMode}
          />
        )}
      </main>

      <HistoryDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        userEmail={displayName}
        allowLong={allowLong}
        setAllowLong={setAllowLong}
        showDebug={showDebug}
        setShowDebug={setShowDebug}
      />
    </div>
  );
}
