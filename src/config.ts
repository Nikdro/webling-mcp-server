export interface WeblingConfig {
  /** Base URL of the Webling instance, e.g. https://meinverein.webling.eu (without /api/1). */
  baseUrl: string;
  apiKey: string;
  /** Maximum requests per minute sent to Webling (client-side throttle). */
  maxRequestsPerMinute: number;
  /** Request timeout in milliseconds. */
  timeoutMs: number;
  /** When true (default), no write tools are registered. */
  readOnly: boolean;
  /** Object types the write tools refuse to touch. */
  protectedTypes: string[];
}

/** Types that control access to Webling itself; never written unless explicitly unlocked. */
export const DEFAULT_PROTECTED_TYPES = ["apikey", "user", "usergroup", "settings", "setting", "domain"];

function bool(value: string | undefined, fallback: boolean, name: string): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  const v = value.trim().toLowerCase();
  if (["1", "true", "yes", "ja", "on"].includes(v)) return true;
  if (["0", "false", "no", "nein", "off"].includes(v)) return false;
  throw new ConfigError(`${name} must be true or false, got "${value}".`);
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

/**
 * Normalizes what users typically paste: "verein.webling.eu", "https://verein.webling.ch/",
 * "https://verein.webling.eu/api/1" → "https://verein.webling.eu".
 */
export function normalizeBaseUrl(input: string): string {
  let url = input.trim();
  if (!url) throw new ConfigError("WEBLING_URL is empty.");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `https://${url}`;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigError(`WEBLING_URL is not a valid URL: ${input}`);
  }
  if (parsed.protocol !== "https:" && !LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new ConfigError(`WEBLING_URL must use https:// (the API key would travel unencrypted): ${input}`);
  }
  const path = parsed.pathname.replace(/\/+$/, "").replace(/\/api(\/1)?$/i, "");
  return `${parsed.protocol}//${parsed.host}${path}`;
}

/** Plain http is only accepted for local test servers. */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function positiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new ConfigError(`${name} must be a positive integer, got "${value}".`);
  return n;
}

/** Settings that are allowed but risky; printed to stderr at startup. */
export function configWarnings(config: WeblingConfig): string[] {
  const warnings: string[] = [];
  if (!config.readOnly && config.protectedTypes.length === 0) {
    warnings.push(
      "WEBLING_PROTECTED_TYPES is empty: write tools may also change API keys, users and permissions. " +
        `Leave the variable unset to keep the default (${DEFAULT_PROTECTED_TYPES.join(",")}).`,
    );
  }
  if (config.baseUrl.startsWith("http:")) warnings.push(`Using plain http (${config.baseUrl}); only meant for local tests.`);
  return warnings;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WeblingConfig {
  const rawUrl = env.WEBLING_URL ?? env.WEBLING_BASE_URL;
  const apiKey = env.WEBLING_API_KEY ?? env.WEBLING_APIKEY;
  const missing: string[] = [];
  if (!rawUrl) missing.push("WEBLING_URL");
  if (!apiKey) missing.push("WEBLING_API_KEY");
  if (missing.length) {
    throw new ConfigError(
      `Missing environment variable(s): ${missing.join(", ")}. ` +
        "Set WEBLING_URL (e.g. https://meinverein.webling.eu) and WEBLING_API_KEY " +
        "(create one in Webling under Administration → API).",
    );
  }
  return {
    baseUrl: normalizeBaseUrl(rawUrl!),
    apiKey: apiKey!.trim(),
    maxRequestsPerMinute: positiveInt(env.WEBLING_MAX_REQUESTS_PER_MINUTE, 120, "WEBLING_MAX_REQUESTS_PER_MINUTE"),
    timeoutMs: positiveInt(env.WEBLING_TIMEOUT_MS, 30_000, "WEBLING_TIMEOUT_MS"),
    readOnly: bool(env.WEBLING_READONLY, true, "WEBLING_READONLY"),
    protectedTypes:
      env.WEBLING_PROTECTED_TYPES !== undefined
        ? env.WEBLING_PROTECTED_TYPES.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean)
        : DEFAULT_PROTECTED_TYPES,
  };
}
