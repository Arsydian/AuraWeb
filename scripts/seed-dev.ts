/**
 * `npm run seed:dev` — sample library for local development.
 *
 * Local R2 sends no event notifications, so a fresh `npm run dev` has an empty
 * library. This script fills the *local* bindings (the same .wrangler/state the
 * dev server uses) with:
 *   - 8 short sample audiobooks (synthetic silent MP3s with chapters, ABS-style
 *     metadata.json, and generated gradient covers; one book has no cover and
 *     one is split into three files),
 *   - a podcast show with four episodes,
 *   - two weeks of listening history and some progress for DEV_EMAIL.
 * Files go through the real ingest code (scanFolder), exactly as an upload would.
 *
 * Run `npm run db:migrate:local` first. Safe to run again: it overwrites the
 * same files and rows. Never touches the remote (production) resources.
 */
import { deflateSync, crc32 } from "node:zlib";
import { getPlatformProxy } from "wrangler";
import { makeMp3, mp3Seconds } from "../test/fixtures/audio";
import { adminEmailSet, resolveBrowserUser } from "../worker/db/users";
import type { Env } from "../worker/env";
import { itemIdFor, scanFolder } from "../worker/ingest/scan-folder";

// ─── Sample content (all invented) ──────────────────────────────────────────

interface SampleBook {
  author: string;
  title: string;
  narrator: string;
  genres: string[];
  series?: { name: string; sequence: string };
  description: string;
  year: string;
  /** Cover gradient colors; omit for a book without a cover. */
  cover?: [string, string];
  /** Minutes of audio. */
  minutes: number;
  /** Split into this many files (default 1). */
  parts?: number;
}

const BOOKS: SampleBook[] = [
  {
    author: "Mara Quill",
    title: "The Glass Orchard",
    narrator: "Theo Lark",
    genres: ["Fantasy"],
    series: { name: "Orchard Cycle", sequence: "1" },
    description:
      "<p>In a valley where fruit grows from glass, a young grafter discovers that one tree remembers everything.</p><p>The first book of the Orchard Cycle.</p>",
    year: "2021",
    cover: ["#1fb6ff", "#7b2ff7"],
    minutes: 3,
  },
  {
    author: "Mara Quill",
    title: "Salt and Starlight",
    narrator: "Theo Lark",
    genres: ["Fantasy"],
    series: { name: "Orchard Cycle", sequence: "2" },
    description: "The orchard has spoken. Now the sea answers.",
    year: "2023",
    cover: ["#ff7a59", "#5b1a7a"],
    minutes: 2,
  },
  {
    author: "Idris Vale",
    title: "Orbit of Small Things",
    narrator: "June Okafor",
    genres: ["Science Fiction"],
    description: "A maintenance drone on a dying station keeps a diary nobody was meant to read.",
    year: "2019",
    cover: ["#00e5a0", "#003b5c"],
    minutes: 3,
    parts: 3,
  },
  {
    author: "Idris Vale",
    title: "Copperline",
    narrator: "June Okafor",
    genres: ["Science Fiction", "Thriller"],
    description: "A railway across a frozen planet, and the one passenger who never boards.",
    year: "2022",
    minutes: 2,
  },
  {
    author: "Hollis Brandt",
    title: "A Quiet Ledger",
    narrator: "Ruth Adeyemi",
    genres: ["Mystery"],
    description: "An accountant in a seaside town finds a column of numbers that adds up to a confession.",
    year: "2018",
    cover: ["#f5c542", "#6b2d0f"],
    minutes: 2,
  },
  {
    author: "Ines Sorel",
    title: "Northbound Tide",
    narrator: "Pascal Moreau",
    genres: ["Historical Fiction"],
    description: "Two sisters, one fishing boat, and the winter of 1888.",
    year: "2020",
    cover: ["#4facfe", "#0a2540"],
    minutes: 2,
  },
  {
    author: "Ines Sorel",
    title: "The Cartographer's Daughter",
    narrator: "Pascal Moreau",
    genres: ["Historical Fiction", "Romance"],
    description: "She inherits a map of a coast that doesn't exist yet.",
    year: "2024",
    cover: ["#ff4d8d", "#2b0a3d"],
    minutes: 2,
  },
  {
    author: "Ada Merriweather",
    title: "Field Notes on Patience",
    narrator: "Ada Merriweather",
    genres: ["Nonfiction", "Self-Help"],
    description: "Short essays on waiting well: for trains, for bread to rise, for people to change.",
    year: "2017",
    cover: ["#c3f584", "#1d4d2b"],
    minutes: 2,
  },
];

const SHOW = { title: "Sample Signals", cover: ["#bf5af2", "#00f0ff"] as [string, string], episodes: 4 };

// ─── Generated files ────────────────────────────────────────────────────────

/** "#rrggbb" → [r, g, b]. */
function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** A square PNG: a diagonal gradient with a soft circle, like a minimal cover. */
function coverPng([from, to]: [string, string], size = 400): Uint8Array {
  const a = rgb(from);
  const b = rgb(to);
  const row = size * 3 + 1;
  const raw = Buffer.alloc(row * size);
  for (let y = 0; y < size; y++) {
    raw[y * row] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      const t = (x + y) / (2 * size);
      const dx = x - size * 0.62;
      const dy = y - size * 0.38;
      const glow = Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy) / (size * 0.3)) * 0.35;
      for (let c = 0; c < 3; c++) {
        const base = a[c]! + (b[c]! - a[c]!) * t;
        raw[y * row + 1 + x * 3 + c] = Math.round(base + (255 - base) * glow);
      }
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.writeUInt8(8, 8); // bit depth
  ihdr.writeUInt8(2, 9); // truecolor RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Frames of the synthetic MP3 for a number of seconds. */
const framesFor = (seconds: number) => Math.round((seconds * 44100) / 1152);

/** The files of one sample book, keyed by file name. */
function bookFiles(book: SampleBook): Record<string, Uint8Array | string> {
  const files: Record<string, Uint8Array | string> = {};
  const parts = book.parts ?? 1;
  const partSeconds = (book.minutes * 60) / parts;
  for (let p = 0; p < parts; p++) {
    const frames = framesFor(partSeconds);
    const seconds = mp3Seconds(frames);
    // Two chapters per file, so chapter navigation has something to do.
    const chapters = [
      { start: 0, end: seconds / 2, title: `Chapter ${p * 2 + 1}` },
      { start: seconds / 2, end: seconds, title: `Chapter ${p * 2 + 2}` },
    ];
    const name = parts === 1 ? `${book.title}.mp3` : `${String(p + 1).padStart(2, "0")} - ${book.title}.mp3`;
    files[name] = makeMp3({
      title: parts === 1 ? book.title : `${book.title}, part ${p + 1}`,
      album: book.title,
      artist: book.author,
      narrator: book.narrator,
      track: String(p + 1),
      chapters,
      frames,
    });
  }
  files["metadata.json"] = JSON.stringify(
    {
      title: book.title,
      authors: [book.author],
      narrators: [book.narrator],
      series: book.series ? [`${book.series.name} #${book.series.sequence}`] : [],
      genres: book.genres,
      publishedYear: book.year,
      description: book.description,
      language: "English",
    },
    null,
    2,
  );
  if (book.cover) files["cover.png"] = coverPng(book.cover);
  return files;
}

/** R2 folder for a book: audiobooks/<Author>/[<Series>/]<Title>/. */
function bookFolder(book: SampleBook): string {
  const series = book.series ? `${book.series.name}/` : "";
  return `audiobooks/${book.author}/${series}${book.title}/`;
}

// ─── Seeding ────────────────────────────────────────────────────────────────

/** Put a folder's files into R2 and run the real ingest scan on it. */
async function seedFolder(env: Env, folder: string, files: Record<string, Uint8Array | string>): Promise<string> {
  for (const [name, body] of Object.entries(files)) await env.LIBRARY.put(folder + name, body);
  const outcome = await scanFolder(env, folder);
  if (outcome.state !== "indexed") throw new Error(`${folder}: ${outcome.state} ${outcome.detail ?? ""}`);
  return itemIdFor(folder);
}

/** "YYYY-MM-DD" in a time zone. */
function dayIn(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
}

/** Listening history and progress for the local dev user. */
async function seedListening(env: Env, bookIds: string[], durations: number[]): Promise<string> {
  const email = (env.DEV_EMAIL ?? "").trim().toLowerCase();
  if (!email) throw new Error("DEV_EMAIL is missing: copy .dev.vars.example to .dev.vars first");
  const now = Date.now();
  const user = await resolveBrowserUser(env.DB, email, adminEmailSet(env.ADMIN_EMAILS), now);
  const timeZone = user.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!user.timezone) await env.DB.prepare("UPDATE users SET timezone = ? WHERE id = ?").bind(timeZone, user.id).run();

  const statements: D1PreparedStatement[] = [];
  // 14 days of listening, a quiet day every few days, spread over two books.
  for (let d = 0; d < 14; d++) {
    const minutes = d % 4 === 2 ? 0 : [35, 52, 18, 74, 41, 26, 63][d % 7]!;
    if (minutes === 0) continue;
    const day = dayIn(now - d * 86_400_000, timeZone);
    statements.push(
      env.DB.prepare(
        "INSERT OR REPLACE INTO listening_daily (user_id, day, item_id, episode_id, seconds) VALUES (?, ?, ?, '', ?)",
      ).bind(user.id, day, bookIds[d % 3 === 0 ? 2 : 0]!, minutes * 60),
    );
  }
  // One book half-way, one finished.
  const progress = (itemId: string, duration: number, position: number, finished: boolean, ago: number) =>
    env.DB.prepare(
      `INSERT OR REPLACE INTO media_progress
         (user_id, item_id, episode_id, position, duration, progress, is_finished, started_at, finished_at, client_updated_at, updated_at)
       VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      user.id,
      itemId,
      position,
      duration,
      duration > 0 ? position / duration : 0,
      finished ? 1 : 0,
      now - ago - 86_400_000,
      finished ? now - ago : null,
      now - ago,
      now - ago,
    );
  statements.push(progress(bookIds[0]!, durations[0]!, durations[0]! * 0.45, false, 3_600_000));
  statements.push(progress(bookIds[2]!, durations[2]!, durations[2]!, true, 2 * 86_400_000));
  await env.DB.batch(statements);
  return `${email} (${user.role}, ${timeZone})`;
}

async function main() {
  const proxy = await getPlatformProxy<Env>({ configPath: "wrangler.jsonc", persist: true });
  const env = proxy.env;
  try {
    const tables = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'items'",
    ).first();
    if (!tables) throw new Error("The local database has no tables yet: run `npm run db:migrate:local` first");

    const ids: string[] = [];
    const durations: number[] = [];
    for (const book of BOOKS) {
      ids.push(await seedFolder(env, bookFolder(book), bookFiles(book)));
      const parts = book.parts ?? 1;
      durations.push(mp3Seconds(framesFor((book.minutes * 60) / parts)) * parts);
      console.log(`  book     ${book.author} — ${book.title}`);
    }

    const episodes: Record<string, Uint8Array | string> = { "cover.png": coverPng(SHOW.cover) };
    for (let n = 1; n <= SHOW.episodes; n++) {
      const date = new Date(Date.now() - (SHOW.episodes - n) * 7 * 86_400_000).toISOString().slice(0, 10);
      episodes[`Episode ${n}.mp3`] = makeMp3({
        title: `Episode ${n}: Testing, testing`,
        album: SHOW.title,
        year: date,
        frames: framesFor(60),
      });
    }
    await seedFolder(env, `podcasts/${SHOW.title}/`, episodes);
    console.log(`  podcast  ${SHOW.title} (${SHOW.episodes} episodes)`);

    console.log(`  history  ${await seedListening(env, ids, durations)}`);
    console.log("Done. Start (or reload) `npm run dev` to see the sample library.");
  } finally {
    await proxy.dispose();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
