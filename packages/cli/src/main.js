#!/usr/bin/env node
import { loginWithPassword, saveCredentials, SplitwiseClient, SplitwiseError, } from "@splitwise-mcp/core";
import { clientFromEnv, createToolset, toolFailure } from "@splitwise-mcp/server";
// Reads both login fields char by char, switching to the password the moment the
// email's newline arrives — even inside a single pasted chunk — so password
// characters are never echoed to the terminal, including from a combined paste.
function readLoginFields() {
    return new Promise(resolve => {
        const input = process.stdin;
        if (input.isTTY)
            input.setRawMode(true);
        input.resume();
        input.setEncoding("utf8");
        process.stdout.write("Splitwise email: ");
        let stage = "email";
        let email = "";
        let password = "";
        const onData = (chunk) => {
            for (const c of chunk) {
                if (stage === "done")
                    break;
                if (c === "\x03") {
                    process.stdout.write("\n");
                    process.exit(130);
                }
                if (c === "\r" || c === "\n") {
                    if (stage === "email") {
                        stage = "password";
                        process.stdout.write("\nPassword (typed once, stored nowhere): ");
                    }
                    else if (stage === "password") {
                        stage = "done";
                    }
                }
                else if (c === "\x7f" || c === "\b") {
                    if (stage === "email") {
                        email = email.slice(0, -1);
                        process.stdout.write("\b \b");
                    }
                    else
                        password = password.slice(0, -1);
                }
                else if (stage === "email") {
                    email += c;
                    process.stdout.write(c);
                }
                else {
                    password += c;
                }
            }
            if (stage === "done") {
                input.off("data", onData);
                if (input.isTTY)
                    input.setRawMode(false);
                input.pause();
                process.stdout.write("\n");
                resolve({ email: email.trim(), password });
            }
        };
        input.on("data", onData);
    });
}
async function login() {
    const { email, password } = await readLoginFields();
    const credentials = await loginWithPassword(email, password);
    const path = saveCredentials(credentials);
    const me = await new SplitwiseClient({ oauth: credentials }).currentUser();
    console.log(`Logged in as ${me.first_name ?? ""} ${me.last_name ?? ""} (${me.email}).`);
    console.log(`Token saved to ${path} — revoke anytime at https://secure.splitwise.com/account → 'Your apps'.`);
}
async function main([name, raw = "{}", ...extra]) {
    if (name === "login") {
        if (extra.length || raw !== "{}")
            throw new SplitwiseError("INVALID_INPUT", "'splitwise login' takes no arguments.");
        await login();
        return;
    }
    if (!name || name === "--help") {
        console.log("Usage: splitwise login | <tool_name> '[JSON object]'\nSee README for tool names and arguments.");
        return;
    }
    // Only setup_help runs without an account; other tools fail fast on missing credentials.
    const tools = createToolset(name === "setup_help" ? clientFromEnv() : SplitwiseClient.fromEnv());
    if (extra.length || !Object.hasOwn(tools, name)) {
        throw new SplitwiseError("INVALID_INPUT", "Pass one tool name and at most one JSON object. See --help.");
    }
    let args;
    try {
        args = JSON.parse(raw);
    }
    catch {
        throw new SplitwiseError("INVALID_INPUT", "Tool arguments must be valid JSON.");
    }
    const result = await tools[name].invoke(args);
    (result.ok ? console.log : console.error)(JSON.stringify(result, null, 2));
    if (!result.ok)
        process.exitCode = 1;
}
main(process.argv.slice(2)).catch(error => {
    console.error(JSON.stringify(toolFailure(error), null, 2));
    process.exitCode = 1;
});
