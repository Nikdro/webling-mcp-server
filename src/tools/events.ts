import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { WeblingClient } from "../webling/client.js";
import { andFilters, compactObject, quote } from "../webling/format.js";
import { dateSchema, isoDate, READ_ONLY, run, safeDefinitions } from "./common.js";

export function registerEventTools(server: McpServer, client: WeblingClient): void {
  server.registerTool(
    "webling_upcoming_events",
    {
      title: "Upcoming events",
      description:
        "Calendar events in a date range (default: today + 30 days), sorted by start, with calendar name and optionally participant counts. Recurring events are returned once (see isRecurring / recurrencePattern), not expanded.",
      inputSchema: z.object({
        from: dateSchema.optional().describe("Start date YYYY-MM-DD (default today)."),
        to: dateSchema.optional().describe("End date YYYY-MM-DD (default from + 30 days)."),
        calendar_id: z.number().int().positive().optional(),
        include_participants: z.boolean().default(false).describe("Add participant counts per state."),
        limit: z.number().int().min(1).max(250).default(50),
      }),
      annotations: READ_ONLY,
    },
    ({ from, to, calendar_id, include_participants, limit }) =>
      run(async () => {
        const start = from ?? isoDate(new Date());
        const end = to ?? isoDate(new Date(Date.parse(`${start}T12:00:00`) + 30 * 86_400_000));
        const startTs = quote(`${start} 00:00:00`);
        const endTs = quote(`${end} 23:59:59`);
        const filter = andFilters(
          `\`end\` >= ${startTs} OR begin >= ${startTs}`,
          `begin <= ${endTs}`,
          calendar_id ? `$parents.$id = ${calendar_id}` : undefined,
        );
        const [events, defs] = await Promise.all([
          client.list("calendarevent", { filter, order: "begin ASC", perPage: limit }),
          safeDefinitions(client),
        ]);

        const calendarIds = [...new Set(events.flatMap((e) => e.parents ?? []))];
        const calendars = calendarIds.length ? await client.getMany("calendar", calendarIds) : [];
        const calendarTitle = new Map(calendars.map((c) => [c.id, String(c.properties.title ?? `#${c.id}`)]));

        let participantCounts = new Map<number, Record<string, number>>();
        if (include_participants && events.length) {
          const participants = await client.listAll("participant", {
            filter: `$parents.$id IN (${events.map((e) => e.id).join(", ")})`,
          });
          participantCounts = new Map();
          for (const p of participants) {
            const state = String(p.properties.state ?? "unknown");
            for (const eventId of p.parents ?? []) {
              const counts = participantCounts.get(eventId) ?? {};
              counts[state] = (counts[state] ?? 0) + 1;
              participantCounts.set(eventId, counts);
            }
          }
        }

        return {
          from: start,
          to: end,
          returned: events.length,
          events: events.map((e) => ({
            ...compactObject(e, defs),
            calendar: (e.parents ?? []).map((id) => calendarTitle.get(id) ?? `#${id}`).join(", "),
            ...(include_participants ? { participants: participantCounts.get(e.id) ?? {} } : {}),
          })),
        };
      }),
  );
}
