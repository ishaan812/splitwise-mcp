import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, type Server } from "node:http";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  SplitwiseClient, SplitwiseError, credentialsPath, loadCredentials, loginWithPassword, saveCredentials,
  type OAuthTokenPair,
} from "@splitwise-mcp/core";
import { createServer, createToolset } from "./tools.js";
import { connectedPage, loginPage, statusPage } from "./ui.js";

type Tools = ReturnType<typeof createToolset>;

function checkBearer(token: string, authorization: string | undefined): boolean {
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(authorization ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function handleMcp(
  tools: Tools, token: string, request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse,
) {
  if (!checkBearer(token, request.headers.authorization)) {
    response.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
    return;
  }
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
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
};

type HostedAuth =
  | { kind: "oauth"; oauth: OAuthTokenPair; key: string }
  | { kind: "apiKey"; apiKey: string; key: string };

// The UI-managed credentials file is the most recent operator intent, so it
// wins over environment variables in hosted mode (the opposite order from
// fromEnv, which non-interactive uses rely on).
function resolveHostedAuth(env: NodeJS.ProcessEnv): HostedAuth | undefined {
  try {
    const file = loadCredentials(credentialsPath(env));
    if (file) return { kind: "oauth", oauth: file, key: `file:${file.token}` };
  } catch {
    return undefined;
  }
  if (env.SPLITWISE_OAUTH_TOKEN && env.SPLITWISE_OAUTH_SECRET) {
    const oauth = { token: env.SPLITWISE_OAUTH_TOKEN, tokenSecret: env.SPLITWISE_OAUTH_SECRET };
    return { kind: "oauth", oauth, key: `env:${oauth.token}` };
  }
  const apiKey = env.SPLITWISE_API_KEY?.trim();
  if (apiKey) return { kind: "apiKey", apiKey, key: `key:${apiKey}` };
  return undefined;
}

function readOnlyFromEnv(env: NodeJS.ProcessEnv): boolean {
  const setting = env.SPLITWISE_READ_ONLY?.trim().toLowerCase();
  return setting === "1" || setting === "true";
}

const loopback = (address: string | undefined) => address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";

/** Full hosted server: login UI + bearer-protected streamable HTTP MCP endpoint. */
export function createHostedServer({ token, fetchImpl, env = process.env }: HostedServerOptions): Server {
  // Post-login pages are shown once via a redirect, so refresh never re-posts the password form.
  const flash = new Map<string, string>();
  if (!/^[\x21-\x7e]{24,}$/.test(token)) {
    throw new SplitwiseError("AUTHENTICATION", "Set SPLITWISE_MCP_HTTP_TOKEN to a separate random token of at least 24 characters.");
  }
  // Disconnect disables auth entirely until the next UI login, even when
  // environment variables would otherwise keep an account connected.
  let loggedOut = false;
  // Clients are cached by credential identity so the process-local duplicate
  // protection in the client spans separate MCP requests; a credential change
  // (login, logout, manual file edit) builds a fresh one.
  let cachedKey: string | undefined;
  let cachedClient: SplitwiseClient | undefined;
  const currentClient = (): SplitwiseClient | undefined => {
    if (loggedOut) return undefined;
    const auth = resolveHostedAuth(env);
    if (!auth) {
      cachedKey = undefined;
      cachedClient = undefined;
      return undefined;
    }
    if (auth.key !== cachedKey) {
      const options = { readOnly: readOnlyFromEnv(env), ...(fetchImpl ? { fetch: fetchImpl } : {}) };
      cachedClient = auth.kind === "oauth"
        ? new SplitwiseClient({ oauth: auth.oauth, ...options })
        : new SplitwiseClient({ apiKey: auth.apiKey, ...options });
      cachedKey = auth.key;
    }
    return cachedClient;
  };
  return createHttpServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname === "/mcp") {
        const client = currentClient();
        if (!client) {
          response.writeHead(503, { "Content-Type": "application/json" })
            .end(JSON.stringify({ error: "No Splitwise account connected. Open the server's root page to log in." }));
          return;
        }
        await handleMcp(createToolset(client), token, request, response);
        return;
      }

      // The UI is the operator's console: loopback only, even when the server
      // is exposed for remote agents. Remote operators reach it through an SSH
      // tunnel or their private network's loopback, never directly — otherwise
      // any visitor with a Splitwise account could log in, read the shared
      // bearer, see account details, or disconnect the operator's account.
      if (!loopback(request.socket.remoteAddress)) {
        response.writeHead(403).end();
        return;
      }

      if (url.pathname === "/login" && request.method === "POST") {
        const form = await readFormBody(request);
        const email = form.get("email")?.trim() ?? "";
        const password = form.get("password") ?? "";
        if (!email || !password) {
          html(response, loginPage("Email and password are required."), 400);
          return;
        }
        let pair: OAuthTokenPair;
        let me;
        try {
          pair = await loginWithPassword(email, password, fetchImpl);
          me = await new SplitwiseClient({ oauth: pair, ...(fetchImpl ? { fetch: fetchImpl } : {}) }).currentUser();
        } catch (error) {
          const message = error instanceof SplitwiseError && error.code === "AUTHENTICATION"
            ? "Splitwise rejected those credentials." : "Could not reach Splitwise — try again.";
          html(response, loginPage(message), 401);
          return;
        }
        saveCredentials(pair, credentialsPath(env));
        loggedOut = false;
        const name = [me.first_name, me.last_name].filter(Boolean).join(" ") || "Splitwise user";
        const host = request.headers.host ?? "127.0.0.1";
        const id = randomBytes(16).toString("hex");
        flash.set(id, connectedPage({
          name, email: me.email ?? email,
          mcpUrl: `http://${host}/mcp`,
          bearerToken: token,
          oauthToken: pair.token, oauthSecret: pair.tokenSecret,
        }));
        response.writeHead(303, { Location: `/connected/${id}` }).end();
        return;
      }

      if (url.pathname === "/logout" && request.method === "POST") {
        rmSync(credentialsPath(env), { force: true });
        loggedOut = true;
        html(response, loginPage());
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
        const client = currentClient();
        if (!client) {
          html(response, loginPage());
          return;
        }
        try {
          const me = await client.currentUser();
          const name = [me.first_name, me.last_name].filter(Boolean).join(" ") || "Splitwise user";
          html(response, statusPage({ name, email: me.email ?? "" }));
        } catch {
          html(response, loginPage("The stored token was rejected — log in again."));
        }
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
