/**
 * Random-access byte sources for audio probing.
 *
 * The metadata parser asks for many small reads (an 8-byte atom header here,
 * a 40-byte tag there) and jumps around the file — for example to the `moov`
 * atom, which sits at the *end* of m4b files that weren't "fast-started". Each
 * read against R2 would be a separate GET, so reads go through a block cache:
 * the file is split into fixed-size blocks, missing neighbouring blocks are
 * fetched together in a single Range request, and recently used blocks are
 * kept in memory. A typical 1 GB m4b costs 2–5 GETs and a few MB of reads.
 *
 * The same RangeSource interface is used by `npm run probe` (local files) and
 * by tests (in-memory bytes), so the parsing path is identical everywhere.
 */

/** Something we can read arbitrary byte ranges from. */
export interface RangeSource {
  /** Total size in bytes. */
  readonly size: number;
  /** Read `length` bytes starting at `offset` (shorter only at end of file). */
  read(offset: number, length: number): Promise<Uint8Array>;
}

/** Fetches raw bytes for [offset, offset + length). */
export type RangeReader = (offset: number, length: number) => Promise<Uint8Array>;

/** How much a probe cost: number of underlying reads and bytes transferred. */
export interface ReadStats {
  requests: number;
  bytes: number;
}

/**
 * Block-caching wrapper around a RangeReader.
 */
export class BlockCachedSource implements RangeSource {
  readonly stats: ReadStats = { requests: 0, bytes: 0 };
  /** Block index → bytes. Map keeps insertion order, used as a simple LRU. */
  private readonly blocks = new Map<number, Uint8Array>();

  /**
   * @param reader      raw range reader (R2, file, memory)
   * @param size        total object size in bytes
   * @param blockSize   cache granularity; 256 KiB balances request count and waste
   * @param maxBlocks   cache capacity (default 48 × 256 KiB = 12 MiB of memory)
   */
  constructor(
    private readonly reader: RangeReader,
    readonly size: number,
    private readonly blockSize = 256 * 1024,
    private readonly maxBlocks = 48,
  ) {}

  async read(offset: number, length: number): Promise<Uint8Array> {
    if (offset >= this.size || length <= 0) return new Uint8Array(0);
    const end = Math.min(this.size, offset + length);

    // Big reads (e.g. a 15 MB MP4 sample-size table in a 20-hour book) would
    // flush the whole cache for no benefit: read them directly, uncached.
    if (end - offset > (this.blockSize * this.maxBlocks) / 2) {
      const bytes = await this.reader(offset, end - offset);
      this.stats.requests++;
      this.stats.bytes += bytes.length;
      return bytes;
    }

    const first = Math.floor(offset / this.blockSize);
    const last = Math.floor((end - 1) / this.blockSize);

    // Fetch runs of consecutive missing blocks with one request each.
    let runStart: number | null = null;
    for (let b = first; b <= last + 1; b++) {
      const missing = b <= last && !this.blocks.has(b);
      if (missing && runStart === null) runStart = b;
      if (!missing && runStart !== null) {
        await this.fetchBlocks(runStart, b - 1);
        runStart = null;
      }
    }

    // Assemble the answer from cached blocks (touching each to keep it "recent").
    const out = new Uint8Array(end - offset);
    for (let b = first; b <= last; b++) {
      const block = this.blocks.get(b)!;
      this.blocks.delete(b);
      this.blocks.set(b, block);
      const blockStart = b * this.blockSize;
      const from = Math.max(offset, blockStart) - blockStart;
      const to = Math.min(end, blockStart + block.length) - blockStart;
      out.set(block.subarray(from, to), blockStart + from - offset);
    }

    // Evict least recently used blocks beyond capacity — only now, after the
    // answer is assembled, so a read never loses blocks it just fetched.
    while (this.blocks.size > this.maxBlocks) {
      const oldest = this.blocks.keys().next().value as number;
      this.blocks.delete(oldest);
    }
    return out;
  }

  /** Fetch blocks [firstBlock, lastBlock] in one range read and cache them. */
  private async fetchBlocks(firstBlock: number, lastBlock: number): Promise<void> {
    const start = firstBlock * this.blockSize;
    const end = Math.min(this.size, (lastBlock + 1) * this.blockSize);
    const bytes = await this.reader(start, end - start);
    this.stats.requests++;
    this.stats.bytes += bytes.length;
    for (let b = firstBlock; b <= lastBlock; b++) {
      const from = (b - firstBlock) * this.blockSize;
      this.blocks.set(b, bytes.subarray(from, Math.min(bytes.length, from + this.blockSize)));
    }
  }
}

/** Range reader over an R2 object. */
export function r2Reader(bucket: R2Bucket, key: string): RangeReader {
  return async (offset, length) => {
    const object = await bucket.get(key, { range: { offset, length } });
    if (!object) throw new Error(`R2 object disappeared while probing: ${key}`);
    return new Uint8Array(await object.arrayBuffer());
  };
}

/** Range reader over bytes already in memory (tests, small sidecar files). */
export function memoryReader(bytes: Uint8Array): RangeReader {
  return async (offset, length) => bytes.subarray(offset, Math.min(bytes.length, offset + length));
}

/**
 * Present a RangeSource as a minimal Blob, which music-metadata's parseBlob()
 * reads through strtok3's random-access BlobTokenizer. Only the members that
 * tokenizer uses are implemented: size, type, slice().arrayBuffer().
 */
export function asBlob(source: RangeSource, type: string): Blob {
  const view = (start: number, end: number) => ({
    size: end - start,
    type,
    slice(from = 0, to = end - start) {
      return view(start + Math.max(0, from), start + Math.min(end - start, to));
    },
    async arrayBuffer() {
      const bytes = await source.read(start, end - start);
      return bytes.slice().buffer;
    },
  });
  return view(0, source.size) as unknown as Blob;
}
