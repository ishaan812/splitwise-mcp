#!/usr/bin/env node
import { createInterface } from "node:readline";
import {
  loginWithPassword, saveCredentials, SplitwiseClient, SplitwiseError,
} from "@splitwise-mcp/core";
import { createToolset, toolFailure } from "@splitwise-mcp/server";

function makePrompter() {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
  const buffered: string[] = [];
  const waiters: ((line: string) => void)[] = [];
  let hidden = false;
  const stream = rl as unknown as { _writeToOutput?: (s: string) => void };
  if (stream._writeToOutput) {
    const write = stream._writeToOutput.bind(stream);
    stream._writeToOutput = (chunk: string) => write(hidden ? "*".repeat(chunk.length) : chunk);
  }
  rl.on("line", line => {
    const take = waiters.shift();
    if (take) take(line); else buffered.push(line);
  });
  return {
    close: () => rl.close(),
    ask(questionText: string, hide = false): Promise<string> {
      process.stdout.write(questionText);
      hidden = hide;
      return new Promise(resolve => {
        const take = (line: string) => { hidden = false; if (hide) process.stdout.write("\n"); resolve(line); };
        const pending = buffered.shift();
        if (pending !== undefined) take(pending); else waiters.push(take);
      });
    },
  };
}

async function login() {
  const prompter = makePrompter();
  const email = await prompter.ask("Splitwise email: ");
  const password = await prompter.ask("Password (typed once, stored nowhere): ", true);
  prompter.close();
  const credentials = await loginWithPassword(email, password);
  const path = saveCredentials(credentials);
  const me = await new SplitwiseClient({ oauth: credentials }).currentUser();
  console.log(`Logged in as ${me.first_name ?? ""} ${me.last_name ?? ""} (${me.email}).`);
  console.log(`Token saved to ${path} — revoke anytime at https://secure.splitwise.com/account → 'Your apps'.`);
}

async function main([name, raw = "{}", ...extra]: string[]) {
  if (name === "login") {
    if (extra.length || raw !== "{}") throw new SplitwiseError("INVALID_INPUT", "'splitwise login' takes no arguments.");
    await login();
    return;
  }
  if (!name || name === "--help") {
    console.log("Usage: splitwise login | <tool_name> '[JSON object]'\nSee README for tool names and arguments.");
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
