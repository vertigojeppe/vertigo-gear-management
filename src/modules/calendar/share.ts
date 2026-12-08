import { prisma } from "@/lib/db";
import type { Actor } from "@/lib/auth/session";
import { assertCan } from "@/lib/auth/permissions";
import { GoogleCalendar, GoogleDelegationError, googleConfig } from "./google";

/**
 * Settings › Calendar › "Add for everyone": share the projects calendar
 * with every user (writer, quietly) acting as the calendar's owner, since
 * Workspace refuses sharing changes from the service account (an outside
 * address) even when it may manage sharing; then add it to each person's
 * own calendar list acting as them (domain-wide delegation with
 * CALENDAR_ACL_SCOPE and CALENDAR_LIST_SCOPE). Safe to repeat: people who already have it
 * are left as they are, and an owner is never downgraded.
 */
export type CalendarShareResult = { name: string; email: string; outcome: "added" | "already" | "shared_only" | "failed"; error?: string };

type ShareClient = Pick<GoogleCalendar, "sharing" | "share" | "addToList">;

export async function shareCalendarWith(calendarId: string, people: { name: string; email: string }[], client: (subject?: string) => ShareClient): Promise<CalendarShareResult[]> {
  const roles = await client().sharing(calendarId);
  // The person who owns the calendar (not the service account or a group / calendar address).
  const owner = [...roles].find(([a, role]) => role === "owner" && !a.endsWith(".gserviceaccount.com") && !a.endsWith("calendar.google.com"))?.[0];
  const sharer = client(owner);
  const out: CalendarShareResult[] = [];
  for (const p of people) {
    const email = p.email.toLowerCase();
    let shared = false;
    try {
      if (!["owner", "writer"].includes(roles.get(email) ?? "")) {
        await sharer.share(calendarId, email, "writer");
        shared = true;
      }
    } catch (err) {
      const error = err instanceof GoogleDelegationError ? `Google will not let the app act as the calendar's owner (${owner}): add the calendar.acls scope to the delegation` : err instanceof Error ? err.message : String(err);
      out.push({ ...p, email, outcome: "failed", error });
      continue;
    }
    try {
      const listed = await client(email).addToList(calendarId);
      out.push({ ...p, email, outcome: listed || shared ? "added" : "already" });
    } catch (err) {
      // Not a Workspace address, or the delegation lacks the calendar-list scope: shared, they add it by hand.
      out.push({ ...p, email, outcome: "shared_only", ...(err instanceof GoogleDelegationError ? {} : { error: err instanceof Error ? err.message : String(err) }) });
    }
  }
  return out;
}

/** Every active user who signs in as a person (no office screen, no hidden extra accounts), by their Google address. */
export async function addProjectsCalendarForEveryone(actor: Actor, makeClient?: (subject?: string) => ShareClient): Promise<CalendarShareResult[]> {
  assertCan(actor, "settings.manage");
  const cfg = googleConfig();
  if (!cfg) throw new Error("Google Calendar is not configured.");
  const users = await prisma.user.findMany({ where: { active: true, hidden: false, role: { not: "display" } }, select: { name: true, email: true, googleEmail: true }, orderBy: { name: "asc" } });
  const client = makeClient ?? ((subject?: string) => new GoogleCalendar(cfg.account, fetch, subject));
  return shareCalendarWith(cfg.calendars.projects, users.map((u) => ({ name: u.name, email: u.googleEmail || u.email })), client);
}
