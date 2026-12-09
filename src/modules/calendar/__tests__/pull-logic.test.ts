import { describe, expect, it } from "vitest";
import { entryEdit, eventWhen, jobEdit, newEntryFrom, titleFromSummary, type EntryForm, type JobForm } from "../pull-logic";

const job: JobForm = { prepStart: "2030-06-01", prepEnd: "2030-06-01", buildStart: "2030-06-02", buildEnd: "2030-06-03", buildCall: "08:00", showStart: "2030-06-03T20:00", showEnd: "2030-06-03T23:00", packStart: "2030-06-04", packEnd: "2030-06-04", packCall: "09:00", returnDate: "2030-06-05" };
// Copenhagen is UTC+2 in June.
const timed = (from: string, to: string) => eventWhen({ start: { dateTime: from }, end: { dateTime: to } })!;

describe("eventWhen", () => {
  it("reads whole days with Google's exclusive end, and instants", () => {
    expect(eventWhen({ start: { date: "2030-06-01" }, end: { date: "2030-06-03" } })).toEqual({ allDay: true, first: "2030-06-01", last: "2030-06-02" });
    expect(eventWhen({ start: { dateTime: "2030-06-01T10:00:00+02:00" } })).toEqual({ allDay: false, start: new Date("2030-06-01T08:00:00Z"), end: new Date("2030-06-01T09:00:00Z") });
    expect(eventWhen({})).toBeNull();
  });
});

describe("jobEdit", () => {
  it("takes a new call time, and a new day moves the whole build-up", () => {
    expect(jobEdit(job, "load_in:2030-06-03", timed("2030-06-03T10:00:00+02:00", "2030-06-03T18:00:00+02:00"))).toEqual({ buildCall: "10:00" });
    expect(jobEdit(job, "load_in:2030-06-02", timed("2030-06-01T08:00:00+02:00", "2030-06-01T16:00:00+02:00"))).toEqual({ buildStart: "2030-06-01", buildEnd: "2030-06-02" });
    expect(jobEdit(job, "load_out:2030-06-04", timed("2030-06-04T09:00:00+02:00", "2030-06-04T17:00:00+02:00"))).toBeNull();
  });

  it("takes the show's new times", () => {
    expect(jobEdit(job, "show", timed("2030-06-03T19:30:00+02:00", "2030-06-03T23:00:00+02:00"))).toEqual({ showStart: "2030-06-03T19:30", showEnd: "2030-06-03T23:00" });
  });

  it("moves the whole job when the banner starts on another day, and ignores a banner only made longer", () => {
    expect(jobEdit(job, "job", { allDay: true, first: "2030-06-08", last: "2030-06-12" })).toEqual({
      prepStart: "2030-06-08", prepEnd: "2030-06-08", buildStart: "2030-06-09", buildEnd: "2030-06-10", showStart: "2030-06-10T20:00", showEnd: "2030-06-10T23:00", packStart: "2030-06-11", packEnd: "2030-06-11", returnDate: "2030-06-12",
    });
    expect(jobEdit(job, "job", { allDay: true, first: "2030-06-01", last: "2030-06-09" })).toBeNull();
  });
});

describe("entries", () => {
  it("finds the title inside the app's decoration", () => {
    expect(titleFromSummary("Rig check, truss (Ana, Bo)", "Rig check (Ana, Bo)", "Rig check")).toBe("Rig check, truss");
    expect(titleFromSummary("Something else", "Rig check (Ana, Bo)", "Rig check")).toBe("Something else");
  });

  const meeting: EntryForm = { kind: "meeting", title: "Rig check", allDay: false, fromDate: "2030-06-01", startTime: "10:00", endTime: "11:00" };
  const pushed = { summary: "Rig check", when: timed("2030-06-01T10:00:00+02:00", "2030-06-01T11:00:00+02:00"), location: null };

  it("leaves an event that reads as pushed alone, and takes new times and titles", () => {
    expect(entryEdit(meeting, { id: "e", summary: "Rig check", start: { dateTime: "2030-06-01T10:00:00+02:00" }, end: { dateTime: "2030-06-01T11:00:00+02:00" } }, pushed)).toBeNull();
    expect(entryEdit(meeting, { id: "e", summary: "Rig check, truss", start: { dateTime: "2030-06-02T13:00:00+02:00" }, end: { dateTime: "2030-06-02T14:30:00+02:00" } }, pushed)).toEqual({
      ...meeting, title: "Rig check, truss", fromDate: "2030-06-02", startTime: "13:00", endTime: "14:30", location: undefined,
    });
  });

  it("makes an assignment from an all-day event, a meeting from a timed one, and time off from an Off: title", () => {
    const users = new Map([["bo@vertigo.dk", "u-bo"]]);
    expect(newEntryFrom({ id: "x", summary: "Delivery", start: { date: "2030-07-01" }, end: { date: "2030-07-06" } }, "u-ana", users)).toEqual({ input: { kind: "assignment", title: "Delivery", location: undefined, notes: undefined, allDay: true, fromDate: "2030-07-01", toDate: "2030-07-05", guestsText: undefined }, people: ["u-ana"] });
    expect(newEntryFrom({ id: "x2", start: { date: "2030-07-01" } }, "u-ana", users)).toBeNull();
    const m = newEntryFrom({ id: "y", summary: "Site visit", start: { dateTime: "2030-07-01T09:00:00+02:00" }, end: { dateTime: "2030-07-01T10:00:00+02:00" }, attendees: [{ email: "Bo@vertigo.dk" }, { email: "venue@example.com" }, { email: "room@example.com", resource: true }] }, "u-ana", users);
    expect(m?.people).toEqual(["u-ana", "u-bo"]);
    expect(m?.input).toMatchObject({ kind: "meeting", title: "Site visit", startTime: "09:00", guestsText: "venue@example.com" });
    // "Off:" is time off for whoever made it, whole days, nobody else on it.
    expect(newEntryFrom({ id: "o", summary: "off: Ferie", start: { date: "2030-07-01" }, end: { date: "2030-07-04" }, attendees: [{ email: "bo@vertigo.dk" }] }, "u-ana", users)).toEqual({ input: { kind: "time_off", title: "Ferie", notes: undefined, allDay: true, fromDate: "2030-07-01", toDate: "2030-07-03" }, people: ["u-ana"] });
    expect(newEntryFrom({ id: "o2", summary: "FRI :", start: { dateTime: "2030-07-01T22:00:00+02:00" }, end: { dateTime: "2030-07-03T00:00:00+02:00" } }, "u-ana", users)?.input).toMatchObject({ kind: "time_off", title: "", fromDate: "2030-07-01", toDate: "2030-07-02" });
    expect(newEntryFrom({ id: "z", summary: "Weekly", recurrence: ["RRULE:FREQ=WEEKLY"], start: { dateTime: "2030-07-01T09:00:00+02:00" } }, "u-ana", users)).toBeNull();
  });
});
