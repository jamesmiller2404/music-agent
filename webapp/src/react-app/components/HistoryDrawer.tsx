import React, { useEffect, useState } from "react";
import { clearHistory, fetchHistory } from "../api/client";
import type { HistoryItem } from "../types";

interface HistoryDrawerProps {
  open: boolean;
  onClose: () => void;
  userEmail: string;
  allowLong: boolean;
  setAllowLong: (v: boolean) => void;
  autoDownload: boolean;
  setAutoDownload: (v: boolean) => void;
  showDebug: boolean;
  setShowDebug: (v: boolean) => void;
}

export default function HistoryDrawer({
  open,
  onClose,
  userEmail,
  allowLong,
  setAllowLong,
  autoDownload,
  setAutoDownload,
  showDebug,
  setShowDebug,
}: HistoryDrawerProps) {
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setConfirmClear(false);
    fetchHistory()
      .then((res) => setItems(res.items || []))
      .catch(() => setItems([]))
      .finally(() => setLoading(false));
  }, [open]);

  if (!open) return null;

  const filtered = items.filter((item) => {
    const q = filter.trim().toLowerCase();
    if (!q) return true;
    return `${item.title || ""} ${item.artist || ""} ${item.album || ""}`.toLowerCase().includes(q);
  });

  async function handleClear() {
    await clearHistory();
    setItems([]);
    setConfirmClear(false);
  }

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div className="drawer" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
          <h2 style={{ margin: 0 }}>Settings &amp; My History</h2>
          <button className="btn secondary small" type="button" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="card" style={{ padding: 14 }}>
          <div className="muted" style={{ marginBottom: 10 }}>
            Signed in as <strong>{userEmail}</strong>
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10, cursor: "pointer" }}>
            <input type="checkbox" checked={autoDownload} onChange={(e) => setAutoDownload(e.target.checked)} />
            <span>Auto-download album (.zip) / MP3 to device when finished</span>
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10, cursor: "pointer" }}>
            <input type="checkbox" checked={allowLong} onChange={(e) => setAllowLong(e.target.checked)} />
            <span>Auto-include tracks longer than 10 minutes</span>
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
            <input type="checkbox" checked={showDebug} onChange={(e) => setShowDebug(e.target.checked)} />
            <span>Show raw metadata inspector (Debug)</span>
          </label>
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
          <h3 style={{ margin: 0 }}>My Downloaded Tracks ({items.length})</h3>
          {items.length > 0 && !confirmClear && (
            <button className="btn secondary small" type="button" onClick={() => setConfirmClear(true)}>
              Clear History
            </button>
          )}
          {confirmClear && (
            <div style={{ display: "flex", gap: 6 }}>
              <button className="btn danger small" type="button" onClick={handleClear}>
                Confirm Erase
              </button>
              <button className="btn secondary small" type="button" onClick={() => setConfirmClear(false)}>
                Cancel
              </button>
            </div>
          )}
        </div>

        <input
          className="input"
          style={{ width: "100%", marginBottom: 12 }}
          placeholder="Filter your download history..."
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />

        {loading ? (
          <div className="muted">Loading history...</div>
        ) : filtered.length === 0 ? (
          <div className="muted">No downloaded tracks recorded yet.</div>
        ) : (
          <div className="track-list">
            {filtered.map((h) => (
              <div key={h.video_id} className="track-row" style={{ flexDirection: "column", alignItems: "flex-start", gap: 3 }}>
                <div style={{ fontWeight: 600, fontSize: "0.9rem" }}>{h.title || h.video_id}</div>
                <div className="muted" style={{ fontSize: "0.8rem" }}>
                  {[h.artist, h.album].filter(Boolean).join(" · ")}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
