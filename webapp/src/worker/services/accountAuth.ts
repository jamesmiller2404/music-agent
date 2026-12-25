const SESSION_COOKIE_NAME = "ma_session";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const PBKDF2_ITERATIONS = 600_000;

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

export function normalizeUsername(value: string): string | null {
  const username = String(value || "").trim();
  if (!/^[A-Za-z0-9._-]{3,32}$/.test(username)) return null;
  return username.toLowerCase();
}

export function validatePassword(value: string): string | null {
  if (value.length < 12) return "Password must be at least 12 characters.";
  if (value.length > 128) return "Password must be no more than 128 characters.";
  return null;
}

async function passwordKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
    material,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    true,
    ["sign"]
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
    material,
    256
  );
  return "pbkdf2-sha256$" + PBKDF2_ITERATIONS + "$" + toBase64Url(salt) + "$" + toBase64Url(new Uint8Array(bits));
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parts = encoded.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2-sha256" || Number(parts[1]) !== PBKDF2_ITERATIONS) return false;
  const salt = fromBase64Url(parts[2]);
  const expected = fromBase64Url(parts[3]);
  if (!salt || !expected) return false;
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
    material,
    expected.length * 8
  ));
  if (bits.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < bits.length; i++) diff |= bits[i] ^ expected[i];
  return diff === 0;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function createSessionCookieHeader(userId: string, authVersion: number, secret: string, isHttps: boolean): Promise<string> {
  const payload = toBase64Url(new TextEncoder().encode(JSON.stringify({
    uid: userId,
    ver: authVersion,
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
  })));
  const key = await hmacKey(secret);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)));
  const attrs = [
    SESSION_COOKIE_NAME + "=" + payload + "." + toBase64Url(signature),
    "Path=/",
    "Max-Age=" + SESSION_TTL_SECONDS,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (isHttps) attrs.push("Secure");
  return attrs.join("; ");
}

export function clearSessionCookieHeader(isHttps: boolean): string {
  const attrs = [SESSION_COOKIE_NAME + "=", "Path=/", "Max-Age=0", "HttpOnly", "SameSite=Lax"];
  if (isHttps) attrs.push("Secure");
  return attrs.join("; ");
}

export async function verifySessionFromRequest(
  request: Request,
  secret: string
): Promise<{ userId: string; authVersion: number } | null> {
  const cookie = request.headers.get("Cookie") || "";
  const token = cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith(SESSION_COOKIE_NAME + "="))
    ?.slice(SESSION_COOKIE_NAME.length + 1);
  if (!token) return null;
  const dot = token.indexOf(".");
  if (dot < 1) return null;
  const payload = token.slice(0, dot);
  const signature = fromBase64Url(token.slice(dot + 1));
  const payloadBytes = fromBase64Url(payload);
  if (!signature || !payloadBytes) return null;
  const key = await hmacKey(secret);
  if (!await crypto.subtle.verify("HMAC", key, signature, new TextEncoder().encode(payload))) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(payloadBytes)) as { uid?: string; ver?: number; exp?: number };
    if (!parsed.uid || !Number.isInteger(parsed.ver) || !parsed.exp || parsed.exp <= Math.floor(Date.now() / 1000)) return null;
    return { userId: parsed.uid, authVersion: parsed.ver as number };
  } catch {
    return null;
  }
}
