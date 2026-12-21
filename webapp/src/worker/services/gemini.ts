import {
  FULL_ALBUM_KEYWORDS_RE,
  MODEL_NAME,
  formatDuration,
  formatViews,
  isOfficialLiveContext,
  normalizeTitleKey,
  sleep,
} from "./utils";
import type { DbEditionOption, VerifiedTracklist } from "./musicbrainz";

export interface ConversationTurn {
  role: "User" | "Agent";
  content: string;
}

export interface YouTubeCandidate {
  id: string;
  title: string;
  channel: string;
  views: number | null;
  duration: number | null;
  upload_date?: string | null;
  url: string;
  auth_tier?: number;
  is_art_track?: boolean;
  art_track_album?: string | null;
  album_match?: boolean;
  is_live?: boolean;
}

export interface GeminiUsageReport {
  model: string;
  prompt_tokens: number;
  output_tokens: number;
  thought_tokens: number;
  total_tokens: number;
  rate_limited?: boolean;
}

export type GeminiUsageCallback = (usage: GeminiUsageReport) => void;

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string; thought?: boolean }>;
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  };
  error?: { code?: number; message?: string; status?: string };
}

export async function callGeminiJson<T>(
  apiKey: string,
  prompt: string,
  options?: {
    temperature?: number;
    maxOutputTokens?: number;
    retries?: number;
    onUsage?: GeminiUsageCallback;
  }
): Promise<{ data: T | null; quotaExceeded?: boolean; error?: string }> {
  const temperature = options?.temperature ?? 0.15;
  const maxOutputTokens = options?.maxOutputTokens ?? 2048;
  const retries = options?.retries ?? 3;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL_NAME}:generateContent`;

  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: "application/json",
            temperature,
            maxOutputTokens,
            thinkingConfig: { thinkingLevel: "minimal" },
          },
        }),
      });

      if (resp.status === 429) {
        options?.onUsage?.({
          model: MODEL_NAME,
          prompt_tokens: 0,
          output_tokens: 0,
          thought_tokens: 0,
          total_tokens: 0,
          rate_limited: true,
        });
        return { data: null, quotaExceeded: true, error: "Gemini API quota exceeded." };
      }

      const json = (await resp.json()) as GeminiResponse;
      if (!resp.ok) {
        const msg = json.error?.message || `HTTP ${resp.status}`;
        if (msg.toLowerCase().includes("quota")) {
          options?.onUsage?.({
            model: MODEL_NAME,
            prompt_tokens: 0,
            output_tokens: 0,
            thought_tokens: 0,
            total_tokens: 0,
            rate_limited: true,
          });
          return { data: null, quotaExceeded: true, error: msg };
        }
        if (attempt < retries - 1) {
          await sleep(1500 * (attempt + 1));
          continue;
        }
        return { data: null, error: msg };
      }

      const um = json.usageMetadata;
      if (um) {
        const pTok = Number(um.promptTokenCount || 0);
        const oTok = Number(um.candidatesTokenCount || 0);
        const tTok = Number(um.thoughtsTokenCount || 0);
        const tot = Number(um.totalTokenCount || pTok + oTok + tTok);
        options?.onUsage?.({
          model: MODEL_NAME,
          prompt_tokens: pTok,
          output_tokens: oTok,
          thought_tokens: tTok,
          total_tokens: tot,
        });
      }

      const parts = json.candidates?.[0]?.content?.parts || [];
      let rawText = parts
        .filter((p) => p.text && !p.thought)
        .map((p) => p.text)
        .join("")
        .trim();

      if (rawText.startsWith("```")) {
        rawText = rawText.replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "");
      }
      return { data: JSON.parse(rawText) as T };
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      if (attempt < retries - 1) {
        await sleep(1500 * (attempt + 1));
        continue;
      }
      return { data: null, error: errMsg };
    }
  }

  return { data: null, error: "Gemini request failed after retries." };
}

export async function askAiToParseAlbumQuery(
  apiKey: string,
  rawQuery: string,
  conversationHistory: ConversationTurn[] = [],
  onUsage?: GeminiUsageCallback
): Promise<{
  album_search: string;
  artist_search: string | null;
  alternate_queries: string[];
  edition_preference: string | null;
}> {
  const historyBlock =
    conversationHistory.length > 0
      ? `\nConversation so far:\n${conversationHistory.map((t) => `- ${t.role}: ${t.content}`).join("\n")}\n`
      : "";

  const prompt = `
    Convert the user's album/soundtrack request into clean database search terms for MusicBrainz and iTunes.
    User query: "${rawQuery}"
    ${historyBlock}

    RULES:
    1. Extract the clean album/soundtrack title into "album_search".
    2. Extract the artist/composer into "artist_search" ONLY if unambiguously known or specified by the user. If the title has multiple famous composers/artists (e.g. "Dune" could be Toto 1984 or Hans Zimmer 2021) and the user didn't specify which, set "artist_search": null so the database returns ALL of them!
    3. Provide up to 2 short "alternate_queries" if the album is commonly titled differently in databases (e.g., "Star Wars: A New Hope" is often listed simply as "Star Wars" in 1977 releases).
    4. Extract any edition/year preference the user mentioned into "edition_preference" (or null).

    Return ONLY a raw JSON object:
    {
      "album_search": "Clean Album Name",
      "artist_search": "Artist or Composer or null",
      "alternate_queries": ["Optional Alternate Title"],
      "edition_preference": "Optional edition/year hint or null"
    }
  `;

  const res = await callGeminiJson<{
    album_search?: string;
    artist_search?: string | null;
    alternate_queries?: string[];
    edition_preference?: string | null;
  }>(apiKey, prompt, { temperature: 0.1, maxOutputTokens: 512, onUsage });

  if (res.data?.album_search) {
    return {
      album_search: res.data.album_search,
      artist_search: res.data.artist_search || null,
      alternate_queries: Array.isArray(res.data.alternate_queries) ? res.data.alternate_queries : [],
      edition_preference: res.data.edition_preference || null,
    };
  }
  return {
    album_search: rawQuery,
    artist_search: null,
    alternate_queries: [],
    edition_preference: null,
  };
}

export async function askAiToResolveArtistName(
  apiKey: string,
  rawQuery: string,
  onUsage?: GeminiUsageCallback
): Promise<{ artist_name: string; note: string | null }> {
  const prompt = `
    The user wants to browse the official discography for: "${rawQuery}".
    1. Correct any spelling mistakes in the artist/composer name.
    2. If the query is a movie/franchise (e.g. "Star Wars", "Interstellar"), identify the primary composer (e.g. "John Williams", "Hans Zimmer").

    Return ONLY a raw JSON object:
    {
      "artist_name": "Official Artist or Composer Name",
      "note": "Optional brief note if resolved from a franchise, otherwise null"
    }
  `;
  const res = await callGeminiJson<{ artist_name?: string; note?: string | null }>(apiKey, prompt, {
    temperature: 0.1,
    maxOutputTokens: 256,
    onUsage,
  });
  return {
    artist_name: res.data?.artist_name || rawQuery,
    note: res.data?.note || null,
  };
}

export async function askAiToCurateDbEditions(
  apiKey: string,
  albumQuery: string,
  dbEditions: DbEditionOption[],
  conversationHistory: ConversationTurn[] = [],
  onUsage?: GeminiUsageCallback
): Promise<{
  clarifying_question: string | null;
  options: DbEditionOption[];
}> {
  const historyBlock =
    conversationHistory.length > 0
      ? `\nConversation so far with the user:\n${conversationHistory.map((t) => `- ${t.role}: ${t.content}`).join("\n")}\n`
      : "";

  const mbSlice = dbEditions.filter((e) => e.source === "MusicBrainz").slice(0, 35);
  const itunesSlice = dbEditions.filter((e) => e.source === "iTunes").slice(0, 10);
  const curatedInput = [...mbSlice, ...itunesSlice];

  const compactDb = curatedInput.map((e) => ({
    option_id: e.option_id,
    source: e.source,
    artist: e.artist,
    album: e.album,
    edition: e.edition,
    year: e.year,
    track_count: e.track_count,
    disc_count: e.disc_count,
    format: e.format,
  }));

  const prompt = `
    The user wants to download a complete album/soundtrack matching: "${albumQuery}".
    ${historyBlock}

    Below are REAL, VERIFIED releases fetched directly from MusicBrainz and iTunes:
    ${JSON.stringify(compactDb, null, 2)}

    CRITICAL GROUNDING RULES:
    1. You MUST ONLY select from the exact "option_id" values provided above. NEVER invent a release or change track counts/years.
    2. Remove irrelevant matches (wrong artist/movie/tribute/karaoke/covers) and COLLAPSE IDENTICAL-TRACKLIST PRESSINGS! Do NOT list multiple collector/format pressings (CD vs Vinyl vs Picture Disc vs Japan Pressing vs DSD vs Digital) that all have the exact same standard track count.
    3. ONLY keep multiple options when they are GENUINELY DIFFERENT musically:
       - Different works/movies/composers (e.g., Dune 1984 Toto vs. Dune 2021 Hans Zimmer vs. Dune: Part Two).
       - Different tracklists or bonus/expanded content (e.g., 8-track Original vs. 10-track Expanded/Deluxe; 1977 Original vs. 1998 Collector's Edition vs. 40th Anniversary 2-CD vs. 45th Anniversary 2-CD; 1977 Star Wars vs. 1997 Special Edition).
       - Distinct re-recordings (e.g., Original vs. Taylor's Version).
    4. Return ALL genuinely distinct editions (up to 10; often just 1-2 for a standard studio album, or 3-8 for soundtracks with Collector's / Anniversary / Special Editions). DO NOT drop major Collector's or Anniversary reissues!
    5. For "search_qualifier": leave it EMPTY "" for standard/original albums! ONLY set a short qualifier when YouTube needs it to distinguish between two different recordings of the SAME track title (e.g., "1997 Special Edition", "Taylor's Version", or "2021" for Dune). NEVER put "Original", "Digital Release", "Expanded", "Deluxe", or a standard album year in search_qualifier.
    6. Write a helpful, concise "clarifying_question" to help the user pick (or confirm if only 1 canonical edition exists).

    Return ONLY a raw JSON object:
    {
      "clarifying_question": "Short helpful question for the user",
      "options": [
        {
          "option_id": "exact option_id from input",
          "edition_label": "Clean human-readable edition label",
          "notes": "1 concise sentence explaining what distinguishes this real database release",
          "search_qualifier": ""
        }
      ]
    }
  `;

  const res = await callGeminiJson<{
    clarifying_question?: string | null;
    options?: Array<{
      option_id?: string;
      edition_label?: string;
      notes?: string;
      search_qualifier?: string;
    }>;
  }>(apiKey, prompt, { temperature: 0.1, maxOutputTokens: 2048, onUsage });

  const dbById = new Map(dbEditions.map((e) => [e.option_id, e]));
  const presented: DbEditionOption[] = [];
  const seen = new Set<string>();

  if (Array.isArray(res.data?.options)) {
    for (const opt of res.data.options) {
      if (!opt?.option_id || seen.has(opt.option_id)) continue;
      const real = dbById.get(opt.option_id);
      if (!real) continue;
      seen.add(opt.option_id);
      presented.push({
        ...real,
        edition_label: opt.edition_label || real.edition,
        notes: opt.notes || "",
        search_qualifier: (opt.search_qualifier || "").trim(),
      });
    }
  }

  if (presented.length === 0) {
    for (const real of dbEditions.slice(0, 8)) {
      presented.push({
        ...real,
        edition_label: real.edition,
        notes: `${real.format} (${real.country || "Intl"})`.trim(),
        search_qualifier: "",
      });
    }
  }

  return {
    clarifying_question: res.data?.clarifying_question || null,
    options: presented,
  };
}

export async function askAiToMatchAlbumTracks(
  apiKey: string,
  albumData: VerifiedTracklist,
  batchEntries: Array<{
    track: number;
    title: string;
    artist: string;
    duration_sec: number | null;
    candidates: YouTubeCandidate[];
  }>,
  alreadyUsedIds: Set<string>,
  onUsage?: GeminiUsageCallback
): Promise<Map<string, { selected_ids: string[]; confidence?: string; reason?: string }>> {
  const albumIsLive = isOfficialLiveContext(`${albumData.album} ${albumData.edition}`);
  const payload = batchEntries.map((entry) => ({
    track: entry.track,
    title: entry.title,
    track_artist: entry.artist || albumData.artist,
    track_is_live: albumIsLive || isOfficialLiveContext(entry.title),
    reference_duration_str: formatDuration(entry.duration_sec),
    candidates: entry.candidates.map((c) => ({
      id: c.id,
      title: c.title,
      channel: c.channel,
      channel_tier: c.auth_tier ?? 2,
      is_studio_art_track: Boolean(c.is_art_track),
      art_track_album: c.art_track_album || null,
      album_matches_target: Boolean(c.album_match),
      flagged_live: Boolean(c.is_live),
      views: c.views,
      views_str: formatViews(c.views),
      duration_str: formatDuration(c.duration),
      duration_diff_sec:
        entry.duration_sec && c.duration !== null ? Math.abs(c.duration - entry.duration_sec) : null,
    })),
  }));

  const prompt = `
    We are downloading verified individual tracks for this album:
    - Artist / Composer: ${albumData.artist}
    - Album: ${albumData.album}
    - Edition: ${albumData.edition}
    - Year: ${albumData.year ?? "Unknown"}
    - Album Is Live Release: ${albumIsLive}

    Already used YouTube video IDs (MUST NOT be reused): ${JSON.stringify(Array.from(alreadyUsedIds).sort())}

    Below is a list of tracks and pre-ranked YouTube search candidates:
    ${JSON.stringify(payload, null, 2)}

    CRITICAL MATCHING & QUALITY RULES (IN STRICT PRIORITY ORDER):
    1. STUDIO ALBUM MASTERS FIRST: When "track_is_live" is false, ALWAYS prioritize genuine studio album audio:
       - Best: "is_studio_art_track": true with "album_matches_target": true (or "channel_tier": 0 "Artist - Topic" audio matching the studio album).
       - Next: "channel_tier": 0 ("Artist - Topic") or "channel_tier": 1 (official Artist / VEVO / label) studio audio/lyric/official video — NEVER let a high-view live concert video beat a lower-view studio "- Topic" master!
    2. STRICTLY REJECT ALL LIVE PERFORMANCES FOR STUDIO TRACKS: When "track_is_live" is false, REJECT ALL live versions — including official Artist/VEVO concert videos, festival performances, TV/late-night/radio sessions (Tiny Desk, KEXP, Live Lounge, SNL, Fallon, etc.), unplugged versions, "flagged_live": true candidates, and even "- Topic" Art Tracks whose "art_track_album" is a live album! Only pick a live recording if "track_is_live" is true.
    3. USE DURATION PROXIMITY AS A STUDIO TIE-BREAKER: Studio album masters typically have "duration_diff_sec" <= 15s (often <= 5s), while live performances and extended music videos drift much further. Prefer closer duration matches, but do NOT reject an authentic studio upload solely for a small remaster/silence difference if no closer studio upload exists. Still reject full-album compilations (30-90 min) or tiny clips (< 45s).
    4. STRICTLY REJECT JUNK: covers, student/school performances (e.g., School of Rock, recitals), amateur low-view (< 1,000 views) recordings when looking for a well-known artist, parodies, karaoke, instrumental covers, 5.1/surround mixes, guitar presets, and live bootlegs.
    5. STRICT DEDUPLICATION: NEVER assign the same video ID to two different tracks, and NEVER reuse any ID from the already-used list.
    6. Return up to 3 valid ranked IDs ("selected_ids": [best, fallback1, fallback2]) per track. If NO candidate is genuinely performed by the right artist (and studio when required), return "selected_ids": [] and explain why in "reason".

    Return ONLY a raw JSON object:
    {
      "matches": [
        {
          "track": 1,
          "selected_ids": ["best_video_id", "fallback_video_id"],
          "confidence": "high",
          "reason": "Short note (e.g. Studio Art Track matching album, 4:12)"
        }
      ]
    }
  `;

  const res = await callGeminiJson<{
    matches?: Array<{ track?: number | string; selected_ids?: string[]; confidence?: string; reason?: string }>;
  }>(apiKey, prompt, { temperature: 0.1, maxOutputTokens: 2048, onUsage });

  const resultMap = new Map<string, { selected_ids: string[]; confidence?: string; reason?: string }>();
  if (Array.isArray(res.data?.matches)) {
    for (const m of res.data.matches) {
      if (m && m.track !== undefined && m.track !== null) {
        resultMap.set(String(m.track), {
          selected_ids: Array.isArray(m.selected_ids) ? m.selected_ids : [],
          confidence: m.confidence,
          reason: m.reason || "",
        });
      }
    }
  }
  return resultMap;
}

export async function askAiToPickBestFullAlbum(
  apiKey: string,
  albumData: VerifiedTracklist,
  fullAlbumCandidates: YouTubeCandidate[],
  onUsage?: GeminiUsageCallback
): Promise<{ best: YouTubeCandidate; reason: string }> {
  const compact = fullAlbumCandidates.slice(0, 10).map((c) => ({
    id: c.id,
    title: c.title,
    channel: c.channel,
    views: c.views,
    duration_str: formatDuration(c.duration),
  }));

  const prompt = `
    Individual track uploads were not available on YouTube for:
    - Artist: ${albumData.artist}
    - Album: ${albumData.album}
    - Edition: ${albumData.edition} (${albumData.year ?? "Unknown"})

    From these full-album YouTube uploads, pick the SINGLE BEST upload (highest quality, most authentic/complete for this edition):
    ${JSON.stringify(compact, null, 2)}

    Return ONLY a raw JSON object:
    {
      "best_id": "exact video id or null",
      "reason": "Short explanation"
    }
  `;

  const res = await callGeminiJson<{ best_id?: string | null; reason?: string }>(apiKey, prompt, {
    temperature: 0.1,
    maxOutputTokens: 512,
    onUsage,
  });

  if (res.data?.best_id) {
    const found = fullAlbumCandidates.find((c) => c.id === res.data?.best_id);
    if (found) return { best: found, reason: res.data.reason || "" };
  }

  const fallback = [...fullAlbumCandidates].sort((a, b) => (b.views || 0) - (a.views || 0))[0];
  return { best: fallback, reason: "Highest-viewed full-album upload" };
}

export async function askAiToFilterTracks(
  apiKey: string,
  candidates: YouTubeCandidate[],
  userIntent: string,
  targetAmount: number,
  onUsage?: GeminiUsageCallback,
  preferStudio = true
): Promise<{
  looks_like_album: boolean;
  album_suggestion: string | null;
  dedup_note: string | null;
  selected: Array<YouTubeCandidate & { is_full_album: boolean; reason: string }>;
}> {
  const wantsLive = !preferStudio || isOfficialLiveContext(userIntent);
  const compact = candidates.map((c) => ({
    id: c.id,
    title: c.title,
    channel: c.channel,
    views: c.views,
    dur: formatDuration(c.duration),
    ...(c.is_art_track ? { studio_art_track: true } : {}),
    ...(c.art_track_album ? { album: c.art_track_album } : {}),
    ...(c.is_live ? { flagged_live: true } : {}),
    ...(c.upload_date ? { date: c.upload_date } : {}),
  }));

  const studioRule = wantsLive
    ? ""
    : `\n    4b. STUDIO RECORDINGS PREFERRED FOR MUSIC: If the user is searching for a song/music track and did NOT ask for a live version, strongly prefer official studio recordings ("studio_art_track": true / "Artist - Topic" / Official Audio) over live concert performances, festival clips, or TV/radio live sessions ("flagged_live": true). Do NOT apply this restriction to non-music queries like news, interviews, or podcasts.`;

  const prompt = `
    The user wants YouTube audio (music, songs, interviews, news segments, podcasts, documentaries, speeches, mixes, etc.) matching: "${userIntent}".
    Candidates JSON:
    ${JSON.stringify(compact)}

    RULES:
    1. Return up to ${targetAmount} DISTINCT, relevant results matching "${userIntent}".
    2. DO NOT restrict to music only — keep relevant TV/news segments (e.g. "60 Minutes"), interviews, podcasts, lectures, or mixes!
    3. Filter out only ongoing 24/7 livestreams, off-topic spam, or low-quality reaction re-uploads when official/original uploads exist.
    4. Prioritize official channels (broadcast/news/Artist/Topic/podcast/label) and high-view trusted uploads.${studioRule}
    5. STRICT DEDUPLICATION: Never pick two IDs for the EXACT SAME song, episode/interview, or multiple copies of the SAME full album/soundtrack.
    6. DISTINCT LONG VIDEOS ARE ALLOWED: Multiple DIFFERENT episodes, interviews, documentaries, or mixes are NOT duplicates — include up to ${targetAmount}.
    7. Set "is_full_album": true ONLY for full music albums or full film soundtrack compilations.
    8. Set "looks_like_album": true ONLY if the query looks like a specific music album or film soundtrack.

    Return ONLY raw JSON:
    {
      "looks_like_album": false,
      "album_suggestion": "Official Album/Soundtrack Name or null",
      "dedup_note": "Brief note if duplicates collapsed, else null",
      "selected": [{"id": "exact_id", "is_full_album": false, "reason": "short note"}]
    }
  `;

  const res = await callGeminiJson<{
    looks_like_album?: boolean;
    album_suggestion?: string | null;
    dedup_note?: string | null;
    selected?: Array<{ id?: string; url?: string; is_full_album?: boolean; reason?: string }>;
  }>(apiKey, prompt, { temperature: 0.1, maxOutputTokens: 1024, onUsage });

  const byId = new Map(candidates.map((c) => [c.id, c]));
  const byUrl = new Map(candidates.map((c) => [c.url, c]));

  if (!res.data || !Array.isArray(res.data.selected)) {
    const fallback: Array<YouTubeCandidate & { is_full_album: boolean; reason: string }> = [];
    const seenKeys = new Set<string>();
    let fullTaken = false;
    for (const c of candidates) {
      const isFull = FULL_ALBUM_KEYWORDS_RE.test(c.title || "");
      if (isFull && fullTaken) continue;
      const key = normalizeTitleKey(c.title);
      if (key && seenKeys.has(key)) continue;
      if (key) seenKeys.add(key);
      if (isFull) fullTaken = true;
      fallback.push({ ...c, is_full_album: isFull, reason: "Top deduplicated search result" });
      if (fallback.length >= targetAmount) break;
    }
    return {
      looks_like_album: false,
      album_suggestion: null,
      dedup_note: "Used fallback deduplication after AI error.",
      selected: fallback,
    };
  }

  const validated: Array<YouTubeCandidate & { is_full_album: boolean; reason: string }> = [];
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  let fullCount = 0;

  for (const item of res.data.selected) {
    const cand = (item.id && byId.get(item.id)) || (item.url && byUrl.get(item.url));
    if (!cand || seenIds.has(cand.id)) continue;
    // Only cap actual full-album/soundtrack compilations at 1, not distinct long interviews/podcasts/mixes
    const isFull = Boolean(item.is_full_album) || FULL_ALBUM_KEYWORDS_RE.test(cand.title || "");
    const key = normalizeTitleKey(cand.title);
    if (key && seenKeys.has(key)) continue;
    if (isFull && fullCount >= 1) continue;

    seenIds.add(cand.id);
    if (key) seenKeys.add(key);
    if (isFull) fullCount += 1;

    validated.push({ ...cand, is_full_album: isFull, reason: item.reason || "" });
    if (validated.length >= targetAmount) break;
  }

  return {
    looks_like_album: Boolean(res.data.looks_like_album),
    album_suggestion: res.data.album_suggestion || null,
    dedup_note: res.data.dedup_note || null,
    selected: validated,
  };
}
