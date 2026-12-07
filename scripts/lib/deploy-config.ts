/**
 * Fills the deployment-specific values into the text of wrangler.jsonc.
 *
 * The repository is public, so wrangler.jsonc only holds placeholders for the
 * site's hostname, the Zero Trust team, the Access audience and the D1
 * database id. On the build server, scripts/configure-deploy.ts calls this
 * with the Workers Builds build variables and writes the result back before
 * `vite build` copies the config into the build output.
 *
 * Kept free of Node imports so the tests can run it directly.
 */

/** The build variables this reads. */
export interface DeployValues {
  /** Hostname the site is served on, e.g. books.example.com. */
  AURAWEB_DOMAIN?: string;
  /** Zero Trust team domain, e.g. your-team.cloudflareaccess.com. */
  ACCESS_TEAM_DOMAIN?: string;
  /** AUD tag(s) of the Access application, comma-separated. */
  ACCESS_AUD?: string;
  /** Id of the `auraweb` D1 database. */
  D1_DATABASE_ID?: string;
}

/** Placeholder values committed in wrangler.jsonc. None may reach a deploy. */
export const PLACEHOLDERS = {
  AURAWEB_DOMAIN: "books.example.com",
  ACCESS_TEAM_DOMAIN: "your-team.cloudflareaccess.com",
  ACCESS_AUD: "replace-with-access-aud-tag",
  D1_DATABASE_ID: "00000000-0000-0000-0000-000000000000",
} as const satisfies Record<keyof DeployValues, string>;

/** Thrown with a message meant for the build log. */
export class DeployConfigError extends Error {}

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AUD_LIST = /^[0-9a-z-]+(,[0-9a-z-]+)*$/;

/** Trim, lower-case and drop a pasted scheme or trailing slash from a hostname. */
function cleanHostname(name: string, value: string): string {
  const host = value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  if (!HOSTNAME.test(host))
    throw new DeployConfigError(`${name} must be a hostname like books.example.com, not "${value}"`);
  return host;
}

/** Normalise and check each value that was given. Unset or blank values stay undefined. */
function validate(values: DeployValues): DeployValues {
  const out: DeployValues = {};
  const given = (v: string | undefined): v is string => typeof v === "string" && v.trim() !== "";
  if (given(values.AURAWEB_DOMAIN)) out.AURAWEB_DOMAIN = cleanHostname("AURAWEB_DOMAIN", values.AURAWEB_DOMAIN);
  if (given(values.ACCESS_TEAM_DOMAIN)) {
    out.ACCESS_TEAM_DOMAIN = cleanHostname("ACCESS_TEAM_DOMAIN", values.ACCESS_TEAM_DOMAIN);
  }
  if (given(values.ACCESS_AUD)) {
    // Several tags are allowed (comma-separated), e.g. while moving to a new Access app.
    const aud = values.ACCESS_AUD.replace(/\s+/g, "").toLowerCase();
    if (!AUD_LIST.test(aud))
      throw new DeployConfigError("ACCESS_AUD must be the Access app's AUD tag (comma-separate several)");
    out.ACCESS_AUD = aud;
  }
  if (given(values.D1_DATABASE_ID)) {
    const id = values.D1_DATABASE_ID.trim().toLowerCase();
    if (!UUID.test(id))
      throw new DeployConfigError(`D1_DATABASE_ID must be a database id (a UUID), not "${values.D1_DATABASE_ID}"`);
    out.D1_DATABASE_ID = id;
  }
  return out;
}

/**
 * Replace the one string value matched by `pattern` (whose first group is the
 * text before the value). The pattern must match exactly once, so an edit to
 * wrangler.jsonc that breaks this fails the build instead of deploying
 * placeholders.
 */
function replaceOnce(text: string, pattern: RegExp, value: string, what: string): string {
  const matches = text.match(new RegExp(pattern.source, "g")) ?? [];
  if (matches.length !== 1) {
    throw new DeployConfigError(`Expected one ${what} in wrangler.jsonc, found ${matches.length}`);
  }
  return text.replace(pattern, (_all, before: string) => `${before}${JSON.stringify(value)}`);
}

/**
 * Return wrangler.jsonc's text with the given values filled in. Values that
 * aren't given keep what the file has. Throws if any placeholder is left, so
 * a build without its variables fails instead of deploying a broken Worker.
 */
export function applyDeployValues(text: string, values: DeployValues): string {
  const v = validate(values);
  let out = text;
  if (v.AURAWEB_DOMAIN) {
    out = replaceOnce(
      out,
      /("pattern"\s*:\s*)"[^"]*"(?=\s*,\s*"custom_domain")/,
      v.AURAWEB_DOMAIN,
      "custom-domain route",
    );
    out = replaceOnce(out, /("PUBLIC_URL"\s*:\s*)"[^"]*"/, `https://${v.AURAWEB_DOMAIN}`, "PUBLIC_URL");
  }
  if (v.ACCESS_TEAM_DOMAIN) {
    out = replaceOnce(out, /("ACCESS_TEAM_DOMAIN"\s*:\s*)"[^"]*"/, v.ACCESS_TEAM_DOMAIN, "ACCESS_TEAM_DOMAIN");
  }
  if (v.ACCESS_AUD) out = replaceOnce(out, /("ACCESS_AUD"\s*:\s*)"[^"]*"/, v.ACCESS_AUD, "ACCESS_AUD");
  if (v.D1_DATABASE_ID) out = replaceOnce(out, /("database_id"\s*:\s*)"[^"]*"/, v.D1_DATABASE_ID, "database_id");

  // Look only at quoted values, so the placeholders may still appear in comments.
  const missing = (Object.keys(PLACEHOLDERS) as (keyof DeployValues)[]).filter((name) =>
    out.includes(`"${PLACEHOLDERS[name]}"`),
  );
  if (missing.length > 0) {
    throw new DeployConfigError(
      `Set these build variables (Workers & Pages → auraweb → Settings → Build → Variables and secrets): ${missing.join(", ")}`,
    );
  }
  return out;
}
