import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { QUERY_LANGUAGE_DOC, SERVER_INSTRUCTIONS, WRITE_INSTRUCTIONS } from "./docs.js";
import { fieldsSchema, present, READ_ONLY, run, safeDefinitions, typeSchema } from "./tools/common.js";
import { registerEventTools } from "./tools/events.js";
import { registerFinanceTools } from "./tools/finance.js";
import { registerWriteTools } from "./tools/write.js";
import { WeblingApiError, type WeblingClient } from "./webling/client.js";
import { andFilters, compactObject, linkIds, prop, quote, sensitiveFields } from "./webling/format.js";
import type { TypeDefinition, WeblingObject } from "./webling/types.js";

export const SERVER_NAME = "webling-mcp";
export const SERVER_VERSION = "0.3.0";

export interface ServerOptions {
  /** Register no write tools (default true). */
  readOnly?: boolean;
  /** Types the write tools refuse to change. */
  protectedTypes?: string[];
}

export function describeType(type: string, def: TypeDefinition) {
  const properties = Object.entries(def.properties ?? {})
    .sort(([, a], [, b]) => (a.order ?? 0) - (b.order ?? 0))
    .map(([name, p]) => {
      const entry: Record<string, unknown> = { name, datatype: p.datatype };
      if (p.type) entry.semantic = p.type;
      if (p.values?.length) entry.values = p.values;
      return entry;
    });
  // Relations come either as {"member": "member"} or as ["member", ...].
  const keys = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : v && typeof v === "object" ? Object.keys(v) : [];
  return {
    type,
    label_fields: def.label ?? [],
    parents: def.parents && !Array.isArray(def.parents) ? def.parents : Array.isArray(def.parents) && def.parents.length ? def.parents : undefined,
    children: keys(def.children),
    links: keys(def.links),
    properties,
  };
}

/** Best-effort datatype of a property value, for types whose fields /definition does not list. */
export function inferDatatype(value: unknown, name = ""): string {
  if (value === null || value === undefined) return "unknown";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") {
    // Amounts are numeric(2) in Webling even when the sample happens to be a whole number.
    if (/amount|price|budget|rate|betrag|preis/i.test(name)) return "numeric";
    return Number.isInteger(value) ? "int" : "numeric";
  }
  if (typeof value === "string") {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return "date";
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return "timestamp";
    if (/^\s*[[{]/.test(value)) {
      try {
        JSON.parse(value);
        return "json";
      } catch {
        /* plain text */
      }
    }
    return value.length > 255 || value.includes("\n") ? "longtext" : "text";
  }
  if (Array.isArray(value)) return "multienum";
  if (typeof value === "object" && "href" in value) return "file";
  return "json";
}

/** Builds a member search filter: every word must match one of the name / e-mail fields. */
export function memberSearchFilter(search: string, def?: TypeDefinition): string | undefined {
  const words = search
    .split(/\s+/)
    .map((w) => w.trim())
    .filter(Boolean);
  if (!words.length) return undefined;

  const props = def?.properties ?? {};
  const fields = new Set<string>(def?.label?.length ? def.label : ["Vorname", "Name"]);
  for (const [name, p] of Object.entries(props)) {
    const semantic = String(p.type ?? "").toLowerCase();
    if (["firstname", "lastname", "email", "company"].includes(semantic)) fields.add(name);
    else if (/mail/i.test(name) && ["text", "longtext"].includes(p.datatype)) fields.add(name);
  }
  const fieldList = [...fields];

  const clauses = words.map((word) => {
    const ors = fieldList.map((f) => `${prop(f)} CONTAINS ${quote(word)}`);
    if (/^\d+$/.test(word)) ors.push(`$id = ${word}`);
    return ors.length === 1 ? ors[0]! : `(${ors.join(" OR ")})`;
  });
  return clauses.join(" AND ");
}

interface GroupNode {
  id: number;
  title: string;
  members: number;
  subgroups: GroupNode[];
}

export function buildGroupTree(groups: WeblingObject[], rootId?: number): GroupNode[] {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const position = (g: WeblingObject) => Number(g.properties.position ?? 0);
  const title = (g: WeblingObject) => String(g.properties.title ?? `#${g.id}`);
  const sort = (list: WeblingObject[]) =>
    list.sort((a, b) => position(a) - position(b) || title(a).localeCompare(title(b), "de"));

  const toNode = (g: WeblingObject, seen: Set<number>): GroupNode => {
    seen.add(g.id);
    const childIds = (g.children?.membergroup ?? []).filter((id) => byId.has(id) && !seen.has(id));
    return {
      id: g.id,
      title: title(g),
      members: g.children?.member?.length ?? 0,
      subgroups: sort(childIds.map((id) => byId.get(id)!)).map((c) => toNode(c, seen)),
    };
  };

  let roots: WeblingObject[];
  if (rootId !== undefined) {
    const root = byId.get(rootId);
    if (!root) throw new WeblingApiError(`Membergroup ${rootId} not found (or not readable with this API key).`, 404);
    roots = [root];
  } else {
    roots = groups.filter((g) => !(g.parents ?? []).some((p) => byId.has(p)));
  }
  const seen = new Set<number>();
  return sort(roots).map((g) => toNode(g, seen));
}

export function renderGroupTree(nodes: GroupNode[], depth = 0): string {
  return nodes
    .map(
      (n) =>
        `${"  ".repeat(depth)}- ${n.title} (#${n.id}, ${n.members} direct members)` +
        (n.subgroups.length ? `\n${renderGroupTree(n.subgroups, depth + 1)}` : ""),
    )
    .join("\n");
}

const INVOICE_FIELDS = ["debitorid", "title", "date", "duedate", "state", "totalamount", "paidamount", "remainingamount"];

export function createServer(client: WeblingClient, options: ServerOptions = {}): McpServer {
  const readOnly = options.readOnly ?? true;
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: readOnly ? SERVER_INSTRUCTIONS : `${SERVER_INSTRUCTIONS}\n\n${WRITE_INSTRUCTIONS}` },
  );

  // ------------------------------------------------------------------ info
  server.registerTool(
    "webling_info",
    {
      title: "Webling connection info",
      description:
        "Checks the connection and shows which Webling instance and API key are in use, the instance settings and quota. Call this first if something fails.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    () =>
      run(async () => {
        const [user, config, quota] = await Promise.allSettled([
          client.currentUser(),
          client.instanceConfig(),
          client.quota(),
        ]);
        if (user.status === "rejected") throw user.reason;
        return {
          instance: client.baseUrl,
          connected_as: user.value,
          config: config.status === "fulfilled" ? config.value : `not available: ${String(config.reason?.message ?? config.reason)}`,
          quota: quota.status === "fulfilled" ? quota.value : `not available: ${String(quota.reason?.message ?? quota.reason)}`,
        };
      }),
  );

  // ------------------------------------------------------------------ schema
  server.registerTool(
    "webling_schema",
    {
      title: "Webling data model",
      description:
        "Shows the data model of this Webling instance. Without `type`: all object types with their relations. With `type` (e.g. member): every property with datatype and allowed values. Member fields are custom per association, so check them before filtering.",
      inputSchema: z.object({ type: typeSchema.optional() }),
      annotations: READ_ONLY,
    },
    ({ type }) =>
      run(async () => {
        const defs = await client.definitions();
        if (type) {
          const def = defs[type];
          if (!def) throw new WeblingApiError(`Unknown type "${type}". Known types: ${Object.keys(defs).sort().join(", ")}`, 404);
          const described = describeType(type, def);
          if (described.properties.length) return described;
          // /definition only lists custom fields; for built-in types derive field names from one object.
          const [sample] = await client.list(type, { perPage: 1 });
          if (!sample) return { ...described, note: "No field list available and no object of this type is readable with this API key." };
          return {
            ...described,
            properties: Object.entries(sample.properties).map(([name, value]) => ({ name, datatype: inferDatatype(value, name) })),
            note: "Built-in type: fields and datatypes were derived from a sample object.",
          };
        }
        return Object.keys(defs)
          .sort()
          .map((t) => {
            const d = describeType(t, defs[t]!);
            return { type: t, property_count: d.properties.length, label_fields: d.label_fields, parents: d.parents, children: d.children, links: d.links };
          });
      }),
  );

  // ------------------------------------------------------------------ generic query
  server.registerTool(
    "webling_query",
    {
      title: "Query Webling objects",
      description:
        "Lists objects of any type with optional Webling filter and sort order (see resource webling://docs/query-language). " +
        'Examples: type=member filter=`Ort` = "Bern"; type=debitor filter=state = "open" AND duedate < TODAY(); type=calendarevent filter=begin > NOW() order=begin ASC.',
      inputSchema: z.object({
        type: typeSchema,
        filter: z.string().max(4000).optional().describe("Webling filter expression."),
        order: z.string().max(500).optional().describe("Sort order, e.g. `Name` ASC, `Vorname` ASC"),
        page: z.number().int().min(1).default(1),
        per_page: z.number().int().min(1).max(250).default(50),
        fields: fieldsSchema,
        ids_only: z
          .boolean()
          .default(false)
          .describe("Return only matching IDs (cheap; good for counting). Ignores page/per_page and returns all IDs."),
      }),
      annotations: READ_ONLY,
    },
    ({ type, filter, order, page, per_page, fields, ids_only }) =>
      run(async () => {
        if (ids_only) {
          const res = await client.listIds(type, { filter, order });
          return { type, count: res.objects.length, ids: res.objects, ...(res.roots ? { roots: res.roots } : {}) };
        }
        const [objects, defs, all] = await Promise.all([
          client.list(type, { filter, order, page, perPage: per_page }),
          safeDefinitions(client),
          client.listIds(type, { filter }),
        ]);
        const total = all.objects.length;
        return {
          type,
          total,
          page,
          per_page,
          returned: objects.length,
          has_more: (page - 1) * per_page + objects.length < total,
          ...present(type, objects, defs, fields),
        };
      }),
  );

  // ------------------------------------------------------------------ get by id
  server.registerTool(
    "webling_get",
    {
      title: "Get Webling objects by ID",
      description: "Fetches one or more objects of a type by ID, including parents, children and links (as IDs).",
      inputSchema: z.object({
        type: typeSchema,
        ids: z.array(z.number().int().positive()).min(1).max(200),
        fields: fieldsSchema,
      }),
      annotations: READ_ONLY,
    },
    ({ type, ids, fields }) =>
      run(async () => {
        const [objects, defs] = await Promise.all([client.getMany(type, ids), safeDefinitions(client)]);
        const found = new Set(objects.map((o) => o.id));
        const missing = ids.filter((id) => !found.has(id));
        return {
          ...present(type, objects, defs, fields),
          ...(missing.length ? { not_found: missing } : {}),
        };
      }),
  );

  // ------------------------------------------------------------------ members
  server.registerTool(
    "webling_find_members",
    {
      title: "Find members",
      description:
        "Searches members by name / e-mail (every word must match), optionally restricted to a member group (including its subgroups) and an extra Webling filter.",
      inputSchema: z.object({
        search: z.string().max(200).optional().describe('Free text, e.g. "Anna Müller" or "mueller@". A number also matches the member ID.'),
        group_id: z.number().int().positive().optional().describe("Only members in this membergroup (see webling_list_groups)."),
        include_subgroups: z.boolean().default(true),
        filter: z.string().max(4000).optional().describe('Additional Webling filter, e.g. `Ort` = "Bern"'),
        order: z.string().max(500).optional().describe("Sort order; default is by label (name)."),
        fields: fieldsSchema,
        limit: z.number().int().min(1).max(250).default(25),
        page: z.number().int().min(1).default(1),
      }),
      annotations: READ_ONLY,
    },
    ({ search, group_id, include_subgroups, filter, order, fields, limit, page }) =>
      run(async () => {
        const defs = await safeDefinitions(client);
        const memberDef = defs?.member;
        const groupFilter =
          group_id === undefined
            ? undefined
            : include_subgroups
              ? `$parents.$id = ${group_id} OR $ancestors.$id = ${group_id}`
              : `$parents.$id = ${group_id}`;
        const combined = andFilters(search ? memberSearchFilter(search, memberDef) : undefined, groupFilter, filter);
        const sortOrder =
          order ?? (memberDef?.label?.length ? memberDef.label.map((f) => `${prop(f)} ASC`).join(", ") : "$label ASC");
        const [members, all] = await Promise.all([
          client.list("member", { filter: combined, order: sortOrder, page, perPage: limit }),
          client.listIds("member", { filter: combined }),
        ]);
        const { objects, ...rest } = present("member", members, defs, fields);
        return {
          filter_used: combined ?? null,
          total: all.objects.length,
          page,
          returned: members.length,
          has_more: (page - 1) * limit + members.length < all.objects.length,
          members: objects,
          ...rest,
        };
      }),
  );

  server.registerTool(
    "webling_get_member",
    {
      title: "Member details",
      description: "Full details of one member, with the names of the member's groups and an overview of the member's invoices (debitors).",
      inputSchema: z.object({
        id: z.number().int().positive(),
        include_invoices: z.boolean().default(true),
      }),
      annotations: READ_ONLY,
    },
    ({ id, include_invoices }) =>
      run(async () => {
        const [member, defs] = await Promise.all([client.get("member", id), safeDefinitions(client)]);
        const hide = sensitiveFields(defs?.member, [member]);
        const compact = compactObject(member, defs, { hide });
        const groupIds = member.parents ?? [];
        const groups = groupIds.length ? await client.getMany("membergroup", groupIds) : [];
        const debitorIds = linkIds(member.links?.debitor ?? []);
        const invoices =
          include_invoices && debitorIds.length
            ? (await client.getMany("debitor", debitorIds.slice(-50))).map((d) => compactObject(d, defs, { fields: INVOICE_FIELDS }))
            : undefined;
        return {
          member: compact,
          ...(hide.length ? { hidden_fields: hide } : {}),
          groups: groups.map((g) => ({ id: g.id, title: g.properties.title })),
          ...(invoices ? { invoices, ...(debitorIds.length > 50 ? { invoices_note: `showing last 50 of ${debitorIds.length}` } : {}) } : {}),
        };
      }),
  );

  server.registerTool(
    "webling_list_groups",
    {
      title: "Member group tree",
      description: "Shows the member groups as a tree with IDs and the number of direct members in each group.",
      inputSchema: z.object({
        root_id: z.number().int().positive().optional().describe("Only show this group and its subgroups."),
      }),
      annotations: READ_ONLY,
    },
    ({ root_id }) =>
      run(async () => {
        const groups = await client.listAll("membergroup");
        const tree = buildGroupTree(groups, root_id);
        return { group_count: groups.length, tree_text: renderGroupTree(tree), tree };
      }),
  );

  // ------------------------------------------------------------------ changes
  server.registerTool(
    "webling_changes",
    {
      title: "Changes since revision",
      description:
        "Without `revision`: returns the current revision number. With `revision`: lists IDs of objects (by type) changed or deleted since then. Useful to answer 'what changed since last time?'.",
      inputSchema: z.object({ revision: z.number().int().min(0).optional() }),
      annotations: READ_ONLY,
    },
    ({ revision }) =>
      run(async () => {
        const res = await client.replicate(revision);
        if (revision === undefined) return { current_revision: res.revision };
        if (res.revision === -1) {
          return { current_revision: -1, note: "Full reload required (API key permissions changed or Webling was upgraded)." };
        }
        return {
          since_revision: revision,
          current_revision: res.revision,
          changed: res.objects ?? {},
          deleted: res.deleted ?? [],
          definitions_changed: res.definitions ?? [],
        };
      }),
  );

  registerFinanceTools(server, client);
  registerEventTools(server, client);
  if (!readOnly) registerWriteTools(server, client, { protectedTypes: options.protectedTypes ?? [] });

  // ------------------------------------------------------------------ resources
  server.registerResource(
    "query-language",
    "webling://docs/query-language",
    { title: "Webling query language", description: "Syntax reference for filter and order expressions.", mimeType: "text/markdown" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: QUERY_LANGUAGE_DOC }] }),
  );

  server.registerResource(
    "definition",
    "webling://definition",
    { title: "Webling data model", description: "Raw /definition (format=simple) of this instance.", mimeType: "application/json" },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await client.definitions(), null, 1) }],
    }),
  );

  return server;
}
