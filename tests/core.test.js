import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveGroup, resolvePerson, responseError, SplitwiseClient, SplitwiseError, splitExpense } from "@splitwise-mcp/core";
import { expense, friend, group, me } from "./fixtures.js";
test("equal and weighted rounding allocate every cent, breaking ties by user ID", () => {
    const paid = { user_id: 22, paid: "0.03" };
    assert.deepEqual(splitExpense("0.03", "equal", [paid, { user_id: 11 }]).map(p => p.owed_share), ["0.01", "0.02"]);
    assert.deepEqual(splitExpense("0.03", "shares", [
        { ...paid, value: "1" }, { user_id: 11, value: "2" }, { user_id: 7, value: "0" },
    ]).map(p => p.owed_share), ["0.01", "0.02", "0.00"]);
    assert.deepEqual(splitExpense("0.03", "percent", [
        { ...paid, value: "66.666666" }, { user_id: 11, value: "33.333334" },
    ]).map(p => p.owed_share), ["0.02", "0.01"]);
});
test("exact splits validate both totals and use decimal math beyond JS number precision", () => {
    assert.deepEqual(splitExpense("9007199254740993.01", "exact", [
        { user_id: 11, paid: "9007199254740993.01", value: "9007199254740993.00" },
        { user_id: 22, value: "0.01" },
    ]).map(p => p.owed_share), ["9007199254740993.00", "0.01"]);
    assert.throws(() => splitExpense("1", "exact", [{ user_id: 11, paid: "1", value: "0.99" }]), /Exact amounts/);
    assert.throws(() => splitExpense("1", "equal", [{ user_id: 11 }]), /Paid amounts/);
    assert.throws(() => splitExpense("1", "percent", [{ user_id: 11, paid: "1", value: "99.99" }]), /sum to 100/);
});
test("resolve names, normalize spaces and case, and return disambiguation candidates", () => {
    assert.equal(resolvePerson(" ADA  lovelace ", [me, friend]).id, 11);
    assert.equal(resolvePerson("Grace", [me, friend]).id, 22);
    assert.equal(resolveGroup("housemates", [group]).id, 3);
    assert.throws(() => resolvePerson("Grace", [friend, { id: 33, first_name: "Grace", last_name: "Jones" }]), (error) => {
        assert.ok(error instanceof SplitwiseError);
        assert.equal(error.code, "AMBIGUOUS_NAME");
        assert.deepEqual(error.context.details, { matches: [{ id: 22, name: "Grace Hopper" }, { id: 33, name: "Grace Jones" }] });
        return true;
    });
});
test("normalize errors in 200 bodies, including subscription limits, without treating empty errors as failures", () => {
    assert.equal(responseError(200, { errors: { base: [] } }), undefined);
    assert.equal(responseError(200, { success: false })?.code, "API_ERROR");
    assert.equal(responseError(200, { errors: { cost: ["must be positive"] } })?.message, "must be positive");
    assert.equal(responseError(200, { errors: { base: ["Daily expense limit reached. Upgrade to Splitwise Pro."] } })?.code, "DAILY_EXPENSE_LIMIT");
    assert.equal(responseError(403, { errors: ["This requires a Splitwise Pro subscription."] })?.code, "PRO_REQUIRED");
    assert.equal(responseError(401, {})?.code, "AUTHENTICATION");
});
test("429 backoff honors seconds and date Retry-After values and preserves Bearer authentication", async () => {
    const waits = [];
    const now = Date.parse("2025-01-01T00:00:00Z");
    const replies = ["1", new Date(now + 3000).toUTCString()];
    const client = new SplitwiseClient({
        apiKey: "fixture-token", now: () => now, sleep: async (ms) => { waits.push(ms); },
        fetch: async (url, init) => {
            assert.equal(String(url), "https://secure.splitwise.com/api/v3.0/get_current_user");
            assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-token");
            return replies.length
                ? new Response("Too many requests", { status: 429, headers: { "Retry-After": replies.shift() } })
                : Response.json({ user: me });
        },
    });
    assert.equal((await client.currentUser()).id, me.id);
    assert.deepEqual(waits, [1000, 3000]);
});
test("do not retry long Retry-After or daily limits; cap fallback 429 retries", async () => {
    const waits = [];
    let response = () => new Response("", { status: 429, headers: { "Retry-After": "3600" } });
    const client = new SplitwiseClient({
        apiKey: "fixture-token", sleep: async (ms) => { waits.push(ms); }, fetch: async () => response(),
    });
    await assert.rejects(client.currentUser(), { code: "RATE_LIMITED", context: { status: 429, details: undefined, retry_after_seconds: 3600 } });
    response = () => Response.json({ errors: ["Daily expense limit reached"] }, { status: 429 });
    await assert.rejects(client.currentUser(), { code: "DAILY_EXPENSE_LIMIT" });
    assert.deepEqual(waits, []);
    response = () => new Response("", { status: 429 });
    await assert.rejects(client.currentUser(), { code: "RATE_LIMITED" });
    assert.deepEqual(waits, [500, 1000]);
});
test("guard identical concurrent/recent creates and conflicting idempotency keys", async () => {
    let release;
    let calls = 0;
    const client = new SplitwiseClient({ apiKey: "fixture-token", fetch: async () => {
            calls++;
            await new Promise(resolve => { release = resolve; });
            return Response.json({ expenses: [expense], errors: {} });
        } });
    const payload = { group_id: 3, cost: "3.01", description: "Tea" };
    const created = client.createExpense(payload, "one");
    await assert.rejects(client.createExpense(payload, "two"), { code: "DUPLICATE_CREATE" });
    await assert.rejects(client.createExpense({ ...payload, description: "Other" }, "one"), { code: "IDEMPOTENCY_CONFLICT" });
    release();
    assert.equal((await created).id, 30);
    await assert.rejects(client.createExpense(payload), { code: "DUPLICATE_CREATE" });
    assert.equal(calls, 1);
});
test("do not retry an uncertain create, but permit correcting a rejected create", async () => {
    let calls = 0;
    const client = new SplitwiseClient({ apiKey: "fixture-token", fetch: async () => {
            if (++calls === 1)
                return Response.json({ errors: { base: ["Try later"] }, expenses: [] });
            throw new TypeError("offline");
        } });
    const payload = { group_id: 3, cost: "3.01", description: "Tea" };
    await assert.rejects(client.createExpense(payload), { code: "API_ERROR" });
    await assert.rejects(client.createExpense(payload), { code: "NETWORK_ERROR" });
    await assert.rejects(client.createExpense(payload), { code: "DUPLICATE_CREATE" });
    assert.equal(calls, 2);
});
test("duplicate guard fingerprints match the wire representation for null keys", async () => {
    const client = new SplitwiseClient({ apiKey: "fixture-token", fetch: async () => Response.json({ expenses: [expense], errors: {} }) });
    const base = { group_id: 3, cost: "3.01", description: "Tea" };
    await client.createExpense({ ...base, details: null });
    // null and empty string encode identically on the wire, so they are duplicates;
    // omitting the key is a different wire request and may be retried.
    await assert.rejects(client.createExpense({ ...base, details: "" }), { code: "DUPLICATE_CREATE" });
    assert.equal((await client.createExpense(base)).id, 30);
});
