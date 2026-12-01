import { Buffer } from 'node:buffer';
import { crc32, deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { zipEntries, zipRead } from '../../scripts/lib/zip.mjs';

interface Spec {
  name: string;
  data: Buffer;
  method?: number;
  flags?: number;
  /** Overrides of the central directory's fields. */
  crc?: number;
  size?: number;
  compressedSize?: number;
  localExtra?: Buffer;
}

/** A minimal ZIP writer: local headers, central directory, end record. */
function makeZip(specs: Spec[], options: { zip64Locator?: boolean; comment?: string } = {}) {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const spec of specs) {
    const method = spec.method ?? 0;
    const body = method === 8 ? deflateRawSync(spec.data) : spec.data;
    const name = Buffer.from(spec.name, 'utf8');
    const extra = spec.localExtra ?? Buffer.alloc(0);
    const crc = spec.crc ?? crc32(spec.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE((spec.flags ?? 0) | 0x8, 6); // data descriptor: local sizes stay zero
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(extra.length, 28);
    locals.push(local, name, extra, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE((spec.flags ?? 0) | 0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(spec.compressedSize ?? body.length, 20);
    central.writeUInt32LE(spec.size ?? spec.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + extra.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const comment = Buffer.from(options.comment ?? '', 'utf8');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(specs.length, 8);
  end.writeUInt16LE(specs.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(comment.length, 20);
  const locator = Buffer.alloc(options.zip64Locator ? 20 : 0);
  if (options.zip64Locator) locator.writeUInt32LE(0x07064b50, 0);
  return Buffer.concat([...locals, cd, locator, end, comment]);
}

const text = Buffer.from('export const a = 1;\n'.repeat(50), 'utf8');

describe('zip reader of package:check (I3)', () => {
  it('lists the entries and reads stored and deflated data', () => {
    const zip = makeZip(
      [
        { name: 'extension/package.json', data: Buffer.from('{"name":"x"}') },
        { name: 'extension/dist/extension.js', data: text, method: 8, localExtra: Buffer.alloc(4) },
      ],
      { comment: 'a comment' },
    );
    expect(zipEntries(zip).map((entry) => entry.name)).toEqual([
      'extension/package.json',
      'extension/dist/extension.js',
    ]);
    expect(zipRead(zip, 'extension/package.json').toString()).toBe('{"name":"x"}');
    expect(zipRead(zip, 'extension/dist/extension.js').equals(text)).toBe(true);
  });

  it('refuses a missing entry, a bad CRC and a wrong size', () => {
    const zip = makeZip([{ name: 'a', data: text, crc: 1 }]);
    expect(() => zipRead(zip, 'b')).toThrow('not in the archive');
    expect(() => zipRead(zip, 'a')).toThrow('bad CRC');
    const short = makeZip([{ name: 'a', data: text, method: 8, size: 3 }]);
    expect(() => zipRead(short, 'a')).toThrow('not 3');
  });

  it('refuses ZIP64, an unknown method and an encrypted entry', () => {
    expect(() => zipEntries(makeZip([{ name: 'a', data: text }], { zip64Locator: true }))).toThrow(
      'ZIP64',
    );
    expect(() => zipEntries(makeZip([{ name: 'a', data: text, size: 0xffffffff }]))).toThrow(
      'ZIP64',
    );
    expect(() => zipEntries(makeZip([{ name: 'a', data: text, method: 12 }]))).toThrow(
      'unknown compression method 12',
    );
    expect(() => zipEntries(makeZip([{ name: 'a', data: text, flags: 0x1 }]))).toThrow('encrypted');
  });

  it('refuses data that is not a ZIP, a truncated archive and data that does not inflate', () => {
    expect(() => zipEntries(Buffer.from('not a zip at all, just text'))).toThrow('not a ZIP');
    const zip = makeZip([{ name: 'a', data: text, compressedSize: 1_000_000 }]);
    expect(() => zipRead(zip, 'a')).toThrow('runs past the end');
    const garbage = makeZip([{ name: 'a', data: Buffer.from([0xff, 0xff, 0xff]), method: 0 }]);
    // Mark the stored entry as deflated in the central directory only.
    const cd = garbage.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    garbage.writeUInt16LE(8, cd + 10);
    expect(() => zipRead(garbage, 'a')).toThrow('does not inflate');
  });
});
