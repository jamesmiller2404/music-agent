import React, { useState } from "react";
import { createVideoDownloadJob } from "../api/client";

interface Props {
  runnerOnline: boolean;
  runnerPaused: boolean;
  onJobsChanged: () => void;
  onOpenDownloads: () => void;
}

export default function VideoDownloader({ runnerOnline, runnerPaused, onJobsChanged, onOpenDownloads }: Props) {
  const [url, setUrl] = useState("");
  const [videoQuality, setVideoQuality] = useState("best");
  const [audioEnabled, setAudioEnabled] = useState(true);
  const [audioQuality, setAudioQuality] = useState("best");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError("");
    setSuccess("");
    if (!/^https:\/\//i.test(url.trim())) {
      setError("Enter a full HTTPS video URL.");
      return;
    }
    setSubmitting(true);
    try {
      const result = await createVideoDownloadJob({
        url: url.trim(),
        video_quality: videoQuality as "best" | "2160" | "1440" | "1080" | "720" | "480" | "360",
        audio_enabled: audioEnabled,
        audio_quality: audioQuality as "best" | "320" | "256" | "192" | "128",
      });
      setSuccess(`Video added to queue (position ${result.queue_position}).`);
      setUrl("");
      onJobsChanged();
      onOpenDownloads();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="card" style={{ maxWidth: 720, margin: "24px auto", padding: 24 }}>
      <h2 style={{ marginTop: 0 }}>Video Download</h2>
      <p className="muted">Download one public video from YouTube, X, Facebook, or Instagram. Only videos you can access normally are supported.</p>
      <form onSubmit={submit}>
        <label className="field-label" htmlFor="video-url">Video URL</label>
        <input id="video-url" className="text-input" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://..." maxLength={2048} required />
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 14, marginTop: 16 }}>
          <div>
            <label className="field-label" htmlFor="video-quality">Video quality</label>
            <select id="video-quality" className="text-input" value={videoQuality} onChange={(e) => setVideoQuality(e.target.value)}>
              <option value="best">Best available</option><option value="2160">Up to 4K</option><option value="1440">Up to 1440p</option><option value="1080">Up to 1080p</option><option value="720">Up to 720p</option><option value="480">Up to 480p</option><option value="360">Up to 360p</option>
            </select>
          </div>
          <div>
            <label className="field-label" htmlFor="audio-quality">Audio quality</label>
            <select id="audio-quality" className="text-input" value={audioQuality} onChange={(e) => setAudioQuality(e.target.value)} disabled={!audioEnabled}>
              <option value="best">Best available</option><option value="320">Up to 320 kbps</option><option value="256">Up to 256 kbps</option><option value="192">Up to 192 kbps</option><option value="128">Up to 128 kbps</option>
            </select>
          </div>
        </div>
        <label style={{ display: "flex", alignItems: "center", gap: 9, margin: "16px 0" }}>
          <input type="checkbox" checked={audioEnabled} onChange={(e) => setAudioEnabled(e.target.checked)} />
          Include audio
        </label>
        {!runnerOnline && <div className="banner warn">The host PC runner is offline.</div>}
        {runnerPaused && <div className="banner warn">Downloads are paused on the host PC.</div>}
        {error && <div className="banner error">{error}</div>}
        {success && <div className="banner success">{success}</div>}
        <button className="btn primary" type="submit" disabled={submitting || !runnerOnline || runnerPaused || !url.trim()}>
          {submitting ? "Adding to queue..." : "Download Video"}
        </button>
      </form>
      <p className="muted" style={{ fontSize: "0.8rem", marginBottom: 0 }}>MP4 is preferred when available; some sources may require another video format. Downloads expire from the server after about 25 minutes.</p>
    </section>
  );
}
