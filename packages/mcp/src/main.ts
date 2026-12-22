#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SplitwiseClient, SplitwiseError } from "@splitwise-mcp/core";
import { createHostedServer, loadOrCreateHttpToken } from "./http.js";
import { createServer, createToolset, toolFailure } from "./tools.js";

// Without an account the server still starts, so an agent can call setup_help
// and walk the user through connecting; every Splitwise call reports AUTHENTICATION.
function stdioClient(): SplitwiseClient {
  try {
    return SplitwiseClient.fromEnv();
  } catch (error) {
    if (!(error instanceof SplitwiseError) || error.code !== "AUTHENTICATION") throw error;
    return new SplitwiseClient({
      apiKey: "not-connected",
      fetch: async () => Response.json({ error: "No Splitwise account is connected. Call setup_help for steps." }, { status: 401 }),
    });
  }
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    console.log("Usage: splitwise-mcp [--stdio | --http]");
    return;
  }
  if (args.length > 1 || (args.length === 1 && !["--http", "--stdio"].includes(args[0]))) {
    throw new SplitwiseError("INVALID_INPUT", "Usage: splitwise-mcp [--stdio | --http]");
  }
  if (args[0] !== "--http") {
    await createServer(createToolset(stdioClient())).connect(new StdioServerTransport());
    return;
  }
  const port = Number(process.env.SPLITWISE_MCP_PORT ?? "3217");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SplitwiseError("INVALID_INPUT", "SPLITWISE_MCP_PORT must be an integer from 1 to 65535.");
  }
  const host = process.env.SPLITWISE_MCP_HOST ?? "127.0.0.1";
  if (process.env.SPLITWISE_MCP_HTTP_TOKEN && process.env.SPLITWISE_MCP_HTTP_TOKEN === process.env.SPLITWISE_API_KEY?.trim()) {
    throw new SplitwiseError("INVALID_INPUT", "Use a different token for local HTTP and for the Splitwise API.");
  }
  const token = loadOrCreateHttpToken();
  const server = createHostedServer({ token, hostname: host });
  server.on("error", () => {
    console.error("Could not start the Splitwise MCP HTTP server. Check that the port is available.");
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    const shown = host === "0.0.0.0" ? "<this-machine>" : host;
    console.error(`Login UI:  http://${shown}:${port}/`);
    console.error(`MCP:       http://${shown}:${port}/mcp  (Bearer token in ~/.config/splitwise-mcp/http-token)`);
    if (host !== "127.0.0.1" && host !== "localhost") {
      console.error("WARNING: listening beyond loopback. Anyone who reaches this port can attempt logins; the bearer token protects /mcp. Prefer a private network or SSH tunnel — there is no TLS.");
    }
  });
}

main(process.argv.slice(2)).catch(error => {
  console.error(JSON.stringify(toolFailure(error)));
  process.exitCode = 1;
});
