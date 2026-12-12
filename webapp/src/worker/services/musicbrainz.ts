import {
  BOOTLEG_TITLE_RE,
  EXCLUDED_MB_SECONDARY_TYPES,
  MB_USER_AGENT,
  MEANINGFUL_EDITION_RE,
  extractYear,
  normalizeTitleKey,
  sleep,
} from "./utils";

const MB_BASE_URL = "https://musicbrainz.org/ws/2";

export interface DbEditionOption {
  option_id: string;
  source: "MusicBrainz" | "iTunes";
  release_id?: string;
  release_group_id?: string;
  collection_id?: number;
  artist: string;
  album: string;
  edition: string;
  edition_label?: string;
  notes?: string;
  search_qualifier?: string;
  year: number | null;
  track_count: number;
  disc_count: number;
  format: string;
  country: string;
}

export interface VerifiedTrack {
  track: number;
  disc: number;
  title: string;
  artist: string;
  duration_sec: number | null;
}

export interface VerifiedTracklist {
  source: string;
  release_id?: string;
  release_group_id?: string;
  collection_id?: number;
  artwork_url?: string | null;
  album: string;
  edition: string;
  year: number | null;
  artist: string;
  search_qualifier?: string;
  tracks: VerifiedTrack[];
}

export interface DiscographyAlbum {
  title: string;
  year: number | null;
  release_group_id?: string;
  collection_id?: number;
  is_soundtrack: boolean;
}

export interface DiscographyResult {
  source: "MusicBrainz" | "iTunes";
  artist_id?: string;
  artist_name: string;
  note?: string | null;
  albums: DiscographyAlbum[];
}

function escapeMbLucene(text: string): string {
  return String(text || "")
    .trim()
    .replace(/([+\-&|!(){}\[\]^"~*?:\\/])/g, "\\$1");
}

function formatMbArtistCredit(credits: unknown): string {
  if (!Array.isArray(credits)) return "";
  return credits
    .map((item) => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object") {
        const obj = item as { name?: string; artist?: { name?: string }; joinphrase?: string };
        return `${obj.name || obj.artist?.name || ""}${obj.joinphrase || ""}`;
      }
      return "";
    })
    .join("")
    .trim();
}

export class MbRateLimiter {
  private lastRequestAt = 0;

  async getJson<T>(pathAndQuery: string): Promise<T | null> {
    const url = `${MB_BASE_URL}${pathAndQuery}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      const elapsed = Date.now() - this.lastRequestAt;
      if (this.lastRequestAt > 0 && elapsed < 1050) {
        await sleep(1050 - elapsed);
      }
      this.lastRequestAt = Date.now();

      try {
        const resp = await fetch(url, {
          headers: {
            Accept: "application/json",
            "User-Agent": MB_USER_AGENT,
          },
          cf: { cacheTtl: 300, cacheEverything: true } as RequestInitCfProperties,
        });
        if (resp.status === 429 || resp.status === 503) {
          if (attempt < 2) {
            await sleep(1500 * (attempt + 1));
            continue;
          }
          return null;
        }
        if (!resp.ok) return null;
        return (await resp.json()) as T;
      } catch {
        if (attempt < 2) {
          await sleep(1000);
          continue;
        }
        return null;
      }
    }
    return null;
  }
}

interface MbReleaseGroup {
  id?: string;
  title?: string;
  "primary-type"?: string;
  "secondary-types"?: string[];
  "first-release-date"?: string;
  "artist-credit"?: unknown;
}

interface MbRelease {
  id?: string;
  title?: string;
  date?: string;
  country?: string;
  disambiguation?: string;
  "artist-credit"?: unknown;
  media?: Array<{
    format?: string;
    "track-count"?: number;
    tracks?: Array<{
      title?: string;
      length?: number;
      "artist-credit"?: unknown;
      recording?: { title?: string; length?: number };
    }>;
  }>;
}

export async function mbSearchReleaseGroups(
  mb: MbRateLimiter,
  albumQuery: string,
  artistQuery?: string | null,
  limit = 8
): Promise<MbReleaseGroup[]> {
  const terms: string[] = [];
  if (albumQuery) terms.push(`releasegroup:(${escapeMbLucene(albumQuery)})`);
  if (artistQuery) terms.push(`artist:(${escapeMbLucene(artistQuery)})`);
  if (terms.length === 0) return [];

  const params = new URLSearchParams({
    query: terms.join(" AND "),
    limit: String(limit),
    fmt: "json",
  });
  const data = await mb.getJson<{ "release-groups"?: MbReleaseGroup[] }>(`/release-group?${params}`);
  const rgs = [...(data?.["release-groups"] || [])];

  if (rgs.length < 2 && albumQuery && artistQuery) {
    const broadParams = new URLSearchParams({
      query: `releasegroup:(${escapeMbLucene(albumQuery)})`,
      limit: String(limit),
      fmt: "json",
    });
    const broadData = await mb.getJson<{ "release-groups"?: MbReleaseGroup[] }>(`/release-group?${broadParams}`);
    const seen = new Set(rgs.map((rg) => rg.id).filter(Boolean));
    for (const rg of broadData?.["release-groups"] || []) {
      if (rg.id && !seen.has(rg.id)) {
        rgs.push(rg);
        seen.add(rg.id);
      }
    }
  }

  const albumRgs = rgs.filter((rg) => {
    const primary = (rg["primary-type"] || "").toLowerCase();
    const sec = rg["secondary-types"] || [];
    return (
      (primary === "album" || primary === "ep" || primary === "") &&
      !sec.some((st) => st === "Live" || st === "DJ-mix" || st === "Interview" || st === "Audio drama")
    );
  });
  return albumRgs.length > 0 ? albumRgs : rgs;
}

export async function mbFetchDistinctEditionsForRg(
  mb: MbRateLimiter,
  rgId: string,
  rgTitle = "",
  rgArtist = "",
  rgYear: number | null = null
): Promise<DbEditionOption[]> {
  const releases: MbRelease[] = [];

  for (const offset of [0, 100, 200]) {
    const params = new URLSearchParams({
      "release-group": rgId,
      status: "official",
      inc: "media artist-credits",
      limit: "100",
      offset: String(offset),
      fmt: "json",
    });
    const data = await mb.getJson<{ releases?: MbRelease[]; "release-count"?: number }>(`/release?${params}`);
    const batch = data?.releases || [];
    releases.push(...batch);
    const total = data?.["release-count"] || 0;
    if (releases.length >= total || batch.length < 100) break;
  }

  if (releases.length === 0) {
    const paramsAny = new URLSearchParams({
      "release-group": rgId,
      inc: "media artist-credits",
      limit: "100",
      fmt: "json",
    });
    const data = await mb.getJson<{ releases?: MbRelease[] }>(`/release?${paramsAny}`);
    releases.push(...(data?.releases || []));
  }

  interface ScoredEdition extends DbEditionOption {
    _score: number;
    _minYear: number;
  }

  const groups = new Map<string, ScoredEdition>();

  for (const rel of releases) {
    const relId = rel.id;
    if (!relId) continue;
    const media = rel.media || [];
    const trackCount = media.reduce((sum, m) => sum + Number(m["track-count"] || 0), 0);
    if (trackCount === 0) continue;

    const disambig = (rel.disambiguation || "").trim();
    const relTitle = (rel.title || rgTitle || "").trim();
    const relYear = extractYear(rel.date) ?? rgYear;
    const country = (rel.country || "").toUpperCase();
    const formats = Array.from(new Set(media.map((m) => m.format).filter(Boolean) as string[])).sort();
    const formatStr = formats.length > 0 ? formats.join(" / ") : "Release";
    const discCount = media.length;

    const normTitle = relTitle.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const editionMatches = Array.from(`${relTitle} ${disambig}`.matchAll(MEANINGFUL_EDITION_RE)).map((m) =>
      m[1].toLowerCase()
    );
    const editionBucket = Array.from(new Set(editionMatches)).sort().join(" ");
    const groupKey = `${normTitle}|${trackCount}|${discCount}|${editionBucket}`;

    let score = 0;
    if (rel.date) score += 4;
    if (country === "US" || country === "XW") score += 3;
    else if (country === "GB" || country === "CA" || country === "XE") score += 2;
    if (formats.some((f) => f === "CD" || f === "Digital Media")) score += 2;
    if (editionBucket) score += 2;

    const artistName = formatMbArtistCredit(rel["artist-credit"]) || rgArtist || "Unknown Artist";
    const hasMeaningfulDisambig = new RegExp(MEANINGFUL_EDITION_RE.source, "i").test(disambig);
    const cleanEdLabel = editionBucket
      ? hasMeaningfulDisambig
        ? disambig
        : editionBucket.replace(/\b\w/g, (c) => c.toUpperCase())
      : `Standard Edition (${trackCount} tracks)`;

    const entry: ScoredEdition = {
      option_id: `mb:${relId}`,
      source: "MusicBrainz",
      release_id: relId,
      release_group_id: rgId,
      artist: artistName,
      album: relTitle,
      edition: cleanEdLabel,
      year: relYear,
      track_count: trackCount,
      disc_count: discCount,
      format: formatStr,
      country,
      _score: score,
      _minYear: relYear ?? 9999,
    };

    const existing = groups.get(groupKey);
    if (!existing) {
      groups.set(groupKey, entry);
    } else {
      const minYr = Math.min(existing._minYear, relYear ?? 9999);
      const existingYear = existing.year ?? 9999;
      const currYear = relYear ?? 9999;
      if (score > existing._score || (score === existing._score && currYear < existingYear)) {
        entry._minYear = minYr;
        groups.set(groupKey, entry);
      } else {
        existing._minYear = minYr;
      }
    }
  }

  const editions: DbEditionOption[] = Array.from(groups.values()).map(({ _score, _minYear, ...ed }) => {
    if (ed.edition.startsWith("Standard Edition")) {
      if (rgYear) ed.year = rgYear;
      else if (_minYear < 9999) ed.year = _minYear;
    }
    return ed;
  });

  editions.sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999) || b.track_count - a.track_count);
  return editions;
}

export async function mbFetchReleaseTracklist(
  mb: MbRateLimiter,
  releaseId: string
): Promise<VerifiedTracklist | null> {
  const params = new URLSearchParams({ inc: "recordings artist-credits", fmt: "json" });
  const data = await mb.getJson<MbRelease>(`/release/${releaseId}?${params}`);
  if (!data || !data.media || data.media.length === 0) return null;

  const albumTitle = data.title || "Unknown Album";
  const artistName = formatMbArtistCredit(data["artist-credit"]) || "Unknown Artist";
  const year = extractYear(data.date);
  const disambig = (data.disambiguation || "").trim();

  const tracks: VerifiedTrack[] = [];
  let seqNum = 1;
  const multiDisc = data.media.length > 1;

  data.media.forEach((medium, idx) => {
    for (const tr of medium.tracks || []) {
      const title = (tr.title || tr.recording?.title || "").trim();
      if (!title) continue;
      const lengthMs = tr.length || tr.recording?.length;
      const durationSec = lengthMs ? Math.round(lengthMs / 1000) : null;
      const trackArtist = formatMbArtistCredit(tr["artist-credit"]) || artistName;
      tracks.push({
        track: seqNum,
        disc: multiDisc ? idx + 1 : 1,
        title,
        artist: trackArtist,
        duration_sec: durationSec,
      });
      seqNum += 1;
    }
  });

  if (tracks.length === 0) return null;

  return {
    source: "MusicBrainz",
    release_id: releaseId,
    album: albumTitle,
    edition: disambig || (year ? `${year} Release` : "Official Release"),
    year,
    artist: artistName,
    tracks,
  };
}

export async function mbFetchArtistDiscography(
  mb: MbRateLimiter,
  artistQuery: string
): Promise<DiscographyResult | null> {
  const params = new URLSearchParams({
    query: `artist:"${escapeMbLucene(artistQuery)}"`,
    limit: "5",
    fmt: "json",
  });
  let data = await mb.getJson<{ artists?: Array<{ id?: string; name?: string }> }>(`/artist?${params}`);
  let artists = data?.artists || [];

  if (artists.length === 0) {
    const broadParams = new URLSearchParams({
      query: escapeMbLucene(artistQuery),
      limit: "5",
      fmt: "json",
    });
    data = await mb.getJson<{ artists?: Array<{ id?: string; name?: string }> }>(`/artist?${broadParams}`);
    artists = data?.artists || [];
  }

  if (artists.length === 0 || !artists[0].id) return null;

  const artistId = artists[0].id;
  const artistName = artists[0].name || artistQuery;

  const allRgs: MbReleaseGroup[] = [];
  const seenRgIds = new Set<string>();

  for (const rgType of ["soundtrack", "album"]) {
    for (const offset of [0, 100, 200]) {
      const rgParams = new URLSearchParams({
        artist: artistId,
        type: rgType,
        limit: "100",
        offset: String(offset),
        fmt: "json",
      });
      const rgData = await mb.getJson<{
        "release-groups"?: MbReleaseGroup[];
        "release-group-count"?: number;
      }>(`/release-group?${rgParams}`);
      const batch = rgData?.["release-groups"] || [];
      for (const rg of batch) {
        if (rg.id && !seenRgIds.has(rg.id)) {
          seenRgIds.add(rg.id);
          allRgs.push(rg);
        }
      }
      const total = rgData?.["release-group-count"] || 0;
      if (offset + batch.length >= total || batch.length < 100) break;
    }
  }

  let albums: DiscographyAlbum[] = [];
  const seenTitles = new Set<string>();

  for (const rg of allRgs) {
    const secTypes = rg["secondary-types"] || [];
    if (secTypes.some((t) => EXCLUDED_MB_SECONDARY_TYPES.has(t))) continue;
    const title = (rg.title || "").trim();
    if (!title || BOOTLEG_TITLE_RE.test(title)) continue;
    const norm = normalizeTitleKey(title);
    if (seenTitles.has(norm)) continue;
    seenTitles.add(norm);
    albums.push({
      title,
      year: extractYear(rg["first-release-date"]),
      release_group_id: rg.id,
      is_soundtrack: secTypes.includes("Soundtrack"),
    });
  }

  const dated = albums.filter((a) => a.year !== null);
  if (dated.length > 0) albums = dated;

  albums.sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999) || a.title.toLowerCase().localeCompare(b.title.toLowerCase()));

  return {
    source: "MusicBrainz",
    artist_id: artistId,
    artist_name: artistName,
    albums,
  };
}
