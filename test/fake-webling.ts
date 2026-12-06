import type { WeblingConfig } from "../src/config.js";
import type { FetchLike } from "../src/webling/client.js";

export const TEST_CONFIG: WeblingConfig = {
  baseUrl: "https://demo.webling.eu",
  apiKey: "test-key",
  maxRequestsPerMinute: 1000,
  timeoutMs: 5000,
  readOnly: true,
  protectedTypes: ["apikey", "user", "usergroup"],
};

export const DEFINITIONS = {
  member: {
    label: ["Vorname", "Name"],
    ordered: false,
    properties: {
      ID: { id: 236, datatype: "autoincrement", category: 1, order: 0 },
      Vorname: { id: 83, datatype: "text", category: 1, order: 1, type: "firstname" },
      Name: { id: 84, datatype: "text", category: 1, order: 2, type: "lastname" },
      "E-Mail": { id: 90, datatype: "text", category: 1, order: 3 },
      Lizenz: { id: 71, datatype: "enum", category: 1, order: 13, values: ["1.Liga", "2.Liga", "Junior"] },
      Geburtstag: { id: 68, datatype: "date", category: 1, order: 15, type: "birthday" },
      IBAN: { id: 95, datatype: "text", category: 1, order: 16, type: "iban" },
      Kontoinhaber: { id: 96, datatype: "text", category: 1, order: 17 },
    },
    children: {},
    parents: "membergroup",
    links: { debitor: "debitor" },
    categories: { "1": "Mitgliederdaten" },
  },
  membergroup: {
    label: ["title"],
    ordered: true,
    properties: { title: { id: 85, datatype: "text", order: 0 }, position: { id: 86, datatype: "int", order: 1 } },
    children: { member: "member", membergroup: "membergroup" },
    parents: "membergroup",
    links: {},
    categories: [],
  },
  calendarevent: {
    // Built-in types come without a property list in format=simple.
    label: ["title"],
    ordered: false,
    properties: {},
    children: ["participant"],
    parents: "calendar",
    links: { presencelist: "presencelist" },
    categories: [],
  },
  debitor: {
    label: ["debitorid"],
    ordered: false,
    properties: {
      title: { id: 200, datatype: "text", order: 0 },
      state: { id: 201, datatype: "enum", order: 1, values: ["open", "partially paid", "paid", "writeoff"] },
    },
    children: {},
    parents: "periodgroup",
    links: { member: "member" },
    categories: [],
  },
};

export const GROUPS = [
  { type: "membergroup", id: 550, readonly: false, properties: { title: "Verein", position: 0 }, parents: [], children: { membergroup: [551, 552] }, links: {} },
  { type: "membergroup", id: 552, readonly: false, properties: { title: "Vorstand", position: 1 }, parents: [550], children: { member: [504] }, links: {} },
  { type: "membergroup", id: 551, readonly: false, properties: { title: "Jugend", position: 0 }, parents: [550], children: { member: [504, 505, 506] }, links: {} },
];

const MEMBER_504 = {
  type: "member",
  meta: { created: "2026-01-02 10:00:00", lastmodified: "2026-11-30 18:00:00" },
  readonly: false,
  properties: { ID: 12, Vorname: "Quentin", Name: "Moser", "E-Mail": "q@example.org", Firma: null, Lizenz: "Junior", IBAN: "DE00 1234", Kontoinhaber: "Q. Moser", Bild: { href: "/api/1/member/504/image/Bild.png", size: 1234, name: "Bild.png", dimensions: { width: 1, height: 1 } } },
  children: {},
  parents: [551, 552],
  links: { debitor: [883] },
};

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body?: unknown;
}

const PERIODS = [
  { type: "period", id: 2019, properties: { title: "Buchungsperiode 2025", from: "2025-01-01", to: "2025-12-31", state: "closed" }, parents: [238] },
  { type: "period", id: 6672, properties: { title: "Buchungsperiode 2026", from: "2026-01-01", to: "2026-12-31", state: "open" }, parents: [238] },
];
const ACCOUNTGROUPS = [
  { type: "accountgroup", id: 11, properties: { title: "Ausgaben", type: "expense" }, parents: [6672], children: { account: [21, 22] } },
  { type: "accountgroup", id: 12, properties: { title: "Einnahmen", type: "income" }, parents: [6672], children: { account: [23] } },
  { type: "accountgroup", id: 13, properties: { title: "Bank", type: "assets" }, parents: [6672], children: { account: [24] } },
  { type: "accountgroup", id: 14, properties: { title: "Leere Gruppe", type: "income" }, parents: [6672], children: {} },
];
const ACCOUNTS = [
  { type: "account", id: 21, properties: { title: "Miete", amount: 1200.5, budget: 1500, openingentry: 0 }, parents: [11] },
  { type: "account", id: 22, properties: { title: "Porto", amount: 0, budget: null, openingentry: 0 }, parents: [11] },
  { type: "account", id: 23, properties: { title: "Mitgliederbeiträge", amount: 3000, budget: null, openingentry: 0 }, parents: [12] },
  { type: "account", id: 24, properties: { title: "Girokonto", amount: 5400.25, budget: null, openingentry: 4000 }, parents: [13] },
];
const DEBITORS = [
  { type: "debitor", id: 883, properties: { title: "Jahresbeitrag 2026", debitorid: 17, date: "2026-01-15", duedate: "2026-02-15", state: "open", totalamount: 50, remainingamount: 50 }, parents: [6672], links: { member: [504] } },
  { type: "debitor", id: 884, properties: { title: "Zuschuss", debitorid: 18, date: "2026-11-06", duedate: "2099-12-31", state: "partially paid", totalamount: 100, remainingamount: 40.5, address: "Stadt Musterstadt\nJugendamt" }, parents: [6672], links: {} },
];

export interface FakeOptions {
  /** Status codes to return (in order) before answering normally. */
  failFirst?: number[];
}

export function createFakeWebling(options: FakeOptions = {}) {
  const requests: RecordedRequest[] = [];
  const failures = [...(options.failFirst ?? [])];

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const member504 = structuredClone(MEMBER_504);
  const created = new Map<number, Record<string, unknown>>();
  let nextId = 901;

  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {}));
    const path = url.pathname.replace(/^\/api\/1\//, "");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ method, path, query: Object.fromEntries(url.searchParams), headers, body });

    const fail = failures.shift();
    if (fail) return json({ error: "Too many requests" }, fail);
    if (headers.apikey !== "test-key") return json({ error: "Invalid API key" }, 401);

    // ---- writes
    if (method === "POST" && path === "transaction") {
      const ops = body as { method: string; url: string; name?: string }[];
      if (ops.some((op) => op.url.startsWith("closed"))) {
        return json([{ code: 201, body: 950, name: "ok" }, { code: 400, body: { error: "Period is closed" } }], 400);
      }
      return json(ops.map((op) => ({ code: op.method === "POST" ? 201 : 204, body: op.method === "POST" ? nextId++ : null, ...(op.name ? { name: op.name } : {}) })));
    }
    if (method === "POST") {
      if (!body?.parents?.length) return json({ error: "Object needs at least one parent" }, 400);
      const id = nextId++;
      created.set(id, { type: path, properties: body.properties ?? {}, parents: body.parents, children: {}, links: body.links ?? {} });
      return new Response(String(id), { status: 201 });
    }
    if (method === "PUT" && path === "member/504") {
      Object.assign(member504.properties, body.properties ?? {});
      if (body.parents) member504.parents = body.parents;
      return new Response(null, { status: 204 });
    }
    if (method === "DELETE" && /^member\/\d+$/.test(path)) return new Response(null, { status: 204 });
    if (method !== "GET") return json({ error: `No route for ${method} ${path}` }, 404);

    const full = url.searchParams.get("format") === "full";
    const createdMatch = /^[a-z]+\/(\d+)$/.exec(path);
    if (createdMatch && created.has(Number(createdMatch[1]))) return json(created.get(Number(createdMatch[1])));
    const filter = url.searchParams.get("filter") ?? "";
    switch (true) {
      case path === "period":
        return full ? json(PERIODS) : json({ objects: PERIODS.map((p) => p.id) });
      case path === "accountgroup":
        return json(filter.includes("6672") ? ACCOUNTGROUPS : []);
      case path === "account":
        return json(ACCOUNTS.filter((a) => filter.includes(String(a.parents[0]))));
      case path === "debitor": {
        let list = DEBITORS;
        if (filter.includes("duedate < TODAY()")) list = list.filter((d) => d.properties.duedate < "2026-12-06");
        return full ? json(list) : json({ objects: list.map((d) => d.id) });
      }
      case path === "calendar/3":
        return json({ type: "calendar", properties: { title: "Vereinskalender" }, parents: [], children: { calendarevent: [7] }, links: {} });
      case path === "participant":
        return json([
          { type: "participant", id: 70, properties: { state: "accepted" }, parents: [7] },
          { type: "participant", id: 71, properties: { state: "accepted" }, parents: [7] },
          { type: "participant", id: 72, properties: { state: "declined" }, parents: [7] },
        ]);
      case path === "member/505":
        return json({ type: "member", properties: { Vorname: "Anna", Name: "Muster" }, parents: [551], children: {}, links: {} });
      case /^member\/\d+(,\d+)+$/.test(path): {
        const ids = path.split("/")[1]!.split(",").map(Number);
        const known: Record<number, object> = {
          504: { ...member504, id: 504 },
          505: { type: "member", id: 505, properties: { Vorname: "Anna", Name: "Muster" }, parents: [551], children: {}, links: {} },
        };
        return json(ids.map((id) => known[id]).filter(Boolean));
      }
      case path === "currentuser":
        return json({ id: 1789, name: "MCP Test", type: "apikey" });
      case path === "config":
        return json({ name: "Testverein", language: "de", apiEnabled: true });
      case path === "quota":
        return json({ error: "Not allowed" }, 403);
      case path === "definition":
        return json(DEFINITIONS);
      case path === "membergroup":
        return full ? json(GROUPS) : json({ objects: GROUPS.map((g) => g.id), roots: [550] });
      case path === "member": {
        const all = [{ ...member504, id: 504 }, { type: "member", id: 505, properties: { Vorname: "Anna", Name: "Muster", Firma: "" }, parents: [551], children: {}, links: {} }];
        const perPage = Number(url.searchParams.get("per_page") ?? all.length);
        const page = Number(url.searchParams.get("page") ?? 1);
        return full ? json(all.slice((page - 1) * perPage, page * perPage)) : json({ objects: all.map((m) => m.id) });
      }
      case path === "calendarevent":
        return full
          ? json([{ type: "calendarevent", id: 7, properties: { title: "GV", begin: "2026-12-10 19:00:00", isAllDay: false, maxParticipants: 40 }, parents: [3], children: {}, links: {} }])
          : json({ objects: [7] });
      case path === "member/504":
        return json(member504); // single objects come without "id"
      case path === "member/999":
        return json({ error: "Object not found" }, 404);
      case /^membergroup\/[\d,]+$/.test(path): {
        const ids = path.split("/")[1]!.split(",").map(Number);
        const found = GROUPS.filter((g) => ids.includes(g.id));
        return json(found.length === 1 && ids.length === 1 ? { ...found[0], id: undefined } : found);
      }
      case path === "debitor/883":
        return json({ type: "debitor", readonly: false, properties: { title: "Jahresbeitrag 2026", debitorid: 17, state: "open", totalamount: 50, remainingamount: 50, address: "secret" }, parents: [10], children: {}, links: { member: [504] } });      case path === "replicate":
        return json({ revision: 100, version: 1 });
      case path === "replicate/97":
        return json({ revision: 100, objects: { member: [504] }, deleted: [], definitions: [] });
      default:
        return json({ error: `No route for ${path}` }, 404);
    }
  };

  return { fetch, requests };
}
