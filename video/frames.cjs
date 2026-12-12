#!/usr/bin/env node
// frames.cjs - renders the video's frames from the take, timed by the narration.
//
//   node video/frames.cjs
//
// Every terminal line on screen is a verbatim line of the captured QNX run
// (out/take/events.jsonl), in its real order and in its real pane. Only the
// pacing is edited: inside each beat the lines are spread over the narration
// with a piecewise-linear time warp whose control points are the beat's
// anchors (a line appears when the narration says the matching phrase).
// A frame is a screenshot of terminal.html in the system Chrome, taken each
// time the screen changes; build.py holds each frame until the next one.
//
// Writes /var/tmp/rollback-relay-video/frames/<beat>/NNNN.png and out/clips.json.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const VIDEO = __dirname;
const OUT = path.join(VIDEO, 'out');
const FRAMES = '/var/tmp/rollback-relay-video/frames';
const CHROME = process.env.CHROME || '/opt/google/chrome/chrome';

const script = JSON.parse(fs.readFileSync(path.join(VIDEO, 'script.json'), 'utf8'));
const take = JSON.parse(fs.readFileSync(path.join(OUT, 'take', 'take.json'), 'utf8'));
const events = fs.readFileSync(path.join(OUT, 'take', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const audio = Object.fromEntries(JSON.parse(fs.readFileSync(path.join(OUT, 'audio', 'index.json'), 'utf8')).map((a) => [a.id, a]));

function classify(text) {
  if (/^\s*(qnx#|host\$)/.test(text)) return 'cmd';
  if (/^Booting slot B$|2\.0\.0-bad/.test(text)) return 'warn';
  if (/attestation mismatch|reason: bad-signature|detail: signature does not verify|state=rejected|^rollback from_slot|relay rollback: rebooting|writing -> rejected/.test(text)) return 'bad';
  if (/^step \d PASS|state=ready|verification OK|^Booting slot A$|first boot|PASS|slot_b_ok=1|-> ready/.test(text)) return 'ok';
  if (/^QNX relay-qnx-01|HAM supervises|relayd: registered|relayd: ready/.test(text)) return 'info';
  return '';
}

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Start time (s, beat-local, after the delay) of the first word of `phrase` in the narration. */
function phraseTime(words, phrase) {
  // Match on the normalised text, so "2.0" (one spoken word, two tokens) still lines up.
  const want = norm(phrase);
  let text = '';
  const startOf = []; // character offset in `text` -> word index
  words.forEach((w, i) => {
    const n = norm(w.text);
    if (!n) return;
    if (text) text += ' ';
    startOf.push([text.length, i]);
    text += n;
  });
  const at = (' ' + text + ' ').indexOf(' ' + want + ' ');
  if (at < 0) throw new Error(`phrase not found in narration: ${phrase}`);
  const hit = startOf.filter(([off]) => off <= at).pop();
  return words[hit[1]].start;
}

function warp(points, r) {
  if (r <= points[0].r) return points[0].v;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    if (r <= b.r) return b.r === a.r ? b.v : a.v + ((r - a.r) / (b.r - a.r)) * (b.v - a.v);
  }
  return points[points.length - 1].v;
}

async function main() {
  fs.rmSync(FRAMES, { recursive: true, force: true });
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  await page.goto('file://' + path.join(VIDEO, 'terminal.html'));
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate((cfg) => window.setup(cfg), {
    captureLine: `verbatim output of one real run, ${take.date} · paced to the narration`,
    titleFoot: `One real run, captured ${take.date}: QNX SDP 8.0 build 141, qcc + mkqnximage, x86_64 on QEMU/KVM`,
    endFacts: [
      `This run: 7 of 7 steps passed in ${take.totalS} s, image build included`,
      'C for QNX 8.0 (qcc): resource manager, HAM, boot-time slot selector',
      'TypeScript host tools: fleet attestation report · MIT license',
    ],
  });

  const clips = [];
  let cursor = 0; // index of the next take event to show
  let rStart = 0;
  for (const beat of script.beats) {
    const a = audio[beat.id];
    const words = JSON.parse(fs.readFileSync(path.join(OUT, 'audio', a.words), 'utf8'));
    const delay = a.delayMs / 1000;
    const seg = a.segmentS;
    const dir = path.join(FRAMES, beat.id);
    fs.mkdirSync(dir, { recursive: true });
    const frames = [];
    const shot = async (t) => {
      const f = `${String(frames.length + 1).padStart(4, '0')}.png`;
      await page.screenshot({ path: path.join(dir, f) });
      frames.push({ t: Math.round(t * 1000) / 1000, f });
    };

    if (beat.layout !== 'terminal') {
      await page.evaluate((name) => window.card(name), beat.layout === 'title' ? 'title' : 'end');
      await shot(0);
      clips.push({ id: beat.id, layout: beat.layout, segmentS: seg, dir, frames });
      continue;
    }

    await page.evaluate(() => window.card(null));
    await page.evaluate(() => window.cool());
    await page.evaluate((s) => window.step(s), beat.step);

    // The beat's slice of the take: up to and including its end marker.
    const re = new RegExp(beat.until.match);
    let end = cursor;
    while (end < events.length && !(events[end].src === beat.until.src && re.test(events[end].text))) end += 1;
    if (end >= events.length) throw new Error(`${beat.id}: end marker not found`);
    const slice = events.slice(cursor, end + 1);
    cursor = end + 1;

    // Time warp: real seconds -> beat seconds, pinned at the anchors.
    const speechEnd = delay + a.audioS - 0.3;
    const points = [{ r: slice[0].t, v: delay }];
    const hot = new Set();
    for (const an of beat.anchors || []) {
      const m = new RegExp(an.match);
      const i = slice.findIndex((e) => e.src === an.src && m.test(e.text));
      if (i < 0) throw new Error(`${beat.id}: anchor ${an.match} not in the beat`);
      hot.add(i);
      const v = delay + phraseTime(words, an.at);
      points.push({ r: slice[i].t, v: Math.max(v, points[points.length - 1].v) });
    }
    const last = slice[slice.length - 1].t;
    points.push({ r: Math.max(last, points[points.length - 1].r), v: Math.max(speechEnd, points[points.length - 1].v + 0.3) });
    rStart = slice[0].t;

    await shot(0);
    // Group lines that land on the same video frame.
    let i = 0;
    while (i < slice.length) {
      const v = warp(points, slice[i].t);
      const batch = [];
      while (i < slice.length && Math.abs(warp(points, slice[i].t) - v) < 1 / 30) {
        batch.push({ ...slice[i], hot: hot.has(i) });
        i += 1;
      }
      for (const e of batch) {
        await page.evaluate(([pane, text, cls, h]) => window.add(pane, text, cls, h), [e.src, e.text, classify(e.text), e.hot]);
      }
      await shot(Math.min(v, seg - 0.05));
    }
    clips.push({ id: beat.id, layout: beat.layout, segmentS: seg, dir, frames, warp: points, realStartS: rStart });
    console.log(`  ${beat.id.padEnd(12)} ${String(slice.length).padStart(3)} lines, ${String(frames.length).padStart(3)} frames, real ${(last - slice[0].t).toFixed(1)}s -> ${seg.toFixed(1)}s`);
  }
  if (cursor < events.length) {
    console.log(`  (${events.length - cursor} take lines after the last beat, not shown)`);
  }
  await browser.close();
  fs.writeFileSync(path.join(OUT, 'clips.json'), JSON.stringify(clips, null, 1));
  console.log(`wrote ${path.join(OUT, 'clips.json')}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
