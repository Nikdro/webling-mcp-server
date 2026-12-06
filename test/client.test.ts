import { describe, expect, it } from "vitest";
import { ConfigError, configWarnings, loadConfig, normalizeBaseUrl } from "../src/config.js";
import { WeblingApiError, WeblingClient } from "../src/webling/client.js";
import { andFilters, compactObject, quote, sensitiveFields } from "../src/webling/format.js";
import { inferDatatype, memberSearchFilter } from "../src/server.js";
import { createFakeWebling, DEFINITIONS, TEST_CONFIG } from "./fake-webling.js";

const noSleep = async () => {};

describe("config", () => {
  it.each([
    ["verein.webling.eu", "https://verein.webling.eu"],
    ["https://verein.webling.ch/", "https://verein.webling.ch"],
    ["https://verein.webling.eu/api/1", "https://verein.webling.eu"],
    ["https://verein.webling.eu/api/1/", "https://verein.webling.eu"],
    ["http://localhost:8080/", "http://localhost:8080"],
    ["http://127.0.0.1:3000", "http://127.0.0.1:3000"],
  ])("normalizes %s", (input, expected) => {
    expect(normalizeBaseUrl(input)).toBe(expected);
  });

  it("refuses plain http for remote hosts", () => {
    expect(() => normalizeBaseUrl("http://verein.webling.eu")).toThrow(/must use https/);
    expect(() => normalizeBaseUrl("ftp://verein.webling.eu")).toThrow(ConfigError);
  });

  it("warns about an empty protected-types list in write mode", () => {
    const writable = loadConfig({ WEBLING_URL: "x.webling.eu", WEBLING_API_KEY: "k", WEBLING_READONLY: "false", WEBLING_PROTECTED_TYPES: "" });
    expect(writable.protectedTypes).toEqual([]);
    expect(configWarnings(writable).join()).toMatch(/WEBLING_PROTECTED_TYPES is empty/);
    expect(configWarnings(loadConfig({ WEBLING_URL: "x.webling.eu", WEBLING_API_KEY: "k", WEBLING_READONLY: "false" }))).toEqual([]);
  });

  it("reports all missing variables", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({})).toThrow(/WEBLING_URL, WEBLING_API_KEY/);
  });

  it("reads optional settings", () => {
    const cfg = loadConfig({ WEBLING_URL: "x.webling.eu", WEBLING_API_KEY: " k ", WEBLING_MAX_REQUESTS_PER_MINUTE: "30" });
    expect(cfg).toMatchObject({ baseUrl: "https://x.webling.eu", apiKey: "k", maxRequestsPerMinute: 30 });
    expect(() => loadConfig({ WEBLING_URL: "x", WEBLING_API_KEY: "k", WEBLING_TIMEOUT_MS: "-1" })).toThrow(/positive integer/);
  });
});

describe("WeblingClient", () => {
  it("sends the API key as header, never in the URL", async () => {
    const fake = createFakeWebling();
    const client = new WeblingClient(TEST_CONFIG, { fetch: fake.fetch });
    await client.currentUser();
    expect(fake.requests[0]!.headers.apikey).toBe("test-key");
    expect(fake.requests[0]!.query.apikey).toBeUndefined();
  });

  it("encodes filter, order and paging", async () => {
    const fake = createFakeWebling();
    const client = new WeblingClient(TEST_CONFIG, { fetch: fake.fetch });
    await client.list("member", { filter: '`Ort` = "Zürich & Bern"', order: "`Name` ASC", page: 2, perPage: 10 });
    expect(fake.requests[0]!.query).toEqual({ filter: '`Ort` = "Zürich & Bern"', order: "`Name` ASC", page: "2", per_page: "10", format: "full" });
  });

  it("adds the id to single-object responses", async () => {
    const client = new WeblingClient(TEST_CONFIG, { fetch: createFakeWebling().fetch });
    const member = await client.get("member", 504);
    expect(member.id).toBe(504);
    expect(member.properties.Vorname).toBe("Quentin");
  });

  it("multi-gets and keeps the requested order", async () => {
    const fake = createFakeWebling();
    const client = new WeblingClient(TEST_CONFIG, { fetch: fake.fetch });
    const groups = await client.getMany("membergroup", [552, 550, 552]);
    expect(groups.map((g) => g.id)).toEqual([552, 550]);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.path).toBe("membergroup/552,550");
  });

  it("chunks large multi-gets", async () => {
    const fake = createFakeWebling();
    const client = new WeblingClient(TEST_CONFIG, { fetch: fake.fetch });
    await client.getMany("membergroup", Array.from({ length: 120 }, (_, i) => i + 1));
    expect(fake.requests).toHaveLength(3);
  });

  it("retries 429 and 503", async () => {
    const fake = createFakeWebling({ failFirst: [429, 503] });
    const client = new WeblingClient(TEST_CONFIG, { fetch: fake.fetch, sleep: noSleep });
    await expect(client.currentUser()).resolves.toMatchObject({ type: "apikey" });
    expect(fake.requests).toHaveLength(3);
  });

  it("gives up after maxRetries", async () => {
    const fake = createFakeWebling({ failFirst: [429, 429, 429] });
    const client = new WeblingClient(TEST_CONFIG, { fetch: fake.fetch, sleep: noSleep, maxRetries: 2 });
    await expect(client.currentUser()).rejects.toMatchObject({ status: 429 });
  });

  it("turns 401 into a helpful error", async () => {
    const client = new WeblingClient({ ...TEST_CONFIG, apiKey: "wrong" }, { fetch: createFakeWebling().fetch });
    const err = await client.currentUser().catch((e) => e);
    expect(err).toBeInstanceOf(WeblingApiError);
    expect(err.status).toBe(401);
    expect(err.message).toContain("Invalid API key");
    expect(err.message).toContain("WEBLING_API_KEY");
  });

  it.each([
    [{ error: "Geschlecht: Invalid enum value: Unbekannt" }, false],
    [{ error: "No permission to write this object" }, true],
    [{ error: "File quota exceeded", type: "QuotaExceeded" }, false],
  ])("only blames permissions for real permission 403s (%j)", async (body, permissionHint) => {
    const fetch = async () => new Response(JSON.stringify(body), { status: 403 });
    const err = await new WeblingClient(TEST_CONFIG, { fetch }).currentUser().catch((e) => e);
    expect(err.message.includes("lacks permission")).toBe(permissionHint);
    expect(err.message).toContain(body.error);
  });

  it("does not follow redirects, so the key never reaches another host", async () => {
    let init: RequestInit | undefined;
    const fetch = async (_url: string, i?: RequestInit) => {
      init = i;
      return new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
    };
    const err = await new WeblingClient(TEST_CONFIG, { fetch }).currentUser().catch((e) => e);
    expect(init?.redirect).toBe("manual");
    expect(err).toBeInstanceOf(WeblingApiError);
    expect(err.message).toContain("redirect to https://evil.example/steal");
  });

  it("rejects malformed object types before calling the API", async () => {
    const fake = createFakeWebling();
    const client = new WeblingClient(TEST_CONFIG, { fetch: fake.fetch });
    await expect(client.list("member/../apikey")).rejects.toThrow(/Invalid object type/);
    expect(fake.requests).toHaveLength(0);
  });

  it("caches definitions", async () => {
    const fake = createFakeWebling();
    const client = new WeblingClient(TEST_CONFIG, { fetch: fake.fetch });
    await client.definitions();
    await client.definitions();
    expect(fake.requests.filter((r) => r.path === "definition")).toHaveLength(1);
  });

  it("throttles to the configured requests per minute", async () => {
    let now = 0;
    const sleeps: number[] = [];
    const client = new WeblingClient(
      { ...TEST_CONFIG, maxRequestsPerMinute: 2 },
      { fetch: createFakeWebling().fetch, now: () => now, sleep: async (ms) => { sleeps.push(ms); now += ms; } },
    );
    await client.currentUser();
    await client.currentUser();
    await client.currentUser();
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(60_000);
  });
});

describe("formatting", () => {
  it("compacts objects: label, no empty values, slim file metadata", () => {
    const out = compactObject(
      { id: 1, type: "member", properties: { Vorname: "A", Name: "B", Firma: null, Bild: { href: "/x", size: 3, dimensions: {} } }, parents: [5], children: {}, links: { debitor: [{ id: 9 }] } },
      DEFINITIONS as never,
    );
    expect(out).toEqual({ id: 1, type: "member", label: "A B", properties: { Vorname: "A", Name: "B", Bild: { href: "/x", size: 3 } }, parents: [5], links: { debitor: [9] } });
  });

  it.each([
    [24, "totalamount", "numeric"],
    [56, "debitorid", "int"],
    ['[{"entryId":9631}]', "invoiceitems", "json"],
    ["[Entwurf] Brief", "title", "text"],
    ["2026-12-06", "duedate", "date"],
    [null, "comment", "unknown"],
  ])("infers datatype of %j (%s) as %s", (value, name, expected) => {
    expect(inferDatatype(value, name)).toBe(expected);
  });

  it("builds a member search filter across name and e-mail fields", () => {
    const filter = memberSearchFilter('Anna "M', DEFINITIONS.member as never);
    expect(filter).toBe(
      '(`Vorname` CONTAINS "Anna" OR `Name` CONTAINS "Anna" OR `E-Mail` CONTAINS "Anna") AND ' +
        '(`Vorname` CONTAINS "\\"M" OR `Name` CONTAINS "\\"M" OR `E-Mail` CONTAINS "\\"M")',
    );
  });

  it.each([
    ["plain", '"plain"'],
    ['say "hi"', '"say \\"hi\\""'],
    ["it's", '"it\'s"'],
    ["C:\\temp\\", '"C:\\\\temp\\\\"'],
    [42, "42"],
  ])("quotes %j for the query language", (value, expected) => {
    expect(quote(value)).toBe(expected);
  });

  it("keeps escaped quotes inside one filter part", () => {
    expect(andFilters('(`Name` = "a\\")")', "x = 1")).toBe('(`Name` = "a\\")") AND (x = 1)');
    expect(andFilters('(`Name` = "a\\"b")', "x = 1")).toBe('(`Name` = "a\\"b") AND (x = 1)');
  });

  it("hides bank fields by name even without a type definition", () => {
    const member = { id: 1, type: "member", properties: { Vorname: "A", IBAN: "DE00", "SEPA-Mandat": "X1", Kontoinhaber: "A" } };
    expect(sensitiveFields(undefined, [member])).toEqual(["IBAN", "SEPA-Mandat", "Kontoinhaber"]);
    expect(compactObject(member, undefined, { hide: sensitiveFields(undefined, [member]) }).properties).toEqual({ Vorname: "A" });
  });
});
