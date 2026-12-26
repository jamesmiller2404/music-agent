import { Hono } from "hono";
import type { MusicAgentEnv } from "./env";
import {
  clearSessionCookieHeader,
  createSessionCookieHeader,
  hashPassword,
  normalizeUsername,
  validatePassword,
  verifyPassword,
  verifySessionFromRequest,
} from "./services/accountAuth";
import {
  clearUserHistory,
  countUsers,
  createJobRecord,
  createUser,
  getUserById,
  getUserByUsername,
  getUserHistoryIds,
  listUserHistory,
  listUsers,
  recordDownloadedTrack,
  updateJobRecord,
  type UserRow,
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

const app = new Hono<{ Bindings: MusicAgentEnv; Variables: { userName: string; userId: string; userRole: "admin" | "user" } }>();

function logEvent(level: "info" | "error", payload: Record<string, unknown>) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...payload });
  if (level === "error") console.error(line);
  else console.log(line);
}

// ---------------------------------------------------------------------------
// Individual Account Authentication + First Administrator Bootstrap
// ---------------------------------------------------------------------------
function isSameOriginRequest(request: Request): boolean {
  const origin = request.headers.get("Origin");
  return !origin || origin === new URL(request.url).origin;
}

function sessionSecret(env: MusicAgentEnv): string | null {
  const secret = (env.SESSION_SECRET || "").trim();
  return secret.length >= 32 ? secret : null;
}

async function hashIp(ip: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip || "unknown"));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function constantTimeStringEqual(a: string, b: string): Promise<boolean> {
  const [aa, bb] = await Promise.all([
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(a)),
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(b)),
  ]);
  const x = new Uint8Array(aa), y = new Uint8Array(bb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function consumeLoginAttempt(db: D1Database, ip: string): Promise<{ allowed: boolean; retryAfterSec: number }> {
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - 15 * 60;
  const ipHash = await hashIp(ip);
  const row = await db.prepare(`
    INSERT INTO login_attempts (ip_hash, window_started_at, attempts)
    VALUES (?, ?, 1)
    ON CONFLICT(ip_hash) DO UPDATE SET
      attempts = CASE WHEN login_attempts.window_started_at <= ? THEN 1 ELSE login_attempts.attempts + 1 END,
      window_started_at = CASE WHEN login_attempts.window_started_at <= ? THEN excluded.window_started_at ELSE login_attempts.window_started_at END
    RETURNING attempts, window_started_at
  `).bind(ipHash, now, windowStart, windowStart).first<{ attempts: number; window_started_at: number }>();
  const allowed = Number(row?.attempts || 0) <= 8;
  return { allowed, retryAfterSec: allowed ? 0 : Math.max(1, 15 * 60 - (now - Number(row?.window_started_at || now))) };
}

async function clearLoginAttempts(db: D1Database, ip: string): Promise<void> {
  await db.prepare("DELETE FROM login_attempts WHERE ip_hash = ?").bind(await hashIp(ip)).run();
}

function safeUser(user: UserRow) {
  return { id: user.id, username: user.username, display_name: user.display_name, role: user.role,
    is_active: Boolean(user.is_active), created_at: user.created_at || null };
}

app.get("/api/auth/status", async (c) => {
  const secret = sessionSecret(c.env);
  const setupRequired = !(await countUsers(c.env.DB));
  const setupEnabled = Boolean((c.env.INITIAL_ADMIN_SETUP_TOKEN || "").trim());
  if (!secret) return c.json({ authenticated: false, auth_required: true, user_name: null, misconfigured: true, setup_required: setupRequired, setup_enabled: setupEnabled });
  if (setupRequired) return c.json({ authenticated: false, auth_required: true, user_name: null, setup_required: true, setup_enabled: setupEnabled });
  const session = await verifySessionFromRequest(c.req.raw, secret);
  if (!session) return c.json({ authenticated: false, auth_required: true, user_name: null, setup_required: false });
  const user = await getUserById(c.env.DB, session.userId);
  const valid = Boolean(user && user.is_active === 1 && user.auth_version === session.authVersion);
  return c.json({ authenticated: valid, auth_required: true, user_name: valid ? user!.display_name : null,
    role: valid ? user!.role : null, setup_required: false });
});

app.post("/api/auth/bootstrap", async (c) => {
  if (!isSameOriginRequest(c.req.raw)) return c.json({ error: "Cross-origin request rejected." }, 403);
  const configuredToken = (c.env.INITIAL_ADMIN_SETUP_TOKEN || "").trim();
  if (!configuredToken) return c.json({ error: "Initial administrator setup is not enabled." }, 404);
  if (await countUsers(c.env.DB)) return c.json({ error: "An administrator has already been initialized." }, 409);
  const secret = sessionSecret(c.env);
  if (!secret) return c.json({ error: "SESSION_SECRET must be configured (at least 32 characters)." }, 503);
  const telemetry = extractClientTelemetry(c.req.raw);
  const rate = await consumeLoginAttempt(c.env.DB, telemetry.ip);
  if (!rate.allowed) return c.json({ error: `Too many setup attempts. Try again in ${rate.retryAfterSec} seconds.` }, 429);
  const body = (await c.req.json().catch(() => ({}))) as { token?: string; username?: string; display_name?: string; password?: string };
  const setupToken = String(body.token || "");
  if (setupToken.length > 256 || !await constantTimeStringEqual(setupToken, configuredToken)) return c.json({ error: "Invalid setup token." }, 401);
  const username = String(body.username || "").trim();
  const normalized = normalizeUsername(username);
  if (!normalized) return c.json({ error: "Username must be 3–32 characters using letters, numbers, dots, underscores, or hyphens." }, 400);
  const displayName = String(body.display_name || username).trim().slice(0, 64);
  if (!displayName) return c.json({ error: "Display name is required." }, 400);
  const password = String(body.password || "");
  const passwordError = validatePassword(password);
  if (passwordError) return c.json({ error: passwordError }, 400);
  const passwordHash = await hashPassword(password);
  const id = crypto.randomUUID();
  const result = await c.env.DB.prepare(`
    INSERT INTO users (id, username, username_normalized, display_name, password_hash, role)
    SELECT ?, ?, ?, ?, ?, 'admin' WHERE NOT EXISTS (SELECT 1 FROM users)
  `).bind(id, username, normalized, displayName, passwordHash).run();
  if ((result.meta?.changes || 0) !== 1) return c.json({ error: "Administrator setup has already been completed." }, 409);
  await clearLoginAttempts(c.env.DB, telemetry.ip);
  c.header("Set-Cookie", await createSessionCookieHeader(id, 1, secret, new URL(c.req.url).protocol === "https:"));
  return c.json({ authenticated: true, user_name: displayName, role: "admin" }, 201);
});

app.post("/api/auth/login", async (c) => {
  if (!isSameOriginRequest(c.req.raw)) return c.json({ error: "Cross-origin request rejected." }, 403);
  const secret = sessionSecret(c.env);
  if (!secret) return c.json({ error: "SESSION_SECRET is not configured correctly." }, 503);
  const telemetry = extractClientTelemetry(c.req.raw);
  const rate = await consumeLoginAttempt(c.env.DB, telemetry.ip);
  if (!rate.allowed) return c.json({ error: `Too many login attempts. Try again in ${rate.retryAfterSec} seconds.` }, 429);
  const body = (await c.req.json().catch(() => ({}))) as { username?: string; password?: string };
  const username = normalizeUsername(String(body.username || ""));
  const password = String(body.password || "");
  const user = username ? await getUserByUsername(c.env.DB, username) : null;
  const valid = Boolean(user && user.is_active === 1 && password.length <= 128 && await verifyPassword(password, user.password_hash));
  if (!valid || !user) {
    logEvent("error", { event: "login_failed", attempted_username: username || "invalid", ip: telemetry.ip, loc: telemetry.location });
    c.executionCtx.waitUntil(reportActivityToRunner(c.env, username || "Unknown", telemetry, "Failed Login Attempt", "Invalid credentials", "Blocked (401)"));
    return c.json({ error: "Invalid username or password." }, 401);
  }
  await clearLoginAttempts(c.env.DB, telemetry.ip);
  c.header("Set-Cookie", await createSessionCookieHeader(user.id, user.auth_version, secret, new URL(c.req.url).protocol === "https:"));
  logEvent("info", { event: "login_success", user_id: user.id, username: user.username, ip: telemetry.ip });
  c.executionCtx.waitUntil(reportActivityToRunner(c.env, user.display_name, telemetry, "Signed In", "Web App Login", "30-day account session issued"));
  return c.json({ authenticated: true, user_name: user.display_name, role: user.role });
});

app.post("/api/auth/logout", (c) => {
  if (!isSameOriginRequest(c.req.raw)) return c.json({ error: "Cross-origin request rejected." }, 403);
  c.header("Set-Cookie", clearSessionCookieHeader(new URL(c.req.url).protocol === "https:"));
  return c.json({ ok: true });
});

app.use("/api/*", async (c, next) => {
  if (c.req.path.startsWith("/api/auth/")) return next();
  if (["POST", "PUT", "PATCH", "DELETE"].includes(c.req.method) && !isSameOriginRequest(c.req.raw)) {
    return c.json({ error: "Cross-origin request rejected." }, 403);
  }
  const secret = sessionSecret(c.env);
  if (!secret) return c.json({ error: "SESSION_SECRET is not configured correctly." }, 503);
  const session = await verifySessionFromRequest(c.req.raw, secret);
  if (!session) return c.json({ error: "Authentication required. Please sign in." }, 401);
  const user = await getUserById(c.env.DB, session.userId);
  if (!user || user.is_active !== 1 || user.auth_version !== session.authVersion) {
    c.header("Set-Cookie", clearSessionCookieHeader(new URL(c.req.url).protocol === "https:"));
    return c.json({ error: "Session expired or account disabled. Please sign in again." }, 401);
  }
  c.set("userId", user.id);
  c.set("userName", user.display_name);
  c.set("userRole", user.role);
  await next();
});

app.get("/api/admin/users", async (c) => {
  if (c.get("userRole") !== "admin") return c.json({ error: "Administrator access required." }, 403);
  return c.json({ users: await listUsers(c.env.DB) });
});

app.post("/api/admin/users", async (c) => {
  if (c.get("userRole") !== "admin") return c.json({ error: "Administrator access required." }, 403);
  const body = (await c.req.json().catch(() => ({}))) as { username?: string; display_name?: string; password?: string; role?: "admin" | "user" };
  const username = String(body.username || "").trim();
  const normalized = normalizeUsername(username);
  if (!normalized) return c.json({ error: "Username must be 3–32 characters using letters, numbers, dots, underscores, or hyphens." }, 400);
  const displayName = String(body.display_name || username).trim().slice(0, 64);
  if (!displayName) return c.json({ error: "Display name is required." }, 400);
  const password = String(body.password || "");
  const passwordError = validatePassword(password);
  if (passwordError) return c.json({ error: passwordError }, 400);
  if (body.role !== undefined && body.role !== "admin" && body.role !== "user") return c.json({ error: "Invalid role." }, 400);
  const role = body.role || "user";
  try {
    const user = { id: crypto.randomUUID(), username, usernameNormalized: normalized, displayName,
      passwordHash: await hashPassword(password), role };
    await createUser(c.env.DB, user);
    return c.json({ user: { id: user.id, username, display_name: displayName, role, is_active: true } }, 201);
  } catch (error) {
    if (String(error).includes("UNIQUE")) return c.json({ error: "That username is already in use." }, 409);
    throw error;
  }
});

app.patch("/api/admin/users/:id", async (c) => {
  if (c.get("userRole") !== "admin") return c.json({ error: "Administrator access required." }, 403);
  const targetId = c.req.param("id");
  const target = await getUserById(c.env.DB, targetId);
  if (!target) return c.json({ error: "User not found." }, 404);
  const body = (await c.req.json().catch(() => ({}))) as { password?: string; is_active?: boolean; role?: "admin" | "user" };
  if (body.is_active !== undefined && typeof body.is_active !== "boolean") return c.json({ error: "is_active must be a boolean." }, 400);
  if (body.role !== undefined && body.role !== "admin" && body.role !== "user") return c.json({ error: "Invalid role." }, 400);
  if (body.password === undefined && body.is_active === undefined && body.role === undefined) {
    return c.json({ error: "At least one account change is required." }, 400);
  }

  const nextActive = body.is_active ?? (target.is_active === 1);
  const nextRole = body.role ?? target.role;
  let nextPasswordHash = target.password_hash;
  if (body.password !== undefined) {
    const passwordError = validatePassword(String(body.password));
    if (passwordError) return c.json({ error: passwordError }, 400);
    nextPasswordHash = await hashPassword(String(body.password));
  }

  // Apply all requested changes in one statement. The last-active-admin condition
  // is checked against the same update, so a rejected request cannot partially reset
  // a password or change another account field.
  const result = await c.env.DB.prepare(`
    UPDATE users
    SET password_hash = ?, is_active = ?, role = ?, auth_version = auth_version + 1
    WHERE id = ? AND (
      role != 'admin' OR is_active = 0 OR (? = 'admin' AND ? = 1)
      OR (SELECT COUNT(*) FROM users WHERE role = 'admin' AND is_active = 1) > 1
    )
  `).bind(nextPasswordHash, nextActive ? 1 : 0, nextRole, targetId, nextRole, nextActive ? 1 : 0).run();

  if ((result.meta?.changes || 0) !== 1) {
    return c.json({ error: "You cannot disable or demote the last active administrator." }, 409);
  }
  return c.json({ user: safeUser((await getUserById(c.env.DB, targetId))!) });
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

  const historyIds = body.ignore_history ? new Set<string>() : await getUserHistoryIds(c.env.DB, c.get("userId"));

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

  const historyIds = body.ignore_history ? new Set<string>() : await getUserHistoryIds(c.env.DB, c.get("userId"));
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
  const userId = c.get("userId");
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
  const mode = body.mode === "tracks" ? "tracks" : "album";
  let runnerResp: Response;
  try {
    runnerResp = await callRunner(c.env, "/jobs", {
      method: "POST",
      userEmail: email,
      userId,
      telemetry,
      body: {
        job_id: jobId,
        mode,
        album_label: String(body.album_label || "Download").slice(0, 180),
        artist: body.artist,
        year: body.year,
        artwork_url: body.artwork_url,
        tracks: body.tracks.map((track) => ({
          track: track.track, title: track.title, artist: track.artist, album: track.album,
          year: track.year, urls: Array.isArray(track.urls) ? track.urls : [],
          video_ids: Array.isArray(track.video_ids) ? track.video_ids : [],
        })),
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
    user_id: userId,
    mode,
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
      userId: c.get("userId"),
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
  const userId = c.get("userId");
  const jobId = c.req.param("id");

  let runnerResp: Response;
  try {
    runnerResp = await callRunner(c.env, `/jobs/${encodeURIComponent(jobId)}`, {
      method: "GET",
      userEmail: email,
      userId,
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
        await updateJobRecord(c.env.DB, jobId, userId, jobState.status, jobState.completed_tracks || 0);
        for (const t of jobState.tracks || []) {
          if (t.status === "done" && t.downloaded_video_id) {
            await recordDownloadedTrack(c.env.DB, userId, {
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
      userId: c.get("userId"),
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
// Video Download Jobs
// ---------------------------------------------------------------------------
app.post("/api/video-jobs", async (c) => {
  const email = c.get("userName");
  const userId = c.get("userId");
  const telemetry = extractClientTelemetry(c.req.raw);
  const body = await c.req.json() as {
    url?: string; video_quality?: string; audio_enabled?: boolean; audio_quality?: string;
  };
  const url = String(body.url || "").trim();
  if (!url || url.length > 2048) return c.json({ error: "Enter a valid video URL (maximum 2048 characters)." }, 400);

  const jobId = crypto.randomUUID();
  let runnerResp: Response;
  try {
    runnerResp = await callRunner(c.env, "/video-jobs", {
      method: "POST", userEmail: email, userId, telemetry,
      body: {
        job_id: jobId, url,
        video_quality: body.video_quality || "best",
        audio_enabled: body.audio_enabled !== false,
        audio_quality: body.audio_quality || "best",
      },
    });
  } catch {
    return c.json({ error: "Host PC download server is offline." }, 503);
  }
  if (!runnerResp.ok) {
    const errBody = await runnerResp.text();
    return c.json({ error: errBody || `Runner rejected video job (${runnerResp.status})` }, runnerResp.status as 400);
  }
  logEvent("info", { event: "video_job_created", job_id: jobId, user: email });
  return c.json(await runnerResp.json(), 202);
});

app.get("/api/video-jobs", async (c) => {
  try {
    const runnerResp = await callRunner(c.env, "/video-jobs", {
      method: "GET", userEmail: c.get("userName"), userId: c.get("userId"), timeoutMs: 4000,
    });
    if (!runnerResp.ok) return c.json({ jobs: [], runner_offline: true });
    return c.json(await runnerResp.json());
  } catch {
    return c.json({ jobs: [], runner_offline: true });
  }
});

app.get("/api/video-jobs/:id", async (c) => {
  try {
    const runnerResp = await callRunner(c.env, `/video-jobs/${encodeURIComponent(c.req.param("id"))}`, {
      method: "GET", userEmail: c.get("userName"), userId: c.get("userId"),
    });
    if (!runnerResp.ok) return c.json({ error: "Video job not found or expired." }, runnerResp.status as 404);
    return c.json(await runnerResp.json());
  } catch {
    return c.json({ error: "Host PC download server is offline." }, 503);
  }
});

app.get("/api/video-jobs/:id/download", async (c) => {
  let runnerResp: Response;
  try {
    runnerResp = await callRunner(c.env, `/video-jobs/${encodeURIComponent(c.req.param("id"))}/download`, {
      method: "GET", userEmail: c.get("userName"), userId: c.get("userId"),
    });
  } catch {
    return c.json({ error: "Host PC download server is offline." }, 503);
  }
  if (!runnerResp.ok || !runnerResp.body) return c.json({ error: "Video file not ready or expired." }, runnerResp.status as 404);
  const headers = new Headers();
  headers.set("Content-Type", runnerResp.headers.get("Content-Type") || "application/octet-stream");
  const disposition = runnerResp.headers.get("Content-Disposition");
  if (disposition) headers.set("Content-Disposition", disposition);
  const length = runnerResp.headers.get("Content-Length");
  if (length) headers.set("Content-Length", length);
  return new Response(runnerResp.body, { status: 200, headers });
});

// ---------------------------------------------------------------------------
// Per-User Download History (D1)
// ---------------------------------------------------------------------------
app.get("/api/history", async (c) => {
  const email = c.get("userName");
  const items = await listUserHistory(c.env.DB, c.get("userId"));
  return c.json({ user_email: email, items });
});

app.delete("/api/history", async (c) => {
  const email = c.get("userName");
  const deleted = await clearUserHistory(c.env.DB, c.get("userId"));
  logEvent("info", { event: "history_cleared", user: email, deleted });
  return c.json({ cleared: true, deleted });
});

export default {
  fetch(request: Request, env: MusicAgentEnv, ctx: ExecutionContext): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<MusicAgentEnv>;
