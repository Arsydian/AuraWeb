#!/usr/bin/env node
/**
 * One-time Cloudflare setup for AuraWeb, using your logged-in wrangler.
 *
 *   npm run setup:cloudflare             create D1, R2, queues and R2 event notifications
 *   npm run setup:cloudflare -- secrets  set the Worker's secrets (after the first deploy)
 *
 * Safe to re-run: anything that already exists is left alone. The D1 database
 * id is written into wrangler.jsonc in place of the placeholder.
 *
 * What it does NOT do (dashboard steps, see docs/zero-trust-setup.md):
 * the Access application, Google login, the aura-app service token, WAF rules.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";

const DB_NAME = "auraweb";
const BUCKET = "auraweb-library";
const QUEUES = ["auraweb-events", "auraweb-jobs", "auraweb-dlq"];
/** Only these prefixes notify; AuraWeb's own _derived/ covers never do. */
const NOTIFY_PREFIXES = ["audiobooks/", "podcasts/"];
const CONFIG = new URL("../wrangler.jsonc", import.meta.url);
const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";

// On Windows, npx is a .cmd shim that needs a shell.
const isWindows = process.platform === "win32";

/**
 * Run wrangler and return stdout. Throws with stderr on failure.
 * @param {string[]} args
 * @param {{ input?: string }} [options]
 */
function wrangler(args, options = {}) {
  const result = spawnSync("npx", ["wrangler", ...args], {
    encoding: "utf8",
    input: options.input,
    shell: isWindows,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    const error = new Error(`wrangler ${args.join(" ")} failed:\n${result.stderr || result.stdout}`);
    error.output = `${result.stdout}\n${result.stderr}`;
    throw error;
  }
  return result.stdout;
}

/** Run a step that may fail only because the thing already exists. */
function createIfMissing(label, args) {
  try {
    wrangler(args);
    console.log(`  ✓ created ${label}`);
  } catch (err) {
    if (/already exists|already taken|conflict|duplicate|10004|11009/i.test(err.output ?? err.message)) {
      console.log(`  • ${label} already exists`);
    } else {
      throw err;
    }
  }
}

/** Create the D1 database (or find it) and put its id in wrangler.jsonc. */
function setupDatabase() {
  console.log("D1 database");
  const list = JSON.parse(wrangler(["d1", "list", "--json"]));
  let db = list.find((d) => d.name === DB_NAME);
  if (db) {
    console.log(`  • ${DB_NAME} already exists`);
  } else {
    const out = wrangler(["d1", "create", DB_NAME]);
    const id = /"database_id":\s*"([0-9a-f-]{36})"/.exec(out)?.[1] ?? /([0-9a-f]{8}-[0-9a-f-]{27})/.exec(out)?.[1];
    if (!id) throw new Error(`Couldn't find the new database id in:\n${out}`);
    db = { uuid: id };
    console.log(`  ✓ created ${DB_NAME}`);
  }
  const config = readFileSync(CONFIG, "utf8");
  if (config.includes(PLACEHOLDER_ID)) {
    writeFileSync(CONFIG, config.replace(PLACEHOLDER_ID, db.uuid));
    console.log(`  ✓ wrote database_id ${db.uuid} to wrangler.jsonc`);
  } else if (!config.includes(db.uuid)) {
    console.log(`  ! wrangler.jsonc has a different database_id; expected ${db.uuid}`);
  }
}

/** Bucket, queues, and the R2 → queue notification rules. */
function setupStorageAndQueues() {
  console.log("R2 bucket");
  createIfMissing(BUCKET, ["r2", "bucket", "create", BUCKET]);

  console.log("Queues");
  for (const queue of QUEUES) createIfMissing(queue, ["queues", "create", queue]);

  console.log("R2 event notifications");
  for (const prefix of NOTIFY_PREFIXES) {
    createIfMissing(`${BUCKET}/${prefix} → auraweb-events`, [
      "r2",
      "bucket",
      "notification",
      "create",
      BUCKET,
      "--event-type",
      "object-create",
      "object-delete",
      "--queue",
      "auraweb-events",
      "--prefix",
      prefix,
      "--description",
      `AuraWeb ingest (${prefix})`,
    ]);
  }
}

/** Ask a question on the terminal. */
async function ask(rl, question, { required = true } = {}) {
  for (;;) {
    const answer = (await rl.question(question)).trim();
    if (answer || !required) return answer;
  }
}

/** Set Worker secrets (run after the first `npm run deploy`). */
async function setupSecrets() {
  let existing = [];
  try {
    existing = JSON.parse(wrangler(["secret", "list", "--format", "json"])).map((s) => s.name);
  } catch {
    console.error("Couldn't list secrets. Deploy the Worker first (npm run deploy), then re-run this step.");
    process.exit(1);
  }
  const put = (name, value) => {
    wrangler(["secret", "put", name], { input: value });
    console.log(`  ✓ ${name}`);
  };
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("Worker secrets (values are sent to Cloudflare, never written to disk)");
    if (existing.includes("TOKEN_SIGNING_KEY")) {
      console.log("  • TOKEN_SIGNING_KEY already set (rotating it signs every Aura device out within 15 minutes)");
    } else {
      put("TOKEN_SIGNING_KEY", randomBytes(32).toString("base64url"));
    }
    if (!existing.includes("ADMIN_EMAILS")) {
      put("ADMIN_EMAILS", await ask(rl, "  Admin email(s), comma-separated: "));
    }
    if (!existing.includes("AURA_SERVICE_TOKEN_ID")) {
      console.log("  The aura-app service token (Zero Trust → Access → Service auth):");
      put("AURA_SERVICE_TOKEN_ID", await ask(rl, "    Client ID: "));
      put("AURA_SERVICE_TOKEN_SECRET", await ask(rl, "    Client Secret: "));
    }
    if (!existing.includes("GOOGLE_BOOKS_API_KEY")) {
      // Optional: Google Books works without a key, on a shared quota that often runs out.
      const key = await ask(rl, "  Google Books API key (optional, Enter to skip): ", { required: false });
      if (key) put("GOOGLE_BOOKS_API_KEY", key);
    }
    const postlet = await ask(rl, "  Send invite emails through Postlet? (y/N) ", { required: false });
    if (/^y/i.test(postlet)) {
      put("POSTLET_URL", await ask(rl, "    Postlet URL: "));
      put("POSTLET_API_KEY", await ask(rl, "    API key: "));
      put("POSTLET_FROM_ADDRESS", await ask(rl, "    From address: "));
      const id = await ask(rl, "    Access service token Client ID for Postlet (blank if none): ", { required: false });
      if (id) {
        put("POSTLET_ACCESS_CLIENT_ID", id);
        put("POSTLET_ACCESS_CLIENT_SECRET", await ask(rl, "    Client Secret: "));
      }
    }
  } finally {
    rl.close();
  }
}

// ─── Main ────────────────────────────────────────────────────────────────────

try {
  wrangler(["whoami"]);
} catch {
  console.error("Not logged in to Cloudflare. Run `npx wrangler login` first.");
  process.exit(1);
}

if (process.argv[2] === "secrets") {
  await setupSecrets();
} else {
  setupDatabase();
  setupStorageAndQueues();
  console.log(
    "\nDone. Next: set ACCESS_AUD in wrangler.jsonc (docs/zero-trust-setup.md), " +
      "`npm run deploy`, then `npm run setup:cloudflare -- secrets`.",
  );
}
