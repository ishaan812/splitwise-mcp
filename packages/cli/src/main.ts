#!/usr/bin/env node
import { SplitwiseClient, SplitwiseError } from "@splitwise-mcp/core";
import { createToolset, toolFailure } from "@splitwise-mcp/server";

async function main([name, raw = "{}", ...extra]: string[]) {
  if (!name || name === "--help") {
    console.log("Usage: splitwise <tool_name> '[JSON object]'\nSee README for tool names and arguments.");
    return;
  }
  const tools = createToolset(SplitwiseClient.fromEnv());
  if (extra.length || !Object.hasOwn(tools, name)) {
    throw new SplitwiseError("INVALID_INPUT", "Pass one tool name and at most one JSON object. See --help.");
  }
  let args: unknown;
  try { args = JSON.parse(raw); } catch {
    throw new SplitwiseError("INVALID_INPUT", "Tool arguments must be valid JSON.");
  }
  const result = await tools[name as keyof typeof tools].invoke(args);
  (result.ok ? console.log : console.error)(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

main(process.argv.slice(2)).catch(error => {
  console.error(JSON.stringify(toolFailure(error), null, 2));
  process.exitCode = 1;
});
