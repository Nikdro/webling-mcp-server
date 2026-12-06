import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { WeblingApiError, type WeblingClient } from "../webling/client.js";
import { compactObject, sensitiveFields } from "../webling/format.js";
import type { Definitions, TransactionOperation, WeblingObject, WriteBody } from "../webling/types.js";
import { run, safeDefinitions, typeSchema } from "./common.js";
import { BULK_CONFIRM_THRESHOLD, ConfirmTokens } from "./confirm.js";

export interface WriteToolOptions {
  protectedTypes: string[];
  /** Injected for tests; a fresh random secret per process otherwise. */
  tokens?: ConfirmTokens;
}

const idSchema = z.number().int().positive();
const propertiesSchema = z
  .record(z.string(), z.unknown())
  .describe('Property values by name, e.g. {"Vorname": "Anna", "Ort": "Bern"}. Use null to clear a value. Check names with webling_schema.');
const parentsSchema = z.array(idSchema).describe("Parent object IDs, e.g. the membergroup of a member. Replaces the current parents.");
const linksSchema = z
  .record(z.string(), z.array(idSchema))
  .describe('Linked IDs per link type, e.g. {"member": [504]}. Each given link type is replaced by exactly this list.');

const confirmTokenSchema = z
  .string()
  .max(100)
  .optional()
  .describe("Token from the preview. Omit to get the preview; pass it only after the user agreed.");

const WRITE = { readOnlyHint: false, openWorldHint: false } as const;

const staleToken = () =>
  new WeblingApiError(
    "confirm_token does not match: the data changed since the preview, the request differs from the previewed one, or the server was restarted. Nothing was changed. Call again without confirm_token for a fresh preview and ask the user again.",
    409,
  );

export function registerWriteTools(server: McpServer, client: WeblingClient, options: WriteToolOptions): void {
  const tokens = options.tokens ?? new ConfirmTokens();
  const protectedTypes = new Set(options.protectedTypes.map((t) => t.toLowerCase()));
  const guard = (type: string) => {
    if (protectedTypes.has(type)) {
      throw new WeblingApiError(
        `Writing "${type}" objects is blocked by this server (WEBLING_PROTECTED_TYPES). Change it in the Webling web app instead.`,
        403,
      );
    }
  };

  const show = (obj: WeblingObject, defs: Definitions | undefined) =>
    compactObject(obj, defs, { hide: sensitiveFields(defs?.[obj.type], [obj]) });

  /** Current state of the objects that PUT/DELETE operations address, keyed by url ("member/504"). */
  const loadTargets = async (ops: { method: string; url: string }[]) => {
    const byType = new Map<string, number[]>();
    for (const op of ops) {
      const m = /^([a-z][a-z0-9_]*)\/(\d+)$/.exec(op.url);
      if (op.method !== "POST" && m) byType.set(m[1]!, [...(byType.get(m[1]!) ?? []), Number(m[2])]);
    }
    const targets = new Map<string, WeblingObject>();
    for (const [type, ids] of byType) {
      let objects: WeblingObject[] = [];
      try {
        objects = await client.getMany(type, ids);
      } catch {
        // Only used for labels and the token; Webling itself reports missing objects when applying.
      }
      for (const o of objects) targets.set(`${type}/${o.id}`, o);
    }
    return targets;
  };

  const body = (properties?: Record<string, unknown>, parents?: number[], links?: Record<string, number[]>): WriteBody => ({
    ...(properties ? { properties } : {}),
    ...(parents ? { parents } : {}),
    ...(links ? { links } : {}),
  });

  // ------------------------------------------------------------------ create
  server.registerTool(
    "webling_create",
    {
      title: "Create Webling object",
      description:
        "Creates an object (member, membergroup, calendarevent, comment, …). Most types need `parents` (e.g. a member needs its membergroup ID). Returns the new object. Confirm the data with the user before calling.",
      inputSchema: z.object({
        type: typeSchema,
        properties: propertiesSchema,
        parents: parentsSchema.optional(),
        links: linksSchema.optional(),
      }),
      annotations: { ...WRITE, destructiveHint: false, idempotentHint: false },
    },
    ({ type, properties, parents, links }) =>
      run(async () => {
        guard(type);
        const id = await client.create(type, body(properties, parents, links));
        const defs = await safeDefinitions(client);
        try {
          return { created: true, id, object: show(await client.get(type, id), defs) };
        } catch {
          return { created: true, id, note: "Created, but the new object could not be read back." };
        }
      }),
  );

  // ------------------------------------------------------------------ update
  server.registerTool(
    "webling_update",
    {
      title: "Update Webling object",
      description:
        "Changes an existing object. Only the given properties change; others stay as they are (null clears a value). `parents` and each given link type are replaced as a whole. Returns before/after of the changed properties. Confirm the change with the user before calling.",
      inputSchema: z.object({
        type: typeSchema,
        id: idSchema,
        properties: propertiesSchema.optional(),
        parents: parentsSchema.optional(),
        links: linksSchema.optional(),
      }),
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    },
    ({ type, id, properties, parents, links }) =>
      run(async () => {
        guard(type);
        if (!properties && !parents && !links) throw new WeblingApiError("Nothing to update: give properties, parents or links.", 400);
        const before = await client.get(type, id);
        await client.update(type, id, body(properties, parents, links));
        const after = await client.get(type, id);
        const hidden = new Set(sensitiveFields((await safeDefinitions(client))?.[type], [before, after]));

        // The new value of a bank field came from the caller; the old one is never revealed.
        const changes: Record<string, { before: unknown; after: unknown }> = {};
        for (const name of Object.keys(properties ?? {})) {
          const old = before.properties[name] ?? null;
          changes[name] = {
            before: hidden.has(name) && old !== null && old !== "" ? "[hidden]" : old,
            after: after.properties[name] ?? null,
          };
        }
        return {
          updated: true,
          id,
          type,
          changes,
          ...(parents ? { parents: { before: before.parents ?? [], after: after.parents ?? [] } } : {}),
          ...(links
            ? {
                links: Object.fromEntries(
                  Object.keys(links).map((k) => [k, { before: before.links?.[k] ?? [], after: after.links?.[k] ?? [] }]),
                ),
              }
            : {}),
        };
      }),
  );

  // ------------------------------------------------------------------ delete
  server.registerTool(
    "webling_delete",
    {
      title: "Delete Webling object",
      description:
        "Deletes an object permanently. Two steps: call without `confirm_token` to get a preview and a token, show the preview to the user, and only after their OK call again with that confirm_token. The token is only valid for the previewed state of the object.",
      inputSchema: z.object({
        type: typeSchema,
        id: idSchema,
        confirm_token: confirmTokenSchema,
      }),
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    },
    ({ type, id, confirm_token }) =>
      run(async () => {
        guard(type);
        const [obj, defs] = await Promise.all([client.get(type, id), safeDefinitions(client)]);
        const preview = show(obj, defs);
        if (!confirm_token) {
          return {
            deleted: false,
            would_delete: preview,
            confirm_token: tokens.issue("delete", obj),
            warning:
              "Deleting is permanent and cannot be undone in Webling. Child objects listed under `children` may be deleted or detached too. Show this to the user; only after their OK call again with this confirm_token.",
          };
        }
        if (!tokens.matches(confirm_token, "delete", obj)) throw staleToken();
        await client.delete(type, id);
        return { deleted: true, id, type, label: preview.label };
      }),
  );

  // ------------------------------------------------------------------ transaction
  const operationSchema = z.object({
    method: z.enum(["POST", "PUT", "DELETE"]),
    url: z
      .string()
      .regex(/^[a-z][a-z0-9_]*(\/(\d+|\{\{[A-Za-z0-9_]+\}\}))?$/, 'like "member" (POST) or "member/504" (PUT/DELETE)')
      .describe('Path without /api/1/: "member" to create, "member/504" to update or delete.'),
    body: z
      .object({
        properties: z.record(z.string(), z.unknown()).optional(),
        parents: z.array(z.union([idSchema, z.string()])).optional(),
        links: z.record(z.string(), z.array(z.union([idSchema, z.string()]))).optional(),
      })
      .optional()
      .describe('Same as webling_create/update. Use "{{name}}" to refer to the ID created by an earlier named operation.'),
    name: z.string().regex(/^[A-Za-z0-9_]+$/).optional().describe("Name this operation so later ones can use {{name}}."),
  });

  server.registerTool(
    "webling_transaction",
    {
      title: "Webling transaction",
      description:
        `Runs several create/update/delete operations atomically: either all succeed or nothing is changed. Use it for related changes, e.g. a new group plus its members, or an invoice with its booking entries. Transactions that delete anything or have ${BULK_CONFIRM_THRESHOLD} or more operations are two-step: the first call returns a preview and a confirm_token; show the preview to the user and, after their OK, call again with the same operations and that confirm_token.`,
      inputSchema: z.object({
        operations: z.array(operationSchema).min(1).max(100),
        confirm_token: confirmTokenSchema,
      }),
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: false },
    },
    ({ operations, confirm_token }) =>
      run(async () => {
        for (const [i, op] of operations.entries()) {
          guard(op.url.split("/")[0]!);
          if (op.method === "POST" && op.url.includes("/")) throw new WeblingApiError(`Operation ${i + 1}: POST needs a type only, e.g. "member".`, 400);
          if (op.method !== "POST" && !op.url.includes("/")) throw new WeblingApiError(`Operation ${i + 1}: ${op.method} needs an ID, e.g. "member/504".`, 400);
          if (op.method !== "DELETE" && !op.body) throw new WeblingApiError(`Operation ${i + 1}: ${op.method} needs a body.`, 400);
        }

        const deletes = operations.filter((op) => op.method === "DELETE");
        if (deletes.length || operations.length >= BULK_CONFIRM_THRESHOLD) {
          const targets = await loadTargets(operations);
          // The token covers the exact operations and the current state of every object to be deleted.
          const subject = {
            operations,
            deleting: deletes.map((op) => targets.get(op.url) ?? op.url),
          };
          if (!confirm_token) {
            const defs = await safeDefinitions(client);
            const summary: Record<string, number> = {};
            for (const op of operations) {
              const key = `${op.method} ${op.url.split("/")[0]}`;
              summary[key] = (summary[key] ?? 0) + 1;
            }
            return {
              applied: false,
              summary,
              operations: operations.map((op, i) => {
                const target = targets.get(op.url);
                const fields = [
                  ...Object.keys(op.body?.properties ?? {}),
                  ...(op.body?.parents ? ["parents"] : []),
                  ...Object.keys(op.body?.links ?? {}).map((k) => `links.${k}`),
                ];
                return {
                  operation: i + 1,
                  method: op.method,
                  url: op.url,
                  ...(target ? { label: show(target, defs).label } : {}),
                  ...(fields.length ? { fields } : {}),
                };
              }),
              confirm_token: tokens.issue("transaction", subject),
              warning: deletes.length
                ? `This transaction deletes ${deletes.length} object(s) permanently. Show the preview to the user; only after their OK call again with the same operations and this confirm_token.`
                : `This transaction changes ${operations.length} objects at once. Show the summary to the user; only after their OK call again with the same operations and this confirm_token.`,
            };
          }
          if (!tokens.matches(confirm_token, "transaction", subject)) throw staleToken();
        }

        const results = await client.transaction(operations as TransactionOperation[]);
        return {
          applied: true,
          results: results.map((r, i) => ({
            operation: i + 1,
            ...(r.name ? { name: r.name } : {}),
            method: operations[i]?.method,
            url: operations[i]?.url,
            code: r.code,
            ...(operations[i]?.method === "POST" ? { created_id: r.body } : {}),
          })),
        };
      }),
  );
}
