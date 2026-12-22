#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SplitwiseClient, SplitwiseError } from "@splitwise-mcp/core";
import { createHttpMcpServer } from "./http.js";
import { createServer, createToolset, toolFailure } from "./tools.js";

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    console.log("Usage: splitwise-mcp [--stdio | --http]");
    return;
  }
  if (args.length > 1 || (args.length === 1 && !["--http", "--stdio"].includes(args[0]))) {
    throw new SplitwiseError("INVALID_INPUT", "Usage: splitwise-mcp [--stdio | --http]");
  }
  const tools = createToolset(SplitwiseClient.fromEnv());
  if (args[0] !== "--http") {
    await createServer(tools).connect(new StdioServerTransport());
    return;
  }
  const port = Number(process.env.SPLITWISE_MCP_PORT ?? "3217");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SplitwiseError("INVALID_INPUT", "SPLITWISE_MCP_PORT must be an integer from 1 to 65535.");
  }
  const token = process.env.SPLITWISE_MCP_HTTP_TOKEN ?? "";
  if (token && token === process.env.SPLITWISE_API_KEY?.trim()) {
    throw new SplitwiseError("INVALID_INPUT", "Use a different token for local HTTP and for the Splitwise API.");
  }
  const server = createHttpMcpServer(tools, token);
  server.on("error", () => {
    console.error("Could not start the Splitwise MCP HTTP server. Check that the port is available.");
    process.exitCode = 1;
  });
  server.listen(port, "127.0.0.1", () => console.error(`Splitwise MCP listening at http://127.0.0.1:${port}/mcp`));
}

main(process.argv.slice(2)).catch(error => {
  console.error(JSON.stringify(toolFailure(error)));
  process.exitCode = 1;
});
