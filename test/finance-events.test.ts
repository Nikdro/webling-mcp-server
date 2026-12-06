import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pickCurrentPeriod } from "../src/tools/finance.js";
import type { WeblingObject } from "../src/webling/types.js";
import { startHarness } from "./harness.js";

let h: Awaited<ReturnType<typeof startHarness>>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-06T12:00:00"));
  h = await startHarness();
});
afterEach(async () => {
  await h.close();
  vi.useRealTimers();
});

describe("webling_open_invoices", () => {
  it("lists open invoices with member names, recipients and overdue days", async () => {
    const { data } = await h.call("webling_open_invoices");
    expect(data.filter_used).toBe('state IN ("open", "partially paid")');
    expect(data.total).toBe(2);
    expect(data.sum_remaining_returned).toBe(90.5);
    expect(data.invoices[0]).toEqual({
      id: 883,
      number: 17,
      title: "Jahresbeitrag 2026",
      date: "2026-01-15",
      duedate: "2026-02-15",
      state: "open",
      total: 50,
      remaining: 50,
      overdue_days: 294,
      members: [{ id: 504, label: "Quentin Moser" }],
    });
    expect(data.invoices[1]).toMatchObject({ number: 18, remaining: 40.5, recipient: "Stadt Musterstadt" });
    expect(data.invoices[1].overdue_days).toBeUndefined();
    const req = h.fake.requests.find((r) => r.path === "debitor" && r.query.format === "full")!;
    expect(req.query.order).toBe("duedate ASC");
  });

  it("filters overdue invoices of one member", async () => {
    const { data } = await h.call("webling_open_invoices", { overdue_only: true, member_id: 504 });
    expect(data.filter_used).toBe('(state IN ("open", "partially paid")) AND (duedate < TODAY()) AND ($links.member.$id = 504)');
    expect(data.invoices.map((i: { id: number }) => i.id)).toEqual([883]);
  });
});

describe("webling_account_balances", () => {
  it("uses the current open period and sums by group type", async () => {
    const { data } = await h.call("webling_account_balances");
    expect(data.period).toMatchObject({ id: 6672, title: "Buchungsperiode 2026", state: "open" });
    expect(data.totals).toEqual({ expense: 1200.5, income: 3000, assets: 5400.25, result_income_minus_expense: 1799.5 });
    expect(data.groups.map((g: { type: string }) => g.type)).toEqual(["assets", "income", "expense"]);
    const expense = data.groups.find((g: { type: string }) => g.type === "expense");
    expect(expense.accounts).toEqual([{ id: 21, title: "Miete", amount: 1200.5, budget: 1500 }]);
    expect(data.all_periods).toHaveLength(2);
  });

  it("can include zero balances and pick another period", async () => {
    const withZero = await h.call("webling_account_balances", { include_zero: true });
    expect(withZero.data.groups.find((g: { type: string }) => g.type === "expense").accounts).toHaveLength(2);
    expect(withZero.data.groups.map((g: { title: string }) => g.title)).toContain("Leere Gruppe");
    const old = await h.call("webling_account_balances", { period_id: 2019 });
    expect(old.data.period.id).toBe(2019);
    expect(old.data.groups).toEqual([]);
    const missing = await h.call("webling_account_balances", { period_id: 1 });
    expect(missing.isError).toBe(true);
  });

  it("pickCurrentPeriod prefers the open period containing today, else the latest", () => {
    const p = (id: number, from: string, to: string, state = "open") => ({ id, type: "period", properties: { from, to, state } }) as WeblingObject;
    expect(pickCurrentPeriod([p(1, "2025-01-01", "2025-12-31"), p(2, "2026-01-01", "2026-12-31")], "2026-06-01")?.id).toBe(2);
    expect(pickCurrentPeriod([p(1, "2025-01-01", "2025-12-31"), p(2, "2024-01-01", "2024-12-31")], "2026-06-01")?.id).toBe(1);
  });
});

describe("webling_upcoming_events", () => {
  it("queries the next 30 days and adds calendar and participants", async () => {
    const { data } = await h.call("webling_upcoming_events", { include_participants: true });
    expect(data.from).toBe("2026-12-06");
    expect(data.to).toBe("2027-01-05");
    const req = h.fake.requests.find((r) => r.path === "calendarevent")!;
    expect(req.query.filter).toBe('(`end` >= "2026-12-06 00:00:00" OR begin >= "2026-12-06 00:00:00") AND (begin <= "2027-01-05 23:59:59")');
    expect(req.query.order).toBe("begin ASC");
    expect(data.events[0]).toMatchObject({ id: 7, label: "GV", calendar: "Vereinskalender", participants: { accepted: 2, declined: 1 } });
  });
});
