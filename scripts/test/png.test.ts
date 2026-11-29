import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { PNG_SIGNATURE, encodePng, simulatedScreenshot } from "../lib/png.js";

// Independent table-driven CRC-32 (PNG spec, Annex D), so the encoder's use of zlib.crc32 is really checked.
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface Chunk {
  type: string;
  data: Buffer;
  crc: number;
}

function readChunks(png: Buffer): Chunk[] {
  const chunks: Chunk[] = [];
  let off = 8;
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.toString("ascii", off + 4, off + 8);
    const data = png.subarray(off + 8, off + 8 + len);
    const crc = png.readUInt32BE(off + 8 + len);
    expect(crc32(png.subarray(off + 4, off + 8 + len)), `CRC of ${type}`).toBe(crc);
    chunks.push({ type, data, crc });
    off += 12 + len;
  }
  expect(off).toBe(png.length);
  return chunks;
}

describe("encodePng", () => {
  it("writes the signature, a correct IHDR, IDAT and IEND, all with valid CRCs", () => {
    const rgb = new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 10, 20, 30, 40, 50, 60, 70, 80, 90]);
    const png = encodePng(3, 2, rgb);
    expect(png.subarray(0, 8)).toEqual(PNG_SIGNATURE);
    expect([...PNG_SIGNATURE]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const chunks = readChunks(png);
    expect(chunks.map((c) => c.type)).toEqual(["IHDR", "IDAT", "IEND"]);

    const ihdr = chunks[0]!.data;
    expect(ihdr.length).toBe(13);
    expect(ihdr.readUInt32BE(0)).toBe(3); // width
    expect(ihdr.readUInt32BE(4)).toBe(2); // height
    expect([...ihdr.subarray(8)]).toEqual([8, 2, 0, 0, 0]); // 8-bit, RGB, deflate, filter 0, no interlace

    const raw = inflateSync(chunks[1]!.data);
    expect([...raw]).toEqual([0, ...rgb.subarray(0, 9), 0, ...rgb.subarray(9)]);

    expect(chunks[2]!.data.length).toBe(0);
    expect(chunks[2]!.crc).toBe(0xae426082); // the well-known IEND CRC
  });

  it("rejects a pixel buffer of the wrong size or a bad size", () => {
    expect(() => encodePng(2, 2, new Uint8Array(11))).toThrow(/Expected 12 bytes/);
    expect(() => encodePng(0, 2, new Uint8Array(0))).toThrow(/Invalid PNG size/);
  });
});

describe("simulatedScreenshot", () => {
  it("is a valid 320x200 PNG with a band colour that depends on the label", () => {
    const form = simulatedScreenshot("form");
    const confirmation = simulatedScreenshot("confirmation");
    for (const png of [form, confirmation]) {
      const [ihdr, idat] = readChunks(png);
      expect(ihdr!.data.readUInt32BE(0)).toBe(320);
      expect(ihdr!.data.readUInt32BE(4)).toBe(200);
      expect(inflateSync(idat!.data).length).toBe(200 * (1 + 320 * 3));
    }
    const midRow = (png: Buffer) => {
      const raw = inflateSync(readChunks(png)[1]!.data);
      const start = 100 * (1 + 320 * 3) + 1;
      return [...raw.subarray(start, start + 3)];
    };
    expect(midRow(form)).not.toEqual(midRow(confirmation));
    expect(form.length).toBeLessThan(5000);
  });
});
