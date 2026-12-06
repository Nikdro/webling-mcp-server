import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createServer, type ServerOptions } from "../src/server.js";
import { WeblingClient } from "../src/webling/client.js";
import { createFakeWebling, TEST_CONFIG } from "./fake-webling.js";

/** Starts the MCP server against a fake Webling API and connects an in-memory MCP client. */
export async function startHarness(options: ServerOptions = {}, config = TEST_CONFIG) {
  const fake = createFakeWebling();
  const server = createServer(new WeblingClient(config, { fetch: fake.fetch, sleep: async () => {} }), options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  async function call(name: string, args: Record<string, unknown> = {}) {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data: any = res.isError ? undefined : JSON.parse(text);
    return { isError: !!res.isError, text, data };
  }

  return { fake, client, call, close: () => client.close() };
}
