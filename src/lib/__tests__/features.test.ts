import { afterEach, describe, expect, it, vi } from "vitest";
import { projectGearEnabled, rentalsEnabled, subHireEnabled, switchOn, wishListEnabled } from "../features";

describe("feature switches", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("reads a switch as on only for on / 1 / true / yes", () => {
    expect(switchOn(undefined)).toBe(false);
    expect(switchOn("")).toBe(false);
    expect(switchOn("off")).toBe(false);
    for (const on of ["on", "ON", "1", "true", " yes "]) expect(switchOn(on)).toBe(true);
  });

  it("hides gear on projects unless PROJECT_GEAR is switched on", () => {
    vi.stubEnv("PROJECT_GEAR", "");
    expect(projectGearEnabled()).toBe(false);
    vi.stubEnv("PROJECT_GEAR", "on");
    expect(projectGearEnabled()).toBe(true);
  });

  it("hides rentals, sub-hire and the wish list unless each is switched on", () => {
    for (const [name, on] of [["RENTALS", rentalsEnabled], ["SUB_HIRE", subHireEnabled], ["WISH_LIST", wishListEnabled]] as const) {
      vi.stubEnv(name, "");
      expect(on()).toBe(false);
      vi.stubEnv(name, "on");
      expect(on()).toBe(true);
    }
  });
});
