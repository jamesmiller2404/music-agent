import type { MusicAgentEnv } from "./env";

export type HealthCheckStatus = "ok" | "warn" | "error";

export interface SystemCheckItem {
  id: "runner" | "ffmpeg" | "tunnel" | "gemini" | "database";
  label: string;
  status: HealthCheckStatus;
  summary: string;
  action?: string;
}

export interface RunnerHealth {
  online: boolean;
  paused: boolean;
  ffmpeg_ready?: boolean;
  transport?: "local" | "vpc";
  active_user?: string | null;
  active_label?: string | null;
  queue_depth?: number;
  error?: string;
  action?: string;
  checks?: SystemCheckItem[];
}

export interface ClientTelemetry {
  ip: string;
  location: string;
  city: string;
  region: string;
  country: string;
  timezone: string;
  isp: string;
  colo: string;
  user_agent: string;
}

export function extractClientTelemetry(request: Request): ClientTelemetry {
  const cf = (request as Request & { cf?: Record<string, unknown> }).cf || {};
  const hostname = new URL(request.url).hostname;
  const isLocal = hostname === "localhost" || hostname === "127.0.0.1";

  const ip =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    (isLocal ? "127.0.0.1 (Local)" : "Unknown");

  const city = String(cf.city || "");
  const region = String(cf.region || "");
  const country = String(cf.country || "");
  const timezone = String(cf.timezone || "");
  const isp = String(cf.asOrganization || "");
  const colo = String(cf.colo || "");

  const locParts = [city, region, country].filter(Boolean);
  const location = locParts.length > 0 ? locParts.join(", ") : isLocal ? "Local Machine (Dev)" : "Unknown";

  return {
    ip,
    location,
    city,
    region,
    country,
    timezone,
    isp: isp || (isLocal ? "Local Loopback" : "Unknown"),
    colo,
    user_agent: (request.headers.get("User-Agent") || "").slice(0, 180),
  };
}

export function getRunnerTransport(env: MusicAgentEnv): "local" | "vpc" {
  // Prefer explicit LOCAL_RUNNER_URL (set only in local webapp/.dev.vars) so local dev
  // reaches 127.0.0.1:8787 directly even when vpc_services is configured in wrangler.jsonc.
  if ((env.LOCAL_RUNNER_URL || "").trim()) {
    return "local";
  }
  return env.LOCAL_RUNNER ? "vpc" : "local";
}

function buildRunnerRequestInit(
  env: MusicAgentEnv,
  options: {
    method?: string;
    body?: unknown;
    userEmail: string;
    userId?: string;
    telemetry?: ClientTelemetry;
    timeoutMs?: number;
  }
): RequestInit {
  const headers = new Headers();
  headers.set("X-User-Email", options.userEmail);
  if (options.userId) headers.set("X-User-ID", options.userId);
  if (env.RUNNER_SECRET) {
    headers.set("X-Runner-Secret", env.RUNNER_SECRET);
  }
  if (options.telemetry) {
    headers.set("X-Client-IP", options.telemetry.ip);
    headers.set("X-Client-Location", options.telemetry.location);
    headers.set("X-Client-ISP", options.telemetry.isp);
    headers.set("X-Client-Timezone", options.telemetry.timezone);
    headers.set("X-Client-Colo", options.telemetry.colo);
    headers.set("X-Client-UA", options.telemetry.user_agent);
  }
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
  }

  const init: RequestInit = {
    method: options.method || "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  };
  if (options.timeoutMs && typeof AbortSignal !== "undefined" && "timeout" in AbortSignal) {
    init.signal = AbortSignal.timeout(options.timeoutMs);
  }
  return init;
}

export async function callRunner(
  env: MusicAgentEnv,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    userEmail: string;
    userId?: string;
    telemetry?: ClientTelemetry;
    timeoutMs?: number;
  }
): Promise<Response> {
  const init = buildRunnerRequestInit(env, options);
  const localUrl = (env.LOCAL_RUNNER_URL || "").trim();

  // Local development path: when LOCAL_RUNNER_URL is explicitly configured (webapp/.dev.vars),
  // talk directly to the local FastAPI runner without requiring Cloudflare Tunnel.
  if (localUrl) {
    const baseUrl = localUrl.replace(/\/+$/, "");
    return fetch(`${baseUrl}${path}`, init);
  }

  // Production path: private Workers VPC binding over Cloudflare Tunnel (no custom domain needed)
  if (env.LOCAL_RUNNER) {
    return env.LOCAL_RUNNER.fetch(`http://runner.internal${path}`, init);
  }

  // Fallback loopback when neither LOCAL_RUNNER_URL nor LOCAL_RUNNER is configured
  return fetch(`http://127.0.0.1:8787${path}`, init);
}

export async function reportActivityToRunner(
  env: MusicAgentEnv,
  userEmail: string,
  telemetry: ClientTelemetry,
  action: string,
  query: string,
  details = ""
): Promise<void> {
  try {
    await callRunner(env, "/activity", {
      method: "POST",
      userEmail,
      telemetry,
      body: {
        user_email: userEmail,
        action,
        query,
        details,
        telemetry,
      },
    });
  } catch {
    // Non-blocking: ignore if host PC is offline during metadata browsing
  }
}

export async function reportGeminiUsageToRunner(
  env: MusicAgentEnv,
  userEmail: string,
  telemetry: ClientTelemetry,
  usage: {
    model: string;
    task: string;
    prompt_tokens: number;
    output_tokens: number;
    thought_tokens: number;
    total_tokens: number;
    rate_limited?: boolean;
  }
): Promise<void> {
  try {
    await callRunner(env, "/gemini-usage", {
      method: "POST",
      userEmail,
      telemetry,
      body: {
        user_email: userEmail,
        ...usage,
      },
    });
  } catch {
    // Non-blocking: ignore if host PC is offline
  }
}

async function probeVpcTunnel(env: MusicAgentEnv, userEmail: string): Promise<SystemCheckItem | null> {
  if (!env.LOCAL_RUNNER) return null;
  try {
    const init = buildRunnerRequestInit(env, { method: "GET", userEmail, timeoutMs: 3500 });
    const resp = await env.LOCAL_RUNNER.fetch("http://runner.internal/health", init);
    if (resp.ok) {
      return {
        id: "tunnel",
        label: "Cloudflare Tunnel",
        status: "ok",
        summary: "Connected through Cloudflare Workers VPC (remote users can reach your PC).",
      };
    }
    if (resp.status === 401) {
      return {
        id: "tunnel",
        label: "Cloudflare Tunnel",
        status: "warn",
        summary: "Tunnel reached the runner, but RUNNER_SECRET was rejected (HTTP 401).",
        action:
          "Ensure RUNNER_SECRET in root .env matches webapp/.dev.vars and your Cloudflare Worker secret (npx wrangler secret put RUNNER_SECRET).",
      };
    }
    return {
      id: "tunnel",
      label: "Cloudflare Tunnel",
      status: "warn",
      summary: `Cloudflare Tunnel is offline or unreachable (HTTP ${resp.status}). Local dev works, but remote *.workers.dev users cannot connect.`,
      action:
        "Stop python server.py and launch runner/start-runner.bat so cloudflared runs alongside the runner (and verify CLOUDFLARE_TUNNEL_TOKEN is set in .env).",
    };
  } catch {
    return {
      id: "tunnel",
      label: "Cloudflare Tunnel",
      status: "warn",
      summary: "Cloudflare Tunnel did not respond in time. Local dev works, but remote users may not be able to connect.",
      action:
        "Launch runner/start-runner.bat to start cloudflared together with the runner, and verify your PC is connected to the internet.",
    };
  }
}

async function checkDatabase(env: MusicAgentEnv): Promise<SystemCheckItem> {
  if (!env.DB) {
    return {
      id: "database",
      label: "D1 Database",
      status: "error",
      summary: "D1 database binding (DB) is missing.",
      action: "Verify the d1_databases block in webapp/wrangler.jsonc and restart the dev server.",
    };
  }
  try {
    await env.DB.prepare("SELECT 1 FROM download_history LIMIT 1").first();
    return {
      id: "database",
      label: "D1 Database",
      status: "ok",
      summary: "Database is reachable and migrations are applied.",
    };
  } catch {
    return {
      id: "database",
      label: "D1 Database",
      status: "error",
      summary: "Database tables are missing or unreachable.",
      action: "Run 'npm run db:migrate:local' (for local dev) or 'npm run db:migrate:remote' (for production) inside webapp/.",
    };
  }
}

export async function getRunnerHealth(env: MusicAgentEnv, userEmail: string): Promise<RunnerHealth> {
  const transport = getRunnerTransport(env);
  const localUrl = (env.LOCAL_RUNNER_URL || "http://127.0.0.1:8787").trim().replace(/\/+$/, "");

  const geminiCheck: SystemCheckItem = (env.GEMINI_API_KEY || "").trim()
    ? {
        id: "gemini",
        label: "Gemini AI",
        status: "ok",
        summary: "GEMINI_API_KEY is configured.",
      }
    : {
        id: "gemini",
        label: "Gemini AI",
        status: "error",
        summary: "GEMINI_API_KEY is missing — AI album curation and track matching will fail.",
        action:
          transport === "local"
            ? "Add GEMINI_API_KEY=... to webapp/.dev.vars and restart 'npm run dev'."
            : "Set the secret on Cloudflare with 'npx wrangler secret put GEMINI_API_KEY'.",
      };

  const primaryPromise = (async () => {
    try {
      const resp = await callRunner(env, "/health", {
        method: "GET",
        userEmail,
        timeoutMs: transport === "vpc" ? 6500 : 4000,
      });
      if (!resp.ok) {
        return { ok: false as const, status: resp.status };
      }
      const data = (await resp.json()) as {
        ffmpeg_ready?: boolean;
        paused?: boolean;
        active_user?: string | null;
        active_label?: string | null;
        queue_depth?: number;
      };
      return { ok: true as const, data };
    } catch (err) {
      return {
        ok: false as const,
        status: null,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  })();

  // In local dev mode with VPC also configured, probe the Cloudflare Tunnel in parallel
  // so the host gets warned if cloudflared isn't running for remote users.
  const tunnelProbePromise =
    transport === "local" && env.LOCAL_RUNNER ? probeVpcTunnel(env, userEmail) : Promise.resolve(null);

  const [primary, tunnelProbe, dbCheck] = await Promise.all([
    primaryPromise,
    tunnelProbePromise,
    checkDatabase(env),
  ]);

  const checks: SystemCheckItem[] = [];

  if (primary.ok) {
    const data = primary.data;
    const ffmpegReady = data.ffmpeg_ready !== false;

    checks.push({
      id: "runner",
      label: "Download Runner",
      status: data.paused ? "warn" : "ok",
      summary: data.paused
        ? "Runner is online, but remote downloads are currently paused on the host PC."
        : transport === "local"
          ? `Connected directly to local runner (${localUrl}).`
          : "Connected to host PC runner via Cloudflare Tunnel.",
      action: data.paused
        ? "Open the host PC System Tray icon or Live Host Monitor and click 'Resume Remote Downloads'."
        : undefined,
    });

    checks.push(
      ffmpegReady
        ? {
            id: "ffmpeg",
            label: "FFmpeg / MP3 Converter",
            status: "ok",
            summary: "FFmpeg & FFprobe are detected and ready.",
          }
        : {
            id: "ffmpeg",
            label: "FFmpeg / MP3 Converter",
            status: "error",
            summary: "FFmpeg/FFprobe was not found on the host PC — MP3 downloads will fail.",
            action:
              "Install FFmpeg or set FFMPEG_LOCATION in root .env to the folder containing ffmpeg.exe and ffprobe.exe, then restart the runner.",
          }
    );

    if (transport === "vpc") {
      checks.push({
        id: "tunnel",
        label: "Cloudflare Tunnel",
        status: "ok",
        summary: "Connected through Cloudflare Workers VPC.",
      });
    } else if (tunnelProbe) {
      checks.push(tunnelProbe);
    }

    checks.push(geminiCheck, dbCheck);

    return {
      online: true,
      paused: Boolean(data.paused),
      ffmpeg_ready: ffmpegReady,
      transport,
      active_user: data.active_user || null,
      active_label: data.active_label || null,
      queue_depth: data.queue_depth || 0,
      error: !ffmpegReady ? "FFmpeg is not configured on the host PC." : undefined,
      action: !ffmpegReady
        ? "Install FFmpeg or set FFMPEG_LOCATION in root .env to the folder containing ffmpeg.exe and ffprobe.exe, then restart the runner."
        : undefined,
      checks,
    };
  }

  // Primary runner health check failed — build a specific, actionable diagnosis
  let error = "Host PC download server is currently offline.";
  let action =
    "Start the runner on the host PC by running runner/start-runner.bat (which starts both cloudflared and python server.py).";

  if (primary.status === 401) {
    error = "Runner rejected authentication (HTTP 401 — RUNNER_SECRET mismatch).";
    action =
      transport === "local"
        ? "Make sure RUNNER_SECRET is identical in root .env and webapp/.dev.vars, then restart both the runner and 'npm run dev'."
        : "Make sure RUNNER_SECRET in root .env matches the Cloudflare Worker secret (run 'npx wrangler secret put RUNNER_SECRET' in webapp/) and restart the runner.";
  } else if (primary.status !== null && primary.status >= 500 && transport === "vpc") {
    error = `Cloudflare Tunnel could not reach the host PC runner (HTTP ${primary.status}).`;
    action =
      "On the host PC, stop any standalone 'python server.py' window and run runner/start-runner.bat so both cloudflared and the runner are active. Also verify CLOUDFLARE_TUNNEL_TOKEN is set in root .env.";
  } else if (primary.status !== null) {
    error = `Download runner returned HTTP ${primary.status}.`;
    action = "Check the runner terminal window for errors and restart runner/start-runner.bat.";
  } else if (transport === "local") {
    error = `Cannot reach local download runner at ${localUrl}.`;
    action =
      "Start the runner by double-clicking runner/start-runner.bat (or running 'cd runner && python server.py'), and confirm nothing else is blocking port 8787.";
  }

  checks.push({
    id: "runner",
    label: "Download Runner",
    status: "error",
    summary: error,
    action,
  });

  if (transport === "vpc") {
    checks.push({
      id: "tunnel",
      label: "Cloudflare Tunnel",
      status: primary.status === 401 ? "ok" : "error",
      summary:
        primary.status === 401
          ? "Tunnel reached the runner, but authentication failed (HTTP 401)."
          : "Cloudflare Tunnel is offline or cannot reach 127.0.0.1:8787 on the host PC.",
      action:
        primary.status === 401
          ? action
          : "Run runner/start-runner.bat on the host PC so cloudflared connects to Cloudflare, and verify cloudflared is installed.",
    });
  } else if (tunnelProbe) {
    checks.push(tunnelProbe);
  }

  checks.push(geminiCheck, dbCheck);

  return {
    online: false,
    paused: false,
    ffmpeg_ready: false,
    transport,
    error,
    action,
    checks,
  };
}
