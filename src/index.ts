#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { ConfigError, configWarnings, loadConfig } from "./config.js";
import { createServer, SERVER_VERSION } from "./server.js";
import { WeblingClient } from "./webling/client.js";

async function main(): Promise<void> {
  if (process.argv.includes("--version")) {
    console.log(SERVER_VERSION);
    return;
  }
  const config = loadConfig();
  const server = createServer(new WeblingClient(config), {
    readOnly: config.readOnly,
    protectedTypes: config.protectedTypes,
  });
  await server.connect(new StdioServerTransport());
  // stdout belongs to the MCP protocol; log to stderr only.
  console.error(
    `webling-mcp ${SERVER_VERSION} connected to ${config.baseUrl} (${config.readOnly ? "read-only" : "read/write"})`,
  );
  for (const warning of configWarnings(config)) console.error(`webling-mcp WARNING: ${warning}`);
}

main().catch((err) => {
  console.error(err instanceof ConfigError ? `webling-mcp: ${err.message}` : err);
  process.exit(1);
});
