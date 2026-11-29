// Minimal PNG encoder (8-bit RGB, no interlace) so the simulator can upload
// real image files without an image library. Layout per the PNG spec:
// signature, IHDR, one IDAT (zlib stream of rows, each prefixed with filter
// byte 0), IEND; every chunk is length + type + data + CRC-32(type + data).

import { crc32, deflateSync } from "node:zlib";

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** Encodes width x height RGB pixels (3 bytes each, row by row) as a PNG file. */
export function encodePng(width: number, height: number, rgb: Uint8Array): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error(`Invalid PNG size ${width}x${height}`);
  }
  if (rgb.length !== width * height * 3) throw new Error(`Expected ${width * height * 3} bytes of RGB, got ${rgb.length}`);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour (RGB)
  ihdr[10] = 0; // compression: deflate
  ihdr[11] = 0; // filter method 0
  ihdr[12] = 0; // no interlace
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type None
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  return Buffer.concat([PNG_SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

type Rgb = readonly [number, number, number];

/** Band colour per screenshot label, so form / confirmation / result images look different. */
const BAND: Record<string, Rgb> = {
  form: [52, 120, 246],
  confirmation: [46, 160, 67],
  result: [130, 80, 223],
  captcha: [230, 140, 30],
};

const WIDTH = 320;
const HEIGHT = 200;

/**
 * A 320x200 stand-in screenshot: light page, dark header bar and a coloured
 * band whose colour depends on the label.
 */
export function simulatedScreenshot(label: string): Buffer {
  const band = BAND[label] ?? [120, 120, 120];
  const rgb = new Uint8Array(WIDTH * HEIGHT * 3);
  for (let y = 0; y < HEIGHT; y++) {
    const colour: Rgb = y < HEIGHT * 0.12 ? [40, 44, 52] : y > HEIGHT * 0.4 && y < HEIGHT * 0.6 ? band : [245, 246, 248];
    for (let x = 0; x < WIDTH; x++) rgb.set(colour, (y * WIDTH + x) * 3);
  }
  return encodePng(WIDTH, HEIGHT, rgb);
}
