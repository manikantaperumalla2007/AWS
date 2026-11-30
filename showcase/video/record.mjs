// Records the three takes of the Saathi demo film as timestamped JPEG frames.
//
//   take "hero"  the explainer website: #hero                     (voice line s1)
//   take "app"   the web app in demo mode, one continuous take    (lines s2 to s5)
//   take "outro" the explainer website: #architecture, #close     (lines s6, s7)
//
// Frames come from the Chrome DevTools Protocol (Page.startScreencast, JPEG
// quality 95) at 1920x1080: the browser window is 1280x720 with a real device
// scale factor of 1.5 (the screencast ignores an emulated one). Every frame
// keeps its capture time, and every action is noted with its time in
// out/takes/<take>/take.json. build.mjs turns the takes into the film.
//
// Needs the web app's dev server (default http://localhost:5173, or set
// SAATHI_APP_URL). The explainer site is served by this script itself.
//
// Run from showcase/video:   node record.mjs [hero] [app] [outro]
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const siteDir = path.join(here, '..', 'site');
const takesDir = path.join(here, 'out', 'takes');
const APP_URL = (process.env.SAATHI_APP_URL ?? 'http://localhost:5173').replace(/\/$/, '');

const narration = JSON.parse(fs.readFileSync(path.join(here, 'narration.json'), 'utf8'));
const secs = Object.fromEntries(narration.map((n) => [n.id, n.seconds]));

// Shared with build.mjs: how the film is laid out.
export const LEAD = 0.25; // a line starts this long after its scene
export const TAIL = 0.5; // breathing room after a line
export const XFADE = 0.3; // cross-fade between the website and the app
export const CLOSE_HOLD = 3.0; // the closing card stays this long after the last line

const REQUEST = 'Check the pending challans on my car HR26AB1234';
const OTP = '482913'; // made up for the demo

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now() / 1000;

/** A tiny static server for the explainer site (so nothing else has to be started). */
function serveSite() {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2',
    '.jpg': 'image/jpeg',
    '.png': 'image/png',
    '.mp4': 'video/mp4',
    '.vtt': 'text/vtt; charset=utf-8',
  };
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const file = path.normalize(path.join(siteDir, rel === '/' ? 'index.html' : rel));
    if (!file.startsWith(path.normalize(siteDir)) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })));
}

/** Start capturing a page. Returns the take: mark(name) notes a moment, stop() saves take.json. */
async function startTake(page, name) {
  const dir = path.join(takesDir, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const cdp = await page.context().newCDPSession(page);
  const frames = []; // kept in memory during the take, so the disk cannot slow the capture down
  const marks = {};
  cdp.on('Page.screencastFrame', (ev) => {
    cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {});
    const file = `f${String(frames.length + 1).padStart(5, '0')}.jpg`;
    frames.push({ file, t: ev.metadata.timestamp, data: Buffer.from(ev.data, 'base64') });
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 95, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
  while (frames.length === 0) await sleep(20);
  const size = jpegSize(frames[0].data);
  if (size.width !== 1920 || size.height !== 1080) throw new Error(`Frames are ${size.width}x${size.height}, expected 1920x1080.`);
  const t0 = frames[0].t;
  return {
    t0,
    marks,
    mark(label) {
      marks[label] = +(now() - t0).toFixed(3);
    },
    /** Wait until `s` seconds after the first frame. */
    async until(s) {
      const ms = (t0 + s - now()) * 1000;
      if (ms > 0) await sleep(ms);
    },
    async stop() {
      marks.end = +(now() - t0).toFixed(3);
      await cdp.send('Page.stopScreencast');
      for (const f of frames) fs.writeFileSync(path.join(dir, f.file), f.data);
      const list = frames.map((f) => ({ file: f.file, t: +(f.t - t0).toFixed(4) }));
      const length = marks.end;
      fs.writeFileSync(path.join(dir, 'take.json'), JSON.stringify({ name, marks, length, frames: list }));
      const fps = (list.length / Math.max(length, 0.001)).toFixed(1);
      console.log(`take ${name}: ${list.length} frames in ${length.toFixed(2)} s (${fps} per second on average)`, marks);
      return list;
    },
  };
}

/**
 * The longest time without a new frame between two moments of a take. While something
 * on the page is moving, a long gap means the browser stalled and the take is no good.
 */
function longestGap(list, from, to) {
  let worst = 0;
  for (let i = 1; i < list.length; i++) {
    if (list[i].t < from || list[i - 1].t > to) continue;
    worst = Math.max(worst, list[i].t - list[i - 1].t);
  }
  return worst;
}

/** Record a take; if the browser stalled during it, record it again (up to three tries). */
async function attempt(name, record) {
  for (let n = 1; n <= 3; n++) {
    const problem = await record();
    if (!problem) return;
    console.warn(`take ${name}, try ${n}: ${problem}`);
  }
  throw new Error(`Take ${name} stalled three times. Close other heavy programs and run again.`);
}

/** Width and height of a JPEG, from its start-of-frame marker. */
function jpegSize(buf) {
  let i = 2;
  while (i < buf.length) {
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xc3) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return { width: 0, height: 0 };
}

/**
 * Scroll smoothly (ease in and out) inside the scrolling box that holds `selector`.
 * to "reveal": just far enough that the element's lower edge is in view.
 * to "end": all the way down.
 */
function glide(page, selector, to, ms) {
  return page.evaluate(
    ({ selector, to, ms }) =>
      new Promise((resolve) => {
        const target = document.querySelector(selector);
        if (!target) return resolve(0);
        let box = to === 'end' ? target : target.parentElement;
        while (box && !(box.scrollHeight > box.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
        const page = !box || box === document.body || box === document.documentElement;
        const el = page ? document.scrollingElement : box;
        const room = el.scrollHeight - el.clientHeight - el.scrollTop;
        const edge = page ? window.innerHeight : box.getBoundingClientRect().bottom;
        const by = to === 'end' ? room : Math.min(room, target.getBoundingClientRect().bottom + 28 - edge);
        if (by < 2) return resolve(0);
        const from = el.scrollTop;
        const start = performance.now();
        const ease = (x) => (x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2);
        const step = (t) => {
          const x = Math.min(1, Math.max(0, (t - start) / ms));
          el.scrollTop = from + by * ease(x);
          if (x < 1) requestAnimationFrame(step);
          else resolve(by);
        };
        requestAnimationFrame(step);
      }),
    { selector, to, ms },
  );
}

async function newPage(browser, initScript) {
  const context = await browser.newContext({
    viewport: null, // the window itself is 1280x720 at scale 1.5, see the launch flags
    colorScheme: 'light',
    locale: 'en-IN',
  });
  if (initScript) await context.addInitScript(initScript);
  const page = await context.newPage();
  page.on('pageerror', (e) => console.warn('page error:', e.message));
  return page;
}

async function openSite(browser, siteUrl) {
  const page = await newPage(browser);
  await page.goto(`${siteUrl}/?rec=1`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  return page;
}

/** Take 1: the website's hero, with its entrance and a slow push-in. */
async function recordHero(browser, siteUrl) {
  const page = await openSite(browser, siteUrl);
  await page.evaluate(() => window.armScene('hero'));
  await sleep(700);
  const take = await startTake(page, 'hero');
  const length = LEAD + secs.s1 + TAIL + XFADE / 2;
  await take.until(0.3);
  take.mark('play');
  await page.evaluate((ms) => {
    window.playScene('hero');
    // A slow push-in on the whole scene, after the headline has arrived.
    const grid = document.querySelector('#hero .hero-grid');
    grid.style.transformOrigin = '58% 46%';
    grid.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.045)' }], { duration: ms, delay: 2600, easing: 'cubic-bezier(.4,0,.6,1)', fill: 'forwards' });
  }, Math.round((length - 3.0) * 1000));
  await take.until(length + 0.4);
  await take.stop();
  await page.context().close();
}

/** Take 2: one request in the app, from the counter to the stamped receipt. */
async function recordApp(browser) {
  // A fresh demo profile, so the app opens on the counter home.
  const seed = () => {
    if (localStorage.getItem('saathi.demo.db')) return;
    const id = '11111111-1111-4111-8111-111111111111';
    const profile = { full_name: 'Asha Verma', state: 'Haryana' }; // a made-up person
    const set = (k, v) => localStorage.setItem(k, JSON.stringify(v));
    set('saathi.connection', { mode: 'demo', apiUrl: '', apiKey: '' });
    set('saathi.lang', 'en');
    set('saathi.theme', 'light');
    set('saathi.prefs', { textSize: 'normal', sound: false, notify: false, notifyAsked: true, notifyShownFor: null });
    set('saathi.demo.user', { userId: id, profile });
    set('saathi.demo.db', { seq: 0, lastMs: 0, users: { [id]: profile }, convs: {}, messages: {}, jobs: {}, events: {}, steps: [] });
  };
  const page = await newPage(browser, seed);
  await page.goto(`${APP_URL}/?rec=1`, { waitUntil: 'load' });
  const slip = page.locator('.k-form textarea');
  await slip.waitFor({ state: 'visible', timeout: 20000 });
  await page.evaluate(() => document.fonts.ready);
  if (await page.locator('.topbar .mode-badge').count()) throw new Error('The Demo pill is showing: recording mode is not on.');
  await sleep(1500);

  const take = await startTake(page, 'app');
  const pre = XFADE / 2; // the cross-fade from the website ends here

  // s2: the counter, then the request written like a person would.
  await take.until(pre + LEAD + 2.5);
  await slip.click();
  await sleep(250);
  take.mark('typeStart');
  await page.keyboard.type(REQUEST, { delay: 55 });
  take.mark('typeEnd');
  await sleep(200);
  await glide(page, '.slip-send', 'reveal', 450); // bring the hand-over button into view
  await sleep(150);
  await page.locator('.slip-send').click();
  take.mark('send');
  await page.mouse.move(1272, 420); // park the pointer off the papers

  // s3: the token ticket and its steps.
  await page.locator('.k1-paper.is-ticket').waitFor({ state: 'visible', timeout: 30000 });
  take.mark('ticket');

  // s4: the OTP slip. Read it, type the code digit by digit, send it.
  const otpInput = page.locator('.panel-otp .otp input');
  await page.locator('.k1-paper.is-slip').waitFor({ state: 'visible', timeout: 60000 });
  take.mark('otp');
  await otpInput.waitFor({ state: 'visible', timeout: 10000 });
  await sleep(800);
  await glide(page, '.panel-otp button.k1-primary', 'reveal', 600); // the whole slip, with its button
  await sleep(300);
  await otpInput.click();
  await sleep(250);
  take.mark('otpTypeStart');
  await page.keyboard.type(OTP, { delay: 230 });
  take.mark('otpTypeEnd');
  await sleep(650);
  await page.locator('.panel-otp button.k1-primary').click();
  take.mark('otpSend');
  await page.mouse.move(1272, 420);

  // s5: the stamped receipt, then a smooth scroll down to the screenshots.
  await page.locator('.k1-paper.is-receipt').waitFor({ state: 'visible', timeout: 60000 });
  take.mark('receipt');
  await sleep(2000);
  take.mark('scrollStart');
  await glide(page, '.k1-scroll', 'end', 2300);
  take.mark('scrollEnd');
  // Hold until the line has been spoken (it starts just before the receipt lands).
  await take.until(take.marks.receipt + secs.s5 + TAIL + XFADE + 1.2);
  await take.stop();
  await page.context().close();
}

/** Take 3: the architecture lighting up with the narration, then the closing card. */
async function recordOutro(browser, siteUrl) {
  const page = await openSite(browser, siteUrl);
  await page.evaluate(() => window.armScene('architecture'));
  await sleep(700);
  const take = await startTake(page, 'outro');
  const pre = XFADE / 2;
  const archLen = LEAD + secs.s6 + TAIL;
  await take.until(pre + 0.2);
  take.mark('archPlay');
  await page.evaluate(() => {
    // 12 steps, one every 0.87 s: the planner lights up as it is named, the browsing agent too.
    window.sceneDurations.architecture = 11200;
    window.playScene('architecture');
  });
  await take.until(pre + archLen);
  take.mark('close');
  await page.evaluate(() => {
    window.playScene('close');
  });
  await take.until(pre + archLen + LEAD + secs.s7 + CLOSE_HOLD + 0.4);
  await take.stop();
  await page.context().close();
}

const want = process.argv.slice(2);
const all = want.length === 0;
const browser = await chromium.launch({ headless: true, args: ['--force-device-scale-factor=1.5', '--window-size=1280,720'] });
const site = await serveSite();
try {
  if (all || want.includes('hero')) await recordHero(browser, site.url);
  if (all || want.includes('app')) await recordApp(browser);
  if (all || want.includes('outro')) await recordOutro(browser, site.url);
} finally {
  await browser.close();
  site.server.close();
}
