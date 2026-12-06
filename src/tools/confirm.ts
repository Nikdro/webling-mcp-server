import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** Transactions with at least this many operations need a preview and a confirm_token. */
export const BULK_CONFIRM_THRESHOLD = 10;

/**
 * Confirmation tokens for destructive calls. A preview returns a token signed over exactly what
 * was shown; the real call only goes through with a token that matches the current state.
 * The secret lives in memory only, so tokens die with the server process.
 */
export class ConfirmTokens {
  constructor(private readonly secret: Buffer = randomBytes(32)) {}

  issue(scope: string, subject: unknown): string {
    return createHmac("sha256", this.secret)
      .update(scope)
      .update("\0")
      .update(stableStringify(subject))
      .digest("base64url")
      .slice(0, 22);
  }

  matches(token: string, scope: string, subject: unknown): boolean {
    const expected = Buffer.from(this.issue(scope, subject));
    const given = Buffer.from(token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }
}

/** JSON with sorted object keys, so the same content always signs the same. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
