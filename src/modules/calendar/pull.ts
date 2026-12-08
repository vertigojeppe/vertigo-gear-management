import { prisma } from "@/lib/db";
import { logActivity } from "@/lib/activity";
import type { Actor } from "@/lib/auth/session";
import { queueCalendarSync } from "@/lib/events";
import { dateToZonedInput } from "@/lib/dates";
// eslint-disable-next-line no-restricted-imports -- the barrel pulls server actions (next-auth) into the worker and Vitest
import { projects, projectInputFrom } from "@/modules/projects/service";
// eslint-disable-next-line no-restricted-imports -- same
import { entries } from "@/modules/agenda/service";
// eslint-disable-next-line no-restricted-imports -- same
import { appSettings } from "@/modules/settings/app-settings";
import { GoogleCalendar, googleConfig } from "./google";
import { entryGoogle } from "./entry-events";
import { googleRef, projectPhaseEvents } from "./sync";
import { entryEdit, eventWhen, jobEdit, newEntryFrom, sameWhen, type EntryForm, type PulledEvent } from "./pull-logic";

/**
 * Google Calendar → app. Every couple of minutes the shared projects
 * calendar is asked what changed since last time (a sync token kept in
 * AppSetting `googlePull`):
 * - a job's event moved: the job's dates follow (`jobEdit`); a change that
 *   means nothing for the job (a deleted event, a longer banner) is undone
 *   by syncing the job again;
 * - a meeting, assignment or time off edited or deleted: the entry follows;
 * - an event someone made there: a new calendar entry, which then owns it.
 * Changes the app made itself read exactly as it pushed them and are
 * skipped, so nothing goes round in circles. The very first run only takes
 * the token: nothing from before is imported.
 */
const SETTING = "googlePull";
const PULL_MS = 2 * 60_000;

/** Who changes things on Google's behalf: no user, so activity rows have none. */
const GOOGLE: Actor = { id: "", email: "", name: "Google Calendar", role: "admin" };

type PullClient = Pick<GoogleCalendar, "changes" | "exists">;
/** A deletion seen while the entry's own sync was under way, to look at again once it is done. */
type Recheck = { entryId: string; eventId: string };
type Ref = { kind: "project"; id: string; key: string } | { kind: "entry"; id: string };

export async function pullCalendar(client?: PullClient): Promise<"skipped" | "started" | { changed: number; applied: number }> {
  const cfg = googleConfig();
  if (!cfg) return "skipped";
  const calendarId = cfg.calendars.projects;
  const google = client ?? new GoogleCalendar(cfg.account);
  const saved = (await prisma.appSetting.findUnique({ where: { key: SETTING } }))?.value as { calendarId?: string; token?: string; recheck?: Recheck[] } | undefined;
  const token = saved?.calendarId === calendarId ? (saved.token ?? null) : null;
  let result = await google.changes(calendarId, token);
  if (result === "expired") result = await google.changes(calendarId, null);
  if (result === "expired") throw new Error("Google refused a fresh calendar listing");
  const recheck: Recheck[] = [];
  const save = (t: string) => {
    const value = { calendarId, token: t, ...(recheck.length ? { recheck } : {}) };
    return prisma.appSetting.upsert({ where: { key: SETTING }, create: { key: SETTING, value }, update: { value } });
  };
  if (!token) {
    await save(result.nextSyncToken);
    return "started";
  }
  let applied = await recheckDeletions(google, calendarId, saved?.recheck ?? [], recheck);
  if (result.events.length) {
    const ctx = await context(calendarId);
    for (const ev of result.events) {
      try {
        if (await applyEvent(ev, ctx, cfg.account.client_email, recheck)) applied++;
      } catch (err) {
        // One event the app cannot take must not hold up the rest; it is not retried.
        console.error("[calendar pull]", ev.id, err);
      }
    }
  }
  await save(result.nextSyncToken);
  return { changed: result.events.length, applied };
}

/** Which app row each event in the shared calendar belongs to, and who the users are. */
async function context(calendarId: string) {
  // shortcut: loads every job's and entry's event ids when anything changed; fine for one studio's calendar, index them if it grows.
  const refs = new Map<string, Ref>();
  for (const p of await prisma.project.findMany({ where: { status: { not: "cancelled" } }, select: { id: true, googleEventIds: true } })) {
    for (const [key, eventId] of Object.entries((p.googleEventIds ?? {}) as Record<string, string>)) refs.set(eventId, { kind: "project", id: p.id, key });
  }
  for (const e of await prisma.calendarEntry.findMany({ select: { id: true, googleEvent: true } })) {
    const ref = googleRef(e.googleEvent);
    if (ref?.copyId) refs.set(ref.copyId, { kind: "entry", id: e.id });
    if (ref && ref.calendarId === calendarId && !ref.subject) refs.set(ref.eventId, { kind: "entry", id: e.id });
  }
  const users = new Map<string, { id: string; email: string; name: string; role: string }>();
  for (const u of await prisma.user.findMany({ where: { active: true, role: { not: "display" } }, select: { id: true, email: true, googleEmail: true, name: true, role: true } })) {
    for (const a of [u.email, u.googleEmail]) if (a) users.set(a.toLowerCase(), u);
  }
  return { calendarId, refs, users };
}

type Ctx = Awaited<ReturnType<typeof context>>;

/** True when the app changed something because of this event. */
async function applyEvent(ev: PulledEvent, ctx: Ctx, ownEmail: string, recheck: Recheck[]): Promise<boolean> {
  const ref = ctx.refs.get(ev.id);
  if (ref?.kind === "project") return applyJobEvent(ev, ref);
  if (ref?.kind === "entry") return applyEntryEvent(ev, ref.id, ctx.calendarId, recheck);
  // Not ours yet: someone made it in Google. Gone again, or made by the app (an old event it let go of): nothing to do.
  if (ev.status === "cancelled" || ev.creator?.email?.toLowerCase() === ownEmail.toLowerCase()) return false;
  const creator = ctx.users.get((ev.creator?.email ?? ev.organizer?.email ?? "").toLowerCase());
  if (!creator) return false;
  const made = newEntryFrom(ev, creator.id, new Map([...ctx.users].map(([a, u]) => [a, u.id])));
  if (!made) return false;
  await entries.create({ ...creator, role: creator.role as Actor["role"] }, { ...made.input, projectId: undefined }, made.people, { googleEvent: { calendarId: ctx.calendarId, subject: null, eventId: ev.id, fromGoogle: true } });
  return true;
}

async function applyJobEvent(ev: PulledEvent, ref: { id: string; key: string }): Promise<boolean> {
  const p = await prisma.project.findUnique({ where: { id: ref.id }, include: { client: true, crew: { include: { user: true } } } });
  if (!p) return false;
  const pushed = projectPhaseEvents(p, { callHours: await appSettings.callHours() })[ref.key];
  const when = eventWhen(ev);
  if (ev.status !== "cancelled" && pushed && sameWhen(when, eventWhen(pushed))) return false;
  const dto = await projects.get(p.id);
  const patch = ev.status === "cancelled" || !pushed || !when || !dto ? null : jobEdit(projectInputFrom(dto), ref.key, when);
  if (!patch || !dto) {
    // Deleted, or changed in a way the job has no field for: put Google back as the job says.
    await queueCalendarSync({ kind: "project", id: p.id }, "calendar.restore");
    return false;
  }
  await projects.update(GOOGLE, p.id, { ...projectInputFrom(dto), ...patch }, dto.customFields);
  const what = ref.key === "job" ? "the whole job" : ref.key === "show" ? "the show" : ref.key.startsWith("load_in") ? "build-up" : "pack-down";
  await logActivity(GOOGLE, { entityType: "project", entityId: p.id, action: "google_calendar", summary: `Moved ${what} in Google Calendar` });
  return true;
}

/** A sync of this entry is waiting or running (it may be swapping its events). */
const syncBusy = async (entryId: string) => Boolean(await prisma.outbox.findFirst({ where: { type: "calendar.sync_entry", status: { in: ["pending", "processing"] }, payload: { path: ["id"], equals: entryId } }, select: { id: true } }));

/**
 * Deletions seen while the entry's sync was under way: once it is done, an
 * event the entry still points at that Google no longer has was deleted by
 * someone, and the entry goes. One the sync let go of is the sync's own.
 * Still busy or Google unreachable: kept in `left` for next time.
 */
async function recheckDeletions(google: PullClient, calendarId: string, list: Recheck[], left: Recheck[]): Promise<number> {
  let applied = 0;
  for (const r of list) {
    try {
      if (await syncBusy(r.entryId)) {
        left.push(r);
        continue;
      }
      const e = await prisma.calendarEntry.findUnique({ where: { id: r.entryId }, select: { googleEvent: true } });
      const ref = e ? googleRef(e.googleEvent) : null;
      const pointsAt = ref && (ref.copyId === r.eventId || (ref.calendarId === calendarId && !ref.subject && ref.eventId === r.eventId));
      if (pointsAt && !(await google.exists(calendarId, r.eventId))) {
        await entries.remove(GOOGLE, r.entryId);
        applied++;
      }
    } catch (err) {
      console.error("[calendar pull] recheck", r.eventId, err);
      left.push(r);
    }
  }
  return applied;
}

async function applyEntryEvent(ev: PulledEvent, entryId: string, calendarId: string, recheck: Recheck[]): Promise<boolean> {
  const e = await prisma.calendarEntry.findUnique({ where: { id: entryId }, include: { project: { select: { name: true } }, people: { include: { user: { select: { name: true, email: true, googleEmail: true } } } } } });
  if (!e) return false;
  if (ev.status === "cancelled") {
    // A sync of this entry under way may be swapping its events: look again once it is done.
    if (await syncBusy(e.id)) {
      recheck.push({ entryId: e.id, eventId: ev.id });
      return false;
    }
    await entries.remove(GOOGLE, e.id);
    return true;
  }
  const shared = entryGoogle(
    { id: e.id, kind: e.kind, title: e.title, notes: e.notes, location: e.location, projectName: e.project?.name ?? null, allDay: e.allDay, startsAt: e.startsAt, endsAt: e.endsAt, guests: e.guests, creator: null, people: e.people.map((x) => ({ name: x.user.name, email: x.user.googleEmail || x.user.email })) },
    { invites: false, sharedCalendarId: calendarId, appUrl: (path) => path },
  ).event;
  const form: EntryForm = {
    kind: e.kind as EntryForm["kind"],
    title: e.title,
    allDay: e.allDay,
    fromDate: e.allDay ? e.startsAt.toISOString().slice(0, 10) : dateToZonedInput(e.startsAt).slice(0, 10),
    toDate: e.allDay ? e.endsAt.toISOString().slice(0, 10) : undefined,
    startTime: e.allDay ? undefined : dateToZonedInput(e.startsAt).slice(11, 16),
    endTime: e.allDay ? undefined : dateToZonedInput(e.endsAt).slice(11, 16),
    location: e.location ?? undefined,
  };
  const edit = entryEdit(form, ev, { summary: shared.summary, when: eventWhen(shared), location: e.location });
  if (!edit) return false;
  await entries.update(GOOGLE, e.id, { ...edit, projectId: e.projectId ?? undefined, notes: e.notes ?? undefined, guestsText: e.guests.join(", ") || undefined }, e.people.map((x) => x.userId));
  return true;
}

let timer: NodeJS.Timeout | null = null;
let running = false;

/** Ask Google for changes every couple of minutes (once per process; not with OUTBOX_DISABLED). */
export function startCalendarPull() {
  if (timer || process.env.OUTBOX_DISABLED === "1" || !googleConfig()) return;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await pullCalendar();
    } catch (err) {
      console.error("[calendar pull] failed", err);
    } finally {
      running = false;
    }
  };
  timer = setInterval(tick, PULL_MS);
  timer.unref?.();
  void tick();
}
