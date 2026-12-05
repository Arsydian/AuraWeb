/**
 * Synthetic audio files for tests, built byte by byte (no ffmpeg, no binary
 * fixtures in the repo). They're structurally valid enough for music-metadata
 * to read tags, chapters and duration exactly as it does for real files:
 *
 *   makeM4b()  MP4 with iTunes tags (ilst), a Nero chapter list (chpl),
 *              optional cover art, and a sized mdat — like a retail .m4b.
 *   makeMp3()  ID3v2.4 tag (text frames, TXXX, CHAP chapters, optional APIC)
 *              followed by real CBR MPEG-1 Layer III frame headers.
 */

const enc = new TextEncoder();

/** Concatenate byte arrays. */
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function u8(n: number): Uint8Array {
  return Uint8Array.of(n & 0xff);
}
function u16(n: number): Uint8Array {
  return Uint8Array.of((n >>> 8) & 0xff, n & 0xff);
}
function u32(n: number): Uint8Array {
  return Uint8Array.of((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}
function u64(n: number): Uint8Array {
  const hi = Math.floor(n / 2 ** 32);
  return concat(u32(hi), u32(n - hi * 2 ** 32));
}
function zeros(n: number): Uint8Array {
  return new Uint8Array(n);
}

/** A 1×1 PNG, the smallest valid cover image. */
export const TINY_PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);

// ─── MP4 / M4B ───────────────────────────────────────────────────────────────

/** Four-character code; "©nam" etc. use the 0xA9 byte, so encode as Latin-1. */
function fourcc(code: string): Uint8Array {
  return Uint8Array.from(code, (c) => c.charCodeAt(0) & 0xff);
}

/** An MP4 box: 32-bit size, type, payload. */
function box(type: string, ...payload: Uint8Array[]): Uint8Array {
  const body = concat(...payload);
  return concat(u32(8 + body.length), fourcc(type), body);
}

/** An iTunes text tag atom inside ilst. */
function itunesText(type: string, value: string): Uint8Array {
  return box(type, box("data", u32(1), u32(0), enc.encode(value)));
}

const IDENTITY_MATRIX = concat(
  u32(0x10000),
  u32(0),
  u32(0),
  u32(0),
  u32(0x10000),
  u32(0),
  u32(0),
  u32(0),
  u32(0x40000000),
);

export interface M4bOptions {
  title?: string;
  album?: string;
  artist?: string;
  albumArtist?: string;
  composer?: string;
  narrator?: string;
  genre?: string;
  year?: string;
  description?: string;
  grouping?: string;
  track?: [number, number];
  /** Seconds. */
  duration: number;
  chapters?: Array<{ start: number; title: string }>;
  cover?: Uint8Array;
  /** Size of the (zero-filled) audio payload. */
  mdatBytes?: number;
}

/** Build an .m4b file. */
export function makeM4b(o: M4bOptions): Uint8Array {
  const timescale = 1000;
  const ticks = Math.round(o.duration * timescale);

  const tags: Uint8Array[] = [];
  if (o.title) tags.push(itunesText("©nam", o.title));
  if (o.album) tags.push(itunesText("©alb", o.album));
  if (o.artist) tags.push(itunesText("©ART", o.artist));
  if (o.albumArtist) tags.push(itunesText("aART", o.albumArtist));
  if (o.composer) tags.push(itunesText("©wrt", o.composer));
  if (o.narrator) tags.push(itunesText("©nrt", o.narrator));
  if (o.genre) tags.push(itunesText("©gen", o.genre));
  if (o.year) tags.push(itunesText("©day", o.year));
  if (o.description) tags.push(itunesText("desc", o.description));
  if (o.grouping) tags.push(itunesText("©grp", o.grouping));
  if (o.track) tags.push(box("trkn", box("data", u32(0), u32(0), u16(0), u16(o.track[0]), u16(o.track[1]), u16(0))));
  if (o.cover) tags.push(box("covr", box("data", u32(14), u32(0), o.cover)));

  const meta = box(
    "meta",
    u32(0), // version + flags (iTunes meta is a full box)
    box("hdlr", u32(0), u32(0), fourcc("mdir"), fourcc("appl"), zeros(8), u8(0)),
    box("ilst", ...tags),
  );

  const udtaChildren: Uint8Array[] = [meta];
  if (o.chapters?.length) {
    const entries = o.chapters.map((c) => {
      const title = enc.encode(c.title);
      return concat(u64(Math.round(c.start * 10_000_000)), u8(title.length), title);
    });
    // Nero chapter list, version 1: version, flags(3), reserved(4), count(1), entries.
    udtaChildren.push(box("chpl", u8(1), zeros(3), zeros(4), u8(o.chapters.length), ...entries));
  }

  const mvhd = box(
    "mvhd",
    u32(0),
    u32(0),
    u32(0),
    u32(timescale),
    u32(ticks),
    u32(0x10000),
    u16(0x100),
    zeros(10),
    IDENTITY_MATRIX,
    zeros(24),
    u32(2),
  );
  const tkhd = box(
    "tkhd",
    u32(7),
    u32(0),
    u32(0),
    u32(1),
    u32(0),
    u32(ticks),
    zeros(8),
    u16(0),
    u16(0),
    u16(0x100),
    u16(0),
    IDENTITY_MATRIX,
    u32(0),
    u32(0),
  );
  const sampleRate = 44100;
  const mdhd = box(
    "mdhd",
    u32(0),
    u32(0),
    u32(0),
    u32(sampleRate),
    u32(Math.round(o.duration * sampleRate)),
    u16(0x55c4),
    u16(0),
  );
  const hdlr = box("hdlr", u32(0), u32(0), fourcc("soun"), zeros(12), enc.encode("SoundHandler"), u8(0));
  const mp4a = box(
    "mp4a",
    zeros(6),
    u16(1), // reserved, data reference index
    zeros(8),
    u16(2),
    u16(16),
    u16(0),
    u16(0),
    u32(sampleRate * 65536),
  );
  const stbl = box(
    "stbl",
    box("stsd", u32(0), u32(1), mp4a),
    box("stts", u32(0), u32(0)),
    box("stsc", u32(0), u32(0)),
    box("stsz", u32(0), u32(0), u32(0)),
    box("stco", u32(0), u32(0)),
  );
  const minf = box(
    "minf",
    box("smhd", u32(0), u16(0), u16(0)),
    box("dinf", box("dref", u32(0), u32(1), box("url ", u32(1)))),
    stbl,
  );
  const trak = box("trak", tkhd, box("mdia", mdhd, hdlr, minf));
  const moov = box("moov", mvhd, trak, box("udta", ...udtaChildren));
  const ftyp = box("ftyp", fourcc("M4B "), u32(0), fourcc("M4B "), fourcc("mp42"), fourcc("isom"));
  return concat(ftyp, moov, box("mdat", zeros(o.mdatBytes ?? 4096)));
}

// ─── MP3 ─────────────────────────────────────────────────────────────────────

/** ID3v2 "syncsafe" integer: 7 bits per byte. */
function syncsafe(n: number): Uint8Array {
  return Uint8Array.of((n >>> 21) & 0x7f, (n >>> 14) & 0x7f, (n >>> 7) & 0x7f, n & 0x7f);
}

/** An ID3v2.4 frame. */
function id3Frame(id: string, data: Uint8Array): Uint8Array {
  return concat(enc.encode(id), syncsafe(data.length), u16(0), data);
}

/** A UTF-8 text frame (TIT2, TALB, …). */
function id3Text(id: string, value: string): Uint8Array {
  return id3Frame(id, concat(u8(3), enc.encode(value)));
}

export interface Mp3Options {
  title?: string;
  album?: string;
  artist?: string;
  albumArtist?: string;
  composer?: string;
  genre?: string;
  year?: string;
  track?: string;
  narrator?: string;
  comment?: string;
  chapters?: Array<{ start: number; end: number; title: string }>;
  cover?: Uint8Array;
  /** Number of 128 kbps / 44.1 kHz frames (each ≈ 26 ms). */
  frames?: number;
}

/** Build an .mp3 file. */
export function makeMp3(o: Mp3Options): Uint8Array {
  const frames: Uint8Array[] = [];
  if (o.title) frames.push(id3Text("TIT2", o.title));
  if (o.album) frames.push(id3Text("TALB", o.album));
  if (o.artist) frames.push(id3Text("TPE1", o.artist));
  if (o.albumArtist) frames.push(id3Text("TPE2", o.albumArtist));
  if (o.composer) frames.push(id3Text("TCOM", o.composer));
  if (o.genre) frames.push(id3Text("TCON", o.genre));
  if (o.year) frames.push(id3Text("TDRC", o.year));
  if (o.track) frames.push(id3Text("TRCK", o.track));
  if (o.narrator) frames.push(id3Frame("TXXX", concat(u8(3), enc.encode("NARRATOR"), u8(0), enc.encode(o.narrator))));
  if (o.comment) frames.push(id3Frame("COMM", concat(u8(3), enc.encode("eng"), u8(0), enc.encode(o.comment))));
  if (o.cover) {
    frames.push(id3Frame("APIC", concat(u8(0), enc.encode("image/png"), u8(0), u8(3), u8(0), o.cover)));
  }
  (o.chapters ?? []).forEach((c, i) => {
    const sub = id3Text("TIT2", c.title);
    frames.push(
      id3Frame(
        "CHAP",
        concat(
          enc.encode(`ch${i}`),
          u8(0),
          u32(Math.round(c.start * 1000)),
          u32(Math.round(c.end * 1000)),
          u32(0xffffffff),
          u32(0xffffffff),
          sub,
        ),
      ),
    );
  });
  const body = concat(...frames);
  const tag = concat(enc.encode("ID3"), u8(4), u8(0), u8(0), syncsafe(body.length), body);

  // MPEG-1 Layer III, 128 kbps, 44.1 kHz, no CRC, no padding, stereo:
  // 1152 samples per frame, 417 bytes per frame.
  const header = Uint8Array.of(0xff, 0xfb, 0x90, 0x00);
  const frame = concat(header, zeros(417 - 4));
  const count = o.frames ?? 200;
  const audio = new Uint8Array(frame.length * count);
  for (let i = 0; i < count; i++) audio.set(frame, i * frame.length);
  return concat(tag, audio);
}

/** Seconds of audio in makeMp3({frames}). */
export function mp3Seconds(frames: number): number {
  return (frames * 1152) / 44100;
}
