import type { MusicAgentEnv } from "./env";

export interface RunnerHealth {
  online: boolean;
  paused: boolean;
  active_user?: string | null;
  active_label?: string | null;
  queue_depth?: number;
  error?: string;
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

export async function callRunner(
  env: MusicAgentEnv,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    userEmail: string;
    telemetry?: ClientTelemetry;
    timeoutMs?: number;
  }
): Promise<Response> {
  const headers = new Headers();
  headers.set("X-User-Email", options.userEmail);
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

  // Production path: private Workers VPC binding over Cloudflare Tunnel (no custom domain needed)
  if (env.LOCAL_RUNNER) {
    return env.LOCAL_RUNNER.fetch(`http://runner.internal${path}`, init);
  }

  // Local development path: direct loopback call to FastAPI runner
  const baseUrl = (env.LOCAL_RUNNER_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
  return fetch(`${baseUrl}${path}`, init);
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

export async function getRunnerHealth(env: MusicAgentEnv, userEmail: string): Promise<RunnerHealth> {
  try {
    const resp = await callRunner(env, "/health", { method: "GET", userEmail });
    if (!resp.ok) {
      return { online: false, paused: false, error: `Runner returned HTTP ${resp.status}` };
    }
    const data = (await resp.json()) as {
      paused?: boolean;
      active_user?: string | null;
      active_label?: string | null;
      queue_depth?: number;
    };
    return {
      online: true,
      paused: Boolean(data.paused),
      active_user: data.active_user || null,
      active_label: data.active_label || null,
      queue_depth: data.queue_depth || 0,
    };
  } catch {
    return {
      online: false,
      paused: false,
      error: "Host PC download server is currently offline.",
    };
  }
}
