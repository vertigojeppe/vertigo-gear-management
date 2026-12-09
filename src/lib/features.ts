/**
 * Switches for parts of the app Vertigo does not use yet. Hidden, not
 * removed: the data, routes and services stay, so turning a switch back on
 * brings everything back as it was. Server-side only (reads the environment).
 */

/** An environment switch is on for "on", "1", "true" or "yes"; unset or anything else is off. */
export function switchOn(value: string | undefined): boolean {
  return ["on", "1", "true", "yes"].includes((value ?? "").trim().toLowerCase());
}

/**
 * Gear on projects: the "Reserved gear", "Rent in" and quote sections of a
 * project, the reservation count on the projects list and "from the
 * reservations" when starting a packing list. Off unless PROJECT_GEAR=on.
 */
export function projectGearEnabled(): boolean {
  return switchOn(process.env.PROJECT_GEAR);
}

/** Rentals: the nav item and overdue rentals on the dashboard. Off unless RENTALS=on. */
export function rentalsEnabled(): boolean {
  return switchOn(process.env.RENTALS);
}

/** Sub-hire catalog: its inventory tab and the contact page's "Sub-hire items". Off unless SUB_HIRE=on. */
export function subHireEnabled(): boolean {
  return switchOn(process.env.SUB_HIRE);
}

/** Wish list: its inventory tab and the "add to wish list" buttons (running low, spare shortfalls). Off unless WISH_LIST=on. */
export function wishListEnabled(): boolean {
  return switchOn(process.env.WISH_LIST);
}
