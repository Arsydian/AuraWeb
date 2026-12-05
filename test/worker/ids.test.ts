/**
 * Id helpers and the schema migration. A quick check that the test runtime,
 * D1 migrations and WebCrypto all work before the heavier suites run.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { randomId, randomSecret, stableId } from "../../worker/lib/ids";

describe("ids", () => {
  it("makes random ids of the requested length from the base32 alphabet", () => {
    const id = randomId(20);
    expect(id).toMatch(/^[0-9a-hjkmnp-tv-z]{20}$/);
    expect(randomId()).not.toEqual(randomId());
  });

  it("derives the same stable id for the same input, different for different input", async () => {
    const a = await stableId("item", "audiobooks/Andy Weir/Project Hail Mary/");
    const b = await stableId("item", "audiobooks/Andy Weir/Project Hail Mary/");
    const c = await stableId("item", "audiobooks/Andy Weir/The Martian/");
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    expect(a).toHaveLength(16);
  });

  it("makes url-safe secrets", () => {
    expect(randomSecret()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe("schema", () => {
  it("seeds the two libraries", async () => {
    const { results } = await env.DB.prepare("SELECT id, prefix FROM libraries ORDER BY id").all();
    expect(results).toEqual([
      { id: "books", prefix: "audiobooks/" },
      { id: "podcasts", prefix: "podcasts/" },
    ]);
  });
});
