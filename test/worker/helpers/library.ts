/**
 * Seed the catalog for API tests by running the real ingest scan over files
 * put into local R2 — the same path an upload takes, minus the queue.
 */
import { env } from "cloudflare:workers";
import { itemIdFor, scanFolder } from "../../../worker/ingest/scan-folder";
import { makeM4b, makeMp3 } from "../../fixtures/audio";

/** Random suffix so tests sharing storage don't collide. */
export function tag(): string {
  return Math.random().toString(36).slice(2, 8);
}

/** Put files under a folder, scan it, and return the item id. */
export async function seedFolder(folder: string, files: Record<string, Uint8Array | string>): Promise<string> {
  for (const [name, body] of Object.entries(files)) await env.LIBRARY.put(`${folder}${name}`, body);
  const outcome = await scanFolder(env, folder);
  if (outcome.state !== "indexed") throw new Error(`seed failed for ${folder}: ${outcome.state} ${outcome.detail}`);
  return itemIdFor(folder);
}

export interface BookSeed {
  author: string;
  title: string;
  series?: string;
  sequence?: string;
  narrator?: string;
  genre?: string;
  description?: string;
  /** Seconds. */
  duration?: number;
}

/** A single-file m4b book at audiobooks/<Author>/[<Series>/[NN] ]<Title>/. */
export async function seedBook(b: BookSeed): Promise<string> {
  const titleFolder = b.series ? `[${b.sequence ?? "1"}] ${b.title}` : b.title;
  const folder = `audiobooks/${b.author}/${b.series ? `${b.series}/` : ""}${titleFolder}/`;
  return seedFolder(folder, {
    "book.m4b": makeM4b({
      album: b.title,
      artist: b.author,
      composer: b.narrator,
      genre: b.genre,
      description: b.description,
      duration: b.duration ?? 3600,
      chapters: [
        { start: 0, title: "Opening" },
        { start: (b.duration ?? 3600) / 2, title: "Middle" },
      ],
    }),
  });
}

/** A podcast show with mp3 episodes (title → ISO date). */
export async function seedShow(show: string, episodes: Record<string, string>): Promise<string> {
  const files: Record<string, Uint8Array> = {};
  let n = 0;
  for (const [title, date] of Object.entries(episodes)) {
    files[`Episode ${++n}.mp3`] = makeMp3({ title, album: show, year: date, frames: 100 });
  }
  return seedFolder(`podcasts/${show}/`, files);
}
