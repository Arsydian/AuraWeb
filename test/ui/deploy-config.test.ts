/**
 * The build-time step that fills this deployment's values into wrangler.jsonc
 * (scripts/lib/deploy-config.ts). It runs against the real wrangler.jsonc, so
 * an edit to the config that would break the build fails here first.
 */
import { describe, expect, it } from "vitest";
import { applyDeployValues, DeployConfigError, PLACEHOLDERS } from "../../scripts/lib/deploy-config";
import CONFIG from "../../wrangler.jsonc?raw";

const VALUES = {
  AURAWEB_DOMAIN: "audio.example.org",
  ACCESS_TEAM_DOMAIN: "household.cloudflareaccess.com",
  ACCESS_AUD: "4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2",
  D1_DATABASE_ID: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
};

describe("applyDeployValues", () => {
  it("keeps the committed wrangler.jsonc free of real deployment values", () => {
    for (const placeholder of Object.values(PLACEHOLDERS)) expect(CONFIG).toContain(`"${placeholder}"`);
    expect(CONFIG).toContain('"PUBLIC_URL": "https://books.example.com"');
  });

  it("fills in the route, Access values, public URL and database id", () => {
    const out = applyDeployValues(CONFIG, VALUES);
    expect(out).toContain('{ "pattern": "audio.example.org", "custom_domain": true }');
    expect(out).toContain('"PUBLIC_URL": "https://audio.example.org"');
    expect(out).toContain('"ACCESS_TEAM_DOMAIN": "household.cloudflareaccess.com"');
    expect(out).toContain(`"ACCESS_AUD": "${VALUES.ACCESS_AUD}"`);
    expect(out).toContain(`"database_id": "${VALUES.D1_DATABASE_ID}"`);
    for (const placeholder of Object.values(PLACEHOLDERS)) expect(out).not.toContain(`"${placeholder}"`);
    // Only those values change.
    expect(out.split("\n").length).toBe(CONFIG.split("\n").length);
  });

  it("tidies values pasted with a scheme, spaces or capitals", () => {
    const out = applyDeployValues(CONFIG, {
      ...VALUES,
      AURAWEB_DOMAIN: " https://Audio.Example.org/ ",
      ACCESS_TEAM_DOMAIN: "https://household.cloudflareaccess.com",
      ACCESS_AUD: "AAA111, bbb222",
    });
    expect(out).toContain('"pattern": "audio.example.org"');
    expect(out).toContain('"ACCESS_TEAM_DOMAIN": "household.cloudflareaccess.com"');
    expect(out).toContain('"ACCESS_AUD": "aaa111,bbb222"');
  });

  it("refuses to build while any value is still a placeholder", () => {
    expect(() => applyDeployValues(CONFIG, {})).toThrow(DeployConfigError);
    const { ACCESS_AUD: _aud, ...withoutAud } = VALUES;
    expect(() => applyDeployValues(CONFIG, withoutAud)).toThrow(/ACCESS_AUD/);
    expect(() => applyDeployValues(CONFIG, { ...VALUES, D1_DATABASE_ID: "  " })).toThrow(/D1_DATABASE_ID/);
  });

  it("accepts a config that already has its values", () => {
    const configured = applyDeployValues(CONFIG, VALUES);
    expect(applyDeployValues(configured, {})).toBe(configured);
  });

  it("rejects malformed values", () => {
    expect(() => applyDeployValues(CONFIG, { ...VALUES, AURAWEB_DOMAIN: "not a host" })).toThrow(/AURAWEB_DOMAIN/);
    expect(() => applyDeployValues(CONFIG, { ...VALUES, D1_DATABASE_ID: "auraweb" })).toThrow(/D1_DATABASE_ID/);
    expect(() => applyDeployValues(CONFIG, { ...VALUES, ACCESS_AUD: 'a"b' })).toThrow(/ACCESS_AUD/);
  });

  it("fails loudly if the config no longer has the expected fields", () => {
    const noRoute = CONFIG.replace(/"routes".*\r?\n/, "");
    expect(() => applyDeployValues(noRoute, VALUES)).toThrow(/custom-domain route/);
  });
});
