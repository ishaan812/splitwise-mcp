import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SplitwiseClient } from "@splitwise-mcp/core";
import { createServer, createToolset } from "@splitwise-mcp/server";
import { createHttpMcpServer } from "../packages/mcp/src/http.js";
import { expense, friend, group, me } from "./fixtures.js";

function setup(readOnly = false) {
  const calls: { path: string; query: URLSearchParams; method?: string; payload?: unknown }[] = [];
  const responses: Record<string, object> = {
    get_current_user: { user: me }, get_groups: { groups: [group] },
    "get_group/3": { group }, get_friends: { friends: [friend] },
    get_expenses: { expenses: [expense] }, "get_expense/30": { expense },
    create_expense: { expenses: [expense], errors: {} }, "update_expense/30": { expenses: [expense] },
    "delete_expense/30": { success: false, errors: { expense: ["already deleted"] } },
    create_comment: { comment: { id: 50, relation_id: 30, content: "Nice" } },
  };
  const client = new SplitwiseClient({ apiKey: "fixture-token", readOnly, fetch: async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v3.0/", "");
    calls.push({ path, query: url.searchParams, method: init?.method, payload: init?.body && JSON.parse(String(init.body)) });
    return responses[path] ? Response.json(responses[path]) : Response.json({}, { status: 404 });
  } });
  return { calls, tools: createToolset(client) };
}

const create = { group: "Housemates", description: "Tea", cost: "3.01", currency_code: "usd", split: { method: "equal" } };

test("create previews group split by name, writes flattened shares and detects duplicates", async () => {
  const { tools, calls } = setup();
  const expectedShares = expense.users;
  const preview = await tools.create_expense.invoke({ ...create, dry_run: true });
  assert.equal(preview.ok, true);
  assert.deepEqual(preview.ok && (preview.data as { shares: unknown }).shares, expectedShares);
  assert.ok(calls.every(call => call.method === "GET"));
  const result = await tools.create_expense.invoke(create);
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1)?.payload)), {
    group_id: 3, description: "Tea", cost: "3.01", currency_code: "USD",
    users__0__user_id: 11, users__0__paid_share: "3.01", users__0__owed_share: "1.51",
    users__1__user_id: 22, users__1__paid_share: "0.00", users__1__owed_share: "1.50",
  });
  const duplicate = await tools.create_expense.invoke(create);
  assert.equal(!duplicate.ok && duplicate.error.code, "DUPLICATE_CREATE");
});

test("validate write previews and block all actual writes in read-only mode", async () => {
  const { tools, calls } = setup(true);
  const writes = [
    [tools.create_expense, create], [tools.update_expense, { expense_id: 30, description: "Lunch" }],
    [tools.delete_expense, { expense_id: 30 }], [tools.add_comment, { expense_id: 30, content: "Nice" }],
  ] as const;
  for (const [tool, input] of writes) {
    const rejected = await tool.invoke(input);
    assert.equal(!rejected.ok && rejected.error.code, "READ_ONLY");
    assert.equal((await tool.invoke({ ...input, dry_run: true })).ok, true);
  }
  assert.ok(calls.every(call => call.method === "GET"));
});

test("list_expenses maps date filters and resolves friend, but does not silently combine scopes", async () => {
  const { tools, calls } = setup();
  const result = await tools.list_expenses.invoke({ friend: "grace", limit: 1, offset: 5, dated_after: "2025-01-01" });
  assert.equal(result.ok, true);
  assert.deepEqual(Object.fromEntries(calls.at(-1)!.query), {
    friend_id: "22", limit: "1", offset: "5", dated_after: "2025-01-01T00:00:00.000Z",
  });
  assert.equal(result.ok && (result.data as { next_offset: number }).next_offset, 6);
  assert.equal((await tools.list_expenses.invoke({ group: 0, friend: 22 })).ok, false);
  assert.equal((await tools.list_expenses.invoke({ group: "9007199254740993" })).ok, false);
});

test("metadata updates are partial and split replacements preserve existing paid amounts unless supplied", async () => {
  const { tools, calls } = setup();
  assert.equal((await tools.update_expense.invoke({ expense_id: 30, description: "Lunch" })).ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].payload)), { description: "Lunch" });
  assert.equal((await tools.update_expense.invoke({ expense_id: 30, cost: "4.00" })).ok, false);
  const result = await tools.update_expense.invoke({
    expense_id: 30, split: { method: "exact", participants: [{ person: "me", value: "1" }, { person: "Grace Hopper", value: "2.01" }] },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1)?.payload)), {
    users__0__user_id: 11, users__0__paid_share: "3.01", users__0__owed_share: "1.00",
    users__1__user_id: 22, users__1__paid_share: "0.00", users__1__owed_share: "2.01",
  });
});

test("settlement is preview-only, and delete reports API rejection even with HTTP 200", async () => {
  const { tools, calls } = setup();
  const args = { from: "me", to: "Grace", amount: "1.25", currency_code: "USD" };
  const result = await tools.settle_up.invoke(args);
  assert.equal(result.ok && (result.data as { can_write: boolean }).can_write, false);
  const forbidden = await tools.settle_up.invoke({ ...args, dry_run: false });
  assert.equal(!forbidden.ok && forbidden.error.code, "UNSUPPORTED");
  assert.ok(calls.every(call => call.method === "GET"));
  const deletion = await tools.delete_expense.invoke({ expense_id: 30 });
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
    assert.equal(listed.length, 13);
    assert.equal(listed.find(tool => tool.name === "list_expenses")?.inputSchema.properties?.dated_after !== undefined, true);
    const result = await client.callTool({ name: "whoami" });
    assert.deepEqual(result.structuredContent, {
      ok: true, summary: "Connected to Splitwise as Ada Lovelace.", data: { id: 11, name: "Ada Lovelace" },
    });
    assert.deepEqual(result.content, [{ type: "text", text: "Connected to Splitwise as Ada Lovelace." }]);
    const date = await client.callTool({ name: "list_expenses", arguments: { dated_after: "2025-01-01" } });
    assert.equal(date.isError, false);
  } finally {
    await client.close();
    await server.close();
  }
});

test("Streamable HTTP requires its own token and accepts SDK clients on loopback", async () => {
  const { tools } = setup();
  const token = "fixture-http-token-for-tests-only";
  const server = createHttpMcpServer(tools, token);
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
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
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); });
  }
});
