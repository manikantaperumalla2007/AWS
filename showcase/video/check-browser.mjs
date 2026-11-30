// Smoke test: headless Chromium opens the running web app at 1280x720 CSS px,
// deviceScaleFactor 1.5, and saves a screenshot that must be 1920x1080.
// Run from showcase/video:  node check-browser.mjs [url]
import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const url = process.argv[2] ?? 'http://localhost:5173';
const out = join(here, 'out', 'check-browser.png');
mkdirSync(dirname(out), { recursive: true });

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 1.5,
  });
  const page = await context.newPage();
  const response = await page.goto(url, { waitUntil: 'networkidle' });
  await page.screenshot({ path: out });

  // PNG: width and height are big-endian 32-bit integers at bytes 16 and 20.
  const png = readFileSync(out);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  console.log(
    JSON.stringify({
      chromium: browser.version(),
      url,
      status: response?.status() ?? null,
      title: await page.title(),
      png: out,
      width,
      height,
    }),
  );
  if (width !== 1920 || height !== 1080) {
    console.error(`Expected 1920x1080, got ${width}x${height}`);
    process.exitCode = 1;
  }
} finally {
  await browser.close();
}
