/**
 * The People page's helpers: which invites still count as pending, and the
 * one-line summary under each member.
 */
import { describe, expect, it } from "vitest";
import type { Invite, UserAdmin } from "../../shared/schemas";
import { memberDetails, pendingInvites, ROLE_INFO } from "../../web/pages/people";

const NOW = Date.UTC(2026, 11, 4, 12);

function user(fields: Partial<UserAdmin> = {}): UserAdmin {
  return {
    id: "u1",
    email: "sam@example.com",
    name: "Sam",
    role: "listener",
    timezone: null,
    createdAt: Date.UTC(2026, 2, 3),
    lastSeenAt: null,
    deviceCount: 0,
    ...fields,
  };
}

function invite(email: string, acceptedAt: number | null = null): Invite {
  return { email, role: "contributor", invitedBy: "u0", createdAt: NOW - 1000, acceptedAt };
}

describe("pending invites", () => {
  it("leaves out used invites and people who are already members", () => {
    const invites = [invite("new@example.com"), invite("used@example.com", NOW), invite("sam@example.com")];
    expect(pendingInvites(invites, [user()]).map((i) => i.email)).toEqual(["new@example.com"]);
  });
});

describe("member details", () => {
  it("says when they joined, were last seen, and how many devices they have", () => {
    expect(memberDetails(user(), NOW)).toMatch(/^Joined .+ · not seen yet$/);
    expect(memberDetails(user({ lastSeenAt: NOW - 2 * 3_600_000, deviceCount: 1 }), NOW)).toMatch(
      / · seen 2 hours ago · 1 device$/,
    );
    expect(memberDetails(user({ lastSeenAt: NOW, deviceCount: 3 }), NOW)).toMatch(/ · 3 devices$/);
  });
});

describe("roles", () => {
  it("describes every role", () => {
    expect(Object.keys(ROLE_INFO)).toEqual(["listener", "power_user", "contributor", "admin"]);
  });
});
