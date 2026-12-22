import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, type Server } from "node:http";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  SplitwiseClient, SplitwiseError, confirmLoginLink, credentialsPath, loadCredentials, loginWithPassword,
  type OAuthTokenPair,
} from "@splitwise-mcp/core";
import { type Account, accountsPath, findByBearer, hashBearer, loadAccounts, newBearer, saveAccounts } from "./accounts.js";
import { createServer, createToolset } from "./tools.js";
import { connectedPage, homePage } from "./ui.js";

type Tools = ReturnType<typeof createToolset>;

function checkBearer(token: string, authorization: string | undefined): boolean {
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(authorization ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Agents' secret stores often keep the pasted value verbatim, so tolerate a
// missing or doubled "Bearer" scheme, quotes and surrounding whitespace.
export function bearerFrom(authorization: string | undefined): string | undefined {
  let value = (authorization ?? "").trim();
  for (let previous = ""; previous !== value;) {
    previous = value;
    value = value.replace(/^["']|["']$/g, "").replace(/^Bearer\s+/i, "").trim();
  }
  return /^\S+$/.test(value) ? value : undefined;
}

async function handleMcp(
  tools: Tools, token: string, request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse,
) {
  if (!checkBearer(token, request.headers.authorization)) {
    response.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
    return;
  }
  await runMcp(tools, request, response);
}

async function runMcp(tools: Tools, request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse) {
  if (request.method !== "POST") {
    response.writeHead(405, { Allow: "POST" }).end();
    return;
  }
  const server = createServer(tools);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  response.once("close", () => { void server.close().catch(() => {}); });
  try {
    await server.connect(transport);
    await transport.handleRequest(request, response);
  } catch {
    if (!response.headersSent) response.writeHead(500).end();
    else response.end();
  }
}

function readFormBody(request: import("node:http").IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 16_384) { reject(new Error("too large")); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(new URLSearchParams(Buffer.concat(chunks).toString())));
    request.on("error", reject);
  });
}

function html(response: import("node:http").ServerResponse, body: string, status = 200) {
  response.writeHead(status, { "Content-Type": "text/html; charset=utf-8" }).end(body);
}

export function httpTokenPath(): string {
  return join(homedir(), ".config", "splitwise-mcp", "http-token");
}

export function loadOrCreateHttpToken(env = process.env): string {
  if (env.SPLITWISE_MCP_HTTP_TOKEN) return env.SPLITWISE_MCP_HTTP_TOKEN;
  const path = httpTokenPath();
  try {
    const existing = readFileSync(path, "utf8").trim();
    if (existing.length >= 24) return existing;
  } catch { /* generate below */ }
  const generated = randomBytes(24).toString("base64url");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, generated + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  return generated;
}

export type HostedServerOptions = {
  token: string;
  hostname?: string;
  /** Externally visible base URL (e.g. behind a TLS reverse proxy); its host is accepted and it is used in the agent config. */
  publicUrl?: string;
  /** Opens the UI to remote browsers behind HTTP Basic auth with this password; without it the UI is same-machine only. */
  uiPassword?: string;
  /** Required Basic-auth username for the remote UI; any username is accepted when unset. */
  uiUsername?: string;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
};

type HostedAuth =
  | { kind: "oauth"; oauth: OAuthTokenPair; key: string }
  | { kind: "apiKey"; apiKey: string; key: string };

// Precedence: explicit deployment configuration (the environment OAuth pair)
// beats the shared credentials file, which is ambient state a CLI login on the
// same machine also writes — a CLI login for a different account must not
// hijack a server deployed with its own pair. A UI login during this process
// beats both (handled by the caller): it is the most recent operator action
// on this server. A malformed credentials file is treated as absent rather
// than blocking the configured environment auth.
function resolveHostedAuth(env: NodeJS.ProcessEnv): HostedAuth | undefined {
  if (env.SPLITWISE_OAUTH_TOKEN && env.SPLITWISE_OAUTH_SECRET) {
    const oauth = { token: env.SPLITWISE_OAUTH_TOKEN, tokenSecret: env.SPLITWISE_OAUTH_SECRET };
    return { kind: "oauth", oauth, key: `env:${oauth.token}:${oauth.tokenSecret}` };
  }
  let file: OAuthTokenPair | undefined;
  try {
    file = loadCredentials(credentialsPath(env));
  } catch {
    file = undefined;
  }
  if (file) return { kind: "oauth", oauth: file, key: `file:${file.token}:${file.tokenSecret}` };
  const apiKey = env.SPLITWISE_API_KEY?.trim();
  if (apiKey) return { kind: "apiKey", apiKey, key: `key:${apiKey}` };
  return undefined;
}

function readOnlyFromEnv(env: NodeJS.ProcessEnv): boolean {
  const setting = env.SPLITWISE_READ_ONLY?.trim().toLowerCase();
  if (setting !== undefined && !["1", "true", "0", "false"].includes(setting)) {
    throw new SplitwiseError("INVALID_INPUT", "SPLITWISE_READ_ONLY must be true, false, 1 or 0.");
  }
  return setting === "1" || setting === "true";
}

const bareIp = (address: string | undefined) => (address ?? "").replace(/^::ffff:/, "");
const isLoopback = (address: string | undefined) => ["127.0.0.1", "::1"].includes(bareIp(address));

// The UI is the operator's console, reachable only from the server machine
// itself: loopback connections (including SSH tunnels, which present as
// loopback), or a same-machine browser connecting to the server's own LAN
// address. In the latter case the source address is the machine's own; a
// remote visitor cannot complete a TCP handshake with that source spoofed.
function operatorAccess(request: import("node:http").IncomingMessage): boolean {
  if (isLoopback(request.socket.remoteAddress)) return true;
  const remote = bareIp(request.socket.remoteAddress);
  return remote !== "" && remote === bareIp(request.socket.localAddress);
}

function hostOf(headerValue: string | undefined): string {
  return (headerValue ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
}

// Host-header validation is the DNS-rebinding mitigation: a rebound attacker
// page reaches the loopback socket, but the browser still sends the attacker's
// hostname. Accept loopback names/IPs, the socket's own local address, and
// the configured hostname.
function hostAllowed(request: import("node:http").IncomingMessage, configuredHostname?: string): boolean {
  const hostname = hostOf(request.headers.host);
  if (!hostname) return false;
  if (hostname === "localhost" || isLoopback(hostname)) return true;
  return hostname === bareIp(request.socket.localAddress).toLowerCase()
    || hostname === configuredHostname?.toLowerCase();
}

function checkUiPassword(password: string, authorization: string | undefined, username?: string): boolean {
  const match = /^Basic\s+(\S+)$/i.exec(authorization ?? "");
  if (!match) return false;
  const decoded = Buffer.from(match[1], "base64").toString();
  if (!decoded.includes(":")) return false;
  const same = (a: string, b: string) => {
    const x = Buffer.from(a), y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
  };
  const sep = decoded.indexOf(":");
  const passwordOk = same(decoded.slice(sep + 1), password);
  return (username === undefined || same(decoded.slice(0, sep), username)) && passwordOk;
}

// State-changing POSTs must come from pages this server served: browsers send
// Origin on form posts, so a cross-site form (CSRF) is rejected even though
// its Host header names this server.
function sameSitePost(request: import("node:http").IncomingMessage, publicOrigin?: string): boolean {
  if (request.headers["sec-fetch-site"] === "cross-site") return false;
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return hostOf(parsed.host) === hostOf(request.headers.host) || parsed.origin === publicOrigin;
  } catch {
    return false;
  }
}

/** Full hosted server: login UI + bearer-protected streamable HTTP MCP endpoint. */
export function createHostedServer({
  token, hostname, publicUrl, uiPassword, uiUsername, fetchImpl, env = process.env,
}: HostedServerOptions): Server {
  // Post-login pages are shown once via a redirect, so refresh never re-posts the password form.
  const flash = new Map<string, string>();
  if (!/^[\x21-\x7e]{24,}$/.test(token)) {
    throw new SplitwiseError("AUTHENTICATION", "Set SPLITWISE_MCP_HTTP_TOKEN to a separate random token of at least 24 characters.");
  }
  if (uiUsername?.includes(":")) {
    throw new SplitwiseError("INVALID_INPUT", "SPLITWISE_MCP_UI_USERNAME cannot contain ':' (HTTP Basic auth splits on it).");
  }
  if (uiPassword !== undefined && (uiPassword.length < 8 || uiPassword === token)) {
    throw new SplitwiseError("INVALID_INPUT", "SPLITWISE_MCP_UI_PASSWORD must be at least 8 characters and differ from the HTTP token.");
  }
  let base: URL | undefined;
  if (publicUrl !== undefined) {
    try { base = new URL(publicUrl); } catch { /* rejected below */ }
    if (!base || !["http:", "https:"].includes(base.protocol) || base.pathname !== "/" || base.search || base.hash) {
      throw new SplitwiseError("INVALID_INPUT", "SPLITWISE_MCP_PUBLIC_URL must be an http(s) origin without a path, e.g. https://splitwise.example.com.");
    }
  }
  const publicHost = base?.hostname.toLowerCase();
  // Validated once so an invalid value fails fast at startup — the same
  // behavior as the CLI — instead of silently enabling writes.
  const readOnly = readOnlyFromEnv(env);
  // Every person who logs in through the UI gets their own account record
  // and MCP bearer; a bearer only ever reaches its own account.
  const storePath = accountsPath(env);
  let accounts: Account[] = loadAccounts(storePath);
  const persist = (next: Account[]) => { accounts = next; saveAccounts(storePath, accounts); };
  // Clients are cached by credential identity so the process-local duplicate
  // protection in the client spans separate MCP requests; a credential change
  // builds a fresh one. Bounded so many accounts cannot grow it without limit.
  const clients = new Map<string, SplitwiseClient>();
  // Keyed by the credential itself, not by how it was reached, so the same
  // Splitwise account shares one duplicate guard across bearers; least
  // recently used is evicted, so a client in active use keeps its history.
  const clientFor = (auth: HostedAuth): SplitwiseClient => {
    const key = auth.kind === "oauth" ? `oauth:${auth.oauth.token}:${auth.oauth.tokenSecret}` : `key:${auth.apiKey}`;
    let client = clients.get(key);
    if (client) {
      clients.delete(key);
    } else {
      const options = { readOnly, ...(fetchImpl ? { fetch: fetchImpl } : {}) };
      client = auth.kind === "oauth"
        ? new SplitwiseClient({ oauth: auth.oauth, ...options })
        : new SplitwiseClient({ apiKey: auth.apiKey, ...options });
      if (clients.size >= 20) clients.delete(clients.keys().next().value as string);
    }
    clients.set(key, client);
    return client;
  };
  return createHttpServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname === "/mcp") {
        // The shared server token still serves an account configured by
        // environment or credentials file, for single-account deployments.
        const fallback = resolveHostedAuth(env);
        if (accounts.length === 0 && !fallback) {
          response.writeHead(503, { "Content-Type": "application/json" })
            .end(JSON.stringify({ error: "No Splitwise account connected. Open the server's root page to log in." }));
          return;
        }
        const bearer = bearerFrom(request.headers.authorization);
        const account = bearer ? findByBearer(accounts, bearer) : undefined;
        const auth: HostedAuth | undefined = account
          ? { kind: "oauth", oauth: account.oauth, key: `acct:${account.id}:${account.oauth.token}:${account.oauth.tokenSecret}` }
          : fallback && checkBearer(token, request.headers.authorization) ? fallback : undefined;
        if (!auth) {
          response.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
          return;
        }
        await runMcp(createToolset(clientFor(auth)), request, response);
        return;
      }

      // Without a UI password the UI is same-machine only (SSH tunnels present
      // as loopback). With one, it may be reached remotely, e.g. through a
      // reverse proxy, by whoever holds that password — the people allowed to
      // connect their accounts to this server.
      if (uiPassword !== undefined) {
        if (!checkUiPassword(uiPassword, request.headers.authorization, uiUsername)) {
          response.writeHead(401, { "WWW-Authenticate": 'Basic realm="splitwise-mcp", charset="UTF-8"' }).end();
          return;
        }
      } else if (!operatorAccess(request)) {
        response.writeHead(403).end();
        return;
      }
      if (!hostAllowed(request, hostname) && hostOf(request.headers.host) !== publicHost) {
        response.writeHead(403).end();
        return;
      }
      if (request.method === "POST" && !sameSitePost(request, base?.origin)) {
        response.writeHead(403).end();
        return;
      }

      if (url.pathname === "/login" && request.method === "POST") {
        const form = await readFormBody(request);
        const email = form.get("email")?.trim() ?? "";
        const password = form.get("password") ?? "";
        // A token pair from `splitwise login` elsewhere: for when Splitwise
        // blocks password logins from this server's location.
        const pastedToken = form.get("oauth_token")?.trim() ?? "";
        const pastedSecret = form.get("oauth_secret")?.trim() ?? "";
        const pasted = pastedToken !== "" || pastedSecret !== "";
        if (pasted ? !pastedToken || !pastedSecret : !email || !password) {
          html(response, homePage(pasted ? "Token and secret are both required." : "Email and password are required."), 400);
          return;
        }
        const confirmLink = form.get("confirm_link")?.trim() ?? "";
        if (!pasted && confirmLink) {
          try {
            await confirmLoginLink(confirmLink, fetchImpl);
          } catch (error) {
            html(response, homePage(`Could not confirm that link: ${error instanceof Error ? error.message : String(error)}`), 400);
            return;
          }
        }
        let pair: OAuthTokenPair;
        let me;
        try {
          pair = pasted
            ? { token: pastedToken, tokenSecret: pastedSecret }
            : await loginWithPassword(email, password, fetchImpl);
          me = await new SplitwiseClient({ oauth: pair, ...(fetchImpl ? { fetch: fetchImpl } : {}) }).currentUser();
        } catch (error) {
          const status = error instanceof SplitwiseError && typeof error.context.status === "number" ? ` (HTTP ${error.context.status})` : "";
          const message = error instanceof SplitwiseError && error.code === "AUTHENTICATION"
            ? `Splitwise rejected those credentials${status}${error.message.startsWith("Splitwise login failed") ? "." : `: ${error.message}`}` : `Could not reach Splitwise${status} — try again.`;
          html(response, homePage(message), 401);
          return;
        }
        const name = [me.first_name, me.last_name].filter(Boolean).join(" ") || "Splitwise user";
        const accountEmail = me.email ?? email;
        const bearer = newBearer();
        // Logging in again replaces that person's record, revoking their old bearer.
        persist([
          ...accounts.filter(a => a.splitwiseUserId !== me.id && a.oauth.token !== pair.token
            && !(accountEmail && a.email.toLowerCase() === accountEmail.toLowerCase())),
          {
            id: randomBytes(8).toString("hex"), bearerHash: hashBearer(bearer), oauth: pair, splitwiseUserId: me.id,
            name, email: accountEmail, createdAt: new Date().toISOString(),
          },
        ]);
        const host = request.headers.host ?? "127.0.0.1";
        const id = randomBytes(16).toString("hex");
        flash.set(id, connectedPage({
          name, email: accountEmail,
          mcpUrl: base ? `${base.origin}/mcp` : `http://${host}/mcp`,
          bearerToken: bearer,
          oauthToken: pair.token, oauthSecret: pair.tokenSecret,
        }));
        response.writeHead(303, { Location: `/connected/${id}` }).end();
        return;
      }

      if (url.pathname === "/logout" && request.method === "POST") {
        const form = await readFormBody(request);
        // Only the account's own MCP token disconnects it, so people sharing the site password can't revoke each other.
        const bearer = (form.get("bearer") ?? "").trim().replace(/^Bearer\s+/i, "");
        const owner = bearer ? findByBearer(accounts, bearer) : undefined;
        if (!owner) {
          html(response, homePage("That MCP token doesn't match any connected account."), 400);
          return;
        }
        persist(accounts.filter(a => a.id !== owner.id));
        response.writeHead(303, { Location: "/" }).end();
        return;
      }

      if (url.pathname.startsWith("/connected/") && request.method === "GET") {
        const id = url.pathname.slice("/connected/".length);
        const page = flash.get(id);
        flash.delete(id);
        if (page) html(response, page);
        else response.writeHead(303, { Location: "/" }).end();
        return;
      }

      if (url.pathname === "/" && request.method === "GET") {
        html(response, homePage());
        return;
      }

      response.writeHead(404).end();
    } catch {
      if (!response.headersSent) response.writeHead(500).end();
      else response.end();
    }
  });
}

/** Minimal loopback-only MCP endpoint without the login UI, kept for --stdio-style local use. */
export function createHttpMcpServer(tools: Tools, token: string) {
  if (!/^[\x21-\x7e]{24,}$/.test(token)) {
    throw new SplitwiseError("AUTHENTICATION", "Set SPLITWISE_MCP_HTTP_TOKEN to a separate random token of at least 24 characters.");
  }
  return createHttpServer(async (request, response) => {
    if (request.url !== "/mcp") {
      response.writeHead(404).end();
      return;
    }
    const address = response.socket?.localPort;
    if (request.headers.origin !== undefined
      || ![`127.0.0.1:${address}`, `localhost:${address}`].includes(request.headers.host ?? "")) {
      response.writeHead(403).end();
      return;
    }
    await handleMcp(tools, token, request, response);
  });
}
