// Builds out/saathi-demo.mp4 from the takes recorded by record.mjs and the
// voice files made by make-voice.py.
//
//   1. Works out the film's timeline from the moments noted in each take.
//   2. Turns each take into a constant 30 frames per second clip, picking for
//      every film frame the captured frame that was on screen at that moment.
//      Waiting time in the app take (the ticket working, the wait after the
//      OTP) is sped up, never more than 1.5 times, never while typing.
//   3. Mixes the voice lines, brings them to about -16 LUFS and limits peaks.
//   4. Joins the clips with cross-fades, adds the sound, encodes H.264 + AAC.
//   5. Writes captions (.srt, .vtt), a timeline (.json), check frames
//      (out/frames, one every 2 s), and copies film, poster and captions to
//      the explainer site.
//
// Run from showcase/video:   node build.mjs [--clean]
//   --clean   delete out/takes and the working files afterwards
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'out');
const work = path.join(out, 'work');
const takesDir = path.join(out, 'takes');
const siteAssets = path.join(here, '..', 'site', 'assets');
const FF = fs.readFileSync(path.join(here, 'ffmpeg-path.txt'), 'utf8').trim();

const FPS = 30;
const LEAD = 0.25; // a line starts this long after its scene
const TAIL = 0.5; // breathing room after a line
const XFADE = 0.3; // cross-fade between the website and the app
const CLOSE_HOLD = 3.0; // the closing card stays this long after the last line
const MAX_SPEED = 1.5;
const TARGET_LUFS = -16;
const POSTER_AT = 9.6; // seconds: the finished hero

const narration = JSON.parse(fs.readFileSync(path.join(here, 'narration.json'), 'utf8'));
const line = Object.fromEntries(narration.map((n) => [n.id, n]));
const secs = (id) => line[id].seconds;
const r3 = (x) => Math.round(x * 1000) / 1000;
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

function ff(args, opts = {}) {
  const res = spawnSync(FF, ['-hide_banner', '-nostdin', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  if (res.status !== 0 && !opts.allowFail) throw new Error(`ffmpeg failed:\n${(res.stderr || '').split('\n').slice(-15).join('\n')}`);
  return res.stderr || '';
}

function loadTake(name) {
  const file = path.join(takesDir, name, 'take.json');
  if (!fs.existsSync(file)) throw new Error(`Take "${name}" is missing. Run: node record.mjs`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// ---------------------------------------------------------------- timeline

const hero = loadTake('hero');
const app = loadTake('app');
const outro = loadTake('outro');
const pre = XFADE / 2; // the app and outro takes start this long before their scene

const heroLen = LEAD + secs('s1') + TAIL;

// The app take, on its own clock (v = seconds on the film since the take's first frame).
// Source time u and film time v run together except in two waits, which are sped up.
const m = app.marks;
const a1 = m.ticket + 0.8; // the ticket has landed
const a2 = m.otp - 0.4; // just before the OTP slip
const a3 = m.otpSend + 0.9; // the ticket is back
const a4 = m.receipt - 0.3; // just before the receipt
const L2 = pre + LEAD;
const L3 = Math.max(L2 + secs('s2') + TAIL, m.send + 1.5); // "You get a token": the token is printing
const wantOtp = L3 + secs('s3') + TAIL + 0.3; // the slip arrives as the next line begins
const k1 = clamp((a2 - a1) / Math.max(0.1, wantOtp - 0.4 - a1), 1, MAX_SPEED);
const v2 = a1 + (a2 - a1) / k1;
const vOtp = v2 + 0.4;
const L4 = Math.max(L3 + secs('s3') + TAIL, vOtp - 0.3);
const v3 = v2 + (a3 - a2);
const wantReceipt = L4 + secs('s4') + TAIL + 0.6; // the receipt lands as "stamped receipt" is said
const k2 = clamp((a4 - a3) / Math.max(0.1, wantReceipt - 0.3 - v3), 1, MAX_SPEED);
const v4 = v3 + (a4 - a3) / k2;
const vReceipt = v4 + 0.3;
const L5 = Math.max(L4 + secs('s4') + TAIL, vReceipt - 0.6);
const vScrollEnd = v4 + (m.scrollEnd - a4);
const vEnd = Math.max(L5 + secs('s5') + TAIL, vScrollEnd + 1.0);
const uEnd = a4 + (vEnd - v4);
if (uEnd + pre > m.end + 0.05) throw new Error(`The app take is ${(uEnd + pre - m.end).toFixed(2)} s too short. Record again.`);

/** Film time (v) to source time (u) for the app take. */
function appSource(v) {
  if (v <= a1) return v;
  if (v <= v2) return a1 + (v - a1) * k1;
  if (v <= v3) return a2 + (v - v2);
  if (v <= v4) return a3 + (v - v3) * k2;
  return a4 + (v - v4);
}
/** Source time to film time for the app take (for the report). */
function appFilm(u) {
  if (u <= a1) return u;
  if (u <= a2) return a1 + (u - a1) / k1;
  if (u <= a3) return v2 + (u - a2);
  if (u <= a4) return v3 + (u - a3) / k2;
  return v4 + (u - a4);
}

const appLen = vEnd - pre;
const T2 = heroLen; // where the app part starts on the film
const film = (v) => T2 + v - pre; // app clock to film clock
const T6 = T2 + appLen; // architecture
const T7 = T6 + (outro.marks.close - pre); // closing card
const total = Math.ceil((T7 + LEAD + secs('s7') + CLOSE_HOLD) * FPS) / FPS;
if (pre + (total - T6) > outro.marks.end + 0.05) throw new Error('The outro take is too short. Record again.');

const starts = {
  s1: LEAD,
  s2: film(L2),
  s3: film(L3),
  s4: film(L4),
  s5: film(L5),
  s6: T6 + LEAD,
  s7: T7 + LEAD,
};
const scenes = [
  { id: 's1', scene: 'site-hero', start: 0 },
  { id: 's2', scene: 'app-counter', start: T2 },
  { id: 's3', scene: 'app-ticket', start: film(L3) - LEAD },
  { id: 's4', scene: 'app-otp', start: film(L4) - LEAD },
  { id: 's5', scene: 'app-receipt', start: film(L5) - LEAD },
  { id: 's6', scene: 'site-architecture', start: T6 },
  { id: 's7', scene: 'site-close', start: T7 },
];

// ------------------------------------------------------------------ picture

/** Encode one clip: for every film frame, the captured frame on screen at source(time). */
async function clip(take, file, duration, source) {
  const dir = path.join(takesDir, take.name);
  const frames = take.frames;
  const n = Math.round(duration * FPS);
  const proc = spawn(
    FF,
    [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
      // JPEG is full range BT.601; the film is limited range BT.709, as players expect for HD.
      '-vf', 'scale=1920:1080:flags=lanczos:in_range=full:out_range=limited:in_color_matrix=bt601:out_color_matrix=bt709,format=yuv420p',
      '-c:v', 'libx264', '-preset', 'veryfast', '-qp', '0', '-r', String(FPS),
      '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
      file,
    ],
    { stdio: ['pipe', 'inherit', 'inherit'] },
  );
  const done = new Promise((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ended with code ${code} for ${file}`))));
  });
  let at = 0;
  let lastFile = '';
  let buf = null;
  for (let i = 0; i < n; i++) {
    const u = source(i / FPS) + 0.004;
    while (at + 1 < frames.length && frames[at + 1].t <= u) at++;
    if (frames[at].file !== lastFile) {
      lastFile = frames[at].file;
      buf = fs.readFileSync(path.join(dir, lastFile));
    }
    if (!proc.stdin.write(buf)) await new Promise((r) => proc.stdin.once('drain', r));
  }
  proc.stdin.end();
  await done;
  return n / FPS;
}

// -------------------------------------------------------------------- sound

function loudness(file) {
  const log = ff(['-i', file, '-af', 'ebur128=peak=true', '-f', 'null', '-'], { allowFail: true });
  const tail = log.slice(log.lastIndexOf('Summary:'));
  const I = parseFloat(/I:\s+(-?[\d.]+) LUFS/.exec(tail)?.[1] ?? 'NaN');
  const peak = parseFloat(/Peak:\s+(-?[\d.]+) dBFS/.exec(tail)?.[1] ?? 'NaN');
  return { I, peak };
}

function mixVoice(file) {
  const ids = Object.keys(starts);
  const inputs = ids.flatMap((id) => ['-i', path.join(here, line[id].wav)]);
  const delays = ids.map((id, i) => `[${i}:a]adelay=${Math.round(starts[id] * 1000)}:all=1[d${i}]`).join(';');
  const mix = `${ids.map((_, i) => `[d${i}]`).join('')}amix=inputs=${ids.length}:normalize=0:duration=longest,apad=whole_dur=${total}`;
  const render = (gainDb, to) =>
    ff([
      '-y', ...inputs,
      '-filter_complex', `${delays};${mix},volume=${gainDb.toFixed(2)}dB,alimiter=limit=0.79:attack=5:release=60:level=0,aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo[a]`,
      '-map', '[a]', '-t', String(total), '-c:a', 'pcm_s16le', to,
    ]);
  // Measure, set the gain, then correct once for what the limiter took away.
  render(0, file);
  let gain = TARGET_LUFS - loudness(file).I;
  render(gain, file);
  gain += TARGET_LUFS - loudness(file).I;
  render(gain, file);
  return { gainDb: r3(gain), ...loudness(file) };
}

// ----------------------------------------------------------------- captions

/** Split a line into caption-sized pieces with their times, using the word timings. */
function cues() {
  const list = [];
  for (const id of Object.keys(starts)) {
    const text = line[id].text;
    const words = JSON.parse(fs.readFileSync(path.join(here, 'voice', `${id}.words.json`), 'utf8'));
    const tokens = text.split(/\s+/);
    // Break after a full stop or a colon, and split long sentences at the comma nearest the middle.
    let parts = [];
    let cur = [];
    tokens.forEach((tok, i) => {
      cur.push(i);
      if (/[.:]$/.test(tok) || i === tokens.length - 1) {
        parts.push(cur);
        cur = [];
      }
    });
    parts = parts.flatMap((p) => {
      const str = p.map((i) => tokens[i]).join(' ');
      if (str.length <= 76) return [p];
      let best = -1;
      let chars = 0;
      let bestGap = Infinity;
      p.forEach((i, k) => {
        chars += tokens[i].length + 1;
        if (/,$/.test(tokens[i]) && k < p.length - 1 && Math.abs(chars - str.length / 2) < bestGap) {
          bestGap = Math.abs(chars - str.length / 2);
          best = k;
        }
      });
      return best < 0 ? [p] : [p.slice(0, best + 1), p.slice(best + 1)];
    });
    const exact = words.length === tokens.length;
    const totalChars = text.length;
    let seen = 0;
    parts.forEach((p, k) => {
      const str = p.map((i) => tokens[i]).join(' ');
      let from = exact ? words[p[0]].start : (seen / totalChars) * secs(id);
      let to = exact ? words[p[p.length - 1]].end + 0.25 : ((seen + str.length) / totalChars) * secs(id);
      seen += str.length + 1;
      if (k === 0) from = 0;
      if (k === parts.length - 1) to = secs(id) + 0.2;
      list.push({ from: starts[id] + from, to: starts[id] + to, text: wrap(str) });
    });
  }
  // No overlaps.
  for (let i = 0; i + 1 < list.length; i++) list[i].to = Math.min(list[i].to, list[i + 1].from - 0.04);
  return list;
}

/** Two balanced lines when the text is long. */
function wrap(str) {
  if (str.length <= 42) return str;
  const words = str.split(' ');
  let best = 1;
  let bestGap = Infinity;
  for (let i = 1; i < words.length; i++) {
    const left = words.slice(0, i).join(' ').length;
    const gap = Math.abs(left - (str.length - left));
    if (gap < bestGap) {
      bestGap = gap;
      best = i;
    }
  }
  return `${words.slice(0, best).join(' ')}\n${words.slice(best).join(' ')}`;
}

function stamp(t, sep) {
  const ms = Math.max(0, Math.round(t * 1000));
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)}${sep}${p(ms % 1000, 3)}`;
}

// --------------------------------------------------------------------- main

fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });

console.log(`timeline: hero ${heroLen.toFixed(2)} s, app ${appLen.toFixed(2)} s (waits sped up ${k1.toFixed(2)}x and ${k2.toFixed(2)}x), total ${total.toFixed(2)} s`);
if (total > 90) throw new Error('The film would be longer than 90 seconds.');

const clips = [path.join(work, 'hero.mp4'), path.join(work, 'app.mp4'), path.join(work, 'outro.mp4')];
const dHero = await clip(hero, clips[0], heroLen + XFADE / 2, (t) => t);
const dApp = await clip(app, clips[1], appLen + XFADE, appSource);
await clip(outro, clips[2], pre + (total - T6), (t) => t);

const voice = path.join(work, 'voice.wav');
const sound = mixVoice(voice);
console.log(`voice: gain ${sound.gainDb} dB, ${sound.I} LUFS, peak ${sound.peak} dBFS`);

const final = path.join(out, 'saathi-demo.mp4');
const o1 = dHero - XFADE;
const o2 = o1 + dApp - XFADE;
ff([
  '-y', '-i', clips[0], '-i', clips[1], '-i', clips[2], '-i', voice,
  '-filter_complex',
  `[0:v][1:v]xfade=transition=fade:duration=${XFADE}:offset=${o1.toFixed(4)}[x1];` +
    `[x1][2:v]xfade=transition=fade:duration=${XFADE}:offset=${o2.toFixed(4)}[x2];` +
    `[x2]fade=t=in:st=0:d=0.4,fade=t=out:st=${(total - 0.5).toFixed(3)}:d=0.5,format=yuv420p[v]`,
  '-map', '[v]', '-map', '3:a', '-t', String(total),
  '-c:v', 'libx264', '-preset', 'slow', '-crf', '16', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-r', String(FPS),
  '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
  '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
  '-movflags', '+faststart', final,
]);

// Captions beside the film (not burned in: the scenes use the full height of the picture).
const list = cues();
fs.writeFileSync(path.join(out, 'saathi-demo.srt'), list.map((c, i) => `${i + 1}\n${stamp(c.from, ',')} --> ${stamp(c.to, ',')}\n${c.text}\n`).join('\n'));
const vtt = `WEBVTT\n\n${list.map((c) => `${stamp(c.from, '.')} --> ${stamp(c.to, '.')}\n${c.text}\n`).join('\n')}`;
fs.writeFileSync(path.join(out, 'saathi-demo.vtt'), vtt);

// Check frames, one every 2 seconds.
const framesDir = path.join(out, 'frames');
fs.rmSync(framesDir, { recursive: true, force: true });
fs.mkdirSync(framesDir, { recursive: true });
ff(['-y', '-i', final, '-vf', `select='not(mod(n,${FPS * 2}))'`, '-fps_mode', 'vfr', '-start_number', '0', '-q:v', '3', path.join(framesDir, 'f%03d.jpg')]);

// Facts about the finished file.
const info = ff(['-i', final], { allowFail: true });
const duration = /Duration: (\d+):(\d+):([\d.]+)/.exec(info);
const video = /Stream.*Video: (\w+).*?, (\d{3,5}x\d{3,5}).*?, ([\d.]+) fps/.exec(info);
const audio = /Stream.*Audio: (\w+).*?, (\d+) Hz, (\w+)/.exec(info);
const finalSound = loudness(final);
const report = {
  file: final,
  seconds: duration ? r3(+duration[1] * 3600 + +duration[2] * 60 + +duration[3]) : null,
  planned_seconds: r3(total),
  video: video ? { codec: video[1], size: video[2], fps: +video[3] } : null,
  audio: audio ? { codec: audio[1], hz: +audio[2], layout: audio[3], lufs: finalSound.I, peak_dbfs: finalSound.peak } : null,
  bytes: fs.statSync(final).size,
  capture: 'Chrome DevTools Protocol screencast, JPEG quality 95, 1920x1080, frame timestamps kept',
  captions: 'not burned in; saathi-demo.srt and saathi-demo.vtt',
  speedups: { ticket_wait: r3(k1), after_otp_wait: r3(k2) },
  scenes: scenes.map((s) => ({ ...s, start: r3(s.start), line_start: r3(starts[s.id]), line_end: r3(starts[s.id] + secs(s.id)) })),
  moments: {
    typing_starts: r3(film(m.typeStart)),
    slip_handed_over: r3(film(m.send)),
    ticket_opens: r3(film(m.ticket)),
    otp_slip_arrives: r3(film(vOtp)),
    otp_sent: r3(film(appFilm(m.otpSend))),
    receipt_arrives: r3(film(vReceipt)),
    scroll: [r3(film(appFilm(m.scrollStart))), r3(film(vScrollEnd))],
    architecture_build_starts: r3(T6 + outro.marks.archPlay - pre),
  },
};
fs.writeFileSync(path.join(out, 'saathi-demo.json'), JSON.stringify(report, null, 2));

// The explainer site's player.
fs.mkdirSync(siteAssets, { recursive: true });
fs.copyFileSync(final, path.join(siteAssets, 'saathi-demo.mp4'));
fs.copyFileSync(path.join(out, 'saathi-demo.vtt'), path.join(siteAssets, 'saathi-demo.vtt'));
ff(['-y', '-ss', String(POSTER_AT), '-i', final, '-frames:v', '1', '-vf', 'scale=1280:720:flags=lanczos', '-q:v', '3', path.join(siteAssets, 'saathi-demo-poster.jpg')]);

if (process.argv.includes('--clean')) {
  fs.rmSync(work, { recursive: true, force: true });
  fs.rmSync(takesDir, { recursive: true, force: true });
} else {
  fs.rmSync(work, { recursive: true, force: true });
}
console.log(JSON.stringify(report, null, 2));
