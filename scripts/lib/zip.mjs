// A small ZIP reader for npm run package:check: the central directory, then each entry's data,
// with node:zlib only, so the check needs no `unzip` program and runs on every platform. It reads
// what vsce writes (stored or deflated entries, no encryption) and refuses everything else: ZIP64,
// another compression method, an encrypted entry, a size or CRC that does not match, or a
// record that runs past the end of the archive.
import { Buffer } from 'node:buffer';
import { crc32, inflateRawSync } from 'node:zlib';

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const EOCD_SIZE = 22;
const MAX_COMMENT = 0xffff;

/**
 * The entries of the archive in `zip`, in central-directory order.
 * @param {Buffer} zip
 * @returns {{ name: string, method: number, compressedSize: number, size: number, crc: number,
 *   localOffset: number }[]}
 */
export function zipEntries(zip) {
  const eocd = findEocd(zip);
  const disk = zip.readUInt16LE(eocd + 4);
  const cdDisk = zip.readUInt16LE(eocd + 6);
  const count = zip.readUInt16LE(eocd + 10);
  const cdSize = zip.readUInt32LE(eocd + 12);
  const cdOffset = zip.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('the archive is ZIP64, which package:check does not read');
  }
  if (eocd >= 20 && zip.readUInt32LE(eocd - 20) === ZIP64_LOCATOR) {
    throw new Error('the archive is ZIP64, which package:check does not read');
  }
  if (disk !== 0 || cdDisk !== 0) throw new Error('the archive spans several disks');
  if (cdOffset + cdSize > eocd) throw new Error('the central directory runs past its end');

  const entries = [];
  let at = cdOffset;
  for (let i = 0; i < count; i++) {
    need(zip, at, 46, 'a central directory record');
    if (zip.readUInt32LE(at) !== CENTRAL) throw new Error(`no central directory record at ${at}`);
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const compressedSize = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const localOffset = zip.readUInt32LE(at + 42);
    need(zip, at + 46, nameLength + extraLength + commentLength, 'a central directory record');
    const name = zip.toString(flags & 0x800 ? 'utf8' : 'latin1', at + 46, at + 46 + nameLength);
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error(`${name}: a ZIP64 entry, which package:check does not read`);
    }
    if (flags & 0x1) throw new Error(`${name}: an encrypted entry`);
    if (method !== 0 && method !== 8)
      throw new Error(`${name}: unknown compression method ${method}`);
    entries.push({ name, method, compressedSize, size, crc, localOffset });
    at += 46 + nameLength + extraLength + commentLength;
  }
  if (at !== cdOffset + cdSize) throw new Error('the central directory has the wrong size');
  return entries;
}

/**
 * The uncompressed data of the entry called `name`, checked against its size and CRC.
 * @param {Buffer} zip
 * @param {string} name
 * @returns {Buffer}
 */
export function zipRead(zip, name) {
  const entry = zipEntries(zip).find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`${name} is not in the archive`);
  const at = entry.localOffset;
  need(zip, at, 30, 'a local header');
  if (zip.readUInt32LE(at) !== LOCAL) throw new Error(`${name}: no local header at ${at}`);
  // Sizes and the method come from the central directory; the local header gives only the
  // lengths of its own name and extra field (with a data descriptor its sizes are zero).
  const start = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
  need(zip, start, entry.compressedSize, `the data of ${name}`);
  const raw = zip.subarray(start, start + entry.compressedSize);
  let data;
  if (entry.method === 0) {
    data = Buffer.from(raw);
  } else {
    try {
      data = inflateRawSync(raw);
    } catch {
      throw new Error(`${name}: data that does not inflate`);
    }
  }
  if (data.length !== entry.size)
    throw new Error(`${name}: ${data.length} bytes, not ${entry.size}`);
  if (crc32(data) !== entry.crc) throw new Error(`${name}: a bad CRC`);
  return data;
}

function findEocd(zip) {
  const lowest = Math.max(0, zip.length - EOCD_SIZE - MAX_COMMENT);
  for (let at = zip.length - EOCD_SIZE; at >= lowest; at--) {
    if (
      zip.readUInt32LE(at) === EOCD &&
      at + EOCD_SIZE + zip.readUInt16LE(at + 20) === zip.length
    ) {
      return at;
    }
  }
  throw new Error('no end of central directory record: not a ZIP archive');
}

function need(zip, at, length, what) {
  if (at < 0 || at + length > zip.length)
    throw new Error(`${what} runs past the end of the archive`);
}
