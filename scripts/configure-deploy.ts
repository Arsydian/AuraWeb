/**
 * `npm run configure:deploy` — put this deployment's values into wrangler.jsonc.
 *
 * Part of the Workers Builds build command (docs/deployment.md):
 *
 *   npm run configure:deploy && npm run build
 *
 * It reads these build variables (Workers & Pages → auraweb → Settings →
 * Build → Variables and secrets) and writes them into wrangler.jsonc:
 *
 *   AURAWEB_DOMAIN      hostname of the site, e.g. books.example.com
 *                       (sets the custom-domain route and PUBLIC_URL)
 *   ACCESS_TEAM_DOMAIN  Zero Trust team domain, e.g. your-team.cloudflareaccess.com
 *   ACCESS_AUD          AUD tag of the Access application
 *   D1_DATABASE_ID      id of the `auraweb` D1 database
 *
 * It has to run before `vite build`, which copies wrangler.jsonc into the
 * build output that `wrangler deploy` uses. It edits wrangler.jsonc in place,
 * which is fine on the build server (its checkout is thrown away). If you run
 * it on your own computer, don't commit the result: the repository is public.
 *
 * Fails, and so stops the deploy, if any value is missing or malformed.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { applyDeployValues, DeployConfigError } from "./lib/deploy-config";

const CONFIG = new URL("../wrangler.jsonc", import.meta.url);

try {
  const before = readFileSync(CONFIG, "utf8");
  const after = applyDeployValues(before, process.env);
  if (after !== before) writeFileSync(CONFIG, after);
  console.log("wrangler.jsonc is configured for this deployment.");
} catch (err) {
  if (!(err instanceof DeployConfigError)) throw err;
  console.error(`configure-deploy: ${err.message}`);
  process.exit(1);
}
