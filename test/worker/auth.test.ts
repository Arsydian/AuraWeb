/**
 * Authentication and authorization: Access tokens, roles, device pairing,
 * token refresh/rotation and the admin users API.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { can, permissionsOf } from "../../worker/auth/permissions";
import { decodeSetup } from "../../worker/auth/tokens";
import { buildInviteEmail } from "../../worker/email/postlet";
import {
  accessJwt,
  anon,
  asDevice,
  asService,
  asUser,
  call,
  callJson,
  makeUser,
  pairDevice,
  uniqueEmail,
} from "./helpers/client";

describe("Access token checks", () => {
  it("rejects requests without an Access token", async () => {
    const res = await call(anon, "/api/v1/me");
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: "unauthorized" } });
  });

  it("rejects a token for another application", async () => {
    const token = await accessJwt({ email: uniqueEmail(), aud: ["someone-else"] });
    const res = await call(anon, "/api/v1/me", { headers: { "Cf-Access-Jwt-Assertion": token } });
    expect(res.status).toBe(401);
  });

  it("rejects an expired token", async () => {
    const past = Math.floor(Date.now() / 1000) - 10;
    const token = await accessJwt({ email: uniqueEmail(), exp: past });
    const res = await call(anon, "/api/v1/me", { headers: { "Cf-Access-Jwt-Assertion": token } });
    expect(res.status).toBe(401);
  });

  it("rejects a tampered token", async () => {
    const token = await accessJwt({ email: uniqueEmail() });
    const [h, , s] = token.split(".");
    const forged = `${h}.${btoa(JSON.stringify({ email: "admin@example.com" }))}.${s}`;
    const res = await call(anon, "/api/v1/me", { headers: { "Cf-Access-Jwt-Assertion": forged } });
    expect(res.status).toBe(401);
  });

  it("accepts the CF_Authorization cookie browsers send", async () => {
    const token = await accessJwt({ email: uniqueEmail() });
    const res = await call(anon, "/api/v1/me", { headers: { Cookie: `CF_Authorization=${token}` } });
    expect(res.status).toBe(200);
  });

  it("leaves /health open", async () => {
    expect((await call(anon, "/api/v1/health")).status).toBe(200);
  });
});

describe("users and roles", () => {
  it("creates new people as listeners", async () => {
    const email = uniqueEmail();
    const me = await callJson(asUser(email), "/api/v1/me");
    expect(me.user).toMatchObject({ email, role: "listener" });
    expect(me.permissions).toEqual(["listen"]);
    expect(me.via).toBe("browser");
  });

  it("makes ADMIN_EMAILS admins", async () => {
    const me = await callJson(asUser("admin@example.com"), "/api/v1/me");
    expect(me.user.role).toBe("admin");
    expect(me.permissions).toContain("users.manage");
  });

  it("gives invited people their invited role on first sign-in", async () => {
    const { caller } = await makeUser("contributor");
    const me = await callJson(caller, "/api/v1/me");
    expect(me.user.role).toBe("contributor");
    expect(me.permissions).toContain("upload");
    expect(me.permissions).not.toContain("delete");

    const pu = await makeUser("power_user");
    const puMe = await callJson(pu.caller, "/api/v1/me");
    expect(puMe.user.role).toBe("power_user");
    expect(puMe.permissions).toEqual(
      expect.arrayContaining(["listen", "book.download", "podcast.subscribe", "podcast.download"]),
    );
    expect(puMe.permissions).not.toContain("upload");
    expect(puMe.permissions).not.toContain("delete");
  });

  it("enforces valid roles via DB CHECK constraint", async () => {
    const now = Date.now();
    await env.DB.prepare("INSERT INTO users (id, email, role, created_at) VALUES (?, ?, 'power_user', ?)")
      .bind(`u-${crypto.randomUUID()}`, uniqueEmail("db-pu"), now)
      .run();
    await expect(
      env.DB.prepare("INSERT INTO users (id, email, role, created_at) VALUES (?, ?, 'bogus', ?)")
        .bind(`u-${crypto.randomUUID()}`, uniqueEmail("db-bad"), now)
        .run(),
    ).rejects.toThrow();
    await expect(
      env.DB.prepare("INSERT INTO invites (email, role, created_at) VALUES (?, 'bogus', ?)")
        .bind(uniqueEmail("inv-bad"), now)
        .run(),
    ).rejects.toThrow();
  });

  it("updates display name and time zone, refusing unknown zones", async () => {
    const caller = asUser(uniqueEmail());
    const me = await callJson(caller, "/api/v1/me", {
      method: "PATCH",
      json: { name: "Sam", timezone: "America/New_York" },
    });
    expect(me.user).toMatchObject({ name: "Sam", timezone: "America/New_York" });
    await callJson(caller, "/api/v1/me", { method: "PATCH", json: { timezone: "Mars/Olympus" }, expect: 400 });
  });
});

describe("permission table", () => {
  it("nests listener ⊂ power_user ⊂ contributor ⊂ admin", () => {
    for (const p of permissionsOf("listener")) expect(can("power_user", p)).toBe(true);
    for (const p of permissionsOf("power_user")) expect(can("contributor", p)).toBe(true);
    for (const p of permissionsOf("contributor")) expect(can("admin", p)).toBe(true);
  });

  it("limits listener and power_user appropriately", () => {
    expect(can("listener", "book.download")).toBe(false);
    expect(can("listener", "podcast.subscribe")).toBe(false);
    expect(can("listener", "podcast.download")).toBe(false);

    for (const p of ["listen", "book.download", "podcast.subscribe", "podcast.download"] as const) {
      expect(can("power_user", p)).toBe(true);
    }
    for (const p of [
      "upload",
      "metadata.edit",
      "library.scan",
      "library.ingest.view",
      "delete",
      "podcast.unsubscribe",
      "users.manage",
      "devices.manage.all",
      "edits.revert",
    ] as const) {
      expect(can("power_user", p)).toBe(false);
    }
  });

  it("never lets contributors delete or manage users", () => {
    for (const p of ["delete", "podcast.unsubscribe", "users.manage", "devices.manage.all", "edits.revert"] as const) {
      expect(can("contributor", p)).toBe(false);
      expect(can("admin", p)).toBe(true);
    }
  });
});

describe("device pairing", () => {
  it("pairs, authenticates, refreshes with rotation, and signs out", async () => {
    const { caller, email } = await makeUser("listener");

    const code = await callJson(caller, "/api/v1/devices/pairing-code", { method: "POST" });
    expect(code.code).toMatch(/^[2-9A-HJKMNP-TV-Z]{4}-[2-9A-HJKMNP-TV-Z]{4}$/);
    const setup = decodeSetup(code.setup);
    expect(setup).toMatchObject({
      v: 1,
      url: "https://books.test",
      clientId: "test-client-id.access",
      code: code.code,
    });

    // Pairing is accepted in any case/spacing the person types it.
    const typed = code.code.toLowerCase().replace("-", " ");
    const pair = await callJson(asService(), "/api/v1/auth/pair", { json: { code: typed, deviceName: "Pixel" } });
    expect(pair.user.email).toBe(email);
    expect(pair.expiresIn).toBe(900);

    const me = await callJson(asDevice(pair.accessToken), "/api/v1/me");
    expect(me).toMatchObject({ via: "device", deviceId: pair.deviceId, user: { email } });

    // The code is single-use.
    await callJson(asService(), "/api/v1/auth/pair", { json: { code: code.code, deviceName: "Again" }, expect: 401 });

    // Refresh rotates the refresh token…
    const r1 = await callJson(asService(), "/api/v1/auth/refresh", { json: { refreshToken: pair.refreshToken } });
    expect(r1.refreshToken).not.toBe(pair.refreshToken);
    // …but the previous one still works inside the grace window (lost response on a bad network).
    const r2 = await callJson(asService(), "/api/v1/auth/refresh", { json: { refreshToken: pair.refreshToken } });
    expect(r2.deviceId).toBe(pair.deviceId);

    // Sign out revokes the device: its tokens stop working.
    await callJson(asDevice(r2.accessToken), "/api/v1/auth/logout", { method: "POST" });
    await callJson(asDevice(r2.accessToken), "/api/v1/me", { expect: 401 });
    await callJson(asService(), "/api/v1/auth/refresh", { json: { refreshToken: r2.refreshToken }, expect: 401 });
  });

  it("allows one grace retry of the previous refresh token and signs out a device whose tokens are replayed", async () => {
    let paired = 0;
    /** Pair a fresh device; returns its first token pair. */
    async function pairDevice() {
      const { caller } = await makeUser("listener");
      const code = await callJson(caller, "/api/v1/devices/pairing-code", { method: "POST" });
      return callJson(asService(), "/api/v1/auth/pair", {
        json: { code: code.code, deviceName: "Phone" },
        headers: { "CF-Connecting-IP": `198.51.100.${++paired}` },
      });
    }
    // Refresh is rate limited per client IP; give each call its own address.
    let ip = 0;
    const refresh = (refreshToken: string, expect = 200) =>
      callJson(asService(), "/api/v1/auth/refresh", {
        json: { refreshToken },
        expect,
        headers: { "CF-Connecting-IP": `192.0.2.${++ip}` },
      });

    // Normal use: each new token rotates again, any number of times.
    const a = await pairDevice();
    let current = a.refreshToken;
    for (let i = 0; i < 3; i++) current = (await refresh(current)).refreshToken;
    await callJson(asDevice((await refresh(current)).accessToken), "/api/v1/me");

    // Lost response: R1 → R2 (never received), retry R1 → R3. R3 keeps working.
    const b = await pairDevice();
    await refresh(b.refreshToken); // R2, lost
    const r3 = await refresh(b.refreshToken);
    const r4 = await refresh(r3.refreshToken);
    await callJson(asDevice(r4.accessToken), "/api/v1/me");

    // The previous token a second time is a replay: the device is signed out.
    const c = await pairDevice();
    await refresh(c.refreshToken);
    await refresh(c.refreshToken); // the one grace use
    await refresh(c.refreshToken, 401);
    const cRow = await env.DB.prepare("SELECT revoked_at FROM devices WHERE id = ?")
      .bind(c.deviceId)
      .first<{ revoked_at: number | null }>();
    expect(cRow?.revoked_at).not.toBeNull();

    // Stolen R1 used in the grace window after the app rotated to R2: the app's
    // R2 is now superseded, and presenting it signs the device out for both.
    const d = await pairDevice();
    const appTokens = await refresh(d.refreshToken); // the app: R1 → R2
    const thief = await refresh(d.refreshToken); // the thief: R1 → R3
    await refresh(appTokens.refreshToken, 401); // the app's next refresh
    await callJson(asDevice(thief.accessToken), "/api/v1/me", { expect: 401 });
    await refresh(thief.refreshToken, 401);

    // The previous token after the grace window is refused (and the device signed out).
    const e = await pairDevice();
    const e2 = await refresh(e.refreshToken);
    await env.DB.prepare("UPDATE devices SET rotated_at = ? WHERE id = ?")
      .bind(Date.now() - 10 * 60_000, e.deviceId)
      .run();
    await refresh(e.refreshToken, 401);
    await refresh(e2.refreshToken, 401);
  }, 20_000); // ~25 requests: slow when the whole suite runs at once

  it("refuses expired pairing codes", async () => {
    const { caller } = await makeUser("listener");
    const code = await callJson(caller, "/api/v1/devices/pairing-code", { method: "POST" });
    await env.DB.prepare("UPDATE pairing_codes SET expires_at = ?")
      .bind(Date.now() - 1)
      .run();
    await callJson(asService(), "/api/v1/auth/pair", { json: { code: code.code, deviceName: "Late" }, expect: 401 });
  });

  it("only accepts the Aura service token for pairing", async () => {
    const { caller } = await makeUser("listener");
    const code = await callJson(caller, "/api/v1/devices/pairing-code", { method: "POST" });
    // A browser user can't pair…
    await callJson(caller, "/api/v1/auth/pair", { json: { code: code.code, deviceName: "x" }, expect: 403 });
    // …nor can another service token from the same Zero Trust organization.
    await callJson(asService("other-service.access"), "/api/v1/auth/pair", {
      json: { code: code.code, deviceName: "x" },
      expect: 403,
    });
  });

  it("rejects device tokens that are forged or missing", async () => {
    await callJson(asDevice("at1.eyJ1IjoieCJ9.bad"), "/api/v1/me", { expect: 401 });
    await callJson(asService(), "/api/v1/me", { expect: 401 });
  });

  it("lets owners revoke their devices; others can't see them", async () => {
    const a = await makeUser("listener");
    const b = await makeUser("listener");
    const pair = await pairDevice(a.caller);
    const list = await callJson(a.caller, "/api/v1/devices");
    expect(list.devices.map((d: { id: string }) => d.id)).toContain(pair.deviceId);
    await callJson(b.caller, `/api/v1/devices/${pair.deviceId}`, { method: "DELETE", expect: 404 });
    await callJson(b.caller, "/api/v1/devices?all=true", { expect: 403 });
    await callJson(a.caller, `/api/v1/devices/${pair.deviceId}`, { method: "DELETE" });
    await callJson(asDevice(pair.accessToken), "/api/v1/me", { expect: 401 });
  });
});

describe("admin users API", () => {
  it("is admin-only", async () => {
    const contributor = await makeUser("contributor");
    await callJson(contributor.caller, "/api/v1/users", { expect: 403 });
    await callJson(contributor.caller, "/api/v1/users/invites", {
      json: { email: uniqueEmail(), role: "listener" },
      expect: 403,
    });
  });

  it("invites with a role and reminds about the Access policy", async () => {
    const admin = await makeUser("admin");
    const email = uniqueEmail("invitee");
    const res = await callJson(admin.caller, "/api/v1/users/invites", { json: { email, role: "contributor" } });
    expect(res.invite).toMatchObject({ email, role: "contributor" });
    expect(res.emailSent).toBe(false); // Postlet isn't configured in tests
    expect(res.accessReminder).toMatch(/Access policy/);

    const me = await callJson(asUser(email), "/api/v1/me");
    expect(me.user.role).toBe("contributor");
    const list = await callJson(admin.caller, "/api/v1/users");
    expect(list.invites.find((i: { email: string }) => i.email === email).acceptedAt).not.toBeNull();

    const puEmail = uniqueEmail("pu-invitee");
    const puInvite = await callJson(admin.caller, "/api/v1/users/invites", {
      json: { email: puEmail, role: "power_user" },
    });
    expect(puInvite.invite).toMatchObject({ email: puEmail, role: "power_user" });
    const puMe = await callJson(asUser(puEmail), "/api/v1/me");
    expect(puMe.user.role).toBe("power_user");
    expect(puMe.permissions).toEqual(permissionsOf("power_user"));
    await callJson(asUser(puEmail), "/api/v1/library/ingest", { expect: 403 });
    await callJson(asUser(puEmail), "/api/v1/uploads", {
      json: { library: "books", path: "A/B/c.mp3", size: 10 },
      expect: 403,
    });

    const emailMsg = buildInviteEmail({ inviterName: "Admin", role: "power_user", url: "https://books.test" });
    expect(emailMsg.textBody).toContain("download books and subscribe to podcasts");
    expect(emailMsg.htmlBody).toContain("download books and subscribe to podcasts");
  });

  it("changes roles but never demotes an ADMIN_EMAILS admin", async () => {
    const admin = await makeUser("admin");
    const listener = await makeUser("listener");
    const promoted = await callJson(admin.caller, `/api/v1/users/${listener.id}`, {
      method: "PATCH",
      json: { role: "power_user" },
    });
    expect(promoted.role).toBe("power_user");
    const updated = await callJson(admin.caller, `/api/v1/users/${listener.id}`, {
      method: "PATCH",
      json: { role: "contributor" },
    });
    expect(updated.role).toBe("contributor");
    await callJson(admin.caller, `/api/v1/users/${admin.id}`, {
      method: "PATCH",
      json: { role: "listener" },
      expect: 400,
    });
  });

  it("keeps at least one admin, including when an admin's email is invited again", async () => {
    const admin = await makeUser("admin");
    const other = await makeUser("contributor");
    await callJson(admin.caller, `/api/v1/users/${other.id}`, { method: "PATCH", json: { role: "admin" } });

    // With two admins, inviting one with a lower role demotes them…
    await callJson(admin.caller, "/api/v1/users/invites", {
      method: "POST",
      json: { email: other.email, role: "listener" },
    });
    expect((await callJson(other.caller, "/api/v1/me")).user.role).toBe("listener");

    // …but not the last one. Make `other` the only admin (the ADMIN_EMAILS admin
    // is set aside directly, without a request that would promote them back).
    await callJson(admin.caller, `/api/v1/users/${other.id}`, { method: "PATCH", json: { role: "admin" } });
    await env.DB.prepare("UPDATE users SET role = 'listener' WHERE role = 'admin' AND id != ?").bind(other.id).run();
    await callJson(other.caller, "/api/v1/users/invites", {
      method: "POST",
      json: { email: other.email, role: "listener" },
      expect: 400,
    });
    await callJson(other.caller, `/api/v1/users/${other.id}`, {
      method: "PATCH",
      json: { role: "contributor" },
      expect: 400,
    });
    const row = await env.DB.prepare("SELECT role FROM users WHERE id = ?").bind(other.id).first<{ role: string }>();
    expect(row?.role).toBe("admin");
  });

  it("removes someone, signing out their devices at once", async () => {
    const admin = await makeUser("admin");
    const leaving = await makeUser("contributor");
    const device = await pairDevice(leaving.caller);
    await callJson(asDevice(device.accessToken), "/api/v1/me");

    await callJson(leaving.caller, `/api/v1/users/${admin.id}`, { method: "DELETE", expect: 403 });
    await callJson(admin.caller, `/api/v1/users/${admin.id}`, { method: "DELETE", expect: 400 }); // yourself
    await callJson(admin.caller, `/api/v1/users/${leaving.id}`, { method: "DELETE" });

    const list = await callJson(admin.caller, "/api/v1/users");
    expect(list.users.some((u: { id: string }) => u.id === leaving.id)).toBe(false);
    expect(list.invites.some((i: { email: string }) => i.email === leaving.email)).toBe(false);
    // The device's access token stops working right away, not when it expires.
    expect((await call(asDevice(device.accessToken), "/api/v1/me")).status).toBe(401);
    await callJson(admin.caller, `/api/v1/users/${leaving.id}`, { method: "DELETE", expect: 404 });
  });
});
