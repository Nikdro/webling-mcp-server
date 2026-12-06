import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { startHarness } from "./harness.js";

let h: Awaited<ReturnType<typeof startHarness>> | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const WRITE_TOOLS = ["webling_create", "webling_delete", "webling_transaction", "webling_update"];
const writable = () => startHarness({ readOnly: false, protectedTypes: ["apikey", "user", "usergroup"] });

describe("write mode", () => {
  it("is off by default (config and server)", async () => {
    expect(loadConfig({ WEBLING_URL: "x", WEBLING_API_KEY: "k" }).readOnly).toBe(true);
    expect(loadConfig({ WEBLING_URL: "x", WEBLING_API_KEY: "k", WEBLING_READONLY: "false" }).readOnly).toBe(false);
    expect(() => loadConfig({ WEBLING_URL: "x", WEBLING_API_KEY: "k", WEBLING_READONLY: "vielleicht" })).toThrow(/true or false/);

    h = await startHarness();
    const names = (await h.client.listTools()).tools.map((t) => t.name);
    for (const tool of WRITE_TOOLS) expect(names).not.toContain(tool);
  });

  it("registers write tools with honest annotations when enabled", async () => {
    h = await writable();
    const tools = (await h.client.listTools()).tools;
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const tool of WRITE_TOOLS) expect(byName.get(tool)?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("webling_delete")?.annotations?.destructiveHint).toBe(true);
    expect(byName.get("webling_create")?.annotations?.destructiveHint).toBe(false);
  });
});

describe("webling_create", () => {
  it("posts the body and returns the created object", async () => {
    h = await writable();
    const { data } = await h.call("webling_create", { type: "member", properties: { Vorname: "Neu", Name: "Mitglied" }, parents: [551] });
    expect(data).toMatchObject({ created: true, id: 901, object: { id: 901, label: "Neu Mitglied", parents: [551] } });
    const post = h.fake.requests.find((r) => r.method === "POST")!;
    expect(post.path).toBe("member");
    expect(post.headers["content-type"]).toBe("application/json");
    expect(post.body).toEqual({ properties: { Vorname: "Neu", Name: "Mitglied" }, parents: [551] });
  });

  it("reports Webling validation errors", async () => {
    h = await writable();
    const res = await h.call("webling_create", { type: "member", properties: { Vorname: "Ohne Gruppe" } });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("at least one parent");
  });

  it("refuses protected types without calling the API", async () => {
    h = await writable();
    const res = await h.call("webling_create", { type: "apikey", properties: { title: "x", administrator: true } });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("blocked");
    expect(h.fake.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
  });
});

describe("webling_update", () => {
  it("does a partial update and reports before/after", async () => {
    h = await writable();
    const { data } = await h.call("webling_update", { type: "member", id: 504, properties: { Name: "Moser-Neu", Firma: null } });
    expect(data.changes).toEqual({ Name: { before: "Moser", after: "Moser-Neu" }, Firma: { before: null, after: null } });
    const put = h.fake.requests.find((r) => r.method === "PUT")!;
    expect(put.path).toBe("member/504");
    expect(put.body).toEqual({ properties: { Name: "Moser-Neu", Firma: null } });
  });

  it("never reveals the old value of a bank field in the diff", async () => {
    h = await writable();
    const { data } = await h.call("webling_update", { type: "member", id: 504, properties: { IBAN: "DE99", Kontoinhaber: null } });
    expect(data.changes.IBAN).toEqual({ before: "[hidden]", after: "DE99" });
    expect(data.changes.Kontoinhaber).toEqual({ before: "[hidden]", after: null });
  });

  it("requires something to change", async () => {
    h = await writable();
    const res = await h.call("webling_update", { type: "member", id: 504 });
    expect(res.isError).toBe(true);
  });
});

describe("webling_delete", () => {
  it("previews first and deletes only with the token from the preview", async () => {
    h = await writable();
    const preview = await h.call("webling_delete", { type: "member", id: 505 });
    expect(preview.data).toMatchObject({ deleted: false, would_delete: { id: 505, label: "Anna Muster" } });
    expect(preview.data.confirm_token).toMatch(/^[\w-]{22}$/);
    expect(h.fake.requests.filter((r) => r.method === "DELETE")).toHaveLength(0);

    const done = await h.call("webling_delete", { type: "member", id: 505, confirm_token: preview.data.confirm_token });
    expect(done.data).toEqual({ deleted: true, id: 505, type: "member", label: "Anna Muster" });
    expect(h.fake.requests.filter((r) => r.method === "DELETE").map((r) => r.path)).toEqual(["member/505"]);
  });

  it("rejects made-up tokens, tokens of other objects and the old confirm flag", async () => {
    h = await writable();
    const other = await h.call("webling_delete", { type: "member", id: 504 });
    for (const args of [{ confirm_token: "x".repeat(22) }, { confirm_token: other.data.confirm_token }]) {
      const res = await h.call("webling_delete", { type: "member", id: 505, ...args });
      expect(res.isError).toBe(true);
      expect(res.text).toContain("confirm_token does not match");
    }
    const legacy = await h.call("webling_delete", { type: "member", id: 505, confirm: true });
    expect(legacy.data.deleted).toBe(false);
    expect(h.fake.requests.filter((r) => r.method === "DELETE")).toHaveLength(0);
  });

  it("invalidates the token when the object changed after the preview", async () => {
    h = await writable();
    const preview = await h.call("webling_delete", { type: "member", id: 504 });
    await h.call("webling_update", { type: "member", id: 504, properties: { Name: "Geändert" } });
    const res = await h.call("webling_delete", { type: "member", id: 504, confirm_token: preview.data.confirm_token });
    expect(res.isError).toBe(true);
    expect(h.fake.requests.filter((r) => r.method === "DELETE")).toHaveLength(0);
  });
});

describe("webling_transaction", () => {
  it("sends operations as one request and returns created ids", async () => {
    h = await writable();
    const operations = [
      { name: "group", method: "POST", url: "membergroup", body: { properties: { title: "Junioren" }, parents: [550] } },
      { method: "POST", url: "member", body: { properties: { Vorname: "Fritz" }, parents: ["{{group}}"] } },
    ];
    const { data } = await h.call("webling_transaction", { operations });
    expect(data.applied).toBe(true);
    expect(data.results).toEqual([
      { operation: 1, name: "group", method: "POST", url: "membergroup", code: 201, created_id: 901 },
      { operation: 2, method: "POST", url: "member", code: 201, created_id: 902 },
    ]);
    const tx = h.fake.requests.filter((r) => r.path === "transaction");
    expect(tx).toHaveLength(1);
    expect(tx[0]!.body).toEqual(operations);
  });

  it("needs a preview token before deleting", async () => {
    h = await writable();
    const operations = [
      { method: "PUT", url: "member/504", body: { properties: { Name: "X" } } },
      { method: "DELETE", url: "member/505" },
    ];
    const preview = await h.call("webling_transaction", { operations });
    expect(preview.data).toMatchObject({
      applied: false,
      summary: { "PUT member": 1, "DELETE member": 1 },
      operations: [
        { operation: 1, method: "PUT", url: "member/504", label: "Quentin Moser", fields: ["Name"] },
        { operation: 2, method: "DELETE", url: "member/505", label: "Anna Muster" },
      ],
    });
    expect(preview.data.warning).toContain("deletes 1 object");
    expect(h.fake.requests.filter((r) => r.path === "transaction")).toHaveLength(0);

    // Reordered keys are fine, different operations are not.
    const reordered = operations.map((op) => Object.fromEntries(Object.entries(op).reverse()));
    const done = await h.call("webling_transaction", { operations: reordered, confirm_token: preview.data.confirm_token });
    expect(done.data.applied).toBe(true);
    const swapped = await h.call("webling_transaction", {
      operations: [operations[0], { method: "DELETE", url: "member/504" }],
      confirm_token: preview.data.confirm_token,
    });
    expect(swapped.text).toContain("confirm_token does not match");
    expect(h.fake.requests.filter((r) => r.path === "transaction")).toHaveLength(1);
  });

  it("needs a preview token for 10 or more operations, not for fewer", async () => {
    h = await writable();
    const put = (n: number) => Array.from({ length: n }, (_, i) => ({ method: "PUT", url: "member/504", body: { properties: { Name: `N${i}` } } }));
    expect((await h.call("webling_transaction", { operations: put(9) })).data.applied).toBe(true);

    const preview = await h.call("webling_transaction", { operations: put(10) });
    expect(preview.data).toMatchObject({ applied: false, summary: { "PUT member": 10 } });
    expect(preview.data.warning).toContain("changes 10 objects");
    const done = await h.call("webling_transaction", { operations: put(10), confirm_token: preview.data.confirm_token });
    expect(done.data.applied).toBe(true);
    expect(h.fake.requests.filter((r) => r.path === "transaction")).toHaveLength(2);
  });

  it("explains which operation failed and that nothing was applied", async () => {
    h = await writable();
    const res = await h.call("webling_transaction", {
      operations: [
        { name: "ok", method: "POST", url: "member", body: { properties: {}, parents: [551] } },
        { method: "PUT", url: "closedperiod/1", body: { properties: { title: "x" } } },
      ],
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("operation 2 failed: Period is closed; nothing was applied");
  });

  it("validates operations before sending", async () => {
    h = await writable();
    const bad = await h.call("webling_transaction", { operations: [{ method: "PUT", url: "member", body: { properties: {} } }] });
    expect(bad.isError).toBe(true);
    const prot = await h.call("webling_transaction", { operations: [{ method: "DELETE", url: "user/1" }], confirm_token: "x" });
    expect(prot.text).toContain("blocked");
    expect(h.fake.requests.filter((r) => r.path === "transaction")).toHaveLength(0);
  });
});
