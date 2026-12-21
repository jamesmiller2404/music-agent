import { Hono } from "hono";
import type { MusicAgentEnv } from "./env";
import {
  buildSigningSecret,
  checkLoginRateLimit,
  clearFailedLogins,
  clearSessionCookieHeader,
  createSessionCookieHeader,
  recordFailedLogin,
  sanitizeDisplayName,
  verifyPasscodeConstantTime,
  verifySessionFromRequest,
} from "./services/auth";
import { sleep } from "./services/utils";
import {
  clearUserHistory,
  createJobRecord,
  getUserHistoryIds,
  listUserHistory,
  recordDownloadedTrack,
  updateJobRecord,
} from "./db";
import {
  callRunner,
  extractClientTelemetry,
  getRunnerHealth,
  reportActivityToRunner,
  reportGeminiUsageToRunner,
} from "./runnerClient";
import {
  ALBUM_TRACK_BATCH_SIZE,
  LONG_TRACK_THRESHOLD_SEC,
  albumTitlesMatch,
  getChannelAuthenticityTier,
  getDurationClosenessBucket,
  isLikelyFullAlbumVideo,
  isLikelyLiveVideo,
  isNonOfficialJunk,
  isOfficialLiveContext,
  normalizeTitleKey,
  titleMatchesTrack,
} from "./services/utils";
import {
  MbRateLimiter,
  mbFetchArtistDiscography,
  mbFetchDistinctEditionsForRg,
  mbFetchReleaseTracklist,
  mbSearchReleaseGroups,
  type DbEditionOption,
  type VerifiedTracklist,
} from "./services/musicbrainz";
import {
  itunesFetchAlbumTracklist,
  itunesFetchArtistDiscography,
  itunesSearchAlbums,
} from "./services/itunes";
import { resolveAlbumCoverArtUrl } from "./services/coverart";
import {
  askAiToCurateDbEditions,
  askAiToFilterTracks,
  askAiToMatchAlbumTracks,
  askAiToParseAlbumQuery,
  askAiToPickBestFullAlbum,
  askAiToResolveArtistName,
  type ConversationTurn,
  type GeminiUsageCallback,
  type YouTubeCandidate,
} from "./services/gemini";

const app = new Hono<{ Bindings: MusicAgentEnv; Variables: { userName: string } }>();

function isLocalhostRequest(request: Request): boolean {
  const host = new URL(request.url).hostname;
  return host === "localhost" || host === "127.0.0.1";
}

function logEvent(level: "info" | "error", payload: Record<string, unknown>) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...payload });
  if (level === "error") console.error(line);
  else console.log(line);
}

// ---------------------------------------------------------------------------
// Authentication Routes (Shared Invite Passcode + Display Name)
// ---------------------------------------------------------------------------
app.get("/api/auth/status", async (c) => {
  const expectedPasscode = (c.env.APP_PASSWORD || "").trim();
  if (!expectedPasscode) {
    if (isLocalhostRequest(c.req.raw)) {
      return c.json({ authenticated: true, auth_required: false, user_name: "local@dev" });
    }
    return c.json(
      { authenticated: false, auth_required: true, user_name: null, misconfigured: true },
      503
    );
  }

  const signingSecret = buildSigningSecret(expectedPasscode, c.env.RUNNER_SECRET);
  const session = await verifySessionFromRequest(c.req.raw, signingSecret);
  return c.json({
    authenticated: Boolean(session),
    auth_required: true,
    user_name: session?.name || null,
  });
});

app.post("/api/auth/login", async (c) => {
  const expectedPasscode = (c.env.APP_PASSWORD || "").trim();
  const telemetry = extractClientTelemetry(c.req.raw);

  if (!expectedPasscode) {
    return c.json(
      { error: "APP_PASSWORD secret is not configured on this Cloudflare Worker yet." },
      503
    );
  }

  const rate = checkLoginRateLimit(telemetry.ip);
  if (!rate.allowed) {
    return c.json(
      { error: `Too many failed attempts. Please wait ${rate.retryAfterSec}s and try again.` },
      429
    );
  }

  const body = (await c.req.json().catch(() => ({}))) as { name?: string; passcode?: string };
  const cleanName = sanitizeDisplayName(body.name || "");
  if (!cleanName) {
    return c.json({ error: "Please enter your name (1-32 characters)." }, 400);
  }

  const inputPasscode = String(body.passcode || "").trim();
  const ok = await verifyPasscodeConstantTime(inputPasscode, expectedPasscode);
  if (!ok) {
    recordFailedLogin(telemetry.ip);
    logEvent("error", { event: "login_failed", attempted_name: cleanName, ip: telemetry.ip, loc: telemetry.location });
    c.executionCtx.waitUntil(
      reportActivityToRunner(c.env, cleanName, telemetry, "Failed Login Attempt", "Incorrect passcode", "Blocked (401)")
    );
    await sleep(750);
    return c.json({ error: "Incorrect passcode." }, 401);
  }

  clearFailedLogins(telemetry.ip);
  const signingSecret = buildSigningSecret(expectedPasscode, c.env.RUNNER_SECRET);
  const isHttps = new URL(c.req.url).protocol === "https:";
  const cookieHeader = await createSessionCookieHeader(cleanName, signingSecret, isHttps);

  logEvent("info", { event: "login_success", user: cleanName, ip: telemetry.ip, loc: telemetry.location });
  c.executionCtx.waitUntil(
    reportActivityToRunner(c.env, cleanName, telemetry, "Signed In", "Web App Login", "30-day session cookie issued")
  );

  c.header("Set-Cookie", cookieHeader);
  return c.json({ authenticated: true, user_name: cleanName });
});

app.post("/api/auth/logout", (c) => {
  const isHttps = new URL(c.req.url).protocol === "https:";
  c.header("Set-Cookie", clearSessionCookieHeader(isHttps));
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Global Auth Middleware — Protects EVERY /api/* Endpoint Except /api/auth/*
// ---------------------------------------------------------------------------
app.use("/api/*", async (c, next) => {
  if (c.req.path.startsWith("/api/auth/")) {
    await next();
    return;
  }

  const expectedPasscode = (c.env.APP_PASSWORD || "").trim();
  if (!expectedPasscode) {
    if (isLocalhostRequest(c.req.raw)) {
      c.set("userName", "local@dev");
      await next();
      return;
    }
    return c.json({ error: "Server auth is not configured (missing APP_PASSWORD secret)." }, 503);
  }

  const signingSecret = buildSigningSecret(expectedPasscode, c.env.RUNNER_SECRET);
  const session = await verifySessionFromRequest(c.req.raw, signingSecret);
  if (!session) {
    return c.json({ error: "Authentication required. Please sign in." }, 401);
  }

  c.set("userName", session.name);
  await next();
});

// ---------------------------------------------------------------------------
// Health & Current User Identity
// ---------------------------------------------------------------------------
app.get("/api/me", async (c) => {
  const email = c.get("userName");
  const runner = await getRunnerHealth(c.env, email);
  return c.json({
    user_email: email,
    runner,
  });
});

// ---------------------------------------------------------------------------
// Artist / Composer Discography (--list-albums)
// ---------------------------------------------------------------------------
app.get("/api/discography", async (c) => {
  const q = (c.req.query("q") || "").trim();
  if (!q) return c.json({ error: "Query parameter 'q' is required." }, 400);
  if (!c.env.GEMINI_API_KEY) return c.json({ error: "GEMINI_API_KEY secret is not configured." }, 500);

  const email = c.get("userName");
  const telemetry = extractClientTelemetry(c.req.raw);
  logEvent("info", { event: "discography_lookup", user: email, query: q, ip: telemetry.ip, loc: telemetry.location });
  c.executionCtx.waitUntil(
    reportActivityToRunner(c.env, email, telemetry, "Discography Lookup", q, "MusicBrainz / iTunes")
  );

  const onUsage: GeminiUsageCallback = (u) => {
    c.executionCtx.waitUntil(
      reportGeminiUsageToRunner(c.env, email, telemetry, { ...u, task: `Discography (${q})` })
    );
  };
  const resolved = await askAiToResolveArtistName(c.env.GEMINI_API_KEY, q, onUsage);
  const artistSearch = resolved.artist_name || q;

  const mb = new MbRateLimiter();
  let disco = await mbFetchArtistDiscography(mb, artistSearch);
  if (!disco || disco.albums.length === 0) {
    disco = await itunesFetchArtistDiscography(artistSearch);
  }
  if (!disco || disco.albums.length === 0) {
    return c.json({ error: `Could not find official discography for '${q}'.` }, 404);
  }

  return c.json({
    ...disco,
    note: resolved.note,
  });
});

// ---------------------------------------------------------------------------
// Album Edition Discovery & Conversational Clarification (--album Step 1)
// ---------------------------------------------------------------------------
app.post("/api/album/editions", async (c) => {
  if (!c.env.GEMINI_API_KEY) return c.json({ error: "GEMINI_API_KEY secret is not configured." }, 500);

  const body = (await c.req.json()) as {
    query?: string;
    conversation?: ConversationTurn[];
    preselected_rg_id?: string | null;
    preselected_artist?: string | null;
  };
  const query = (body.query || "").trim();
  if (!query) return c.json({ error: "Album query is required." }, 400);

  const conversation = Array.isArray(body.conversation) ? body.conversation : [];
  const email = c.get("userName");
  const telemetry = extractClientTelemetry(c.req.raw);
  const latestClarify = conversation.filter((t) => t.role === "User").slice(-1)[0]?.content;
  const searchSummary = latestClarify ? `${query} (clarified: ${latestClarify})` : query;
  logEvent("info", { event: "album_editions", user: email, query, turns: conversation.length, ip: telemetry.ip });
  c.executionCtx.waitUntil(
    reportActivityToRunner(c.env, email, telemetry, "Album Editions Search", searchSummary, "MusicBrainz / iTunes + Gemini")
  );

  const makeUsage = (task: string): GeminiUsageCallback => (u) => {
    c.executionCtx.waitUntil(reportGeminiUsageToRunner(c.env, email, telemetry, { ...u, task }));
  };

  const parsed =
    body.preselected_rg_id && conversation.length === 0
      ? {
          album_search: query,
          artist_search: body.preselected_artist || null,
          alternate_queries: [] as string[],
          edition_preference: null,
        }
      : await askAiToParseAlbumQuery(c.env.GEMINI_API_KEY, query, conversation, makeUsage("Parse Album Query"));

  const mb = new MbRateLimiter();
  const dbEditions: DbEditionOption[] = [];
  const seenOptionIds = new Set<string>();
  const rgsToInspect: Array<{ id: string; title: string; artist: string; year: number | null }> = [];
  const seenRgIds = new Set<string>();

  if (body.preselected_rg_id && conversation.length === 0) {
    rgsToInspect.push({
      id: body.preselected_rg_id,
      title: query,
      artist: body.preselected_artist || "",
      year: null,
    });
    seenRgIds.add(body.preselected_rg_id);
  }

  const searchedRgs = await mbSearchReleaseGroups(mb, parsed.album_search || query, parsed.artist_search, 8);
  if (parsed.alternate_queries.length > 0 && searchedRgs.length < 3) {
    const seenSearch = new Set(searchedRgs.map((rg) => rg.id).filter(Boolean));
    for (const alt of parsed.alternate_queries.slice(0, 2)) {
      const altRgs = await mbSearchReleaseGroups(mb, alt, parsed.artist_search, 5);
      for (const rg of altRgs) {
        if (rg.id && !seenSearch.has(rg.id)) {
          searchedRgs.push(rg);
          seenSearch.add(rg.id);
        }
      }
    }
  }

  for (const rg of searchedRgs) {
    if (rg.id && !seenRgIds.has(rg.id)) {
      seenRgIds.add(rg.id);
      const yrMatch = (rg["first-release-date"] || "").match(/^(\d{4})/);
      rgsToInspect.push({
        id: rg.id,
        title: rg.title || parsed.album_search || query,
        artist: parsed.artist_search || "",
        year: yrMatch ? Number(yrMatch[1]) : null,
      });
    }
  }

  // Run iTunes search concurrently while inspecting up to 5 MusicBrainz release-groups
  const itunesTerm = parsed.artist_search
    ? `${parsed.artist_search} ${parsed.album_search || query}`
    : parsed.album_search || query;
  const itunesPromise = itunesSearchAlbums(itunesTerm, 8);

  for (const rgInfo of rgsToInspect.slice(0, 5)) {
    const mbEds = await mbFetchDistinctEditionsForRg(mb, rgInfo.id, rgInfo.title, rgInfo.artist, rgInfo.year);
    for (const ed of mbEds.slice(0, 15)) {
      if (!seenOptionIds.has(ed.option_id)) {
        dbEditions.push(ed);
        seenOptionIds.add(ed.option_id);
      }
    }
  }

  for (const ed of await itunesPromise) {
    if (!seenOptionIds.has(ed.option_id)) {
      dbEditions.push(ed);
      seenOptionIds.add(ed.option_id);
    }
  }

  if (dbEditions.length === 0) {
    return c.json({
      parsed,
      clarifying_question: `No official releases were found in MusicBrainz or iTunes for '${query}'. Try adding the artist or year.`,
      options: [],
      raw_count: 0,
    });
  }

  const curated = await askAiToCurateDbEditions(
    c.env.GEMINI_API_KEY,
    query,
    dbEditions,
    conversation,
    makeUsage("Organize Album Editions")
  );
  return c.json({
    parsed,
    clarifying_question: curated.clarifying_question,
    options: curated.options,
    raw_count: dbEditions.length,
    raw_db: dbEditions.slice(0, 20),
  });
});

// ---------------------------------------------------------------------------
// Verified Tracklist & Cover Art Lookup (--album Step 2)
// ---------------------------------------------------------------------------
app.post("/api/album/tracklist", async (c) => {
  const option = (await c.req.json()) as DbEditionOption;
  if (!option?.option_id) return c.json({ error: "option_id is required." }, 400);

  const email = c.get("userName");
  const telemetry = extractClientTelemetry(c.req.raw);
  c.executionCtx.waitUntil(
    reportActivityToRunner(
      c.env,
      email,
      telemetry,
      "Tracklist Lookup",
      `${option.artist || ""} — ${option.album || option.option_id} (${option.edition_label || option.edition || ""})`.trim(),
      option.source || "DB"
    )
  );

  let albumData: VerifiedTracklist | null = null;
  if (option.option_id.startsWith("mb:")) {
    const mb = new MbRateLimiter();
    albumData = await mbFetchReleaseTracklist(mb, option.option_id.slice(3));
  } else if (option.option_id.startsWith("itunes:")) {
    albumData = await itunesFetchAlbumTracklist(option.option_id.slice(7));
  }

  if (!albumData) {
    return c.json({ error: "Could not load tracklist from MusicBrainz/iTunes." }, 404);
  }

  if (option.edition_label) albumData.edition = option.edition_label;
  if (option.release_group_id) albumData.release_group_id = option.release_group_id;
  if (option.year && !albumData.year) albumData.year = option.year;
  albumData.search_qualifier = option.search_qualifier || "";
  albumData.artwork_url = await resolveAlbumCoverArtUrl(albumData);

  return c.json(albumData);
});

// ---------------------------------------------------------------------------
// YouTube Track Matching & Deduplication (--album Step 3)
// ---------------------------------------------------------------------------
app.post("/api/album/match", async (c) => {
  if (!c.env.GEMINI_API_KEY) return c.json({ error: "GEMINI_API_KEY secret is not configured." }, 500);

  const email = c.get("userName");
  const telemetry = extractClientTelemetry(c.req.raw);
  const body = (await c.req.json()) as {
    album: VerifiedTracklist;
    ignore_history?: boolean;
  };
  const albumData = body.album;
  if (!albumData || !Array.isArray(albumData.tracks) || albumData.tracks.length === 0) {
    return c.json({ error: "Album with non-empty tracks array is required." }, 400);
  }

  const historyIds = body.ignore_history ? new Set<string>() : await getUserHistoryIds(c.env.DB, email);

  // Build clean unqualified search queries per track (exact same logic proven in CLI)
  let cleanQualifier = (albumData.search_qualifier || "").trim();
  if (
    cleanQualifier &&
    /\b(original|standard|digital|official|release|expanded|deluxe|bonus|remaster(?:ed)?|anniversary)\b/i.test(
      cleanQualifier
    )
  ) {
    cleanQualifier = "";
  }

  const batchQueries = albumData.tracks.map((t) => {
    const trackArtist = t.artist || albumData.artist;
    const ytTitle = t.title.replace(/\s*\/\s*/g, " ").trim();
    const baseQuery = `${trackArtist} ${ytTitle}`.trim();
    const queries: Array<{ query: string; fetch_amount: number }> = [
      { query: `${baseQuery} Official Audio`, fetch_amount: 6 },
      { query: baseQuery, fetch_amount: 7 },
    ];
    if (cleanQualifier) {
      queries.push({ query: `${baseQuery} ${cleanQualifier}`, fetch_amount: 4 });
    }
    return {
      track: t.track,
      title: t.title,
      artist: trackArtist,
      album_fallback_query:
        albumData.album.toLowerCase() !== trackArtist.toLowerCase()
          ? `${trackArtist} ${albumData.album} ${ytTitle}`
          : null,
      queries,
    };
  });

  // Delegate YouTube metadata scraping to the local Windows runner (residential IP!)
  let runnerResp: Response;
  try {
    runnerResp = await callRunner(c.env, "/yt-search-batch", {
      method: "POST",
      userEmail: email,
      telemetry,
      body: {
        label: `${albumData.artist} — ${albumData.album}`,
        tracks: batchQueries,
        history_ids: Array.from(historyIds),
      },
    });
  } catch {
    return c.json({ error: "Host PC download server is offline. Please try again when it is online." }, 503);
  }

  if (!runnerResp.ok) {
    const errText = await runnerResp.text();
    return c.json({ error: `Runner search failed (${runnerResp.status}): ${errText}` }, runnerResp.status as 503);
  }

  const scrapePayload = (await runnerResp.json()) as {
    results: Array<{ track: number; candidates: YouTubeCandidate[]; skipped_history: number }>;
  };
  const scrapeByTrack = new Map(scrapePayload.results.map((r) => [String(r.track), r]));

  const fullAlbumPool = new Map<string, YouTubeCandidate>();
  const preliminaryEntries = albumData.tracks.map((t) => {
    const scraped = scrapeByTrack.get(String(t.track)) || { candidates: [], skipped_history: 0 };
    const trackArtist = t.artist || albumData.artist;
    const expectedDur = t.duration_sec;
    const artistList = [trackArtist, albumData.artist];
    const officialContext = `${t.title} ${albumData.album} ${albumData.edition || ""}`;
    const wantsLive = isOfficialLiveContext(officialContext);

    const filtered: YouTubeCandidate[] = [];
    for (const cand of scraped.candidates) {
      if (isLikelyFullAlbumVideo(cand.title, cand.duration, expectedDur)) {
        fullAlbumPool.set(cand.id, cand);
        continue;
      }
      if (expectedDur && expectedDur >= 120 && cand.duration !== null && cand.duration < 45) {
        continue;
      }
      if (isNonOfficialJunk(cand.title, cand.channel, t.title, albumData.album)) {
        continue;
      }
      if (!titleMatchesTrack(cand.title, t.title)) {
        continue;
      }
      if (!wantsLive && isLikelyLiveVideo(cand.title, cand.channel, officialContext)) {
        continue;
      }
      filtered.push({
        ...cand,
        auth_tier: getChannelAuthenticityTier(cand.channel, artistList, false),
      });
    }

    filtered.sort((a, b) => {
      const tierDiff = (a.auth_tier ?? 2) - (b.auth_tier ?? 2);
      if (tierDiff !== 0) return tierDiff;
      const durDiff = getDurationClosenessBucket(a.duration, expectedDur) - getDurationClosenessBucket(b.duration, expectedDur);
      if (durDiff !== 0) return durDiff;
      return (b.views || 0) - (a.views || 0);
    });

    return {
      track: t.track,
      title: t.title,
      artist: trackArtist,
      artistList,
      officialContext,
      wantsLive,
      duration_sec: expectedDur,
      candidates: filtered.slice(0, 8),
      skipped_history: scraped.skipped_history,
    };
  });

  // Verify top candidates' watch-page descriptions (Art Track fingerprint, exact album name, hidden live flags)
  // in a single fast parallel batch on the runner (~0.5-1.5s total).
  const idsToVerify: string[] = [];
  const seenVerify = new Set<string>();
  for (const entry of preliminaryEntries) {
    for (const cand of entry.candidates.slice(0, 3)) {
      if (cand.id && !seenVerify.has(cand.id)) {
        seenVerify.add(cand.id);
        idsToVerify.push(cand.id);
        if (idsToVerify.length >= 40) break;
      }
    }
    if (idsToVerify.length >= 40) break;
  }

  let verifyMeta: Record<string, { is_art_track?: boolean; art_track_album?: string | null; desc_live?: boolean }> = {};
  if (idsToVerify.length > 0) {
    try {
      const vr = await callRunner(c.env, "/yt-verify-candidates", {
        method: "POST",
        userEmail: email,
        telemetry,
        body: { video_ids: idsToVerify },
        timeoutMs: 8000,
      });
      if (vr.ok) {
        const parsedMeta = (await vr.json()) as {
          meta?: Record<string, { is_art_track?: boolean; art_track_album?: string | null; desc_live?: boolean }>;
        };
        verifyMeta = parsedMeta.meta || {};
      }
    } catch {
      // Non-fatal: proceed with title/channel/duration ranking if description probe fails
    }
  }

  const scrapedEntries = preliminaryEntries.map((entry) => {
    const enriched: YouTubeCandidate[] = [];
    for (const cand of entry.candidates) {
      const m = verifyMeta[cand.id];
      const isArtTrack = Boolean(m?.is_art_track);
      const artAlbum = m?.art_track_album || null;
      const descLive = Boolean(m?.desc_live);
      const isLive = isLikelyLiveVideo(cand.title, cand.channel, entry.officialContext, descLive, artAlbum);

      // Drop hidden live videos and "- Topic" Art Tracks pulled from live albums when matching a studio album
      if (!entry.wantsLive && isLive) {
        continue;
      }

      const albumMatch = isArtTrack && albumTitlesMatch(artAlbum, albumData.album);
      const authTier = getChannelAuthenticityTier(cand.channel, entry.artistList, isArtTrack);

      enriched.push({
        ...cand,
        auth_tier: authTier,
        is_art_track: isArtTrack,
        art_track_album: artAlbum,
        album_match: albumMatch,
        is_live: isLive,
      });
    }

    enriched.sort((a, b) => {
      const albDiff = (b.album_match ? 1 : 0) - (a.album_match ? 1 : 0);
      if (albDiff !== 0) return albDiff;
      const tierDiff = (a.auth_tier ?? 2) - (b.auth_tier ?? 2);
      if (tierDiff !== 0) return tierDiff;
      const durDiff =
        getDurationClosenessBucket(a.duration, entry.duration_sec) -
        getDurationClosenessBucket(b.duration, entry.duration_sec);
      if (durDiff !== 0) return durDiff;
      return (b.views || 0) - (a.views || 0);
    });

    return {
      track: entry.track,
      title: entry.title,
      artist: entry.artist,
      wantsLive: entry.wantsLive,
      duration_sec: entry.duration_sec,
      candidates: enriched.slice(0, 8),
      skipped_history: entry.skipped_history,
    };
  });

  // Batched Gemini verification
  const entriesWithCands = scrapedEntries.filter((e) => e.candidates.length > 0);
  const aiMatches = new Map<string, { selected_ids: string[]; confidence?: string; reason?: string }>();
  const usedIds = new Set<string>();

  const makeMatchUsage = (task: string): GeminiUsageCallback => (u) => {
    c.executionCtx.waitUntil(reportGeminiUsageToRunner(c.env, email, telemetry, { ...u, task }));
  };

  for (let i = 0; i < entriesWithCands.length; i += ALBUM_TRACK_BATCH_SIZE) {
    const batch = entriesWithCands.slice(i, i + ALBUM_TRACK_BATCH_SIZE);
    const batchMap = await askAiToMatchAlbumTracks(
      c.env.GEMINI_API_KEY,
      albumData,
      batch,
      usedIds,
      makeMatchUsage(`Match Album Tracks (${albumData.album})`)
    );
    for (const [k, v] of batchMap.entries()) {
      aiMatches.set(k, v);
      if (v.selected_ids[0]) usedIds.add(v.selected_ids[0]);
    }
  }

  const assignedPrimary = new Set<string>();
  const trackPlan = scrapedEntries.map((e) => {
    const byId = new Map(e.candidates.map((c) => [c.id, c]));
    const m = aiMatches.get(String(e.track));
    let ranked: YouTubeCandidate[] = [];
    let reason = m?.reason || "";

    if (m && Array.isArray(m.selected_ids)) {
      for (const vid of m.selected_ids) {
        const cand = byId.get(vid);
        if (cand && !assignedPrimary.has(cand.id)) ranked.push(cand);
      }
    } else if (e.candidates.length > 0 && !m) {
      reason = "Fallback top official match";
      for (const cand of e.candidates) {
        if (!assignedPrimary.has(cand.id)) {
          ranked.push(cand);
          if (ranked.length >= 3) break;
        }
      }
    }

    // Studio-master / official-channel promotion guardrail
    const isLiveTrack = e.wantsLive;
    const topTier = ranked[0]?.auth_tier ?? 2;
    const topIsAlbumMatch = Boolean(ranked[0]?.album_match);
    const needsRescue =
      (ranked.length === 0 && !isLiveTrack) ||
      (ranked.length > 0 && (!topIsAlbumMatch && topTier > 0));
    if (needsRescue) {
      for (const cand of e.candidates) {
        if ((cand.auth_tier ?? 2) !== 0 || assignedPrimary.has(cand.id)) continue;
        if (!isLiveTrack && cand.is_live) continue;
        if (e.duration_sec && cand.duration !== null) {
          const minOk = Math.min(e.duration_sec - 60, e.duration_sec * 0.5);
          const maxOk = Math.max(e.duration_sec + 60, e.duration_sec * 1.8);
          if (cand.duration < minOk || cand.duration > maxOk) continue;
        }
        ranked = [cand, ...ranked.filter((rc) => rc.id !== cand.id)];
        break;
      }
    }

    // Also include remaining top candidates as user-selectable alternatives in the GUI dropdown
    const alternatives = [...ranked];
    for (const cand of e.candidates) {
      if (!alternatives.some((a) => a.id === cand.id) && !assignedPrimary.has(cand.id)) {
        alternatives.push(cand);
        if (alternatives.length >= 5) break;
      }
    }

    let status: "matched" | "already_downloaded" | "unmatched";
    if (ranked.length > 0) {
      assignedPrimary.add(ranked[0].id);
      status = "matched";
    } else if (e.skipped_history > 0 && e.candidates.length === 0) {
      status = "already_downloaded";
    } else {
      status = "unmatched";
    }

    return {
      track: e.track,
      title: e.title,
      artist: e.artist,
      duration_sec: e.duration_sec,
      status,
      reason,
      selected_id: ranked[0]?.id || null,
      is_long: Boolean(ranked[0]?.duration && ranked[0].duration > LONG_TRACK_THRESHOLD_SEC),
      candidates: alternatives,
    };
  });

  const matchedCount = trackPlan.filter((t) => t.status === "matched").length;
  let fullAlbumOption: { candidate: YouTubeCandidate; reason: string } | null = null;
  if (matchedCount === 0 && fullAlbumPool.size > 0) {
    const picked = await askAiToPickBestFullAlbum(
      c.env.GEMINI_API_KEY,
      albumData,
      Array.from(fullAlbumPool.values()),
      makeMatchUsage(`Pick Full Album (${albumData.album})`)
    );
    fullAlbumOption = { candidate: picked.best, reason: picked.reason };
  }

  return c.json({
    matched_count: matchedCount,
    tracks: trackPlan,
    full_album_option: fullAlbumOption,
  });
});

// ---------------------------------------------------------------------------
// Default Smart Track Search (Deduplicated)
// ---------------------------------------------------------------------------
app.post("/api/search/tracks", async (c) => {
  const email = c.get("userName");
  const telemetry = extractClientTelemetry(c.req.raw);
  const body = (await c.req.json()) as {
    query?: string;
    number?: number;
    ignore_history?: boolean;
    raw?: boolean;
    prefer_studio?: boolean;
    date_from?: string | null;
    date_to?: string | null;
  };
  const query = (body.query || "").trim();
  const targetAmount = Math.max(1, Math.min(20, Number(body.number || 5)));
  const rawMode = Boolean(body.raw);
  const preferStudio = body.prefer_studio !== false;
  const isoDateRe = /^\d{4}-\d{2}-\d{2}$/;
  const dateFrom = body.date_from && isoDateRe.test(body.date_from.trim()) ? body.date_from.trim() : null;
  const dateTo = body.date_to && isoDateRe.test(body.date_to.trim()) ? body.date_to.trim() : null;

  if (!query) return c.json({ error: "Search query is required." }, 400);
  if (dateFrom && dateTo && dateFrom > dateTo) {
    return c.json({ error: "Start date must be on or before end date." }, 400);
  }
  if (!rawMode && !c.env.GEMINI_API_KEY) {
    return c.json({ error: "GEMINI_API_KEY secret is not configured." }, 500);
  }

  const historyIds = body.ignore_history ? new Set<string>() : await getUserHistoryIds(c.env.DB, email);
  const hasDateFilter = Boolean(dateFrom || dateTo);

  // Fast path: when no date range filter is active, avoid downloading watch pages for all candidates upfront;
  // fetch exact upload dates AFTER curation for ONLY the final selected tracks!
  const fetchAmount = hasDateFilter
    ? Math.max(16, Math.min(32, targetAmount * 3))
    : Math.max(10, Math.min(25, targetAmount * 2));

  let runnerResp: Response;
  try {
    runnerResp = await callRunner(c.env, "/yt-search", {
      method: "POST",
      userEmail: email,
      telemetry,
      body: {
        query,
        fetch_amount: fetchAmount,
        history_ids: Array.from(historyIds),
        date_from: dateFrom,
        date_to: dateTo,
        include_dates: hasDateFilter,
      },
    });
  } catch {
    return c.json({ error: "Host PC download server is offline." }, 503);
  }

  if (!runnerResp.ok) {
    return c.json({ error: `Runner search failed (${runnerResp.status})` }, runnerResp.status as 503);
  }

  const data = (await runnerResp.json()) as { candidates: YouTubeCandidate[] };
  let pool = (data.candidates || []).slice(0, fetchAmount);
  if (pool.length === 0) {
    return c.json({
      looks_like_album: false,
      album_suggestion: query,
      dedup_note: null,
      selected: [],
      raw_candidates: [],
    });
  }

  const wantsLiveQuery = !preferStudio || isOfficialLiveContext(query);
  if (!wantsLiveQuery) {
    // Fast title/channel live filter first
    const nonLiveTitles = pool.filter((cand) => !isLikelyLiveVideo(cand.title, cand.channel, query));
    if (nonLiveTitles.length > 0) {
      pool = nonLiveTitles;
    }

    // Verify top candidates' watch-page descriptions (Art Track & hidden live descriptions)
    const verifyIds = pool.slice(0, 12).map((p) => p.id).filter(Boolean);
    if (verifyIds.length > 0) {
      try {
        const vr = await callRunner(c.env, "/yt-verify-candidates", {
          method: "POST",
          userEmail: email,
          telemetry,
          body: { video_ids: verifyIds },
          timeoutMs: 6000,
        });
        if (vr.ok) {
          const parsedMeta = (await vr.json()) as {
            meta?: Record<string, { is_art_track?: boolean; art_track_album?: string | null; desc_live?: boolean }>;
          };
          const metaMap = parsedMeta.meta || {};
          const enriched = pool.map((cand) => {
            const m = metaMap[cand.id];
            const isArt = Boolean(m?.is_art_track);
            const artAlbum = m?.art_track_album || null;
            const isLive = isLikelyLiveVideo(cand.title, cand.channel, query, Boolean(m?.desc_live), artAlbum);
            return {
              ...cand,
              is_art_track: isArt,
              art_track_album: artAlbum,
              is_live: isLive,
            };
          });
          const studioOnly = enriched.filter((cand) => !cand.is_live);
          pool = studioOnly.length > 0 ? studioOnly : enriched;
        }
      } catch {
        // Non-fatal: continue with title-filtered pool
      }
    }
  }

  async function enrichFinalDates(
    items: Array<YouTubeCandidate & { is_full_album: boolean; reason: string }>
  ) {
    const needIds = items.filter((it) => !it.upload_date).map((it) => it.id);
    if (needIds.length === 0) return items;
    try {
      const dr = await callRunner(c.env, "/yt-dates", {
        method: "POST",
        userEmail: email,
        telemetry,
        body: { video_ids: needIds },
      });
      if (dr.ok) {
        const parsedDates = (await dr.json()) as { dates?: Record<string, string> };
        const dateMap = parsedDates.dates || {};
        return items.map((it) => ({
          ...it,
          upload_date: it.upload_date || dateMap[it.id] || null,
        }));
      }
    } catch {
      // Non-fatal: return tracks without dates if lookup fails
    }
    return items;
  }

  if (rawMode) {
    const selected: Array<YouTubeCandidate & { is_full_album: boolean; reason: string }> = [];
    const seenKeys = new Set<string>();
    for (const cand of pool) {
      const key = normalizeTitleKey(cand.title);
      if (key && seenKeys.has(key)) continue;
      if (key) seenKeys.add(key);
      selected.push({ ...cand, is_full_album: false, reason: "Direct YouTube search result" });
      if (selected.length >= targetAmount) break;
    }
    const enriched = await enrichFinalDates(selected);
    return c.json({
      looks_like_album: false,
      album_suggestion: null,
      dedup_note: null,
      selected: enriched,
      raw_candidates: pool,
    });
  }

  const onTrackSearchUsage: GeminiUsageCallback = (u) => {
    c.executionCtx.waitUntil(
      reportGeminiUsageToRunner(c.env, email, telemetry, { ...u, task: `Track Search (${query})` })
    );
  };
  const curated = await askAiToFilterTracks(
    c.env.GEMINI_API_KEY,
    pool,
    query,
    targetAmount,
    onTrackSearchUsage,
    preferStudio
  );
  const enrichedSelected = await enrichFinalDates(curated.selected);
  return c.json({
    ...curated,
    selected: enrichedSelected,
    raw_candidates: pool,
  });
});

// ---------------------------------------------------------------------------
// Download Jobs (Create -> Poll Live Progress -> Stream ZIP/MP3)
// ---------------------------------------------------------------------------
app.post("/api/jobs", async (c) => {
  const email = c.get("userName");
  const telemetry = extractClientTelemetry(c.req.raw);
  const body = (await c.req.json()) as {
    mode: "album" | "tracks";
    album_label: string;
    artist?: string;
    year?: number | null;
    artwork_url?: string | null;
    tracks: Array<{
      track?: number | null;
      title: string;
      artist?: string;
      album?: string;
      year?: number | null;
      urls: string[];
      video_ids: string[];
    }>;
  };

  if (!Array.isArray(body.tracks) || body.tracks.length === 0) {
    return c.json({ error: "At least one track is required to start a download job." }, 400);
  }

  const jobId = crypto.randomUUID();
  let runnerResp: Response;
  try {
    runnerResp = await callRunner(c.env, "/jobs", {
      method: "POST",
      userEmail: email,
      telemetry,
      body: {
        job_id: jobId,
        user_email: email,
        ...body,
      },
    });
  } catch {
    return c.json({ error: "Host PC download server is offline." }, 503);
  }

  if (!runnerResp.ok) {
    const errBody = await runnerResp.text();
    return c.json({ error: errBody || `Runner rejected job (${runnerResp.status})` }, runnerResp.status as 503);
  }

  await createJobRecord(c.env.DB, {
    id: jobId,
    user_email: email,
    mode: body.mode || "album",
    album_label: body.album_label || "Download",
    total_tracks: body.tracks.length,
  });

  logEvent("info", { event: "job_created", job_id: jobId, user: email, tracks: body.tracks.length });
  return c.json(await runnerResp.json(), 202);
});

app.get("/api/jobs", async (c) => {
  const email = c.get("userName");
  try {
    const runnerResp = await callRunner(c.env, "/jobs", {
      method: "GET",
      userEmail: email,
      timeoutMs: 4000,
    });
    if (!runnerResp.ok) {
      return c.json({ jobs: [], runner_offline: true });
    }
    return c.json(await runnerResp.json());
  } catch {
    return c.json({ jobs: [], runner_offline: true });
  }
});

app.get("/api/jobs/:id", async (c) => {
  const email = c.get("userName");
  const jobId = c.req.param("id");

  let runnerResp: Response;
  try {
    runnerResp = await callRunner(c.env, `/jobs/${encodeURIComponent(jobId)}`, {
      method: "GET",
      userEmail: email,
    });
  } catch {
    return c.json({ error: "Host PC download server is offline." }, 503);
  }

  if (!runnerResp.ok) {
    return c.json({ error: "Job not found or expired." }, runnerResp.status as 404);
  }

  const jobState = (await runnerResp.json()) as {
    job_id: string;
    status: string;
    completed_tracks: number;
    tracks: Array<{
      status: string;
      downloaded_video_id?: string | null;
      title?: string;
      artist?: string;
      album?: string;
    }>;
  };

  // Sync completed tracks into per-user D1 history in the background
  c.executionCtx.waitUntil(
    (async () => {
      try {
        await updateJobRecord(c.env.DB, jobId, jobState.status, jobState.completed_tracks || 0);
        for (const t of jobState.tracks || []) {
          if (t.status === "done" && t.downloaded_video_id) {
            await recordDownloadedTrack(c.env.DB, email, {
              video_id: t.downloaded_video_id,
              title: t.title,
              artist: t.artist,
              album: t.album,
            });
          }
        }
      } catch (err) {
        logEvent("error", { event: "history_sync_error", job_id: jobId, error: String(err) });
      }
    })()
  );

  return c.json(jobState);
});

app.get("/api/jobs/:id/download", async (c) => {
  const email = c.get("userName");
  const jobId = c.req.param("id");
  const trackParam = c.req.query("track");
  const qs = trackParam ? `?track=${encodeURIComponent(trackParam)}` : "";

  let runnerResp: Response;
  try {
    runnerResp = await callRunner(c.env, `/jobs/${encodeURIComponent(jobId)}/download${qs}`, {
      method: "GET",
      userEmail: email,
    });
  } catch {
    return c.json({ error: "Host PC download server is offline." }, 503);
  }

  if (!runnerResp.ok || !runnerResp.body) {
    return c.json({ error: "File not ready or expired." }, runnerResp.status as 404);
  }

  // Stream bytes directly from runner to user browser without buffering in Worker memory
  const headers = new Headers();
  headers.set("Content-Type", runnerResp.headers.get("Content-Type") || "application/octet-stream");
  const disp = runnerResp.headers.get("Content-Disposition");
  if (disp) headers.set("Content-Disposition", disp);
  const len = runnerResp.headers.get("Content-Length");
  if (len) headers.set("Content-Length", len);

  return new Response(runnerResp.body, { status: 200, headers });
});

// ---------------------------------------------------------------------------
// Per-User Download History (D1)
// ---------------------------------------------------------------------------
app.get("/api/history", async (c) => {
  const email = c.get("userName");
  const items = await listUserHistory(c.env.DB, email);
  return c.json({ user_email: email, items });
});

app.delete("/api/history", async (c) => {
  const email = c.get("userName");
  const deleted = await clearUserHistory(c.env.DB, email);
  logEvent("info", { event: "history_cleared", user: email, deleted });
  return c.json({ cleared: true, deleted });
});

export default {
  fetch(request: Request, env: MusicAgentEnv, ctx: ExecutionContext): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<MusicAgentEnv>;
