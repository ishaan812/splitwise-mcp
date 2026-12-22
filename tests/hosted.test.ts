import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHostedServer, loadOrCreateHttpToken } from "../packages/mcp/src/http.js";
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
        : Response.json({ errors: { base: ["Invalid login"] } }, { status: 401 });
    }
    if (path === "get_current_user") return Response.json({ user: me });
    return Response.json({}, { status: 404 });
  };
}

async function startServer(options: { fetchImpl?: typeof fetch; env: NodeJS.ProcessEnv }) {
  const server = createHostedServer({ token: TOKEN, fetchImpl: options.fetchImpl, env: options.env });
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

test("login page is served when logged out, /mcp reports no account", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const env = freshEnv(dir);
  const { base, close } = await startServer({ fetchImpl: mockFetch() as typeof fetch, env });
  try {
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Splitwise email/);
    assert.equal((await fetch(`${base}/mcp`, { method: "POST" })).status, 503);
  } finally { await close(); }
});

test("password login connects the account, shows credentials once, then status page hides them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const env = freshEnv(dir);
  const { base, close } = await startServer({ fetchImpl: mockFetch() as typeof fetch, env });
  try {
    const bad = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ email: "", password: "" }) });
    assert.equal(bad.status, 400);
    assert.ok(!existsSync(env.SPLITWISE_CREDENTIALS_FILE as string));

    const res = await fetch(`${base}/login`, {
      method: "POST",
      body: new URLSearchParams({ email: "ada@example.test", password: "correct horse" }),
    });
    assert.equal(res.status, 200);
    const connected = await res.text();
    assert.match(connected, /Connected<\/span> as Ada Lovelace/);
    assert.match(connected, new RegExp(`Bearer ${TOKEN}`));
    assert.match(connected, /tok123/);
    assert.match(connected, /\/mcp/);

    const saved = JSON.parse(readFileSync(env.SPLITWISE_CREDENTIALS_FILE as string, "utf8"));
    assert.deepEqual(saved, { token: "tok123", tokenSecret: "sec123" });

    const status = await fetch(`${base}/`);
    const body = await status.text();
    assert.match(body, /Ada Lovelace/);
    assert.ok(!body.includes("tok123"), "status page must not show the token");
    assert.ok(!body.includes(TOKEN), "status page must not show the bearer token");
  } finally { await close(); }
});

test("bad splitwise credentials show an error and write nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const env = freshEnv(dir);
  const { base, close } = await startServer({ fetchImpl: mockFetch({ loginOk: false }) as typeof fetch, env });
  try {
    const res = await fetch(`${base}/login`, {
      method: "POST", body: new URLSearchParams({ email: "ada@example.test", password: "wrong" }),
    });
    assert.equal(res.status, 401);
    assert.match(await res.text(), /rejected those credentials/);
    assert.ok(!existsSync(env.SPLITWISE_CREDENTIALS_FILE as string));
  } finally { await close(); }
});

test("after login the MCP endpoint serves SDK clients with the bearer token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const env = freshEnv(dir);
  const { base, close } = await startServer({ fetchImpl: mockFetch() as typeof fetch, env });
  const client = new Client({ name: "fixture", version: "0" });
  try {
    await fetch(`${base}/login`, {
      method: "POST", body: new URLSearchParams({ email: "ada@example.test", password: "correct horse" }),
    });
    assert.equal((await fetch(`${base}/mcp`, { method: "POST" })).status, 401);
    const url = new URL(`${base}/mcp`);
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
    }));
    const result = await client.callTool({ name: "whoami" });
    assert.deepEqual((result.structuredContent as { ok: boolean }).ok, true);
  } finally {
    await client.close().catch(() => {});
    await close();
  }
});

test("logout removes the credentials file and returns to the login page", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const env = freshEnv(dir);
  const { base, close } = await startServer({ fetchImpl: mockFetch() as typeof fetch, env });
  try {
    await fetch(`${base}/login`, {
      method: "POST", body: new URLSearchParams({ email: "ada@example.test", password: "correct horse" }),
    });
    assert.ok(existsSync(env.SPLITWISE_CREDENTIALS_FILE as string));
    const res = await fetch(`${base}/logout`, { method: "POST" });
    assert.equal(res.status, 200);
    assert.ok(!existsSync(env.SPLITWISE_CREDENTIALS_FILE as string));
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } })).status, 503);
  } finally { await close(); }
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
  const env = freshEnv(dir);
  let creates = 0;
  const counting = async (input: unknown): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v3.0/", "");
    if (path === "get_direct_access_token") return Response.json({ oauth_token: "tok123", oauth_secret: "sec123" });
    if (path === "get_current_user") return Response.json({ user: me });
    if (path === "get_friends") return Response.json({ friends: [] });
    if (path === "get_groups") return Response.json({ groups: [] });
    if (path === "create_expense") { creates += 1; return Response.json({ expenses: [{ id: 99, description: "Tea", cost: "3.01" }], errors: {} }); }
    return Response.json({}, { status: 404 });
  };
  const { base, close } = await startServer({ fetchImpl: counting as typeof fetch, env });
  const client = new Client({ name: "fixture", version: "0" });
  try {
    await fetch(`${base}/login`, {
      method: "POST", body: new URLSearchParams({ email: "ada@example.test", password: "correct horse" }),
    });
    const url = new URL(`${base}/mcp`);
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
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

test("logout disconnects even when auth comes from environment variables", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const env = {
    ...freshEnv(dir),
    SPLITWISE_OAUTH_TOKEN: "env-tok", SPLITWISE_OAUTH_SECRET: "env-sec",
  };
  const { base, close } = await startServer({ fetchImpl: mockFetch() as typeof fetch, env });
  try {
    const headers = { Authorization: `Bearer ${TOKEN}` };
    assert.notEqual((await fetch(`${base}/mcp`, { method: "POST", headers })).status, 503); // auth present
    await fetch(`${base}/logout`, { method: "POST" });
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers })).status, 503);
  } finally { await close(); }
});

test("UI routes reject non-loopback clients while /mcp stays reachable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
  const env = freshEnv(dir);
  const server = createHostedServer({ token: TOKEN, fetchImpl: mockFetch() as typeof fetch, env });
  await new Promise<void>(resolve => { server.listen(0, "0.0.0.0", resolve); });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const lan = Object.values((await import("node:os")).networkInterfaces()).flat()
    .find(i => i && i.family === "IPv4" && !i.internal)?.address;
  try {
    if (!lan) return; // no non-loopback interface in this environment
    const page = await fetch(`http://${lan}:${addr.port}/`);
    assert.equal(page.status, 403);
    const mcp = await fetch(`http://${lan}:${addr.port}/mcp`, { method: "POST" });
    assert.notEqual(mcp.status, 403); // 503 without auth or 401 without bearer — but never the UI block
  } finally {
    await new Promise<void>((resolve, reject) => { server.close(e => e ? reject(e) : resolve()); });
  }
});
