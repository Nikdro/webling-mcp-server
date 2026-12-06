import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer } from "../src/server.js";
import { WeblingClient } from "../src/webling/client.js";
import { createFakeWebling, TEST_CONFIG } from "./fake-webling.js";

type Fake = ReturnType<typeof createFakeWebling>;

let fake: Fake;
let client: Client;

async function connect(config = TEST_CONFIG) {
  fake = createFakeWebling();
  const server = createServer(new WeblingClient(config, { fetch: fake.fetch, sleep: async () => {} }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { type: string; text: string }[])[0]!.text;
  return { isError: !!res.isError, text, data: res.isError ? undefined : JSON.parse(text) };
}

beforeEach(() => connect());
afterEach(() => client.close());

describe("MCP server", () => {
  it("lists only read-only tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "webling_account_balances",
      "webling_changes",
      "webling_find_members",
      "webling_get",
      "webling_get_member",
      "webling_info",
      "webling_list_groups",
      "webling_open_invoices",
      "webling_query",
      "webling_schema",
      "webling_upcoming_events",
    ]);
    for (const tool of tools) expect(tool.annotations?.readOnlyHint).toBe(true);
  });

  it("webling_info reports the connection and tolerates a forbidden quota", async () => {
    const { data } = await call("webling_info");
    expect(data.instance).toBe("https://demo.webling.eu");
    expect(data.connected_as).toMatchObject({ type: "apikey" });
    expect(data.config.name).toBe("Testverein");
    expect(data.quota).toMatch(/not available/);
  });

  it("webling_info surfaces a bad API key as a tool error", async () => {
    await client.close();
    await connect({ ...TEST_CONFIG, apiKey: "nope" });
    const res = await call("webling_info");
    expect(res.isError).toBe(true);
    expect(res.text).toContain("401");
  });

  it("webling_schema describes member fields", async () => {
    const { data } = await call("webling_schema", { type: "member" });
    expect(data.label_fields).toEqual(["Vorname", "Name"]);
    expect(data.properties.find((p: { name: string }) => p.name === "Lizenz").values).toEqual(["1.Liga", "2.Liga", "Junior"]);
  });

  it("webling_schema without type lists types and relations", async () => {
    const { data } = await call("webling_schema");
    expect(data.map((t: { type: string }) => t.type)).toEqual(["calendarevent", "debitor", "member", "membergroup"]);
    expect(data[0].children).toEqual(["participant"]);
  });

  it("webling_schema derives fields of built-in types from a sample object", async () => {
    const { data } = await call("webling_schema", { type: "calendarevent" });
    expect(data.properties).toEqual([
      { name: "title", datatype: "text" },
      { name: "begin", datatype: "timestamp" },
      { name: "isAllDay", datatype: "bool" },
      { name: "maxParticipants", datatype: "int" },
    ]);
    expect(data.note).toMatch(/sample/);
  });

  it("webling_query passes filters through and returns compact objects", async () => {
    const { data } = await call("webling_query", { type: "member", filter: '`Lizenz` = "Junior"', per_page: 1, fields: ["Vorname"] });
    const req = fake.requests.find((r) => r.path === "member" && r.query.format === "full")!;
    expect(req.query).toMatchObject({ filter: '`Lizenz` = "Junior"', per_page: "1", format: "full" });
    expect(data.total).toBe(2);
    expect(data.has_more).toBe(true);
    expect(data.objects[0]).toMatchObject({ id: 504, label: "Quentin Moser", properties: { Vorname: "Quentin" } });
    expect(data.objects[0].properties.Name).toBeUndefined();
    expect(data.hidden_fields).toBeUndefined();
  });

  it("hides bank details unless requested explicitly", async () => {
    const all = await call("webling_query", { type: "member" });
    expect(all.data.objects[0].properties.IBAN).toBeUndefined();
    expect(all.data.objects[0].properties.Kontoinhaber).toBeUndefined();
    expect(all.data.hidden_fields.fields).toEqual(["IBAN", "Kontoinhaber"]);
    expect(all.data.has_more).toBe(false);

    const explicit = await call("webling_query", { type: "member", fields: ["IBAN"] });
    expect(explicit.data.objects[0].properties).toEqual({ IBAN: "DE00 1234" });
  });

  it("webling_query ids_only returns ids and roots", async () => {
    const { data } = await call("webling_query", { type: "membergroup", ids_only: true });
    expect(data).toEqual({ type: "membergroup", count: 3, ids: [550, 552, 551], roots: [550] });
  });

  it("rejects invalid type names via schema validation", async () => {
    const res = await call("webling_query", { type: "../apikey" });
    expect(res.isError).toBe(true);
    expect(fake.requests).toHaveLength(0);
  });

  it("webling_get reports missing ids", async () => {
    const { data } = await call("webling_get", { type: "membergroup", ids: [550, 777] });
    expect(data.objects.map((o: { id: number }) => o.id)).toEqual([550]);
    expect(data.not_found).toEqual([777]);
  });

  it("webling_find_members combines search, group and filter", async () => {
    const { data } = await call("webling_find_members", { search: "Moser", group_id: 551, filter: "`Lizenz` = \"Junior\"" });
    expect(data.filter_used).toBe(
      '(`Vorname` CONTAINS "Moser" OR `Name` CONTAINS "Moser" OR `E-Mail` CONTAINS "Moser") AND ' +
        "($parents.$id = 551 OR $ancestors.$id = 551) AND " +
        '(`Lizenz` = "Junior")',
    );
    const req = fake.requests.find((r) => r.path === "member" && r.query.format === "full")!;
    expect(req.query.order).toBe("`Vorname` ASC, `Name` ASC");
    expect(data.members).toHaveLength(2);
    expect(data.total).toBe(2);
  });

  it("webling_get_member resolves groups and invoices", async () => {
    const { data } = await call("webling_get_member", { id: 504 });
    expect(data.member).toMatchObject({ id: 504, label: "Quentin Moser", lastmodified: "2026-11-30 18:00:00" });
    expect(data.member.properties.Firma).toBeUndefined();
    expect(data.member.properties.IBAN).toBeUndefined();
    expect(data.hidden_fields).toEqual(["IBAN", "Kontoinhaber"]);
    expect(data.groups).toEqual([
      { id: 551, title: "Jugend" },
      { id: 552, title: "Vorstand" },
    ]);
    expect(data.invoices).toEqual([
      { id: 883, type: "debitor", label: "17 – Jahresbeitrag 2026", properties: { title: "Jahresbeitrag 2026", debitorid: 17, state: "open", totalamount: 50, remainingamount: 50 }, parents: [10], links: { member: [504] } },
    ]);
  });

  it("webling_get_member returns a tool error for unknown members", async () => {
    const res = await call("webling_get_member", { id: 999 });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Object not found");
  });

  it("webling_list_groups renders the tree sorted by position", async () => {
    const { data } = await call("webling_list_groups");
    expect(data.tree_text).toBe(
      ["- Verein (#550, 0 direct members)", "  - Jugend (#551, 3 direct members)", "  - Vorstand (#552, 1 direct members)"].join("\n"),
    );
    const sub = await call("webling_list_groups", { root_id: 552 });
    expect(sub.data.tree_text).toBe("- Vorstand (#552, 1 direct members)");
  });

  it("webling_changes returns the revision and changes", async () => {
    expect((await call("webling_changes")).data).toEqual({ current_revision: 100 });
    const { data } = await call("webling_changes", { revision: 97 });
    expect(data).toMatchObject({ since_revision: 97, current_revision: 100, changed: { member: [504] } });
  });

  it("serves the query language reference", async () => {
    const res = await client.readResource({ uri: "webling://docs/query-language" });
    expect((res.contents[0] as { text: string }).text).toContain("CONTAINS");
  });
});
