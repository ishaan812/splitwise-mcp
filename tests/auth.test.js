import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadCredentials, loginWithPassword, oauth1Authorization, saveCredentials, SplitwiseClient, SplitwiseError, } from "@splitwise-mcp/core";
test("oauth1Authorization emits a complete sorted OAuth header", () => {
    const header = oauth1Authorization("get", "https://example.test/api/v3.0/x?b=2", { b: "2" }, {
        token: "tok", tokenSecret: "toksec",
    });
    assert.match(header, /^OAuth /);
    const parts = Object.fromEntries([...header.matchAll(/(\w+)="([^"]*)"/g)].map(m => [m[1], m[2]]));
    for (const key of ["oauth_consumer_key", "oauth_nonce", "oauth_signature", "oauth_signature_method", "oauth_timestamp", "oauth_version", "oauth_token"]) {
        assert.ok(parts[key], `missing ${key}`);
    }
    assert.equal(parts.oauth_signature_method, "HMAC-SHA1");
    assert.equal(parts.oauth_token, "tok");
    assert.match(decodeURIComponent(parts.oauth_signature), /^[A-Za-z0-9+/]+=*$/);
    // Request params go into the signature, never the header.
    assert.doesNotMatch(header, /\bb="2"/);
});
test("distinct calls produce distinct nonce and signature", () => {
    assert.notEqual(oauth1Authorization("GET", "https://example.test/a", {}), oauth1Authorization("GET", "https://example.test/a", {}));
});
test("loginWithPassword posts form-encoded credentials and returns the token pair", async () => {
    const seen = { url: "", auth: "", body: "" };
    const tokens = await loginWithPassword("a@b.c", "secret", async (url, init) => {
        seen.url = String(url);
        seen.auth = String(new Headers(init?.headers).get("authorization"));
        seen.body = String(init?.body);
        return Response.json({ oauth_token: "T", oauth_secret: "S", user: {} });
    });
    assert.deepEqual(tokens, { token: "T", tokenSecret: "S" });
    assert.equal(seen.url, "https://secure.splitwise.com/api/v3.0/get_direct_access_token");
    assert.match(seen.auth, /^OAuth .*oauth_signature="/);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(seen.body)), { email: "a@b.c", password: "secret" });
});
test("loginWithPassword surfaces bad credentials without echoing the password", async () => {
    await assert.rejects(loginWithPassword("a@b.c", "wrongpw", async () => Response.json({ error: "Invalid email or password" }, { status: 401 })), (error) => {
        assert.ok(error instanceof SplitwiseError);
        assert.equal(error.code, "AUTHENTICATION");
        assert.equal(error.message, "Invalid email or password");
        assert.ok(!JSON.stringify(error.toJSON()).includes("wrongpw"));
        return true;
    });
});
test("loginWithPassword treats a 400 from Splitwise as rejected credentials", async () => {
    // live Splitwise returns HTTP 400 (not 401) for a wrong password
    await assert.rejects(loginWithPassword("a@b.c", "wrongpw", async () => Response.json({ error: "Invalid email or password" }, { status: 400 })), (error) => {
        assert.ok(error instanceof SplitwiseError);
        assert.equal(error.code, "AUTHENTICATION");
        return true;
    });
});
test("credentials round-trip through a 0600 file and reject garbage", () => {
    const dir = mkdtempSync(join(tmpdir(), "swm-"));
    const path = join(dir, "credentials.json");
    saveCredentials({ token: "T", tokenSecret: "S" }, path);
    assert.deepEqual(loadCredentials(path), { token: "T", tokenSecret: "S" });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "not json");
    assert.throws(() => loadCredentials(bad), /Could not parse/);
});
test("client signs OAuth writes with a form-encoded body", async () => {
    const client = new SplitwiseClient({
        oauth: { token: "T", tokenSecret: "S" },
        fetch: async (url, init) => {
            assert.equal(String(url), "https://secure.splitwise.com/api/v3.0/create_comment");
            assert.equal(init?.method, "POST");
            assert.match(String(new Headers(init?.headers).get("authorization")), /^OAuth /);
            assert.equal(new Headers(init?.headers).get("content-type"), "application/x-www-form-urlencoded");
            assert.deepEqual(Object.fromEntries(new URLSearchParams(String(init?.body))), { expense_id: "1", content: "hi" });
            return Response.json({ comment: { id: 5, content: "hi" }, errors: {} });
        },
    });
    assert.equal((await client.addComment(1, "hi")).id, 5);
});
test("fromEnv prefers env tokens, then the file, then an api key", () => {
    const missing = { SPLITWISE_CREDENTIALS_FILE: "/nonexistent/creds.json" };
    const oauth = SplitwiseClient.fromEnv({ ...missing, SPLITWISE_OAUTH_TOKEN: "ET", SPLITWISE_OAUTH_SECRET: "ES" });
    assert.ok(oauth instanceof SplitwiseClient);
    const key = SplitwiseClient.fromEnv({ ...missing, SPLITWISE_API_KEY: "k" });
    assert.ok(key instanceof SplitwiseClient);
    assert.throws(() => SplitwiseClient.fromEnv(missing), /login|SPLITWISE_OAUTH/i);
});
test("formEncode drops undefined and encodes null as an empty string", async () => {
    const { formEncode } = await import("@splitwise-mcp/core");
    assert.deepEqual(formEncode({ a: 1, b: undefined, c: null, d: "x" }), { a: "1", c: "", d: "x" });
});
