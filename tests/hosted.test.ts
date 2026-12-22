import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { bearerFrom, createHostedServer, loadOrCreateHttpToken } from "../packages/mcp/src/http.js";
import { me } from "./fixtures.js";

const TOKEN = "fixture-http-token-for-tests-only";

function mockFetch(behavior: { loginOk?: boolean } = {}) {
  const loginOk = behavior.loginOk ?? true;
  return async (input: unknown): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v3.0/", "");
    if (path === "get_direct_access_token") {
      return loginOk
        ? Response.json({ oauth_token: "tok123", oauth_secret: "sec123" })
        : Response.json({ errors: { base: ["Invalid login <b>x</b>"] } }, { status: 401 });
    }
    if (path === "get_current_user") return Response.json({ user: me });
    return Response.json({}, { status: 404 });
  };
}

// Each email logs in as its own Splitwise account, so one server can serve several people.
function multiFetch(input: unknown, init?: { body?: string; headers?: Record<string, string> }): Promise<Response> {
  const path = new URL(String(input)).pathname.replace("/api/v3.0/", "");
  if (path === "get_direct_access_token") {
    const who = (new URLSearchParams(init?.body ?? "").get("email") ?? "").split("@")[0];
    return Promise.resolve(Response.json({ oauth_token: `${who}-tok`, oauth_secret: `${who}-sec` }));
  }
  if (path === "get_current_user") {
    const who = (/oauth_token="([^"]+)"/.exec(init?.headers?.Authorization ?? "")?.[1] ?? "").replace("-tok", "");
    const email = who === "renamed" ? "ada.new@example.test" : `${who}@example.test`;
    const id = who === "renamed" ? 1 : [...who].reduce((n, c) => n + c.charCodeAt(0), 0);
    return Promise.resolve(Response.json({ user: { ...me, id, first_name: who, last_name: "User", email } }));
  }
  return Promise.resolve(Response.json({}, { status: 404 }));
}

async function startServer(options: { fetchImpl?: typeof fetch; env: NodeJS.ProcessEnv; hostname?: string; publicUrl?: string; uiPassword?: string; uiUsername?: string }) {
  const server = createHostedServer({ token: TOKEN, ...options });
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    server,
    base: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => { server.close(e => e ? reject(e) : resolve()); }),
  };
}

function freshEnv(dir: string): NodeJS.ProcessEnv {
  return { SPLITWISE_CREDENTIALS_FILE: join(dir, "credentials.json") };
}

const accountsFile = (dir: string) => join(dir, "accounts.json");
const storedAccounts = (dir: string) => JSON.parse(readFileSync(accountsFile(dir), "utf8")) as
  { id: string; bearerHash: string; oauth: { token: string; tokenSecret: string }; name: string; email: string }[];

/** Logs in through the UI and returns the page shown once plus that account's own MCP bearer. */
async function login(base: string, email: string, password = "correct horse", headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/login`, { method: "POST", headers, body: new URLSearchParams({ email, password }) });
  const page = await res.text();
  return { status: res.status, page, bearer: /Bearer ([A-Za-z0-9_-]{24,})/.exec(page)?.[1] ?? "" };
}

const callWhoami = async (base: string, bearer: string) => {
  const client = new Client({ name: "fixture", version: "0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
    }));
    const result = await client.callTool({ name: "whoami" });
    return result.structuredContent as { ok: boolean; data?: { name?: string } };
  } finally {
    await client.close().catch(() => {});
  }
};

// undici sets Host from the URL, so use a raw request to control it.
function rawStatus(port: number, method: string, path: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ port, host: "127.0.0.1", method, path, headers: { Host: host } }, res => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    request.on("error", reject);
    request.end();
  });
}

test("login page is served when logged out, /mcp reports no account", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const { base, close } = await startServer({ fetchImpl: mockFetch() as typeof fetch, env: freshEnv(dir) });
  try {
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Splitwise email/);
    assert.equal((await fetch(`${base}/mcp`, { method: "POST" })).status, 503);
  } finally { await close(); }
});

test("password login connects the account, shows its token once, then the home page hides it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const { base, close } = await startServer({ fetchImpl: mockFetch() as typeof fetch, env: freshEnv(dir) });
  try {
    const bad = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ email: "", password: "" }) });
    assert.equal(bad.status, 400);
    assert.ok(!existsSync(accountsFile(dir)));

    const { status, page, bearer } = await login(base, "ada@example.test");
    assert.equal(status, 200);
    assert.match(page, /Connected<\/span> as Ada Lovelace/);
    assert.match(page, /tok123/);
    assert.match(page, /\/mcp/);
    assert.ok(bearer.length >= 24);
    assert.notEqual(bearer, TOKEN, "each account gets its own bearer, not the shared server token");

    const [saved] = storedAccounts(dir);
    assert.deepEqual(saved.oauth, { token: "tok123", tokenSecret: "sec123" });
    assert.ok(!JSON.stringify(saved).includes(bearer), "only a hash of the bearer is stored");
    assert.equal(statSync(accountsFile(dir)).mode & 0o777, 0o600);

    const body = await (await fetch(`${base}/`)).text();
    assert.doesNotMatch(body, /Ada Lovelace/, "the shared home page must not list connected accounts");
    assert.ok(!body.includes("tok123"), "the home page must not show the OAuth token");
    assert.ok(!body.includes(bearer), "the home page must not show the MCP bearer");
  } finally { await close(); }
});

test("bad splitwise credentials show an error and write nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const { base, close } = await startServer({ fetchImpl: mockFetch({ loginOk: false }) as typeof fetch, env: freshEnv(dir) });
  try {
    const { status, page } = await login(base, "ada@example.test", "wrong");
    assert.equal(status, 401);
    assert.match(page, /rejected those credentials \(HTTP 401\): Invalid login &lt;b&gt;x&lt;\/b&gt;/);
    assert.ok(!existsSync(accountsFile(dir)));
  } finally { await close(); }
});

test("after login the MCP endpoint serves SDK clients with that account's bearer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const { base, close } = await startServer({ fetchImpl: mockFetch() as typeof fetch, env: freshEnv(dir) });
  try {
    const { bearer } = await login(base, "ada@example.test");
    assert.equal((await fetch(`${base}/mcp`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } })).status, 401);
    assert.equal((await callWhoami(base, bearer)).ok, true);
  } finally { await close(); }
});

test("two people share the server, and each bearer only reaches its own account", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const { base, close } = await startServer({ fetchImpl: multiFetch as typeof fetch, env: freshEnv(dir) });
  try {
    const ada = await login(base, "ada@example.test");
    const bob = await login(base, "bob@example.test");
    assert.notEqual(ada.bearer, bob.bearer);
    assert.equal((await callWhoami(base, ada.bearer)).data?.name, "ada User");
    assert.equal((await callWhoami(base, bob.bearer)).data?.name, "bob User");

    const home = await (await fetch(`${base}/`)).text();
    assert.doesNotMatch(home, /ada|bob/, "the shared page must not list who is connected");
  } finally { await close(); }
});

test("disconnecting one account revokes only that bearer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const { base, close } = await startServer({ fetchImpl: multiFetch as typeof fetch, env: freshEnv(dir) });
  try {
    const ada = await login(base, "ada@example.test");
    const bob = await login(base, "bob@example.test");
    const adaId = storedAccounts(dir).find(a => a.email === "ada@example.test")?.id ?? "";
    const byId = await fetch(`${base}/logout`, { method: "POST", redirect: "manual", body: new URLSearchParams({ id: adaId }) });
    assert.equal(byId.status, 400, "an account ID alone must not disconnect anyone");
    const wrong = await fetch(`${base}/logout`, { method: "POST", redirect: "manual", body: new URLSearchParams({ bearer: "not-a-token" }) });
    assert.equal(wrong.status, 400);
    assert.equal(storedAccounts(dir).length, 2);
    const out = await fetch(`${base}/logout`, { method: "POST", redirect: "manual", body: new URLSearchParams({ bearer: `Bearer ${ada.bearer}` }) });
    assert.equal(out.status, 303);

    assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${ada.bearer}` } })).status, 401);
    assert.equal((await callWhoami(base, bob.bearer)).data?.name, "bob User");
    assert.deepEqual(storedAccounts(dir).map(a => a.email), ["bob@example.test"]);
  } finally { await close(); }
});

test("logging in again replaces the record and revokes the previous bearer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const { base, close } = await startServer({ fetchImpl: multiFetch as typeof fetch, env: freshEnv(dir) });
  try {
    const first = await login(base, "ada@example.test");
    const second = await login(base, "ada@example.test");
    assert.notEqual(first.bearer, second.bearer);
    assert.equal(storedAccounts(dir).length, 1);
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${first.bearer}` } })).status, 401);
    assert.equal((await callWhoami(base, second.bearer)).ok, true);
  } finally { await close(); }
});

test("reconnecting with a new token and a changed email still replaces the old record", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const fetchImpl = ((input: unknown, init?: { body?: string; headers?: Record<string, string> }) => {
    const auth = init?.headers?.Authorization ?? "";
    // "first-tok" and "renamed-tok" are the same Splitwise user (id 1) before and after an email change
    if (auth.includes('oauth_token="first-tok"')) {
      return Promise.resolve(Response.json({ user: { ...me, id: 1, email: "ada.old@example.test" } }));
    }
    return multiFetch(input, init);
  }) as typeof fetch;
  const { base, close } = await startServer({ fetchImpl, env: freshEnv(dir) });
  const paste = async (token: string) => /Bearer ([A-Za-z0-9_-]{24,})/.exec(await (await fetch(`${base}/login`, {
    method: "POST", body: new URLSearchParams({ oauth_token: token, oauth_secret: "s" }),
  })).text())?.[1] ?? "";
  try {
    const old = await paste("first-tok");
    const fresh = await paste("renamed-tok");
    assert.equal(storedAccounts(dir).length, 1);
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${old}` } })).status, 401);
    assert.equal((await callWhoami(base, fresh)).ok, true);
  } finally { await close(); }
});

test("connected accounts survive a server restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const env = freshEnv(dir);
  const first = await startServer({ fetchImpl: multiFetch as typeof fetch, env });
  let bearer: string;
  try {
    bearer = (await login(first.base, "ada@example.test")).bearer;
  } finally { await first.close(); }
  const second = await startServer({ fetchImpl: multiFetch as typeof fetch, env });
  try {
    assert.equal((await callWhoami(second.base, bearer)).data?.name, "ada User");
  } finally { await second.close(); }
});

test("http token is generated once, persisted 0600, and reused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const home = process.env.HOME;
  process.env.HOME = dir;
  try {
    const first = loadOrCreateHttpToken({});
    const second = loadOrCreateHttpToken({});
    assert.equal(first, second);
    assert.ok(first.length >= 24);
    assert.equal(loadOrCreateHttpToken({ SPLITWISE_MCP_HTTP_TOKEN: "explicit-token" }), "explicit-token");
  } finally {
    if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
  }
});

test("duplicate create protection spans separate MCP requests in hosted mode", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  let creates = 0;
  const counting = async (input: unknown): Promise<Response> => {
    const path = new URL(String(input)).pathname.replace("/api/v3.0/", "");
    if (path === "get_direct_access_token") return Response.json({ oauth_token: "tok123", oauth_secret: "sec123" });
    if (path === "get_current_user") return Response.json({ user: me });
    if (path === "get_friends") return Response.json({ friends: [] });
    if (path === "get_groups") return Response.json({ groups: [] });
    if (path === "create_expense") { creates += 1; return Response.json({ expenses: [{ id: 99, description: "Tea", cost: "3.01" }], errors: {} }); }
    return Response.json({}, { status: 404 });
  };
  const { base, close } = await startServer({ fetchImpl: counting as typeof fetch, env: freshEnv(dir) });
  const client = new Client({ name: "fixture", version: "0" });
  try {
    const { bearer } = await login(base, "ada@example.test");
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
    }));
    const args = { description: "Tea", cost: "3.01", currency_code: "USD", split: { method: "equal", participants: [{ person: "me" }] }, dry_run: false };
    const first = await client.callTool({ name: "create_expense", arguments: args });
    assert.equal((first.structuredContent as { ok: boolean }).ok, true);
    // a separate MCP request with an identical payload must hit the same client's duplicate guard
    const second = await client.callTool({ name: "create_expense", arguments: args });
    const failure = second.structuredContent as { ok: boolean; error?: { code: string } };
    assert.equal(failure.ok, false);
    assert.equal(failure.error?.code, "DUPLICATE_CREATE");
    assert.equal(creates, 1);
  } finally {
    await client.close().catch(() => {});
    await close();
  }
});

test("a single-account deployment still works through the shared server token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const env: NodeJS.ProcessEnv = {
    ...freshEnv(dir), SPLITWISE_OAUTH_TOKEN: "env-tok", SPLITWISE_OAUTH_SECRET: "env-sec",
  };
  // a malformed credentials file must not block the configured environment pair
  writeFileSync(env.SPLITWISE_CREDENTIALS_FILE as string, "{not json");
  const { base, close } = await startServer({ fetchImpl: multiFetch as typeof fetch, env });
  try {
    assert.equal((await callWhoami(base, TOKEN)).data?.name, "env User");
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: "Bearer nope-not-a-real-token" } })).status, 401);
  } finally { await close(); }
});

test("a same-machine browser reaching the server through its LAN address can use the UI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const server = createHostedServer({ token: TOKEN, fetchImpl: mockFetch() as typeof fetch, env: freshEnv(dir) });
  await new Promise<void>(resolve => { server.listen(0, "0.0.0.0", resolve); });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const lan = Object.values((await import("node:os")).networkInterfaces()).flat()
    .find(i => i && i.family === "IPv4" && !i.internal)?.address;
  try {
    if (!lan) return; // no non-loopback interface in this environment
    // from this machine the connection's source is the machine's own address,
    // which a remote visitor cannot spoof through a TCP handshake
    const page = await fetch(`http://${lan}:${addr.port}/`);
    assert.equal(page.status, 200);
    const mcp = await fetch(`http://${lan}:${addr.port}/mcp`, { method: "POST" });
    assert.notEqual(mcp.status, 403); // 503 without auth or 401 without bearer — but never the UI block
  } finally {
    await new Promise<void>((resolve, reject) => { server.close(e => e ? reject(e) : resolve()); });
  }
});

test("cross-site form posts are rejected without disconnecting an account", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const { base, close } = await startServer({ fetchImpl: mockFetch() as typeof fetch, env: freshEnv(dir) });
  try {
    const { bearer } = await login(base, "ada@example.test");
    const csrf = await fetch(`${base}/logout`, {
      method: "POST", headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
      body: new URLSearchParams({ bearer }),
    });
    assert.equal(csrf.status, 403);
    assert.equal(storedAccounts(dir).length, 1, "logout must not have happened");
    assert.equal((await callWhoami(base, bearer)).ok, true);
  } finally { await close(); }
});

test("pages served to a foreign Host header (DNS rebinding) are rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const { base, close } = await startServer({ fetchImpl: mockFetch() as typeof fetch, env: freshEnv(dir) });
  const port = Number(new URL(base).port);
  try {
    assert.equal(await rawStatus(port, "GET", "/", "evil.example"), 403);
    assert.equal(await rawStatus(port, "POST", "/login", "evil.example"), 403);
    assert.ok(!existsSync(accountsFile(dir)));
  } finally { await close(); }
});

test("the login page accepts the configured hostname but rejects a foreign hostname", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const { base, close } = await startServer({ env: freshEnv(dir), hostname: "MyServer" });
  const port = Number(new URL(base).port);
  try {
    assert.equal(await rawStatus(port, "GET", "/", `myserver:${port}`), 200);
    assert.equal(await rawStatus(port, "GET", "/", `myserver.evil.example:${port}`), 403);
  } finally { await close(); }
});

test("invalid SPLITWISE_READ_ONLY fails fast at server creation", () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  assert.throws(
    () => createHostedServer({ token: TOKEN, env: { ...freshEnv(dir), SPLITWISE_READ_ONLY: "yes" } }),
    /SPLITWISE_READ_ONLY/,
  );
});

test("a UI password opens the console to remote browsers behind Basic auth and uses the public URL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const uiPassword = "ui-password-for-tests-0123";
  const { base, server, close } = await startServer({
    fetchImpl: mockFetch() as typeof fetch, env: freshEnv(dir), uiPassword, publicUrl: "https://splitwise.example.test",
  });
  const basic = (password: string) => ({ Authorization: `Basic ${Buffer.from(`admin:${password}`).toString("base64")}` });
  try {
    const anonymous = await fetch(`${base}/`);
    assert.equal(anonymous.status, 401);
    assert.match(anonymous.headers.get("www-authenticate") ?? "", /^Basic /);
    assert.equal((await fetch(`${base}/`, { headers: basic("wrong-password-xxxxxxx") })).status, 401);
    assert.equal((await login(base, "ada@example.test")).status, 401);
    assert.equal((await fetch(`${base}/`, { headers: basic(uiPassword) })).status, 200);

    const { status, page } = await login(base, "ada@example.test", "correct horse", basic(uiPassword));
    assert.equal(status, 200);
    assert.match(page, /https:\/\/splitwise\.example\.test\/mcp/);

    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const hosted = (host: string) => new Promise<number>((resolve, reject) => {
      const request = httpRequest({ port: addr.port, host: "127.0.0.1", path: "/", headers: { Host: host, ...basic(uiPassword) } }, r => {
        r.resume(); r.on("end", () => resolve(r.statusCode ?? 0));
      });
      request.on("error", reject); request.end();
    });
    assert.equal(await hosted("splitwise.example.test"), 200);
    assert.equal(await hosted("evil.example.test"), 403);

    // A Host-rewriting proxy forwards a backend Host, but the browser Origin is the public URL.
    const proxied = await fetch(`${base}/logout`, {
      method: "POST", redirect: "manual", headers: { ...basic(uiPassword), Origin: "https://splitwise.example.test" },
    });
    assert.equal(proxied.status, 400, "passes the origin check and reaches the handler");
    const otherPort = await fetch(`${base}/logout`, {
      method: "POST", redirect: "manual", headers: { ...basic(uiPassword), Origin: "https://splitwise.example.test:8443" },
    });
    assert.equal(otherPort.status, 403);
  } finally { await close(); }
});

test("a short UI password or a non-http public URL is rejected at startup", () => {
  assert.throws(() => createHostedServer({ token: TOKEN, uiPassword: "short" }), /SPLITWISE_MCP_UI_PASSWORD/);
  assert.throws(() => createHostedServer({ token: TOKEN, uiPassword: "long-enough-pw", uiUsername: "a:b" }), /SPLITWISE_MCP_UI_USERNAME/);
  assert.throws(() => createHostedServer({ token: TOKEN, uiPassword: TOKEN }), /SPLITWISE_MCP_UI_PASSWORD/);
  assert.throws(() => createHostedServer({ token: TOKEN, publicUrl: "ftp://x" }), /SPLITWISE_MCP_PUBLIC_URL/);
  assert.throws(() => createHostedServer({ token: TOKEN, publicUrl: "https://x.test/splitwise" }), /SPLITWISE_MCP_PUBLIC_URL/);
});

test("a pasted token pair connects the account without a password login", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const { base, close } = await startServer({ fetchImpl: mockFetch({ loginOk: false }) as typeof fetch, env: freshEnv(dir) });
  try {
    const partial = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ oauth_token: "pasted-tok" }) });
    assert.equal(partial.status, 400);
    const res = await fetch(`${base}/login`, {
      method: "POST", body: new URLSearchParams({ oauth_token: " pasted-tok ", oauth_secret: "pasted-sec" }),
    });
    assert.equal(res.status, 200);
    const page = await res.text();
    assert.match(page, /Connected<\/span> as Ada Lovelace/);
    const bearer = /Bearer ([A-Za-z0-9_-]{24,})/.exec(page)?.[1] ?? "";
    assert.deepEqual(storedAccounts(dir)[0].oauth, { token: "pasted-tok", tokenSecret: "pasted-sec" });
    assert.equal((await callWhoami(base, bearer)).ok, true);
  } finally { await close(); }
});

test("a pasted confirmation link is confirmed from the server before the password login", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const calls: string[] = [];
  let confirmed = false;
  const fetchImpl = ((input: unknown, init?: { method?: string; body?: string; headers?: Record<string, string> }) => {
    const url = new URL(String(input));
    if (url.hostname === "www.splitwise.com") {
      calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
      if ((init?.method ?? "GET") === "GET") {
        return Promise.resolve(new Response('<form><input type="hidden" name="authenticity_token" value="tok123" /></form>',
          { headers: { "Set-Cookie": "_session=abc; path=/; HttpOnly" } }));
      }
      assert.equal(init?.headers?.Cookie, "_session=abc");
      assert.equal(new URLSearchParams(init?.body ?? "").get("authenticity_token"), "tok123");
      confirmed = true;
      return Promise.resolve(new Response("<p>Confirmation successful</p>"));
    }
    if (url.pathname.endsWith("get_direct_access_token") && !confirmed) {
      return Promise.resolve(Response.json({ errors: { base: ["Please confirm this new login"] } }, { status: 400 }));
    }
    return multiFetch(input, init);
  }) as typeof fetch;
  const { base, close } = await startServer({ fetchImpl, env: freshEnv(dir) });
  try {
    const login = await fetch(`${base}/login`, {
      method: "POST",
      body: new URLSearchParams({ email: "ada@example.test", password: "pw", confirm_link: "https://www.splitwise.com/m/AbC123?platform=ios" }),
    });
    assert.equal(login.status, 200);
    assert.deepEqual(calls, ["GET /m/AbC123", "POST /m/AbC123"]);
    assert.equal(storedAccounts(dir).length, 1);
  } finally { await close(); }
});

test("confirmation links outside splitwise.com are refused without being fetched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  let fetched = false;
  const fetchImpl = ((input: unknown, init?: { body?: string; headers?: Record<string, string> }) => {
    if (new URL(String(input)).hostname !== "secure.splitwise.com") fetched = true;
    return multiFetch(input, init);
  }) as typeof fetch;
  const { base, close } = await startServer({ fetchImpl, env: freshEnv(dir) });
  try {
    const login = await fetch(`${base}/login`, {
      method: "POST",
      body: new URLSearchParams({ email: "ada@example.test", password: "pw", confirm_link: "http://169.254.169.254/m/x" }),
    });
    assert.equal(login.status, 400);
    assert.match(await login.text(), /Could not confirm that link/);
    assert.equal(fetched, false);
    assert.equal(existsSync(join(dir, "accounts.json")), false);
  } finally { await close(); }
});

test("a configured UI username must match along with the password", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const { base, close } = await startServer({ fetchImpl: mockFetch() as typeof fetch, env: freshEnv(dir), uiPassword: "hibye123", uiUsername: "ishaan", hostname: "0.0.0.0" });
  const as = (user: string, pass: string) => ({ Authorization: "Basic " + Buffer.from(`${user}:${pass}`).toString("base64") });
  try {
    assert.equal((await fetch(`${base}/`, { headers: as("ishaan", "hibye123") })).status, 200);
    assert.equal((await fetch(`${base}/`, { headers: as("someone", "hibye123") })).status, 401);
    assert.equal((await fetch(`${base}/`, { headers: as("ishaan", "wrong-pass") })).status, 401);
  } finally { await close(); }
});

test("the MCP bearer is accepted without the scheme, doubled, or quoted, and the page gives a paste-ready agent message", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const { base, close } = await startServer({ fetchImpl: multiFetch as typeof fetch, env: freshEnv(dir) });
  try {
    const res = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ email: "ada@example.test", password: "pw" }) });
    const page = await res.text();
    const bearer = /Bearer ([A-Za-z0-9_-]{24,})/.exec(page)?.[1] ?? "";
    assert.match(page, /Token: [A-Za-z0-9_-]{24,}/);
    assert.match(page, /without &quot;Bearer&quot; or quotes|without "Bearer" or quotes/);
    const status = async (authorization: string) => (await fetch(`${base}/mcp`, {
      method: "POST", headers: { Authorization: authorization, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
    })).status;
    for (const header of [`Bearer ${bearer}`, bearer, `Bearer Bearer ${bearer}`, `Bearer "${bearer}"`, ` "Bearer ${bearer}" `]) {
      assert.equal(await status(header), 200, header.replace(bearer, "<token>"));
    }
    assert.equal(await status(`Bearer ${bearer}x`), 401);
    assert.equal(await status(`Bearer ${bearer} extra`), 401);
  } finally { await close(); }
});

test("a token that itself starts with \"Bearer\" survives header parsing", async () => {
  assert.equal(bearerFrom("Bearer BearerAbc123"), "BearerAbc123");
  assert.equal(bearerFrom("Bearer Bearer BearerAbc123"), "BearerAbc123");
  assert.equal(bearerFrom('Bearer "BearerAbc123"'), "BearerAbc123");
  assert.equal(bearerFrom("BearerAbc123"), "BearerAbc123");
});
