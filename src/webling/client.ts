import type { WeblingConfig } from "../config.js";
import type {
  CurrentUser,
  Definitions,
  ListIdsResponse,
  ListOptions,
  ReplicateResponse,
  TransactionOperation,
  TransactionResult,
  WeblingObject,
  WriteBody,
} from "./types.js";

export class WeblingApiError extends Error {
  override name = "WeblingApiError";
  constructor(
    message: string,
    readonly status: number,
    readonly errorType?: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface WeblingClientOptions {
  fetch?: FetchLike;
  /** Injected for tests; resolves after `ms` milliseconds. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Max retries for 429 / 503 / network errors. */
  maxRetries?: number;
  /** How long a fetched /definition stays cached. */
  definitionTtlMs?: number;
}

/** Max IDs per multi-get request (keeps URLs short). */
const MULTI_GET_CHUNK = 50;
/** Object type names are lowercase ASCII in Webling. */
const TYPE_PATTERN = /^[a-z][a-z0-9_]*$/;

export function assertObjectType(type: string): void {
  if (!TYPE_PATTERN.test(type)) {
    throw new WeblingApiError(`Invalid object type "${type}". Use a type name like "member" or "membergroup".`, 400);
  }
}

/**
 * Thin, read-focused client for the Webling REST API (https://<instance>/api/1/).
 * Handles auth, client-side throttling, retries and response normalization.
 */
export class WeblingClient {
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly maxRetries: number;
  private readonly definitionTtlMs: number;
  private readonly requestTimes: number[] = [];
  private definitionCache?: { at: number; value: Promise<Definitions> };

  constructor(
    private readonly config: WeblingConfig,
    options: WeblingClientOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
    this.maxRetries = options.maxRetries ?? 3;
    this.definitionTtlMs = options.definitionTtlMs ?? 5 * 60_000;
  }

  get baseUrl(): string {
    return this.config.baseUrl;
  }

  // ---------------------------------------------------------------- low level

  buildUrl(path: string, query: Record<string, string | number | undefined> = {}): string {
    const url = new URL(`${this.config.baseUrl}/api/1/${path.replace(/^\/+/, "")}`);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  /** Sliding-window throttle so bursts from an agent never hit Webling's 429. */
  private async throttle(): Promise<void> {
    const windowMs = 60_000;
    const limit = this.config.maxRequestsPerMinute;
    for (;;) {
      const now = this.now();
      while (this.requestTimes.length && now - this.requestTimes[0]! >= windowMs) this.requestTimes.shift();
      if (this.requestTimes.length < limit) {
        this.requestTimes.push(now);
        return;
      }
      await this.sleep(windowMs - (now - this.requestTimes[0]!) + 10);
    }
  }

  getJson<T>(path: string, query: Record<string, string | number | undefined> = {}): Promise<T> {
    return this.request<T>("GET", path, query);
  }

  async request<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    query: Record<string, string | number | undefined> = {},
    body?: unknown,
  ): Promise<T> {
    const url = this.buildUrl(path, query);
    const headers: Record<string, string> = { apikey: this.config.apiKey, accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    let attempt = 0;
    for (;;) {
      await this.throttle();
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.config.timeoutMs),
          // fetch would resend the apikey header to wherever a redirect points.
          redirect: "manual",
        });
      } catch (err) {
        // A failed POST may still have been applied; only repeat requests that are safe to repeat.
        if (method !== "POST" && attempt < this.maxRetries) {
          await this.sleep(backoff(attempt++));
          continue;
        }
        const reason = err instanceof Error ? err.message : String(err);
        throw new WeblingApiError(`Could not reach Webling at ${this.config.baseUrl}: ${reason}`, 0);
      }

      if ((response.status === 429 || response.status === 503) && attempt < this.maxRetries) {
        const retryAfter = Number(response.headers.get("retry-after"));
        await this.sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoff(attempt));
        attempt++;
        continue;
      }

      if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect") {
        const location = response.headers.get("location");
        throw new WeblingApiError(
          `Webling at ${this.config.baseUrl} answered with a redirect${location ? ` to ${location}` : ""}. ` +
            "Redirects are not followed so the API key is never sent to another server. Set WEBLING_URL to the final address.",
          response.status,
        );
      }

      const text = await response.text();
      if (!response.ok) throw toApiError(response.status, text);
      if (!text) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new WeblingApiError(`Webling returned a non-JSON response (HTTP ${response.status}).`, response.status);
      }
    }
  }

  // ---------------------------------------------------------------- endpoints

  currentUser(): Promise<CurrentUser> {
    return this.getJson<CurrentUser>("currentuser");
  }

  instanceConfig(): Promise<Record<string, unknown>> {
    return this.getJson("config");
  }

  quota(): Promise<Record<string, unknown>> {
    return this.getJson("quota");
  }

  /** /definition?format=simple, cached. */
  definitions(force = false): Promise<Definitions> {
    const cached = this.definitionCache;
    if (!force && cached && this.now() - cached.at < this.definitionTtlMs) return cached.value;
    const value = this.getJson<Definitions>("definition", { format: "simple" });
    this.definitionCache = { at: this.now(), value };
    value.catch(() => {
      if (this.definitionCache?.value === value) this.definitionCache = undefined;
    });
    return value;
  }

  /** List IDs (plus `roots` for tree types like membergroup). */
  async listIds(type: string, options: ListOptions = {}): Promise<ListIdsResponse> {
    assertObjectType(type);
    const raw = await this.getJson<unknown>(type, listQuery(options));
    if (raw && typeof raw === "object" && !Array.isArray(raw) && Array.isArray((raw as ListIdsResponse).objects)) {
      return raw as ListIdsResponse;
    }
    if (Array.isArray(raw)) return { objects: raw.filter((v): v is number => typeof v === "number") };
    return { objects: [] };
  }

  /** List full objects (format=full). */
  async list(type: string, options: ListOptions = {}): Promise<WeblingObject[]> {
    assertObjectType(type);
    const raw = await this.getJson<unknown>(type, { ...listQuery(options), format: "full" });
    return normalizeObjects(raw, type);
  }

  /** Fetch every page of a list. Stops after `maxObjects` to protect the context window. */
  async listAll(type: string, options: Omit<ListOptions, "page" | "perPage"> = {}, maxObjects = 2000): Promise<WeblingObject[]> {
    const perPage = 250;
    const all: WeblingObject[] = [];
    for (let page = 1; all.length < maxObjects; page++) {
      const batch = await this.list(type, { ...options, page, perPage });
      all.push(...batch);
      if (batch.length < perPage) break;
    }
    return all.slice(0, maxObjects);
  }

  /** Get objects by ID (multi-get, chunked). Order follows `ids`. */
  async getMany(type: string, ids: number[]): Promise<WeblingObject[]> {
    assertObjectType(type);
    const unique = [...new Set(ids)];
    const result: WeblingObject[] = [];
    for (let i = 0; i < unique.length; i += MULTI_GET_CHUNK) {
      const chunk = unique.slice(i, i + MULTI_GET_CHUNK);
      const raw = await this.getJson<unknown>(`${type}/${chunk.join(",")}`);
      const objects = normalizeObjects(raw, type);
      // A single-object response has no "id" field; attach it.
      if (objects.length === 1 && chunk.length === 1 && !objects[0]!.id) objects[0]!.id = chunk[0]!;
      result.push(...objects);
    }
    const byId = new Map(result.map((o) => [o.id, o]));
    return unique.map((id) => byId.get(id)).filter((o): o is WeblingObject => o !== undefined);
  }

  async get(type: string, id: number): Promise<WeblingObject> {
    const [obj] = await this.getMany(type, [id]);
    if (!obj) throw new WeblingApiError(`${type} ${id} not found.`, 404);
    return obj;
  }

  // ---------------------------------------------------------------- writes

  /** POST /{type}; returns the new object's ID. */
  async create(type: string, body: WriteBody): Promise<number> {
    assertObjectType(type);
    const id = await this.request<unknown>("POST", type, {}, body);
    const n = Number(id);
    if (!Number.isFinite(n) || n <= 0) throw new WeblingApiError(`Unexpected response to create ${type}: ${JSON.stringify(id)}`, 500);
    return n;
  }

  /** PUT /{type}/{id}; partial update (omitted properties stay unchanged). */
  async update(type: string, id: number, body: WriteBody): Promise<void> {
    assertObjectType(type);
    await this.request("PUT", `${type}/${id}`, {}, body);
  }

  async delete(type: string, id: number): Promise<void> {
    assertObjectType(type);
    await this.request("DELETE", `${type}/${id}`);
  }

  /** POST /transaction: all operations succeed or none is applied. */
  transaction(operations: TransactionOperation[]): Promise<TransactionResult[]> {
    return this.request<TransactionResult[]>("POST", "transaction", {}, operations);
  }

  /** Current revision (no argument) or changes after a revision. */
  replicate(revision?: number): Promise<ReplicateResponse> {
    return this.getJson<ReplicateResponse>(revision === undefined ? "replicate" : `replicate/${revision}`);
  }
}

function listQuery(options: ListOptions): Record<string, string | number | undefined> {
  return {
    filter: options.filter?.trim() || undefined,
    order: options.order?.trim() || undefined,
    page: options.page,
    per_page: options.perPage,
  };
}

function backoff(attempt: number): number {
  return Math.min(1000 * 2 ** attempt, 15_000);
}

function toApiError(status: number, body: string): WeblingApiError {
  let message = body.trim().slice(0, 500) || `HTTP ${status}`;
  let errorType: string | undefined;
  let details: unknown;
  try {
    let parsed = JSON.parse(body) as { error?: unknown; type?: unknown; details?: unknown };
    // A failed /transaction returns the per-operation results; report the failing one.
    if (Array.isArray(parsed)) {
      const failed = (parsed as TransactionResult[]).findIndex((r) => r && r.code >= 400);
      const entry = (parsed as TransactionResult[])[failed];
      if (entry) {
        const inner = (typeof entry.body === "object" && entry.body ? entry.body : {}) as { error?: unknown };
        parsed = { error: `operation ${failed + 1}${entry.name ? ` (${entry.name})` : ""} failed: ${String(inner.error ?? JSON.stringify(entry.body))}; nothing was applied` };
      }
    }
    if (typeof parsed.error === "string") message = parsed.error;
    if (typeof parsed.type === "string") errorType = parsed.type;
    details = parsed.details;
  } catch {
    /* not JSON */
  }
  // Webling also answers validation errors (e.g. "Invalid enum value") with 403, so only
  // blame permissions when the message is about access or says nothing specific.
  const looksLikePermission = /permission|access|forbidden|denied|not allowed|berechtigung|^HTTP 403$/i.test(message);
  const hint =
    status === 401
      ? " Check WEBLING_API_KEY."
      : status === 403 && errorType === "QuotaExceeded"
        ? " The Webling subscription limit is reached."
        : status === 403 && looksLikePermission
          ? " The API key lacks permission for this data (see Administration → API in Webling)."
          : status === 429
            ? " Rate limit reached; try again in a minute."
            : "";
  return new WeblingApiError(`Webling API error ${status}: ${message}.${hint}`.replace(/\.\./g, "."), status, errorType, details);
}

/** Accepts the different shapes Webling uses (array, single object, {objects:[...]}) and returns objects with ids. */
export function normalizeObjects(raw: unknown, fallbackType: string): WeblingObject[] {
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? Array.isArray((raw as { objects?: unknown }).objects)
        ? ((raw as { objects: unknown[] }).objects)
        : [raw]
      : [];
  return list
    .filter((o): o is Record<string, unknown> => !!o && typeof o === "object")
    .map((o) => ({
      ...(o as unknown as WeblingObject),
      id: Number(o.id ?? 0),
      type: typeof o.type === "string" ? o.type : fallbackType,
      properties: (o.properties as Record<string, unknown>) ?? {},
    }));
}
