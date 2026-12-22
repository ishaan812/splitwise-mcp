import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { SplitwiseError } from "./errors.js";

// OAuth 1.0 consumer credentials of the official Splitwise mobile app, so that
// any account can reach the same api/v3.0 endpoints the app uses. Splitwise
// gated self-serve app registration behind Pro in November 2026; the app
// itself cannot be gated, so these are the only credentials usable for free.
export const APP_CONSUMER_KEY = "pV6Hl49c53QFMqXw6k7HCjqXJuK0NOXr8lbGumpR";
const APP_CONSUMER_SECRET = "LYqc9auIn1tFOGkVs7qIcpqbD6Ru8PWND6zhuH0p";

export const APP_USER_AGENT = "Splitwise/26.11.3 (Android)";

export type OAuthTokenPair = { token: string; tokenSecret: string };

const pct = (value: string): string =>
  encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function oauth1Authorization(
  method: string,
  url: string,
  params: Record<string, string>,
  token?: OAuthTokenPair,
  consumerSecret = APP_CONSUMER_SECRET,
): string {
  const oauth: Record<string, string> = {
    oauth_consumer_key: APP_CONSUMER_KEY,
    oauth_nonce: randomBytes(16).toString("hex"),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_version: "1.0",
    ...(token ? { oauth_token: token.token } : {}),
  };
  const base = Object.entries({ ...oauth, ...params })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${pct(key)}=${pct(value)}`)
    .join("&");
  const signatureBase = `${method.toUpperCase()}&${pct(url)}&${pct(base)}`;
  oauth.oauth_signature = createHmac("sha1", `${pct(consumerSecret)}&${pct(token?.tokenSecret ?? "")}`)
    .update(signatureBase)
    .digest("base64");
  return "OAuth " + Object.entries(oauth)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${pct(key)}="${pct(value)}"`)
    .join(", ");
}

// Form encoding cannot represent null; an explicit null becomes an empty
// string, which is how field values (e.g. expense notes) are cleared.
export function formEncode(data: Record<string, unknown>): Record<string, string> {
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === null) params[key] = "";
    else if (value !== undefined) params[key] = String(value);
  }
  return params;
}

export async function loginWithPassword(
  email: string, password: string, fetchImpl: typeof fetch = globalThis.fetch,
): Promise<OAuthTokenPair> {
  if (!email.trim() || !password) {
    throw new SplitwiseError("INVALID_INPUT", "Email and password are both required.");
  }
  const url = "https://secure.splitwise.com/api/v3.0/get_direct_access_token";
  const params = { email: email.trim(), password };
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: oauth1Authorization("POST", url, params),
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": APP_USER_AGENT,
      },
      body: new URLSearchParams(params).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new SplitwiseError("NETWORK_ERROR", "Splitwise did not finish responding.");
  }
  const raw = await response.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(raw); } catch { /* non-JSON error page */ }
  if (!response.ok || typeof body.oauth_token !== "string" || typeof body.oauth_secret !== "string") {
    const detail = [body.errors, body.error, body.message]
      .flatMap(v => (v && typeof v === "object" ? Object.values(v) : [v]))
      .flat()
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .join("; ");
    // The inputs were validated non-empty above, so a 400/401/403 from this
    // endpoint means Splitwise rejected the credentials, not a malformed
    // request. (Live Splitwise returns 400 for a wrong password.)
    const rejected = [400, 401, 403].includes(response.status);
    throw new SplitwiseError(
      rejected ? "AUTHENTICATION" : "API_ERROR",
      detail || `Splitwise login failed (HTTP ${response.status}).`,
      { status: response.status },
    );
  }
  return { token: body.oauth_token, tokenSecret: body.oauth_secret };
}

export function credentialsPath(env = process.env): string {
  return env.SPLITWISE_CREDENTIALS_FILE ?? join(homedir(), ".config", "splitwise-mcp", "credentials.json");
}

export function loadCredentials(path = credentialsPath()): OAuthTokenPair | undefined {
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { return undefined; }
  try {
    const parsed = JSON.parse(raw) as Partial<OAuthTokenPair>;
    if (typeof parsed.token === "string" && parsed.token && typeof parsed.tokenSecret === "string" && parsed.tokenSecret) {
      return { token: parsed.token, tokenSecret: parsed.tokenSecret };
    }
  } catch { /* fall through */ }
  throw new SplitwiseError("AUTHENTICATION", `Could not parse ${path}. Run 'splitwise login' again.`);
}

export function saveCredentials(credentials: OAuthTokenPair, path = credentialsPath()): string {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(credentials, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

/**
 * Approves a Splitwise "confirm your login attempt" email link from this
 * machine, so the next password login from this location is accepted.
 * Splitwise approves the location that submits the confirmation form.
 */
export async function confirmLoginLink(link: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    throw new SplitwiseError("INVALID_INPUT", "That is not a valid link.");
  }
  if (url.protocol !== "https:" || !/^(www|secure)\.splitwise\.com$/.test(url.hostname) || !url.pathname.startsWith("/m/")) {
    throw new SplitwiseError("INVALID_INPUT", "Paste the https://www.splitwise.com/m/... link from Splitwise's confirmation email.");
  }
  // Drop app hints like ?platform=ios so the server confirms through the plain web page.
  url.search = "";
  url.hash = "";
  const request = (init: RequestInit) =>
    fetchImpl(url.href, { redirect: "manual", signal: AbortSignal.timeout(15_000), ...init }).catch(() => {
      throw new SplitwiseError("NETWORK_ERROR", "Could not reach Splitwise.");
    });
  const page = await request({ headers: { "User-Agent": "Mozilla/5.0", Accept: "text/html" } });
  const body = await page.text();
  const token = /name="authenticity_token" value="([^"]+)"/.exec(body)?.[1];
  if (!page.ok || !token) {
    throw new SplitwiseError("INVALID_INPUT", "That link has expired or was already used. Log in again to get a new email.", { status: page.status });
  }
  const cookie = page.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
  const result = await request({
    method: "POST",
    headers: {
      "User-Agent": "Mozilla/5.0", Accept: "text/html", Cookie: cookie,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ _method: "put", authenticity_token: token, commit: "Confirm login" }).toString(),
  });
  const text = await result.text();
  if (!(result.status >= 300 && result.status < 400) && !(result.ok && /confirmation successful/i.test(text))) {
    throw new SplitwiseError("INVALID_INPUT", "Splitwise did not accept the confirmation.", { status: result.status });
  }
}
