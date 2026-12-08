import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { projectPhaseEvents } from "../sync";
import { pullCalendar } from "../pull";
import type { PulledEvent } from "../pull-logic";

/**
 * Google → app with a fake calendar: the first pull only takes the token;
 * then an echo of the app's own push is skipped, a moved build-up changes
 * the job's call time, an all-day event someone made becomes their
 * assignment (owning that event), and deleting an entry's event deletes the entry
 * (after its own sync, when one was under way).
 */
const marker = `pull-${Date.now()}`;
const SA = "sa@example.iam.gserviceaccount.com";
let projectId: string;
let keys: Record<string, string>;
let user: { id: string; email: string };
let savedSetting: unknown;
const made: string[] = [];

class FakeGoogle {
  answers: { events: PulledEvent[]; nextSyncToken: string }[] = [];
  tokens: (string | null)[] = [];
  async changes(_calendarId: string, token: string | null) {
    this.tokens.push(token);
    return this.answers.shift() ?? { events: [], nextSyncToken: token ?? "t0" };
  }
  deleted = new Set<string>();
  async exists(_calendarId: string, eventId: string) {
    return !this.deleted.has(eventId);
  }
}

beforeAll(async () => {
  vi.stubEnv("GOOGLE_SERVICE_ACCOUNT_JSON", JSON.stringify({ client_email: SA, private_key: "unused" }));
  vi.stubEnv("GOOGLE_CALENDAR_ID_PROJECTS", "cal-projects");
  savedSetting = (await prisma.appSetting.findUnique({ where: { key: "googlePull" } }))?.value;
  await prisma.appSetting.deleteMany({ where: { key: "googlePull" } });
  user = (await prisma.user.findFirstOrThrow({ where: { role: "admin", active: true }, select: { id: true, email: true } }))!;
  const p = await prisma.project.create({
    data: {
      name: `Pull ${marker}`,
      status: "confirmed",
      buildStart: new Date("2030-06-02T00:00:00Z"),
      buildCall: "08:00",
      showStart: new Date("2030-06-02T18:00:00Z"),
      showEnd: new Date("2030-06-02T21:00:00Z"),
      reserveFrom: new Date("2030-06-02T00:00:00Z"),
      reserveTo: new Date("2030-06-02T00:00:00Z"),
    },
    include: { client: true, crew: { include: { user: true } } },
  });
  projectId = p.id;
  keys = Object.fromEntries(Object.keys(projectPhaseEvents(p)).map((k) => [k, `g-${marker}-${k}`]));
  await prisma.project.update({ where: { id: p.id }, data: { googleEventIds: keys } });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await prisma.calendarEntry.deleteMany({ where: { id: { in: made } } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.outbox.deleteMany({ where: { OR: [...made, projectId].map((id) => ({ payload: { path: ["id"], equals: id } })) } });
  await prisma.activityLog.deleteMany({ where: { OR: [{ entityId: { in: [...made, projectId] } }] } });
  await prisma.appSetting.deleteMany({ where: { key: "googlePull" } });
  if (savedSetting !== undefined) await prisma.appSetting.create({ data: { key: "googlePull", value: savedSetting as object } });
  await prisma.$disconnect();
});

describe("pulling Google Calendar changes", () => {
  it("starts from a token, then takes moves, new events and deletions", async () => {
    const google = new FakeGoogle();
    google.answers.push({ events: [{ id: "old", summary: "Long ago", start: { date: "2020-01-01" }, end: { date: "2020-01-02" }, creator: { email: user.email } }], nextSyncToken: "t1" });
    expect(await pullCalendar(google)).toBe("started");

    const p = await prisma.project.findUniqueOrThrow({ where: { id: projectId }, include: { client: true, crew: { include: { user: true } } } });
    const pushedShow = projectPhaseEvents(p).show;
    const inKey = Object.keys(keys).find((k) => k.startsWith("load_in:"))!;
    google.answers.push({
      events: [
        // The app's own push: skipped.
        { id: keys.show, summary: pushedShow.summary, start: pushedShow.start as PulledEvent["start"], end: pushedShow.end as PulledEvent["end"], creator: { email: SA } },
        // Build-up dragged to 10:00 the same day.
        { id: keys[inKey], start: { dateTime: "2030-06-02T10:00:00+02:00" }, end: { dateTime: "2030-06-02T18:00:00+02:00" }, creator: { email: SA } },
        // Made in Google by a user: an assignment for them.
        { id: `new-${marker}`, summary: `Ferie ${marker}`, start: { date: "2030-07-01" }, end: { date: "2030-07-04" }, creator: { email: user.email.toUpperCase() } },
      ],
      nextSyncToken: "t2",
    });
    expect(await pullCalendar(google)).toEqual({ changed: 3, applied: 2 });
    expect(google.tokens).toEqual([null, "t1"]);

    expect((await prisma.project.findUniqueOrThrow({ where: { id: projectId } })).buildCall).toBe("10:00");
    const off = await prisma.calendarEntry.findFirstOrThrow({ where: { title: `Ferie ${marker}` }, include: { people: true } });
    made.push(off.id);
    expect(off).toMatchObject({ kind: "assignment", allDay: true, startsAt: new Date("2030-07-01T00:00:00Z"), endsAt: new Date("2030-07-03T00:00:00Z"), createdById: user.id, googleEvent: { calendarId: "cal-projects", subject: null, eventId: `new-${marker}`, fromGoogle: true } });
    expect(off.people.map((x) => x.userId)).toEqual([user.id]);

    // Deleted in Google while the entry's own sync is still waiting: left alone for now, looked at again later.
    expect(await prisma.outbox.count({ where: { type: "calendar.sync_entry", status: "pending", payload: { path: ["id"], equals: off.id } } })).toBeGreaterThan(0);
    google.deleted.add(`new-${marker}`);
    google.answers.push({ events: [{ id: `new-${marker}`, status: "cancelled" }], nextSyncToken: "t3" });
    expect(await pullCalendar(google)).toEqual({ changed: 1, applied: 0 });
    expect(await prisma.calendarEntry.findUnique({ where: { id: off.id } })).not.toBeNull();
    expect(await pullCalendar(google)).toEqual({ changed: 0, applied: 0 });

    // Sync done, the entry still points at the event and Google no longer has it: the entry goes.
    await prisma.outbox.updateMany({ where: { type: "calendar.sync_entry", payload: { path: ["id"], equals: off.id } }, data: { status: "done" } });
    expect(await pullCalendar(google)).toEqual({ changed: 0, applied: 1 });
    expect(await prisma.calendarEntry.findUnique({ where: { id: off.id } })).toBeNull();
    expect((await prisma.appSetting.findUniqueOrThrow({ where: { key: "googlePull" } })).value).not.toHaveProperty("recheck");
  });
});
