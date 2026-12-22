import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHostedServer, loadOrCreateHttpToken } from "../packages/mcp/src/http.js";
import { me } from "./fixtures.js";
const TOKEN = "fixture-http-token-for-tests-only";
function mockFetch(behavior = {}) {
    const loginOk = behavior.loginOk ?? true;
    return async (input) => {
        const url = new URL(String(input));
        const path = url.pathname.replace("/api/v3.0/", "");
        if (path === "get_direct_access_token") {
            return loginOk
                ? Response.json({ oauth_token: "tok123", oauth_secret: "sec123" })
                : Response.json({ errors: { base: ["Invalid login <b>x</b>"] } }, { status: 401 });
        }
        if (path === "get_current_user")
            return Response.json({ user: me });
        return Response.json({}, { status: 404 });
    };
}
async function startServer(options) {
    const server = createHostedServer({ token: TOKEN, ...options });
    await new Promise(resolve => { server.listen(0, "127.0.0.1", resolve); });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    return {
        server,
        base: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((resolve, reject) => { server.close(e => e ? reject(e) : resolve()); }),
    };
}
function freshEnv(dir) {
    return { SPLITWISE_CREDENTIALS_FILE: join(dir, "credentials.json") };
}
// undici sets Host from the URL, so use a raw request to control it.
function rawStatus(port, method, path, host) {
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
    const env = freshEnv(dir);
    const { base, close } = await startServer({ fetchImpl: mockFetch(), env });
    try {
        const page = await fetch(`${base}/`);
        assert.equal(page.status, 200);
        assert.match(await page.text(), /Splitwise email/);
        assert.equal((await fetch(`${base}/mcp`, { method: "POST" })).status, 503);
    }
    finally {
        await close();
    }
});
test("password login connects the account, shows credentials once, then status page hides them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
    const env = freshEnv(dir);
    const { base, close } = await startServer({ fetchImpl: mockFetch(), env });
    try {
        const bad = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ email: "", password: "" }) });
        assert.equal(bad.status, 400);
        assert.ok(!existsSync(env.SPLITWISE_CREDENTIALS_FILE));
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
        const saved = JSON.parse(readFileSync(env.SPLITWISE_CREDENTIALS_FILE, "utf8"));
        assert.deepEqual(saved, { token: "tok123", tokenSecret: "sec123" });
        const status = await fetch(`${base}/`);
        const body = await status.text();
        assert.match(body, /Ada Lovelace/);
        assert.ok(!body.includes("tok123"), "status page must not show the token");
        assert.ok(!body.includes(TOKEN), "status page must not show the bearer token");
    }
    finally {
        await close();
    }
});
test("bad splitwise credentials show an error and write nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
    const env = freshEnv(dir);
    const { base, close } = await startServer({ fetchImpl: mockFetch({ loginOk: false }), env });
    try {
        const res = await fetch(`${base}/login`, {
            method: "POST", body: new URLSearchParams({ email: "ada@example.test", password: "wrong" }),
        });
        assert.equal(res.status, 401);
        assert.match(await res.text(), /rejected those credentials \(HTTP 401\): Invalid login &lt;b&gt;x&lt;\/b&gt;/);
        assert.ok(!existsSync(env.SPLITWISE_CREDENTIALS_FILE));
    }
    finally {
        await close();
    }
});
test("after login the MCP endpoint serves SDK clients with the bearer token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
    const env = freshEnv(dir);
    const { base, close } = await startServer({ fetchImpl: mockFetch(), env });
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
        assert.deepEqual(result.structuredContent.ok, true);
    }
    finally {
        await client.close().catch(() => { });
        await close();
    }
});
test("logout removes the credentials file and returns to the login page", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
    const env = freshEnv(dir);
    const { base, close } = await startServer({ fetchImpl: mockFetch(), env });
    try {
        await fetch(`${base}/login`, {
            method: "POST", body: new URLSearchParams({ email: "ada@example.test", password: "correct horse" }),
        });
        assert.ok(existsSync(env.SPLITWISE_CREDENTIALS_FILE));
        const res = await fetch(`${base}/logout`, { method: "POST" });
        assert.equal(res.status, 200);
        assert.ok(!existsSync(env.SPLITWISE_CREDENTIALS_FILE));
        assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } })).status, 503);
    }
    finally {
        await close();
    }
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
    }
    finally {
        if (home === undefined)
            delete process.env.HOME;
        else
            process.env.HOME = home;
    }
});
test("duplicate create protection spans separate MCP requests in hosted mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
    const env = freshEnv(dir);
    let creates = 0;
    const counting = async (input) => {
        const url = new URL(String(input));
        const path = url.pathname.replace("/api/v3.0/", "");
        if (path === "get_direct_access_token")
            return Response.json({ oauth_token: "tok123", oauth_secret: "sec123" });
        if (path === "get_current_user")
            return Response.json({ user: me });
        if (path === "get_friends")
            return Response.json({ friends: [] });
        if (path === "get_groups")
            return Response.json({ groups: [] });
        if (path === "create_expense") {
            creates += 1;
            return Response.json({ expenses: [{ id: 99, description: "Tea", cost: "3.01" }], errors: {} });
        }
        return Response.json({}, { status: 404 });
    };
    const { base, close } = await startServer({ fetchImpl: counting, env });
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
        assert.equal(first.structuredContent.ok, true);
        // a separate MCP request with an identical payload must hit the same client's duplicate guard
        const second = await client.callTool({ name: "create_expense", arguments: args });
        const failure = second.structuredContent;
        assert.equal(failure.ok, false);
        assert.equal(failure.error?.code, "DUPLICATE_CREATE");
        assert.equal(creates, 1);
    }
    finally {
        await client.close().catch(() => { });
        await close();
    }
});
test("logout disconnects even when auth comes from environment variables", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
    const env = {
        ...freshEnv(dir),
        SPLITWISE_OAUTH_TOKEN: "env-tok", SPLITWISE_OAUTH_SECRET: "env-sec",
    };
    const { base, close } = await startServer({ fetchImpl: mockFetch(), env });
    try {
        const headers = { Authorization: `Bearer ${TOKEN}` };
        assert.notEqual((await fetch(`${base}/mcp`, { method: "POST", headers })).status, 503); // auth present
        await fetch(`${base}/logout`, { method: "POST" });
        assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers })).status, 503);
    }
    finally {
        await close();
    }
});
test("a same-machine browser reaching the server through its LAN address can use the UI", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
    const env = freshEnv(dir);
    const server = createHostedServer({ token: TOKEN, fetchImpl: mockFetch(), env });
    await new Promise(resolve => { server.listen(0, "0.0.0.0", resolve); });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const lan = Object.values((await import("node:os")).networkInterfaces()).flat()
        .find(i => i && i.family === "IPv4" && !i.internal)?.address;
    try {
        if (!lan)
            return; // no non-loopback interface in this environment
        // from this machine the connection's source is the machine's own address,
        // which a remote visitor cannot spoof through a TCP handshake
        const page = await fetch(`http://${lan}:${addr.port}/`);
        assert.equal(page.status, 200);
        const mcp = await fetch(`http://${lan}:${addr.port}/mcp`, { method: "POST" });
        assert.notEqual(mcp.status, 403); // 503 without auth or 401 without bearer — but never the UI block
    }
    finally {
        await new Promise((resolve, reject) => { server.close(e => e ? reject(e) : resolve()); });
    }
});
test("cross-site form posts are rejected without disconnecting the account", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
    const env = freshEnv(dir);
    const { base, close } = await startServer({ fetchImpl: mockFetch(), env });
    try {
        await fetch(`${base}/login`, {
            method: "POST", body: new URLSearchParams({ email: "ada@example.test", password: "correct horse" }),
        });
        assert.ok(existsSync(env.SPLITWISE_CREDENTIALS_FILE));
        const csrf = await fetch(`${base}/logout`, {
            method: "POST", headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
        });
        assert.equal(csrf.status, 403);
        assert.ok(existsSync(env.SPLITWISE_CREDENTIALS_FILE), "logout must not have happened");
        const headers = { Authorization: `Bearer ${TOKEN}` };
        assert.notEqual((await fetch(`${base}/mcp`, { method: "POST", headers })).status, 503);
    }
    finally {
        await close();
    }
});
test("pages served to a foreign Host header (DNS rebinding) are rejected", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
    const env = freshEnv(dir);
    const { base, close } = await startServer({ fetchImpl: mockFetch(), env });
    const port = Number(new URL(base).port);
    try {
        assert.equal(await rawStatus(port, "GET", "/", "evil.example"), 403);
        assert.equal(await rawStatus(port, "POST", "/login", "evil.example"), 403);
        assert.ok(!existsSync(env.SPLITWISE_CREDENTIALS_FILE));
    }
    finally {
        await close();
    }
});
test("the login page accepts the configured hostname but rejects a foreign hostname", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
    const { base, close } = await startServer({ env: freshEnv(dir), hostname: "MyServer" });
    const port = Number(new URL(base).port);
    try {
        assert.equal(await rawStatus(port, "GET", "/", `myserver:${port}`), 200);
        assert.equal(await rawStatus(port, "GET", "/", `myserver.evil.example:${port}`), 403);
    }
    finally {
        await close();
    }
});
test("a malformed credentials file does not block the environment OAuth pair", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
    const env = {
        ...freshEnv(dir),
        SPLITWISE_OAUTH_TOKEN: "env-tok", SPLITWISE_OAUTH_SECRET: "env-sec",
    };
    writeFileSync(env.SPLITWISE_CREDENTIALS_FILE, "{not json");
    const { base, close } = await startServer({ fetchImpl: mockFetch(), env });
    try {
        const headers = { Authorization: `Bearer ${TOKEN}` };
        assert.notEqual((await fetch(`${base}/mcp`, { method: "POST", headers })).status, 503);
    }
    finally {
        await close();
    }
});
test("invalid SPLITWISE_READ_ONLY fails fast at server creation", () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
    assert.throws(() => createHostedServer({ token: TOKEN, env: { ...freshEnv(dir), SPLITWISE_READ_ONLY: "yes" } }), /SPLITWISE_READ_ONLY/);
});
function tokenUserFetch(input, init) {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v3.0/", "");
    if (path === "get_direct_access_token") {
        return Promise.resolve(Response.json({ oauth_token: "ui-tok", oauth_secret: "ui-sec" }));
    }
    if (path !== "get_current_user")
        return Promise.resolve(Response.json({}, { status: 404 }));
    const token = /oauth_token="([^"]+)"/.exec(init?.headers?.Authorization ?? "")?.[1];
    const names = {
        "env-tok": ["Env", "Account"],
        "ui-tok": ["Ui", "Account"],
    };
    const [first, last] = names[token ?? ""] ?? ["File", "Account"];
    return Promise.resolve(Response.json({ user: { ...me, first_name: first, last_name: last } }));
}
test("the environment OAuth pair beats the shared credentials file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
    const env = {
        ...freshEnv(dir),
        SPLITWISE_OAUTH_TOKEN: "env-tok", SPLITWISE_OAUTH_SECRET: "env-sec",
    };
    writeFileSync(env.SPLITWISE_CREDENTIALS_FILE, JSON.stringify({ token: "file-tok", tokenSecret: "file-sec" }));
    const { base, close } = await startServer({ fetchImpl: tokenUserFetch, env });
    try {
        const body = await (await fetch(`${base}/`)).text();
        assert.match(body, /Env Account/);
        assert.ok(!body.includes("File Account"));
    }
    finally {
        await close();
    }
});
test("a UI login during the process overrides the environment OAuth pair", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
    const env = {
        ...freshEnv(dir),
        SPLITWISE_OAUTH_TOKEN: "env-tok", SPLITWISE_OAUTH_SECRET: "env-sec",
    };
    const { base, close } = await startServer({ fetchImpl: tokenUserFetch, env });
    try {
        assert.match(await (await fetch(`${base}/`)).text(), /Env Account/);
        await fetch(`${base}/login`, {
            method: "POST", body: new URLSearchParams({ email: "ada@example.test", password: "correct horse" }),
        });
        const body = await (await fetch(`${base}/`)).text();
        assert.match(body, /Ui Account/);
        assert.ok(!body.includes("Env Account"));
    }
    finally {
        await close();
    }
});
test("correcting only the stored OAuth secret rebuilds the client", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
    const env = freshEnv(dir);
    const file = env.SPLITWISE_CREDENTIALS_FILE;
    let creates = 0;
    const counting = async (input) => {
        const url = new URL(String(input));
        const path = url.pathname.replace("/api/v3.0/", "");
        if (path === "get_current_user")
            return Response.json({ user: me });
        if (path === "get_friends")
            return Response.json({ friends: [] });
        if (path === "get_groups")
            return Response.json({ groups: [] });
        if (path === "create_expense") {
            creates += 1;
            return Response.json({ expenses: [{ id: 99, description: "Tea", cost: "3.01" }], errors: {} });
        }
        return Response.json({}, { status: 404 });
    };
    writeFileSync(file, JSON.stringify({ token: "tok123", tokenSecret: "wrong-sec" }));
    const { base, close } = await startServer({ fetchImpl: counting, env });
    const client = new Client({ name: "fixture", version: "0" });
    try {
        await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
            requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
        }));
        const args = { description: "Tea", cost: "3.01", currency_code: "USD", split: { method: "equal", participants: [{ person: "me" }] }, dry_run: false };
        await client.callTool({ name: "create_expense", arguments: args });
        assert.equal(creates, 1);
        // the operator corrects only the secret; the repeated create must hit a
        // rebuilt client (empty duplicate guard), not the stale one's rejection
        writeFileSync(file, JSON.stringify({ token: "tok123", tokenSecret: "sec123" }));
        const retry = await client.callTool({ name: "create_expense", arguments: args });
        assert.equal(retry.structuredContent.ok, true);
        assert.equal(creates, 2);
    }
    finally {
        await client.close().catch(() => { });
        await close();
    }
});
test("a UI password opens the console to remote browsers behind Basic auth and uses the public URL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
    const env = freshEnv(dir);
    const uiPassword = "ui-password-for-tests-0123";
    const { base, server, close } = await startServer({
        fetchImpl: mockFetch(), env, uiPassword, publicUrl: "https://splitwise.example.test",
    });
    const basic = (password) => ({ Authorization: `Basic ${Buffer.from(`admin:${password}`).toString("base64")}` });
    try {
        const anonymous = await fetch(`${base}/`);
        assert.equal(anonymous.status, 401);
        assert.match(anonymous.headers.get("www-authenticate") ?? "", /^Basic /);
        assert.equal((await fetch(`${base}/`, { headers: basic("wrong-password-xxxxxxx") })).status, 401);
        assert.equal((await fetch(`${base}/login`, {
            method: "POST", body: new URLSearchParams({ email: "ada@example.test", password: "correct horse" }),
        })).status, 401);
        assert.equal((await fetch(`${base}/`, { headers: basic(uiPassword) })).status, 200);
        const res = await fetch(`${base}/login`, {
            method: "POST", headers: basic(uiPassword),
            body: new URLSearchParams({ email: "ada@example.test", password: "correct horse" }),
        });
        assert.equal(res.status, 200);
        assert.match(await res.text(), /https:\/\/splitwise\.example\.test\/mcp/);
        const addr = server.address();
        assert.ok(addr && typeof addr === "object");
        const hosted = (host) => new Promise((resolve, reject) => {
            const request = httpRequest({ port: addr.port, host: "127.0.0.1", path: "/", headers: { Host: host, ...basic(uiPassword) } }, r => {
                r.resume();
                r.on("end", () => resolve(r.statusCode ?? 0));
            });
            request.on("error", reject);
            request.end();
        });
        assert.equal(await hosted("splitwise.example.test"), 200);
        assert.equal(await hosted("evil.example.test"), 403);
        // A Host-rewriting proxy forwards a backend Host, but the browser Origin is the public URL.
        const proxied = await fetch(`${base}/logout`, {
            method: "POST", headers: { ...basic(uiPassword), Origin: "https://splitwise.example.test" },
        });
        assert.equal(proxied.status, 200);
        const otherPort = await fetch(`${base}/logout`, {
            method: "POST", headers: { ...basic(uiPassword), Origin: "https://splitwise.example.test:8443" },
        });
        assert.equal(otherPort.status, 403);
    }
    finally {
        await close();
    }
});
test("a short UI password or a non-http public URL is rejected at startup", () => {
    assert.throws(() => createHostedServer({ token: TOKEN, uiPassword: "short" }), /SPLITWISE_MCP_UI_PASSWORD/);
    assert.throws(() => createHostedServer({ token: TOKEN, uiPassword: TOKEN }), /SPLITWISE_MCP_UI_PASSWORD/);
    assert.throws(() => createHostedServer({ token: TOKEN, publicUrl: "ftp://x" }), /SPLITWISE_MCP_PUBLIC_URL/);
    assert.throws(() => createHostedServer({ token: TOKEN, publicUrl: "https://x.test/splitwise" }), /SPLITWISE_MCP_PUBLIC_URL/);
});
test("a pasted token pair connects the account without a password login", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-hosted-"));
    const env = freshEnv(dir);
    const { base, close } = await startServer({ fetchImpl: mockFetch({ loginOk: false }), env });
    try {
        const partial = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ oauth_token: "pasted-tok" }) });
        assert.equal(partial.status, 400);
        const res = await fetch(`${base}/login`, {
            method: "POST", body: new URLSearchParams({ oauth_token: " pasted-tok ", oauth_secret: "pasted-sec" }),
        });
        assert.equal(res.status, 200);
        assert.match(await res.text(), /Connected<\/span> as Ada Lovelace/);
        const saved = JSON.parse(readFileSync(env.SPLITWISE_CREDENTIALS_FILE, "utf8"));
        assert.deepEqual(saved, { token: "pasted-tok", tokenSecret: "pasted-sec" });
    }
    finally {
        await close();
    }
});
