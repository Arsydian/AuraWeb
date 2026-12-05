/**
 * `npm run --silent openapi > openapi.json`  (--silent keeps npm's banner out of the file)
 *
 * Print the API's OpenAPI 3.1 document without starting a server — e.g. to
 * generate Aura's Dart client or to review API changes in a pull request.
 * The same document is served at /api/v1/openapi.json.
 */
import { createRouter } from "../worker/app";
import { OPENAPI_CONFIG, registerV1 } from "../worker/api/v1";

const router = createRouter();
registerV1(router);
console.log(JSON.stringify(router.getOpenAPI31Document(OPENAPI_CONFIG), null, 2));
