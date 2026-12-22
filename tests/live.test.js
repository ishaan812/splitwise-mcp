import assert from "node:assert/strict";
import { test } from "node:test";
import { SplitwiseClient } from "@splitwise-mcp/core";
test("live: Splitwise authenticates and returns read data", {
    skip: process.env.SPLITWISE_LIVE_TESTS !== "1",
}, async () => {
    const client = SplitwiseClient.fromEnv();
    assert.ok((await client.currentUser()).id > 0);
    assert.ok(Array.isArray(await client.listGroups()));
    assert.ok(Array.isArray(await client.listCurrencies()));
});
