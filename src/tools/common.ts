import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { WeblingApiError, type WeblingClient } from "../webling/client.js";
import { compactObject, sensitiveFields, toolText } from "../webling/format.js";
import type { Definitions, WeblingObject } from "../webling/types.js";

export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export const typeSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]*$/, "lowercase Webling object type, e.g. member")
  .describe('Webling object type, e.g. "member", "membergroup", "debitor", "calendarevent", "entry", "account".');

export const fieldsSchema = z
  .array(z.string())
  .max(50)
  .optional()
  .describe("Only return these property names (keeps answers small). Omit for all non-empty properties.");

export const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date as YYYY-MM-DD");

export function ok(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: toolText(data) }] };
}

export function fail(err: unknown): CallToolResult {
  const message =
    err instanceof WeblingApiError || err instanceof Error ? err.message : `Unexpected error: ${String(err)}`;
  return { isError: true, content: [{ type: "text", text: message }] };
}

export async function run(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err);
  }
}

/** Definitions are a nice-to-have for labels; never fail a read because of them. */
export async function safeDefinitions(client: WeblingClient): Promise<Definitions | undefined> {
  try {
    return await client.definitions();
  } catch {
    return undefined;
  }
}

/** Compacts a result list and reports which sensitive fields were left out. */
export function present(type: string, objects: WeblingObject[], defs: Definitions | undefined, fields?: string[]) {
  const hide = sensitiveFields(defs?.[type], objects);
  return {
    objects: objects.map((o) => compactObject(o, defs, { fields, hide })),
    ...(hide.length && !fields?.length
      ? { hidden_fields: { fields: hide, note: "Bank details are hidden by default; request them explicitly via `fields` if needed." } }
      : {}),
  };
}

/** Local date as YYYY-MM-DD. */
export function isoDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
