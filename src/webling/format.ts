import type { Definitions, TypeDefinition, WeblingObject } from "./types.js";

export interface CompactObject {
  id: number;
  type: string;
  label?: string;
  properties: Record<string, unknown>;
  parents?: number[];
  children?: Record<string, number[] | number>;
  /** Linked IDs per link type; long lists are replaced by their count. */
  links?: Record<string, number[] | number>;
  readonly?: boolean;
  lastmodified?: string;
}

export interface CompactOptions {
  /** Only keep these property names (case-insensitive). */
  fields?: string[];
  /** Keep empty values (null, "", [], {}). Default false. */
  keepEmpty?: boolean;
  /** Replace child / link ID lists longer than this with a count. Default 25. */
  maxChildIds?: number;
  /** Property names to leave out unless listed in `fields` (e.g. bank details). */
  hide?: string[];
}

const SENSITIVE_SEMANTICS = new Set(["iban", "bic", "bankaccount"]);
const SENSITIVE_NAME = /\b(iban|bic)\b|sepa|kontoinhaber|kontonummer|bankverbindung|account ?holder/i;

/**
 * Bank / mandate fields that should not reach the model unless explicitly requested.
 * Uses the type definition and, so hiding still works when the definition is unavailable,
 * the property names of the given objects.
 */
export function sensitiveFields(def?: TypeDefinition, objects: WeblingObject[] = []): string[] {
  const names = new Set<string>();
  for (const [name, p] of Object.entries(def?.properties ?? {})) {
    if (SENSITIVE_SEMANTICS.has(String(p.type ?? "").toLowerCase()) || SENSITIVE_NAME.test(name)) names.add(name);
  }
  for (const obj of objects) {
    for (const name of Object.keys(obj.properties ?? {})) if (SENSITIVE_NAME.test(name)) names.add(name);
  }
  return [...names];
}

/** Builds a human-readable label from the type's label fields, e.g. ["Vorname","Name"] → "Fritz Meier". */
export function objectLabel(obj: WeblingObject, def?: TypeDefinition): string | undefined {
  const fields = def?.label?.length ? def.label : ["title", "Name", "name"];
  const parts = fields
    .map((f) => obj.properties[f])
    .filter((v) => v !== null && v !== undefined && v !== "")
    .map((v) => (typeof v === "object" ? JSON.stringify(v) : String(v)));
  if (!parts.length) return undefined;
  const label = parts.join(" ");
  // Number-only labels (debitor → debitorid, entry → amount) are more useful with the title.
  const title = obj.properties.title;
  if (/^-?[\d.,]+$/.test(label) && typeof title === "string" && title) return `${label} – ${title}`;
  return label;
}

function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value as object).length === 0;
  return false;
}

/** File/image/binary metadata → just what an assistant needs. */
function compactValue(value: unknown): unknown {
  if (value && typeof value === "object" && !Array.isArray(value) && "href" in value) {
    const v = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of ["name", "href", "size", "mime", "ext"]) if (v[key] !== undefined && v[key] !== null) out[key] = v[key];
    return out;
  }
  return value;
}

export function linkIds(values: unknown[]): number[] {
  return values
    .map((v) => (typeof v === "number" ? v : v && typeof v === "object" && "id" in v ? Number((v as { id: unknown }).id) : NaN))
    .filter((n) => Number.isFinite(n));
}

export function compactObject(obj: WeblingObject, definitions?: Definitions, options: CompactOptions = {}): CompactObject {
  const def = definitions?.[obj.type];
  const wanted = options.fields?.length ? new Set(options.fields.map((f) => f.toLowerCase())) : undefined;
  const maxChildIds = options.maxChildIds ?? 25;
  const hidden = !wanted && options.hide?.length ? new Set(options.hide) : undefined;

  const properties: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj.properties ?? {})) {
    if (wanted && !wanted.has(key.toLowerCase())) continue;
    if (hidden?.has(key)) continue;
    if (!options.keepEmpty && isEmpty(value)) continue;
    properties[key] = compactValue(value);
  }

  const label = objectLabel(obj, def);
  const out: CompactObject = { id: obj.id, type: obj.type, ...(label ? { label } : {}), properties };
  if (obj.parents?.length) out.parents = obj.parents;

  if (obj.children && !Array.isArray(obj.children)) {
    const children: Record<string, number[] | number> = {};
    for (const [type, ids] of Object.entries(obj.children)) {
      if (!Array.isArray(ids) || ids.length === 0) continue;
      children[type] = ids.length > maxChildIds ? ids.length : ids;
    }
    if (Object.keys(children).length) out.children = children;
  }

  if (obj.links && !Array.isArray(obj.links)) {
    const links: Record<string, number[] | number> = {};
    for (const [type, values] of Object.entries(obj.links)) {
      if (!Array.isArray(values)) continue;
      const ids = linkIds(values);
      if (ids.length) links[type] = ids.length > maxChildIds ? ids.length : ids;
    }
    if (Object.keys(links).length) out.links = links;
  }

  if (obj.readonly) out.readonly = true;
  if (obj.meta?.lastmodified) out.lastmodified = obj.meta.lastmodified;
  return out;
}

/** Quotes a user value for the Webling query language. */
export function quote(value: string | number | boolean): string {
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  // Not documented, but verified against the live API: backslash escapes the next character.
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Wraps a property name in backticks. */
export function prop(name: string): string {
  return `\`${name.replace(/`/g, "")}\``;
}

export function andFilters(...parts: (string | undefined)[]): string | undefined {
  const present = parts.map((p) => p?.trim()).filter((p): p is string => !!p);
  if (!present.length) return undefined;
  if (present.length === 1) return present[0];
  return present.map((p) => (isWrapped(p) ? p : `(${p})`)).join(" AND ");
}

/** True if the whole expression is enclosed in one pair of parentheses, e.g. "(a OR b)" but not "(a) OR (b)". */
function isWrapped(expr: string): boolean {
  if (!expr.startsWith("(") || !expr.endsWith(")")) return false;
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0 && i < expr.length - 1) return false;
  }
  return depth === 0;
}

const MAX_TEXT = 90_000;

/** Serializes a tool result and trims long lists so a single answer never floods the context. */
export function toolText(data: unknown): string {
  const text = JSON.stringify(data, null, 1);
  if (text.length <= MAX_TEXT) return text;
  return `${text.slice(0, MAX_TEXT)}\n… [truncated ${text.length - MAX_TEXT} characters — narrow the filter, use fields=[…] or a smaller per_page]`;
}
