import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SplitwiseClient } from "@splitwise-mcp/core";
import { clientFromEnv, createServer, createToolset } from "@splitwise-mcp/server";
import { createHttpMcpServer } from "../packages/mcp/src/http.js";
import { expense, friend, group, me } from "./fixtures.js";
function setup(readOnly = false, created = expense) {
    const calls = [];
    const responses = {
        get_current_user: { user: me },
        get_groups: { groups: [group, { ...group, id: 4, name: "2026" }, { ...group, id: 5, name: "3" }] },
        "get_group/3": { group }, get_friends: { friends: [friend] },
        get_expenses: { expenses: [expense] }, "get_expense/30": { expense },
        create_expense: { expenses: [created], errors: {} }, "update_expense/30": { expenses: [expense] },
        "delete_expense/30": { success: false, errors: { expense: ["already deleted"] } },
        create_comment: { comment: { id: 50, relation_id: 30, content: "Nice" } },
    };
    const client = new SplitwiseClient({ apiKey: "fixture-token", readOnly, fetch: async (input, init) => {
            const url = new URL(String(input));
            const path = url.pathname.replace("/api/v3.0/", "");
            calls.push({ path, query: url.searchParams, method: init?.method, payload: init?.body && Object.fromEntries(new URLSearchParams(String(init.body))) });
            return responses[path] ? Response.json(responses[path]) : Response.json({}, { status: 404 });
        } });
    return { calls, tools: createToolset(client) };
}
const create = { group: "Housemates", description: "Tea", cost: "3.01", currency_code: "usd", split: { method: "equal" } };
const settlement = { from: "me", to: "Grace", amount: "1.25", currency_code: "USD" };
test("create previews group split by name, writes flattened shares and detects duplicates", async () => {
    const { tools, calls } = setup();
    const expectedShares = expense.users;
    const preview = await tools.create_expense.invoke({ ...create, dry_run: true });
    assert.equal(preview.ok, true);
    assert.deepEqual(preview.ok && preview.data.shares, expectedShares);
    assert.ok(calls.every(call => call.method === "GET"));
    const unflagged = await tools.create_expense.invoke(create);
    assert.equal(unflagged.ok && unflagged.data.dry_run, true);
    assert.ok(calls.every(call => call.method === "GET"));
    const result = await tools.create_expense.invoke({ ...create, dry_run: false });
    assert.equal(result.ok, true);
    assert.deepEqual(calls.at(-1)?.payload, {
        group_id: "3", description: "Tea", cost: "3.01", currency_code: "USD",
        users__0__user_id: "11", users__0__paid_share: "3.01", users__0__owed_share: "1.51",
        users__1__user_id: "22", users__1__paid_share: "0.00", users__1__owed_share: "1.50",
    });
    const duplicate = await tools.create_expense.invoke({ ...create, dry_run: false });
    assert.equal(!duplicate.ok && duplicate.error.code, "DUPLICATE_CREATE");
});
test("validate write previews and block all actual writes in read-only mode", async () => {
    const { tools, calls } = setup(true);
    const writes = [
        [tools.create_expense, { ...create, dry_run: false }], [tools.update_expense, { expense_id: 30, description: "Lunch", dry_run: false }],
        [tools.delete_expense, { expense_id: 30, dry_run: false }], [tools.add_comment, { expense_id: 30, content: "Nice", dry_run: false }],
        [tools.settle_up, { ...settlement, dry_run: false }],
    ];
    for (const [tool, input] of writes) {
        const rejected = await tool.invoke(input);
        assert.equal(!rejected.ok && rejected.error.code, "READ_ONLY");
        assert.equal((await tool.invoke({ ...input, dry_run: true })).ok, true);
    }
    assert.ok(calls.every(call => call.method === "GET"));
});
test("equal splits preserve default payers outside the owed participants on create and update", async () => {
    const { tools, calls } = setup();
    const split = { method: "equal", participants: [{ person: "Grace" }] };
    const expected = {
        users__0__user_id: "11", users__0__paid_share: "3.01", users__0__owed_share: "0.00",
        users__1__user_id: "22", users__1__paid_share: "0.00", users__1__owed_share: "3.01",
    };
    assert.equal((await tools.create_expense.invoke({ ...create, split, dry_run: false })).ok, true);
    assert.deepEqual(calls.at(-1)?.payload, {
        group_id: "3", description: "Tea", cost: "3.01", currency_code: "USD", ...expected,
    });
    assert.equal((await tools.update_expense.invoke({ expense_id: 30, split, dry_run: false })).ok, true);
    assert.deepEqual(calls.at(-1)?.payload, expected);
});
test("list_expenses maps date filters and resolves friend, but does not silently combine scopes", async () => {
    const { tools, calls } = setup();
    const result = await tools.list_expenses.invoke({ friend: "grace", limit: 1, offset: 5, dated_after: "2025-01-01" });
    assert.equal(result.ok, true);
    assert.deepEqual(Object.fromEntries(calls.at(-1).query), {
        friend_id: "22", limit: "1", offset: "5", dated_after: "2025-01-01T00:00:00.000Z",
    });
    assert.equal(result.ok && result.data.next_offset, 6);
    assert.equal((await tools.list_expenses.invoke({ group: 0, friend: 22 })).ok, false);
    assert.equal((await tools.list_expenses.invoke({ group: "9007199254740993" })).ok, false);
});
test("digit-only group references prefer a known ID and otherwise resolve by name", async () => {
    const { tools, calls } = setup();
    assert.equal((await tools.list_expenses.invoke({ group: "2026" })).ok, true);
    assert.equal(calls.at(-1)?.query.get("group_id"), "4");
    assert.equal((await tools.list_expenses.invoke({ group: "3" })).ok, true);
    assert.equal(calls.at(-1)?.query.get("group_id"), "3");
});
test("metadata updates are partial and split replacements preserve existing paid amounts unless supplied", async () => {
    const { tools, calls } = setup();
    assert.equal((await tools.update_expense.invoke({ expense_id: 30, description: "Lunch", dry_run: false })).ok, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].payload, { description: "Lunch" });
    assert.equal((await tools.update_expense.invoke({ expense_id: 30, cost: "4.00" })).ok, false);
    const result = await tools.update_expense.invoke({
        expense_id: 30, split: { method: "exact", participants: [{ person: "me", value: "1" }, { person: "Grace Hopper", value: "2.01" }] }, dry_run: false,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(calls.at(-1)?.payload, {
        users__0__user_id: "11", users__0__paid_share: "3.01", users__0__owed_share: "1.00",
        users__1__user_id: "22", users__1__paid_share: "0.00", users__1__owed_share: "2.01",
    });
});
test("settlement previews by default without a write", async () => {
    const { tools, calls } = setup();
    const result = await tools.settle_up.invoke(settlement);
    assert.deepEqual(result.ok && result.data, {
        dry_run: true, group_id: null, from: { id: 11, name: "Ada Lovelace" },
        to: { id: 22, name: "Grace Hopper" }, amount: "1.25", currency_code: "USD", can_write: true,
    });
    assert.ok(calls.every(call => call.method === "GET"));
});
test("settlement posts a payment expense with directional shares and uses the create duplicate guard", async () => {
    const { tools, calls } = setup(false, { ...expense, id: 31, payment: true });
    const args = { ...settlement, from: "Grace", to: "me", group: "Housemates", amount: "2.5", dry_run: false, idempotency_key: "payment-1" };
    const result = await tools.settle_up.invoke(args);
    assert.deepEqual(result.ok && result.data, {
        dry_run: false, expense_id: 31, group_id: 3, from: { id: 22, name: "Grace Hopper" },
        to: { id: 11, name: "Ada Lovelace" }, amount: "2.50", currency_code: "USD", payment: true,
    });
    const duplicate = await tools.settle_up.invoke({ ...args, from: 22, to: 11, group: 3, amount: "2.50" });
    assert.equal(!duplicate.ok && duplicate.error.code, "DUPLICATE_CREATE");
    const conflict = await tools.settle_up.invoke({ ...args, amount: "2.51" });
    assert.equal(!conflict.ok && conflict.error.code, "IDEMPOTENCY_CONFLICT");
    const posts = calls.filter(call => call.method === "POST");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, "create_expense");
    assert.deepEqual(posts[0].payload, {
        group_id: "3", description: "Payment", cost: "2.50", currency_code: "USD", payment: "true",
        users__0__user_id: "11", users__0__paid_share: "0.00", users__0__owed_share: "2.50",
        users__1__user_id: "22", users__1__paid_share: "2.50", users__1__owed_share: "0.00",
    });
});
test("settlement reports an unconfirmed payment with the new expense ID and does not allow an identical retry", async () => {
    const { tools, calls } = setup(false, { ...expense, group_id: null, payment: false });
    const args = { ...settlement, dry_run: false };
    const result = await tools.settle_up.invoke(args);
    assert.equal(!result.ok && result.error.code, "INVALID_RESPONSE");
    assert.deepEqual(!result.ok && result.error.details, { expense_id: 30 });
    const duplicate = await tools.settle_up.invoke({ ...args, group: 0 });
    assert.equal(!duplicate.ok && duplicate.error.code, "DUPLICATE_CREATE");
    const posts = calls.filter(call => call.method === "POST");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].payload.group_id, "0");
});
test("delete reports API rejection even with HTTP 200", async () => {
    const { tools } = setup();
    const deletion = await tools.delete_expense.invoke({ expense_id: 30, dry_run: false });
    assert.equal(!deletion.ok && deletion.error.message, "already deleted");
});
test("MCP lists all capabilities and returns readable and structured results", async () => {
    const { tools } = setup();
    const server = createServer(tools);
    const client = new Client({ name: "fixture", version: "0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
        const { tools: listed } = await client.listTools();
        assert.equal(listed.length, 14);
        assert.match(client.getInstructions() ?? "", /dry_run: false/);
        assert.match(client.getInstructions() ?? "", /setup_help/);
        assert.equal(listed.find(tool => tool.name === "list_expenses")?.inputSchema.properties?.dated_after !== undefined, true);
        assert.equal(listed.find(tool => tool.name === "settle_up")?.annotations?.readOnlyHint, false);
        const result = await client.callTool({ name: "whoami" });
        assert.deepEqual(result.structuredContent, {
            ok: true, summary: "Connected to Splitwise as Ada Lovelace.", data: { id: 11, name: "Ada Lovelace" },
        });
        assert.ok(Array.isArray(result.content));
        assert.deepEqual(result.content[0], { type: "text", text: "Connected to Splitwise as Ada Lovelace." });
        const date = await client.callTool({ name: "list_expenses", arguments: { dated_after: "2025-01-01" } });
        assert.equal(date.isError, false);
        assert.ok(Array.isArray(date.content));
        const [summary, records] = date.content;
        assert.deepEqual(summary, { type: "text", text: "Found 1 expenses." });
        assert.ok(records?.type === "text");
        assert.deepEqual(JSON.parse(records.text), {
            expenses: [expense], next_offset: null,
        });
    }
    finally {
        await client.close();
        await server.close();
    }
});
test("Streamable HTTP requires its own token and accepts SDK clients on loopback", async () => {
    const { tools } = setup();
    const token = "fixture-http-token-for-tests-only";
    const server = createHttpMcpServer(tools, token);
    await new Promise(resolve => { server.listen(0, "127.0.0.1", resolve); });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const url = new URL(`http://127.0.0.1:${addr.port}/mcp`);
    const client = new Client({ name: "fixture", version: "0" });
    const headers = { Authorization: `Bearer ${token}` };
    try {
        assert.equal((await fetch(url, { method: "POST" })).status, 401);
        assert.equal((await fetch(url, { method: "POST", headers: { ...headers, Origin: "https://example.test" } })).status, 403);
        await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
        const result = await client.callTool({ name: "whoami" });
        assert.deepEqual(result.structuredContent, {
            ok: true, summary: "Connected to Splitwise as Ada Lovelace.", data: { id: 11, name: "Ada Lovelace" },
        });
    }
    finally {
        await client.close();
        await new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); });
    }
});
test("setup_help reports a connected account without exposing credentials", async () => {
    const { tools } = setup();
    const result = await tools.setup_help.invoke({});
    assert.equal(result.ok, true);
    assert.equal(result.ok && result.data.connected, true);
    assert.doesNotMatch(JSON.stringify(result), /fixture-token/);
});
test("setup_help returns setup steps when Splitwise rejects the credentials", async () => {
    const client = new SplitwiseClient({ apiKey: "not-connected", fetch: async () => Response.json({ error: "no" }, { status: 401 }) });
    const tools = createToolset(client);
    const result = await tools.setup_help.invoke({});
    assert.equal(result.ok, true);
    const data = result.ok ? result.data : undefined;
    assert.equal(data?.connected, false);
    assert.equal(data?.error_code, "AUTHENTICATION");
    assert.ok(data?.setup.stdio.some(step => step.includes("login")));
    assert.ok(data?.setup.browser.some(step => step.includes("--http")));
    const whoami = await tools.whoami.invoke({});
    assert.equal(!whoami.ok && whoami.error.code, "AUTHENTICATION");
});
test("clientFromEnv loads tools without any credentials so setup_help still works", async () => {
    const tools = createToolset(clientFromEnv({ SPLITWISE_CREDENTIALS_FILE: "/nonexistent/credentials.json" }));
    const result = await tools.setup_help.invoke({});
    assert.equal(result.ok && result.data.connected, false);
});
