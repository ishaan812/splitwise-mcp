import { timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SplitwiseError } from "@splitwise-mcp/core";
import { createServer } from "./tools.js";
import type { createToolset } from "./tools.js";

export function createHttpMcpServer(tools: ReturnType<typeof createToolset>, token: string) {
  if (!/^[\x21-\x7e]{24,}$/.test(token)) {
    throw new SplitwiseError("AUTHENTICATION", "Set SPLITWISE_MCP_HTTP_TOKEN to a separate random token of at least 24 characters.");
  }
  const expected = Buffer.from(`Bearer ${token}`);
  return createHttpServer(async (request, response) => {
    if (request.url !== "/mcp") {
      response.writeHead(404).end();
      return;
    }
    const address = response.socket?.localPort;
    if (request.headers.origin !== undefined
      || ![`127.0.0.1:${address}`, `localhost:${address}`].includes(request.headers.host ?? "")) {
      response.writeHead(403).end();
      return;
    }
    const actual = Buffer.from(request.headers.authorization ?? "");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      response.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    const server = createServer(tools);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    response.once("close", () => { void server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(request, response);
    } catch {
      if (!response.headersSent) response.writeHead(500).end();
      else response.end();
    }
  });
}
