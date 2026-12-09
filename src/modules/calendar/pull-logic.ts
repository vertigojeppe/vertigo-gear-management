import { addDays, dateFromString, dateToZonedInput, minDate, type DateString } from "@/lib/dates";
import type { ProjectInput } from "@/modules/projects";
import type { EntryInput } from "@/modules/agenda";

/**
 * Reading Google Calendar back (pure; pull.ts does the fetching and
 * writing). An event someone changed in the shared projects calendar
 * becomes a change to the job or calendar entry it came from, and an event
 * someone made there becomes a new calendar entry.
 */

/** The fields of a Google event that matter here (Calendar API v3 `events.list`). */
export type PulledEvent = {
  id: string;
  status?: string;
  summary?: string;
  location?: string;
  description?: string;
  start?: { date?: string; dateTime?: string };
  end?: { date?: string; dateTime?: string };
  creator?: { email?: string };
  organizer?: { email?: string };
  attendees?: { email?: string; resource?: boolean }[];
  recurrence?: string[];
  recurringEventId?: string;
};

export type EventWhen = { allDay: true; first: DateString; last: DateString } | { allDay: false; start: Date; end: Date };

/** When an event is: whole days (Google's end day is exclusive) or two instants. Null when it has neither. */
export function eventWhen(ev: Pick<PulledEvent, "start" | "end">): EventWhen | null {
  if (ev.start?.date) {
    const endExclusive = ev.end?.date ?? addDays(ev.start.date, 1);
    return { allDay: true, first: ev.start.date, last: endExclusive > ev.start.date ? addDays(endExclusive, -1) : ev.start.date };
  }
  if (ev.start?.dateTime) {
    const start = new Date(ev.start.dateTime);
    const end = ev.end?.dateTime ? new Date(ev.end.dateTime) : new Date(start.getTime() + 3600_000);
    return Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) ? null : { allDay: false, start, end };
  }
  return null;
}

/** Same times as what the app pushed (so the change is the app's own, or not about time). */
export function sameWhen(a: EventWhen | null, b: EventWhen | null): boolean {
  if (!a || !b || a.allDay !== b.allDay) return false;
  return a.allDay && b.allDay ? a.first === b.first && a.last === b.last : !a.allDay && !b.allDay && a.start.getTime() === b.start.getTime() && a.end.getTime() === b.end.getTime();
}

const dayDiff = (from: DateString, to: DateString) => Math.round((dateFromString(to).getTime() - dateFromString(from).getTime()) / 86_400_000);
/** A "YYYY-MM-DDTHH:MM" moved by whole days, keeping the clock time. */
const shiftZoned = (s: string, days: number) => `${addDays(s.slice(0, 10), days)}${s.slice(10)}`;

/** A job's dates as the project form has them: days YYYY-MM-DD, the show as Copenhagen "YYYY-MM-DDTHH:MM". */
export type JobForm = Pick<ProjectInput, "prepStart" | "prepEnd" | "buildStart" | "buildEnd" | "buildCall" | "showStart" | "showEnd" | "packStart" | "packEnd" | "packCall" | "returnDate">;

const DAY_FIELDS = ["prepStart", "prepEnd", "buildStart", "buildEnd", "packStart", "packEnd", "returnDate"] as const;
const PHASE_FIELDS = { load_in: ["buildStart", "buildEnd", "buildCall"], load_out: ["packStart", "packEnd", "packCall"] } as const;

/**
 * What a moved job event means for the job (the app's event keys, see
 * job-events.ts), or null when nothing changes:
 * - `show`: its new start and end;
 * - `load_in:<day>` / `load_out:<day>`: a new clock time is the phase's call
 *   time; a new day moves the whole build-up (pack-down) by as many days;
 * - `job` (the all-day banner): a new first day moves the whole job by as
 *   many days. A banner only made longer or shorter changes nothing.
 */
export function jobEdit(job: JobForm, key: string, when: EventWhen): Partial<JobForm> | null {
  if (key === "show") {
    if (when.allDay) return null;
    const showStart = dateToZonedInput(when.start);
    const showEnd = dateToZonedInput(when.end);
    return showStart === job.showStart && showEnd === job.showEnd ? null : { showStart, showEnd };
  }
  const [phase, day] = key.split(":") as [string, DateString | undefined];
  if ((phase === "load_in" || phase === "load_out") && day) {
    if (when.allDay) return null;
    const [startField, endField, callField] = PHASE_FIELDS[phase];
    const zoned = dateToZonedInput(when.start);
    const shift = dayDiff(day, zoned.slice(0, 10));
    const call = zoned.slice(11, 16);
    const patch: Partial<JobForm> = {};
    if (shift && job[startField]) {
      patch[startField] = addDays(job[startField]!, shift);
      if (job[endField]) patch[endField] = addDays(job[endField]!, shift);
    }
    if (call !== job[callField]) patch[callField] = call;
    return Object.keys(patch).length ? patch : null;
  }
  if (key === "job") {
    if (!when.allDay) return null;
    const first = minDate(...DAY_FIELDS.map((f) => job[f]), job.showStart?.slice(0, 10), job.showEnd?.slice(0, 10));
    const shift = first ? dayDiff(first, when.first) : 0;
    if (!shift) return null;
    const patch: Partial<JobForm> = {};
    for (const f of DAY_FIELDS) if (job[f]) patch[f] = addDays(job[f]!, shift);
    if (job.showStart) patch.showStart = shiftZoned(job.showStart, shift);
    if (job.showEnd) patch.showEnd = shiftZoned(job.showEnd, shift);
    return patch;
  }
  return null;
}

/**
 * The title inside a summary the app decorated ("Rig check (Ana, Bo)"):
 * what is left when the decoration around the old title is still there,
 * otherwise the whole summary.
 */
export function titleFromSummary(summary: string, pushedSummary: string, oldTitle: string): string {
  const at = pushedSummary.indexOf(oldTitle);
  if (at < 0) return summary.trim();
  const before = pushedSummary.slice(0, at);
  const after = pushedSummary.slice(at + oldTitle.length);
  if (summary.length > before.length + after.length && summary.startsWith(before) && summary.endsWith(after)) return summary.slice(before.length, summary.length - after.length).trim();
  return summary.trim();
}

/** An entry as the form has it, to send back through the agenda service. */
export type EntryForm = { kind: EntryInput["kind"]; title: string; allDay: boolean; fromDate: string; toDate?: string; startTime?: string; endTime?: string; location?: string };

/** Form fields for when an event is: whole days first–last, or one day from–to (a timed event ending on a later day keeps its end time). */
export function entryWhenFields(when: EventWhen): Pick<EntryForm, "allDay" | "fromDate" | "toDate" | "startTime" | "endTime"> {
  if (when.allDay) return { allDay: true, fromDate: when.first, toDate: when.last };
  const from = dateToZonedInput(when.start);
  return { allDay: false, fromDate: from.slice(0, 10), startTime: from.slice(11, 16), endTime: dateToZonedInput(when.end).slice(11, 16) };
}

/**
 * An entry changed in Google: its new times, title and place, or null when
 * the event still reads as the app pushed it. Time off keeps its title: its
 * summary is "Off: <name> (<title>)", too easy to misread.
 */
export function entryEdit(entry: EntryForm, ev: PulledEvent, pushed: { summary: string; when: EventWhen | null; location: string | null }): EntryForm | null {
  const when = eventWhen(ev);
  if (!when) return null;
  const summary = (ev.summary ?? "").trim();
  const location = ev.location?.trim() || undefined;
  const timesMoved = !sameWhen(when, pushed.when);
  const renamed = entry.kind !== "time_off" && summary !== "" && summary !== pushed.summary;
  const moved = (location ?? null) !== (pushed.location ?? null);
  if (!timesMoved && !renamed && !moved) return null;
  return { ...entry, ...(timesMoved ? entryWhenFields(when) : {}), title: renamed ? titleFromSummary(summary, pushed.summary, entry.title) : entry.title, location };
}

/**
 * A new calendar entry for an event someone made in the shared calendar:
 * whole days are an assignment, anything timed a meeting, with whoever made
 * it and the attendees who are users as its people and the rest as guests.
 * A title starting "Off:" (Danish "Fri:") is time off for whoever made it, over the whole
 * days it touches (the rest of the title is its title). `users` maps lower-case
 * addresses (Google address and sign-in email) to user ids. Null for events
 * this cannot represent.
 */
export function newEntryFrom(ev: PulledEvent, creatorId: string, users: Map<string, string>): { input: EntryForm & { notes?: string; guestsText?: string }; people: string[] } | null {
  const when = eventWhen(ev);
  const title = (ev.summary ?? "").trim();
  if (!when || !title || ev.recurrence?.length || ev.recurringEventId) return null;
  const off = /^(off|fri)\s*:\s*/i.exec(title);
  if (off) {
    const days: Pick<EntryForm, "allDay" | "fromDate" | "toDate"> = when.allDay ? { allDay: true, fromDate: when.first, toDate: when.last } : { allDay: true, fromDate: dateToZonedInput(when.start).slice(0, 10), toDate: dateToZonedInput(new Date(Math.max(when.start.getTime(), when.end.getTime() - 1))).slice(0, 10) };
    return { input: { kind: "time_off", title: title.slice(off[0].length), notes: ev.description?.trim() || undefined, ...days }, people: [creatorId] };
  }
  const emails = [...new Set((ev.attendees ?? []).filter((a) => a.email && !a.resource).map((a) => a.email!.toLowerCase()))];
  const people = [...new Set([creatorId, ...emails.flatMap((e) => (users.has(e) ? [users.get(e)!] : []))])];
  const guests = emails.filter((e) => !users.has(e));
  const input = { kind: when.allDay ? ("assignment" as const) : ("meeting" as const), title, location: ev.location?.trim() || undefined, notes: ev.description?.trim() || undefined, ...entryWhenFields(when), guestsText: guests.join(", ") || undefined };
  return { input, people };
}
