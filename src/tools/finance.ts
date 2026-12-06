import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { WeblingApiError, type WeblingClient } from "../webling/client.js";
import { andFilters, linkIds, objectLabel } from "../webling/format.js";
import type { WeblingObject } from "../webling/types.js";
import { isoDate, READ_ONLY, round2, run, safeDefinitions } from "./common.js";

const DAY_MS = 86_400_000;

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / DAY_MS);
}

/** Picks the open period that contains today, else the most recent one. */
export function pickCurrentPeriod(periods: WeblingObject[], today: string): WeblingObject | undefined {
  const str = (o: WeblingObject, k: string) => String(o.properties[k] ?? "");
  const containing = periods.filter((p) => str(p, "from") <= today && today <= str(p, "to"));
  const openContaining = containing.find((p) => str(p, "state") === "open");
  if (openContaining) return openContaining;
  if (containing[0]) return containing[0];
  return [...periods].sort((a, b) => str(b, "to").localeCompare(str(a, "to")))[0];
}

const GROUP_TYPE_ORDER = ["assets", "liabilitys", "liabilities", "income", "expense"];

export function registerFinanceTools(server: McpServer, client: WeblingClient): void {
  server.registerTool(
    "webling_open_invoices",
    {
      title: "Open invoices",
      description:
        "Lists open and partially paid invoices (debitors), sorted by due date, with the member's name, remaining amount and days overdue.",
      inputSchema: z.object({
        overdue_only: z.boolean().default(false).describe("Only invoices whose due date has passed."),
        member_id: z.number().int().positive().optional().describe("Only invoices of this member."),
        filter: z.string().max(4000).optional().describe('Additional Webling filter on debitor, e.g. YEAR(date) = 2026'),
        limit: z.number().int().min(1).max(500).default(100),
      }),
      annotations: READ_ONLY,
    },
    ({ overdue_only, member_id, filter, limit }) =>
      run(async () => {
        const combined = andFilters(
          'state IN ("open", "partially paid")',
          overdue_only ? "duedate < TODAY()" : undefined,
          member_id ? `$links.member.$id = ${member_id}` : undefined,
          filter,
        );
        const [debitors, all, defs] = await Promise.all([
          client.list("debitor", { filter: combined, order: "duedate ASC", perPage: limit }),
          client.listIds("debitor", { filter: combined }),
          safeDefinitions(client),
        ]);
        const memberIds = [...new Set(debitors.flatMap((d) => linkIds(d.links?.member ?? [])))];
        const members = memberIds.length ? await client.getMany("member", memberIds) : [];
        const memberLabel = new Map(members.map((m) => [m.id, objectLabel(m, defs?.member) ?? `#${m.id}`]));
        const today = isoDate(new Date());

        const invoices = debitors.map((d) => {
          const p = d.properties;
          const due = typeof p.duedate === "string" ? p.duedate : undefined;
          const mIds = linkIds(d.links?.member ?? []);
          const address = typeof p.address === "string" ? p.address.split("\n")[0] : undefined;
          return {
            id: d.id,
            number: p.debitorid,
            title: p.title,
            date: p.date,
            duedate: due,
            state: p.state,
            total: num(p.totalamount),
            remaining: num(p.remainingamount),
            ...(due && due < today ? { overdue_days: daysBetween(due, today) } : {}),
            ...(mIds.length ? { members: mIds.map((id) => ({ id, label: memberLabel.get(id) ?? `#${id}` })) } : address ? { recipient: address } : {}),
          };
        });
        return {
          filter_used: combined,
          total: all.objects.length,
          returned: invoices.length,
          sum_remaining_returned: round2(invoices.reduce((s, i) => s + i.remaining, 0)),
          invoices,
        };
      }),
  );

  server.registerTool(
    "webling_account_balances",
    {
      title: "Account balances",
      description:
        "Balances of all accounts of an accounting period, grouped by account group (assets, liabilities, income, expense), with totals and the period result. Without period_id the current period is used; the answer also lists all periods.",
      inputSchema: z.object({
        period_id: z.number().int().positive().optional(),
        include_zero: z.boolean().default(false).describe("Also list accounts with balance 0."),
      }),
      annotations: READ_ONLY,
    },
    ({ period_id, include_zero }) =>
      run(async () => {
        const periods = await client.listAll("period");
        const period =
          period_id !== undefined ? periods.find((p) => p.id === period_id) : pickCurrentPeriod(periods, isoDate(new Date()));
        if (!period) {
          throw new WeblingApiError(
            period_id !== undefined ? `Period ${period_id} not found (or not readable).` : "No accounting period found.",
            404,
          );
        }

        const groups = await client.listAll("accountgroup", { filter: `$parents.$id = ${period.id}` });
        const accounts = groups.length
          ? await client.listAll("account", { filter: `$parents.$id IN (${groups.map((g) => g.id).join(", ")})` }, 5000)
          : [];
        const byGroup = new Map<number, WeblingObject[]>();
        for (const a of accounts) for (const parent of a.parents ?? []) byGroup.set(parent, [...(byGroup.get(parent) ?? []), a]);

        const totals: Record<string, number> = {};
        const groupRows = groups
          .map((g) => {
            const type = String(g.properties.type ?? "unknown");
            const accs = (byGroup.get(g.id) ?? [])
              .map((a) => ({
                id: a.id,
                title: a.properties.title,
                amount: num(a.properties.amount),
                ...(a.properties.budget !== null && a.properties.budget !== undefined && a.properties.budget !== ""
                  ? { budget: num(a.properties.budget) }
                  : {}),
              }))
              .filter((a) => include_zero || a.amount !== 0 || a.budget)
              .sort((x, y) => String(x.title).localeCompare(String(y.title), "de"));
            const total = round2((byGroup.get(g.id) ?? []).reduce((s, a) => s + num(a.properties.amount), 0));
            totals[type] = round2((totals[type] ?? 0) + total);
            return { id: g.id, title: g.properties.title, type, total, accounts: accs };
          })
          .filter((g) => include_zero || g.accounts.length > 0)
          .sort(
            (a, b) =>
              (GROUP_TYPE_ORDER.indexOf(a.type) + 1 || 99) - (GROUP_TYPE_ORDER.indexOf(b.type) + 1 || 99) ||
              String(a.title).localeCompare(String(b.title), "de"),
          );

        const income = totals.income ?? 0;
        const expense = totals.expense ?? 0;
        return {
          period: { id: period.id, ...period.properties },
          totals: { ...totals, result_income_minus_expense: round2(income - expense) },
          groups: groupRows,
          all_periods: periods.map((p) => ({ id: p.id, title: p.properties.title, from: p.properties.from, to: p.properties.to, state: p.properties.state })),
        };
      }),
  );
}
