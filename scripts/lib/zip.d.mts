// Types for zip.mjs, which plain Node runs from scripts/check-vsix.mjs.
export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  crc: number;
  localOffset: number;
}

export function zipEntries(zip: Buffer): ZipEntry[];

export function zipRead(zip: Buffer, name: string): Buffer;
