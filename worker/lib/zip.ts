/**
 * Streaming uncompressed (STORE) ZIP archive generator using Web Streams only.
 *
 * Used for downloading multi-track audiobooks without buffering files in Worker
 * memory: each track's R2 body stream flows straight through with a running
 * IEEE 802.3 CRC-32 and byte count, followed by a ZIP Data Descriptor (bit 3)
 * and Central Directory at the end.
 */

export interface ZipEntrySource {
  name: string;
  size?: number;
  open: () => Promise<ReadableStream<Uint8Array>>;
  mtime?: Date;
}

const textEncoder = new TextEncoder();

/** Precomputed IEEE 802.3 CRC-32 lookup table. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** Incrementally update an IEEE 802.3 CRC-32 checksum (pass 0 initially). */
export function crc32Update(crc: number, chunk: Uint8Array): number {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < chunk.byteLength; i++) {
    c = (CRC_TABLE[(c ^ chunk[i]!) & 0xff]! ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Normalize separators and strip traversal/empty segments from a ZIP entry path. */
export function sanitizeZipPath(raw: string): string {
  const parts = raw
    .replace(/\\/g, "/")
    .split("/")
    // eslint-disable-next-line no-control-regex
    .map((p) => p.replace(/[\u0000-\u001f\u007f]/g, "").trim())
    .filter((p) => p !== "" && p !== "." && p !== "..");
  return parts.length > 0 ? parts.join("/") : "file";
}

/** Sanitize and case-insensitively deduplicate entry paths for a ZIP archive. */
export function uniqueZipNames(rawNames: string[]): string[] {
  const seen = new Set<string>();
  return rawNames.map((raw) => {
    const base = sanitizeZipPath(raw);
    if (!seen.has(base.toLowerCase())) {
      seen.add(base.toLowerCase());
      return base;
    }
    const slash = base.lastIndexOf("/");
    const dir = slash === -1 ? "" : base.slice(0, slash + 1);
    const file = slash === -1 ? base : base.slice(slash + 1);
    const dot = file.lastIndexOf(".");
    const stem = dot > 0 ? file.slice(0, dot) : file;
    const ext = dot > 0 ? file.slice(dot) : "";
    let n = 2;
    let candidate = `${dir}${stem} (${n})${ext}`;
    while (seen.has(candidate.toLowerCase())) {
      n++;
      candidate = `${dir}${stem} (${n})${ext}`;
    }
    seen.add(candidate.toLowerCase());
    return candidate;
  });
}

/** Encode a timestamp into MS-DOS 16-bit time and date fields (UTC). */
function dosDateTime(mtime?: Date): { dosTime: number; dosDate: number } {
  const d = mtime ?? new Date();
  const year = Math.min(2107, Math.max(1980, d.getUTCFullYear()));
  const dosTime =
    ((d.getUTCHours() & 0x1f) << 11) | ((d.getUTCMinutes() & 0x3f) << 5) | ((d.getUTCSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((d.getUTCMonth() + 1) & 0x0f) << 5) | (d.getUTCDate() & 0x1f);
  return { dosTime, dosDate };
}

interface CentralRecord {
  nameBytes: Uint8Array;
  crc: number;
  size: bigint;
  localHeaderOffset: bigint;
  dosTime: number;
  dosDate: number;
  useZip64DataDesc: boolean;
}

const ZIP_FLAGS = 0x0808; // bit 3 (data descriptor) + bit 11 (UTF-8 filename)
const ZIP_METHOD_STORE = 0;
const U32_MAX = 0xffffffffn;

function buildLocalHeader(
  nameBytes: Uint8Array,
  dosTime: number,
  dosDate: number,
  useZip64DataDesc: boolean,
): Uint8Array {
  const extraLen = useZip64DataDesc ? 20 : 0;
  const buf = new Uint8Array(30 + nameBytes.byteLength + extraLen);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, useZip64DataDesc ? 45 : 20, true);
  view.setUint16(6, ZIP_FLAGS, true);
  view.setUint16(8, ZIP_METHOD_STORE, true);
  view.setUint16(10, dosTime, true);
  view.setUint16(12, dosDate, true);
  view.setUint32(14, 0, true); // CRC-32 deferred to data descriptor
  view.setUint32(18, 0, true); // compressed size deferred to data descriptor
  view.setUint32(22, 0, true); // uncompressed size deferred to data descriptor
  view.setUint16(26, nameBytes.byteLength, true);
  view.setUint16(28, extraLen, true);
  buf.set(nameBytes, 30);
  if (useZip64DataDesc) {
    const extraOffset = 30 + nameBytes.byteLength;
    view.setUint16(extraOffset, 0x0001, true);
    view.setUint16(extraOffset + 2, 16, true);
    view.setBigUint64(extraOffset + 4, 0n, true);
    view.setBigUint64(extraOffset + 12, 0n, true);
  }
  return buf;
}

function buildDataDescriptor(crc: number, size: bigint, zip64: boolean): Uint8Array {
  if (zip64) {
    const buf = new Uint8Array(24);
    const view = new DataView(buf.buffer);
    view.setUint32(0, 0x08074b50, true);
    view.setUint32(4, crc >>> 0, true);
    view.setBigUint64(8, size, true);
    view.setBigUint64(16, size, true);
    return buf;
  }
  const buf = new Uint8Array(16);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 0x08074b50, true);
  view.setUint32(4, crc >>> 0, true);
  view.setUint32(8, Number(size), true);
  view.setUint32(12, Number(size), true);
  return buf;
}

function buildCentralHeader(rec: CentralRecord): Uint8Array {
  const needSize64 = rec.size >= U32_MAX;
  const needOffset64 = rec.localHeaderOffset >= U32_MAX;
  const extraDataLen = (needSize64 ? 16 : 0) + (needOffset64 ? 8 : 0);
  const extraLen = extraDataLen > 0 ? 4 + extraDataLen : 0;
  const needZip64 = needSize64 || needOffset64 || rec.useZip64DataDesc;

  const buf = new Uint8Array(46 + rec.nameBytes.byteLength + extraLen);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, needZip64 ? 45 : 20, true); // MS-DOS (high byte 0x00) for normal permissions
  view.setUint16(6, needZip64 ? 45 : 20, true);
  view.setUint16(8, ZIP_FLAGS, true);
  view.setUint16(10, ZIP_METHOD_STORE, true);
  view.setUint16(12, rec.dosTime, true);
  view.setUint16(14, rec.dosDate, true);
  view.setUint32(16, rec.crc >>> 0, true);
  view.setUint32(20, needSize64 ? 0xffffffff : Number(rec.size), true);
  view.setUint32(24, needSize64 ? 0xffffffff : Number(rec.size), true);
  view.setUint16(28, rec.nameBytes.byteLength, true);
  view.setUint16(30, extraLen, true);
  view.setUint16(32, 0, true);
  view.setUint16(34, 0, true);
  view.setUint16(36, 0, true);
  view.setUint32(38, 0, true);
  view.setUint32(42, needOffset64 ? 0xffffffff : Number(rec.localHeaderOffset), true);
  buf.set(rec.nameBytes, 46);

  if (extraLen > 0) {
    let pos = 46 + rec.nameBytes.byteLength;
    view.setUint16(pos, 0x0001, true);
    view.setUint16(pos + 2, extraDataLen, true);
    pos += 4;
    if (needSize64) {
      view.setBigUint64(pos, rec.size, true);
      view.setBigUint64(pos + 8, rec.size, true);
      pos += 16;
    }
    if (needOffset64) {
      view.setBigUint64(pos, rec.localHeaderOffset, true);
    }
  }
  return buf;
}

function buildEndRecords(entryCount: number, cdSize: bigint, cdOffset: bigint): Uint8Array {
  const needZip64 = entryCount >= 0xffff || cdSize >= U32_MAX || cdOffset >= U32_MAX;
  const eocdLen = 22;
  const zip64Len = needZip64 ? 56 + 20 : 0;
  const buf = new Uint8Array(zip64Len + eocdLen);
  const view = new DataView(buf.buffer);
  let pos = 0;

  if (needZip64) {
    const zip64EocdOffset = cdOffset + cdSize;
    const count64 = BigInt(entryCount);
    // ZIP64 End of Central Directory Record (56 bytes)
    view.setUint32(pos, 0x06064b50, true);
    view.setBigUint64(pos + 4, 44n, true);
    view.setUint16(pos + 12, 45, true);
    view.setUint16(pos + 14, 45, true);
    view.setUint32(pos + 16, 0, true);
    view.setUint32(pos + 20, 0, true);
    view.setBigUint64(pos + 24, count64, true);
    view.setBigUint64(pos + 32, count64, true);
    view.setBigUint64(pos + 40, cdSize, true);
    view.setBigUint64(pos + 48, cdOffset, true);
    pos += 56;

    // ZIP64 End of Central Directory Locator (20 bytes)
    view.setUint32(pos, 0x07064b50, true);
    view.setUint32(pos + 4, 0, true);
    view.setBigUint64(pos + 8, zip64EocdOffset, true);
    view.setUint32(pos + 16, 1, true);
    pos += 20;
  }

  const count16 = entryCount >= 0xffff ? 0xffff : entryCount;
  view.setUint32(pos, 0x06054b50, true);
  view.setUint16(pos + 4, 0, true);
  view.setUint16(pos + 6, 0, true);
  view.setUint16(pos + 8, count16, true);
  view.setUint16(pos + 10, count16, true);
  view.setUint32(pos + 12, cdSize >= U32_MAX ? 0xffffffff : Number(cdSize), true);
  view.setUint32(pos + 16, cdOffset >= U32_MAX ? 0xffffffff : Number(cdOffset), true);
  view.setUint16(pos + 20, 0, true);
  return buf;
}

async function* generateZip(entries: ZipEntrySource[], names: string[]): AsyncGenerator<Uint8Array> {
  const records: CentralRecord[] = [];
  let offset = 0n;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const nameBytes = textEncoder.encode(names[i]!);
    const { dosTime, dosDate } = dosDateTime(entry.mtime);
    const useZip64DataDesc = (entry.size ?? 0) >= 0xffffffff;
    const localHeaderOffset = offset;

    const localHeader = buildLocalHeader(nameBytes, dosTime, dosDate, useZip64DataDesc);
    offset += BigInt(localHeader.byteLength);
    yield localHeader;

    let crc = 0;
    let size = 0n;
    let stream: ReadableStream<Uint8Array> | null = null;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      stream = await entry.open();
      reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.byteLength === 0) continue;
        crc = crc32Update(crc, value);
        size += BigInt(value.byteLength);
        offset += BigInt(value.byteLength);
        yield value;
      }
    } finally {
      if (reader) {
        await reader.cancel().catch(() => {});
      } else if (stream) {
        await stream.cancel().catch(() => {});
      }
    }

    if (!useZip64DataDesc && size >= U32_MAX) {
      throw new Error("ZIP entry exceeded 4 GiB without ZIP64 data descriptor");
    }
    const descriptor = buildDataDescriptor(crc, size, useZip64DataDesc);
    offset += BigInt(descriptor.byteLength);
    yield descriptor;

    records.push({
      nameBytes,
      crc,
      size,
      localHeaderOffset,
      dosTime,
      dosDate,
      useZip64DataDesc,
    });
  }

  const cdOffset = offset;
  let cdSize = 0n;
  for (const rec of records) {
    const header = buildCentralHeader(rec);
    cdSize += BigInt(header.byteLength);
    yield header;
  }

  yield buildEndRecords(records.length, cdSize, cdOffset);
}

/** Stream an uncompressed (STORE) ZIP archive containing `entries`. */
export function zipStream(
  entries: ZipEntrySource[],
  onCancel?: () => Promise<void> | void,
): ReadableStream<Uint8Array> {
  const names = uniqueZipNames(entries.map((e) => e.name));
  const iterator = generateZip(entries, names);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          const next = await iterator.next();
          if (next.done) {
            controller.close();
            return;
          }
          if (next.value.byteLength > 0) {
            controller.enqueue(next.value);
            return;
          }
        }
      } catch (err) {
        await iterator.return?.(undefined).catch(() => {});
        await Promise.resolve(onCancel?.()).catch(() => {});
        controller.error(err);
      }
    },
    async cancel() {
      await iterator.return?.(undefined).catch(() => {});
      await Promise.resolve(onCancel?.()).catch(() => {});
    },
  });
}
