import { describe, expect, it } from "vitest";
import { GoogleDelegationError } from "../google";
import { shareCalendarWith } from "../share";

/** The projects calendar for everyone, against a fake Google: who gets shared, listed, or reported. */
class FakeGoogle {
  roles = new Map([
    ["owner@vertigo.dk", "owner"],
    ["bo@vertigo.dk", "writer"],
    ["cy@vertigo.dk", "reader"],
  ]);
  listed = new Set(["owner@vertigo.dk", "bo@vertigo.dk"]);
  noDelegation = new Set(["gmail@gmail.com"]);
  refuseShare = new Set(["bad@vertigo.dk"]);
  shared: string[] = [];
  sharedAs = new Set<string | undefined>();
  client = (subject?: string) => ({
    sharing: async () => {
      if (subject !== "owner@vertigo.dk") throw new Error("may not manage sharing");
      return new Map(this.roles);
    },
    share: async (_cal: string, email: string) => {
      if (this.refuseShare.has(email)) throw new Error("Google Calendar share 400");
      this.shared.push(email);
      this.sharedAs.add(subject);
    },
    addToList: async () => {
      if (this.noDelegation.has(subject!)) throw new GoogleDelegationError("no");
      if (this.listed.has(subject!)) return false;
      this.listed.add(subject!);
      return true;
    },
  });
}

describe("shareCalendarWith", () => {
  it("shares with who lacks write access, adds it to their list, and reports the rest", async () => {
    const g = new FakeGoogle();
    const people = ["Owner@vertigo.dk", "bo@vertigo.dk", "cy@vertigo.dk", "dan@vertigo.dk", "gmail@gmail.com", "bad@vertigo.dk"].map((email) => ({ name: email.split("@")[0], email }));
    const out = await shareCalendarWith("cal", people, g.client, "owner@vertigo.dk");
    expect(out.map((r) => [r.email, r.outcome])).toEqual([
      ["owner@vertigo.dk", "already"],
      ["bo@vertigo.dk", "already"],
      ["cy@vertigo.dk", "added"],
      ["dan@vertigo.dk", "added"],
      ["gmail@gmail.com", "shared_only"],
      ["bad@vertigo.dk", "failed"],
    ]);
    // The owner keeps owner; readers are raised to writer.
    expect(g.shared).toEqual(["cy@vertigo.dk", "dan@vertigo.dk", "gmail@gmail.com"]);
    expect(out[5].error).toContain("400");
    // Shared acting as the admin who pressed the button, not as the service account.
    expect([...g.sharedAs]).toEqual(["owner@vertigo.dk"]);
  });

  it("stops at once when the admin pressing the button may not manage the calendar's sharing", async () => {
    const g = new FakeGoogle();
    await expect(shareCalendarWith("cal", [{ name: "dan", email: "dan@vertigo.dk" }], g.client, "bo@vertigo.dk")).rejects.toThrow("may not manage sharing");
    expect(g.shared).toEqual([]);
  });
});
