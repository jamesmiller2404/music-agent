import React, { useEffect, useMemo, useRef, useState } from "react";
import { fetchDiscography } from "../api/client";
import type { DiscographyAlbum, DiscographyResponse } from "../types";

interface DiscographyViewProps {
  onPickAlbum: (album: DiscographyAlbum, artistName: string) => void;
}

export default function DiscographyView({ onPickAlbum }: DiscographyViewProps) {
  const [query, setQuery] = useState("");
  const [data, setData] = useState<DiscographyResponse | null>(null);
  const [filterText, setFilterText] = useState("");
  const [typeFilter, setTypeFilter] = useState<"all" | "studio" | "soundtrack">("all");
  const [loading, setLoading] = useState(false);
  const [cancelledNotice, setCancelledNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      searchAbortRef.current?.abort();
    };
  }, []);

  function handleCancelSearch() {
    if (searchAbortRef.current) {
      searchAbortRef.current.abort();
      searchAbortRef.current = null;
    }
    setLoading(false);
    setCancelledNotice(true);
  }

  async function handleSearch(e: React.FormEvent) {
    e.preventDefault();
    if (!query.trim()) return;
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;

    setError(null);
    setCancelledNotice(false);
    setLoading(true);
    setFilterText("");
    setTypeFilter("all");
    try {
      const res = await fetchDiscography(query.trim(), controller.signal);
      if (controller.signal.aborted) return;
      setData(res);
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
      setData(null);
    } finally {
      if (searchAbortRef.current === controller) {
        searchAbortRef.current = null;
        setLoading(false);
      }
    }
  }

  const filteredAlbums = useMemo(() => {
    if (!data) return [];
    const kw = filterText.trim().toLowerCase();
    return data.albums.filter((a) => {
      if (typeFilter === "soundtrack" && !a.is_soundtrack) return false;
      if (typeFilter === "studio" && a.is_soundtrack) return false;
      if (kw && !a.title.toLowerCase().includes(kw) && !String(a.year ?? "").includes(kw)) return false;
      return true;
    });
  }, [data, filterText, typeFilter]);

  return (
    <div className="card">
      <h2>Browse Artist or Composer Discography</h2>
      <p className="muted" style={{ marginTop: -6, marginBottom: 14 }}>
        Search any artist, band, composer, or movie franchise (e.g. &quot;John Williams&quot;, &quot;Boston&quot;, &quot;Hans Zimmer&quot;).
        Clicking an album opens all of its official editions (Original, Collector&apos;s, Anniversary, Remastered).
      </p>

      <form className="search-row" onSubmit={handleSearch}>
        <input
          className="input"
          placeholder="Artist, composer, or franchise..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button className="btn" type="submit" disabled={loading}>
          {loading && <span className="spinner sm" />}
          {loading ? "Searching..." : "Lookup Discography"}
        </button>
      </form>

      {loading && (
        <div
          className="loading-banner"
          role="status"
          aria-live="polite"
          style={{ justifyContent: "space-between", flexWrap: "wrap" }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 12 }}>
            <span className="spinner" />
            <span>Looking up official studio albums &amp; soundtracks on MusicBrainz &amp; iTunes...</span>
          </span>
          <button className="btn danger small" type="button" onClick={handleCancelSearch}>
            Cancel
          </button>
        </div>
      )}

      {cancelledNotice && !loading && (
        <div className="banner info" style={{ marginTop: 12 }}>
          Search cancelled.
        </div>
      )}

      {error && (
        <div className="banner error" style={{ marginTop: 14 }}>
          {error}
        </div>
      )}

      {data && (
        <div style={{ marginTop: 18 }}>
          {data.note && <div className="banner info">💬 {data.note}</div>}

          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 12,
              flexWrap: "wrap",
              marginBottom: 12,
            }}
          >
            <div>
              <h3 style={{ margin: 0 }}>{data.artist_name}</h3>
              <span className="muted">
                {data.albums.length} official releases · Verified via {data.source}
              </span>
            </div>

            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {(
                [
                  { id: "all", label: "All" },
                  { id: "studio", label: "Studio Albums" },
                  { id: "soundtrack", label: "Soundtracks" },
                ] as const
              ).map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  className={`btn small ${typeFilter === pill.id ? "" : "secondary"}`}
                  onClick={() => setTypeFilter(pill.id)}
                >
                  {pill.label}
                </button>
              ))}
            </div>
          </div>

          <input
            className="input"
            style={{ width: "100%", marginBottom: 12 }}
            placeholder="Filter albums by title or year (e.g. 'close encounters', 'star wars', '1977')..."
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />

          <div className="disco-list">
            {filteredAlbums.map((album, idx) => (
              <button
                key={`${album.release_group_id || album.collection_id || album.title}-${idx}`}
                type="button"
                className="edition-card"
                onClick={() => onPickAlbum(album, data.artist_name)}
              >
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
                  <span className="badge">{album.year ?? "????"}</span>
                  {album.is_soundtrack && <span className="badge soundtrack">Soundtrack</span>}
                </div>
                <div style={{ fontWeight: 600, fontSize: "0.95rem" }}>{album.title}</div>
                <div className="muted" style={{ fontSize: "0.8rem", marginTop: 4 }}>
                  Click to view editions →
                </div>
              </button>
            ))}
          </div>

          {filteredAlbums.length === 0 && (
            <div className="muted" style={{ padding: 14 }}>
              No albums matched &quot;{filterText}&quot;.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
