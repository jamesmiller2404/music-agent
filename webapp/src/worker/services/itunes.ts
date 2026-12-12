import { extractYear, normalizeTitleKey } from "./utils";
import type { DbEditionOption, DiscographyAlbum, DiscographyResult, VerifiedTrack, VerifiedTracklist } from "./musicbrainz";

const ITUNES_BASE_URL = "https://itunes.apple.com";

async function itunesGetJson<T>(pathAndQuery: string): Promise<T | null> {
  try {
    const resp = await fetch(`${ITUNES_BASE_URL}${pathAndQuery}`, {
      headers: { Accept: "application/json" },
      cf: { cacheTtl: 300, cacheEverything: true } as RequestInitCfProperties,
    });
    if (!resp.ok) return null;
    return (await resp.json()) as T;
  } catch {
    return null;
  }
}

interface ItunesResultRow {
  wrapperType?: string;
  kind?: string;
  artistId?: number;
  artistName?: string;
  collectionId?: number;
  collectionName?: string;
  releaseDate?: string;
  trackCount?: number;
  trackName?: string;
  trackNumber?: number;
  discNumber?: number;
  trackTimeMillis?: number;
  artworkUrl100?: string;
  primaryGenreName?: string;
}

export async function itunesSearchAlbums(query: string, limit = 10): Promise<DbEditionOption[]> {
  if (!query) return [];
  const params = new URLSearchParams({ term: query, entity: "album", limit: String(limit), country: "US" });
  const data = await itunesGetJson<{ results?: ItunesResultRow[] }>(`/search?${params}`);
  const results: DbEditionOption[] = [];
  const seen = new Set<number>();

  for (const item of data?.results || []) {
    const cid = item.collectionId;
    if (!cid || seen.has(cid)) continue;
    seen.add(cid);
    const trackCount = item.trackCount || 0;
    if (trackCount < 2) continue;
    results.push({
      option_id: `itunes:${cid}`,
      source: "iTunes",
      collection_id: cid,
      artist: item.artistName || "Unknown Artist",
      album: item.collectionName || "Unknown Album",
      edition: "Digital Release",
      year: extractYear(item.releaseDate),
      track_count: trackCount,
      disc_count: 1,
      format: "Digital",
      country: "US",
    });
  }
  return results;
}

export async function itunesFetchAlbumTracklist(collectionId: string | number): Promise<VerifiedTracklist | null> {
  const params = new URLSearchParams({ id: String(collectionId), entity: "song", country: "US" });
  const data = await itunesGetJson<{ results?: ItunesResultRow[] }>(`/lookup?${params}`);
  const rows = data?.results || [];
  if (rows.length === 0) return null;

  const collectionInfo = rows.find((r) => r.wrapperType === "collection") || {};
  const songRows = rows
    .filter((r) => r.wrapperType === "track" && (!r.kind || r.kind === "song"))
    .sort((a, b) => (a.discNumber || 1) - (b.discNumber || 1) || (a.trackNumber || 0) - (b.trackNumber || 0));

  if (songRows.length === 0) return null;

  const albumTitle = collectionInfo.collectionName || songRows[0].collectionName || "Unknown Album";
  const artistName = collectionInfo.artistName || songRows[0].artistName || "Unknown Artist";
  const year = extractYear(collectionInfo.releaseDate || songRows[0].releaseDate);
  const rawArt = collectionInfo.artworkUrl100 || songRows[0].artworkUrl100;
  const artworkUrl = rawArt ? rawArt.replace(/\d+x\d+bb\./, "600x600bb.") : null;

  const tracks: VerifiedTrack[] = [];
  songRows.forEach((row, idx) => {
    const title = (row.trackName || "").trim();
    if (!title) return;
    tracks.push({
      track: idx + 1,
      disc: row.discNumber || 1,
      title,
      artist: row.artistName || artistName,
      duration_sec: row.trackTimeMillis ? Math.round(row.trackTimeMillis / 1000) : null,
    });
  });

  if (tracks.length === 0) return null;

  return {
    source: "iTunes",
    collection_id: Number(collectionId),
    artwork_url: artworkUrl,
    album: albumTitle,
    edition: year ? `${year} Digital Release` : "Digital Release",
    year,
    artist: artistName,
    tracks,
  };
}

export async function itunesFetchArtistDiscography(artistQuery: string): Promise<DiscographyResult | null> {
  const params = new URLSearchParams({ term: artistQuery, entity: "musicArtist", limit: "5", country: "US" });
  const data = await itunesGetJson<{ results?: ItunesResultRow[] }>(`/search?${params}`);
  const artists = data?.results || [];
  if (artists.length === 0 || !artists[0].artistId) return null;

  const artistId = artists[0].artistId;
  const artistName = artists[0].artistName || artistQuery;

  const lookupParams = new URLSearchParams({ id: String(artistId), entity: "album", limit: "100", country: "US" });
  const lookupData = await itunesGetJson<{ results?: ItunesResultRow[] }>(`/lookup?${lookupParams}`);
  const rows = (lookupData?.results || []).filter((r) => r.wrapperType === "collection");

  const albums: DiscographyAlbum[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const title = (r.collectionName || "").trim();
    if (!title || (r.trackCount || 0) < 3) continue;
    const norm = normalizeTitleKey(title);
    if (seen.has(norm)) continue;
    seen.add(norm);
    albums.push({
      title,
      year: extractYear(r.releaseDate),
      collection_id: r.collectionId,
      is_soundtrack: (r.primaryGenreName || "").toLowerCase().includes("soundtrack"),
    });
  }

  albums.sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999) || a.title.toLowerCase().localeCompare(b.title.toLowerCase()));

  return {
    source: "iTunes",
    artist_name: artistName,
    albums,
  };
}

export async function itunesFindArtworkUrl(artist: string, album: string): Promise<string | null> {
  const term = `${artist} ${album}`.trim();
  if (!term) return null;
  const params = new URLSearchParams({ term, entity: "album", limit: "3", country: "US" });
  const data = await itunesGetJson<{ results?: ItunesResultRow[] }>(`/search?${params}`);
  for (const item of data?.results || []) {
    if (item.artworkUrl100) {
      return item.artworkUrl100.replace(/\d+x\d+bb\./, "600x600bb.");
    }
  }
  return null;
}
