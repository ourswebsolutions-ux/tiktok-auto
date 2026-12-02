'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { planTimes, planDay, atLocal, dayKey, pktTime, MIN_GAP_MS } = require('../src/main/scheduler');
const { Store } = require('../src/main/db');
const { extractJson, normalizeContent, imageType } = require('../src/main/automation/chatgpt');
const { rankSounds, collectMusic } = require('../src/main/automation/tiktok');
const { captionKey, jaccard } = require('../src/main/automation/util');

const tmpDb = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tap-')), 'test.db');

test('planTimes spreads posts with minimum gaps inside the window', () => {
  const from = atLocal('2026-11-25', 0); const to = atLocal('2026-11-25', 24 * 60 - 5);
  for (const n of [1, 3, 5, 10, 20]) {
    const t = planTimes(n, from, to);
    assert.strictEqual(t.length, n);
    t.forEach((x, i) => { assert.ok(x >= from && x <= to); if (i) assert.ok(x - t[i - 1] >= MIN_GAP_MS); });
  }
});

test('planDay: full day, late start, reduce quantity, replacement cap', () => {
  const day = '2026-11-25';
  const midnight = atLocal(day, 0);
  const a = planDay({ day, target: 6, existingActive: [], totalAttempts: 0, now: midnight });
  assert.strictEqual(a.add.length, 6);
  assert.ok(Math.min(...a.add) < atLocal(day, 4 * 60), 'first post in the night hours: whole 24h are used');
  assert.ok(Math.max(...a.add) > atLocal(day, 20 * 60), 'last post late in the evening');
  const gaps = a.add.slice(1).map((t, i) => t - a.add[i]);
  assert.ok(Math.min(...gaps) >= 2 * 3600e3, 'roughly every 4 hours for 6 posts');

  const late = atLocal(day, 22 * 60 + 30); // 22:30: remaining posts squeezed into the remaining time
  const b = planDay({ day, target: 4, existingActive: [], totalAttempts: 0, now: late });
  assert.ok(b.add.length >= 2 && b.add.length <= 3);
  assert.ok(Math.max(...b.add) <= atLocal(day, 23 * 60 + 55));
  const morning = atLocal(day, 7 * 60);

  const existing = [1, 2, 3, 4, 5].map((i) => ({ id: i, status: 'scheduled', scheduled_at: morning + i * 3600e3 }));
  const c = planDay({ day, target: 3, existingActive: existing, totalAttempts: 5, now: morning });
  assert.deepStrictEqual(c.remove.sort(), [4, 5]);

  const d = planDay({ day, target: 3, existingActive: [], totalAttempts: 9, now: morning });
  assert.strictEqual(d.add.length, 0, 'no endless replacement of failed posts');
});

test('ChatGPT JSON extraction and normalisation', () => {
  const reply = 'json\nCopy code\n{"idea":"Sunrise over a misty lake","title":"Start fresh #new","caption":"Every sunrise is a new chance ☀️ #sunrise","hashtags":["sunrise","#Motivation","#fyp","#fyp"],"music_keywords":["calm piano","uplifting"],"topic_keywords":["sunrise"]}';
  const c = normalizeContent(extractJson(reply));
  assert.strictEqual(c.title, 'Start fresh');
  assert.strictEqual(c.caption, 'Every sunrise is a new chance ☀️');
  assert.deepStrictEqual(c.hashtags, ['#sunrise', '#motivation', '#fyp']);
  assert.throws(() => normalizeContent(extractJson('{"idea":"x"}')));
  assert.strictEqual(imageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0])), 'png');
});

test('sound ranking: relevant + verified popularity only, no repeats', () => {
  const m = new Map();
  collectMusic({ data: [
    { music_info: { id_str: '1', title: 'Calm Piano Morning', author: 'A', user_count: 500000 } },
    { music_info: { id_str: '2', title: 'Unknown Track', author: 'B', user_count: 50 } },
    { music_info: { id_str: '3', title: 'Piano Dreams', author: 'C', user_count: 2000000 } },
  ] }, 'search:calm piano', m);
  collectMusic({ music_list: [{ id_str: '4', title: 'Party Hit', author: 'D', user_count: 9000000 }] }, 'recommended-for-this-photo', m);
  const ranked = rankSounds(m, { keywords: ['calm piano'], topicKeywords: ['sunrise'], recentSounds: ['Piano Dreams - C'] });
  const ids = ranked.map((r) => r.id);
  assert.ok(!ids.includes('2'), 'unverifiable popularity excluded');
  assert.ok(!ids.includes('3'), 'recently used sound excluded');
  assert.strictEqual(ids[0], '1', 'relevant search match ranks first');
});

test('store: duplicate caption cannot be posted twice; stats; recovery-friendly', () => {
  const store = new Store(tmpDb());
  const day = dayKey();
  store.addPrompt('test prompt');
  const a = store.createPost(day, Date.now());
  const b = store.createPost(day, Date.now());
  const key = captionKey('Title', 'Same caption');
  store.updatePost(a, { caption_key: key, status: 'posting' });
  store.updatePost(a, { status: 'published', published_at: Date.now() });
  store.updatePost(b, { caption_key: key });
  assert.throws(() => store.updatePost(b, { status: 'posting' }), /UNIQUE/);
  assert.ok(store.captionKeyUsed(key, b));
  const s = store.stats(day);
  assert.strictEqual(s.totalPublished, 1);
  assert.strictEqual(s.todayPublished, 1);
  assert.strictEqual(s.pending, 1);
  assert.strictEqual(store.nextPrompt().text, 'test prompt');
  store.close();
});

test('similarity helper', () => {
  assert.ok(jaccard('morning coffee routine for creators', 'morning coffee routine for busy creators') > 0.6);
  assert.ok(jaccard('ocean waves at night', 'city skyline at noon') < 0.2);
});

test('TikTok schedule time: 5-minute steps and at least 20 minutes ahead', () => {
  const { tiktokScheduleTime } = require('../src/main/automation/tiktok');
  const now = new Date(2026, 10, 26, 10, 0).getTime();
  assert.strictEqual(new Date(tiktokScheduleTime(new Date(2026, 10, 26, 15, 7).getTime(), now)).getMinutes(), 10);
  assert.strictEqual(tiktokScheduleTime(now + 60e3, now), now + 20 * 60e3);
});

test('TikTok-based mode keeps 10 days scheduled ahead; software mode only today', () => {
  const { Engine } = require('../src/main/engine');
  const store = new Store(tmpDb());
  store.setSetting('daily_quantity', '12');
  const log = { info() {}, warn() {}, error() {} };
  const engine = new Engine({ store, chrome: { isConnected: () => false }, dirs: {}, log });
  store.setSetting('scheduling_mode', 'software');
  engine.ensureSchedule();
  const daysSoftware = new Set(store.postsWithStatus(['scheduled']).map((p) => p.day));
  assert.strictEqual(daysSoftware.size <= 1, true);
  store.setSetting('scheduling_mode', 'tiktok');
  engine.ensureSchedule();
  const posts = store.postsWithStatus(['scheduled']);
  const perDay = {};
  posts.forEach((p) => { perDay[p.day] = (perDay[p.day] || 0) + 1; });
  const days = Object.keys(perDay).sort();
  assert.ok(days.length >= 9 && days.length <= 10, 'rolling window of 10 days');
  days.slice(1).forEach((d) => assert.strictEqual(perDay[d], 12, 'future days get the full daily quantity'));
  engine.ensureSchedule();
  assert.strictEqual(store.postsWithStatus(['scheduled']).length, posts.length, 'no duplicates when planned again');
  store.close();
});

test('TikTok schedule timezone is read from TikTok and the time converted into it', () => {
  const { tzOffsetMinutes, wallClock } = require('../src/main/automation/tiktok');
  assert.strictEqual(tzOffsetMinutes('(GMT+5) Local Time'), 300);
  assert.strictEqual(tzOffsetMinutes('(GMT-3:30) St Johns'), -210);
  assert.strictEqual(tzOffsetMinutes('(GMT) London'), 0);
  assert.strictEqual(tzOffsetMinutes(''), null);
  const instant = Date.UTC(2026, 10, 25, 23, 45); // 04:45 in GMT+5
  const pk = wallClock(instant, 300);
  assert.deepStrictEqual([pk.d, pk.h, pk.mi], [26, 4, 45]);
  const cn = wallClock(instant, 480); // the same instant on a GMT+8 TikTok clock
  assert.deepStrictEqual([cn.d, cn.h, cn.mi], [26, 7, 45]);
});

test('published and TikTok-scheduled posts leave the list and are only counted in the stats', () => {
  const store = new Store(tmpDb());
  const day = dayKey();
  const a = store.createPost(day, Date.now());
  const b = store.createPost(day, Date.now() + 3600e3);
  const c = store.createPost(day, Date.now() + 7200e3);
  store.updatePost(a, { status: 'published', published_at: Date.now(), caption: 'x' });
  store.updatePost(c, { status: 'tiktok_scheduled', published_at: Date.now() + 7200e3, caption: 'y' });
  assert.deepStrictEqual(store.history().map((h) => h.id), [b]);
  assert.strictEqual(store.stats(day).tiktokScheduled, 1);
  assert.strictEqual(store.stats(day).pending, 1, 'pending = still to be uploaded');
  assert.strictEqual(store.stats(day).totalPublished, 1);
  assert.strictEqual(store.stats(day).todayPublished, 1);
  store.close();
});

// ---------- two independent workers (image generation / TikTok upload) ----------
const quietLog = { info() {}, warn() {}, error() {} };
const makeEngine = (store) => {
  const { Engine } = require('../src/main/engine');
  return new Engine({ store, chrome: { isConnected: () => false, closePage: async () => {} }, dirs: { screenshots: os.tmpdir(), media: os.tmpdir() }, log: quietLog });
};

test('init: every post continues from its last completed step', () => {
  const store = new Store(tmpDb());
  const now = Date.now();
  const yesterday = dayKey(new Date(now - 86400e3));
  const oldEmpty = store.createPost(yesterday, now - 86400e3);
  const gen = store.createPost(dayKey(), now + 3600e3);
  const up = store.createPost(dayKey(), now + 3600e3);
  const posting = store.createPost(dayKey(), now + 7200e3);
  const legacy = store.createPost(dayKey(), now + 9000e3);
  store.updatePost(gen, { status: 'generating' });
  store.updatePost(up, { status: 'uploading', caption: 'a', image_path: __filename });
  store.updatePost(posting, { status: 'posting', caption: 'b', image_path: __filename, caption_key: 'k1' });
  store.updatePost(legacy, { caption: 'c', image_path: __filename });
  makeEngine(store).init();
  assert.strictEqual(store.getPost(oldEmpty).status, 'missed');
  assert.strictEqual(store.getPost(gen).status, 'scheduled', 'generation restarts');
  assert.strictEqual(store.getPost(up).status, 'ready', 'image kept, upload restarts');
  assert.strictEqual(store.getPost(posting).status, 'ready', 'interrupted publishing is uploaded again');
  assert.strictEqual(store.getPost(legacy).status, 'ready', 'an existing image is never generated again');
  store.close();
});

test('workers have independent queues; a retrying post never blocks the others', () => {
  const store = new Store(tmpDb());
  const now = Date.now();
  const day = dayKey();
  const a = store.createPost(day, now + 3600e3);
  const b = store.createPost(day, now + 7200e3);
  const c = store.createPost(day, now + 9000e3);
  store.updatePost(a, { status: 'ready', caption: 'a', image_path: __filename, next_try_at: now + 60000, error: 'upload failed' });
  store.updatePost(b, { status: 'ready', caption: 'b', image_path: __filename });
  assert.strictEqual(store.nextToGenerate(now).id, c, 'image worker only takes posts without an image');
  assert.strictEqual(store.nextToUpload(now, { maxSlot: now + 10 * 86400e3 }).id, b, 'post a is waiting for its retry time - post b goes ahead');
  assert.strictEqual(store.nextToUpload(now + 61000, { maxSlot: now + 10 * 86400e3 }).id, a, 'post a is retried after its delay (earliest time first)');
  assert.strictEqual(store.nextToUpload(now, { maxSlot: now }), null, 'software mode: not before the posting time');
  assert.strictEqual(store.getPost(a).slot_at, now + 3600e3, 'retries never change the posting time');
  store.close();
});

test('upload failures retry on their own timer (image kept); generation limits never stop uploads', async () => {
  const { UiError, RateLimitError } = require('../src/main/automation/util');
  const store = new Store(tmpDb());
  const engine = makeEngine(store);
  const id = store.createPost(dayKey(), Date.now() + 3600e3);
  store.updatePost(id, { status: 'uploading', attempts: 1, caption: 'c', image_path: __filename });
  await engine.handleError('upload', id, new UiError('Uploading image to TikTok: connection stalled'), null, quietLog);
  let p = store.getPost(id);
  assert.strictEqual(p.status, 'ready');
  assert.strictEqual(p.image_path, __filename, 'generated image is kept, only the upload is repeated');
  assert.ok(p.next_try_at - Date.now() < 2000, 'first retry immediately');
  store.updatePost(id, { status: 'uploading', attempts: 6 });
  await engine.handleError('upload', id, new UiError('stalled'), null, quietLog);
  p = store.getPost(id);
  assert.ok(p.next_try_at - Date.now() <= 61000, 'never waits more than about 1 minute');

  const g = store.createPost(dayKey(), Date.now() + 7200e3);
  store.updatePost(g, { status: 'generating', gen_attempts: 1 });
  await engine.handleError('gen', g, new RateLimitError('ChatGPT image/usage limit reached', 3600e3), null, quietLog);
  assert.strictEqual(store.getPost(g).status, 'scheduled');
  assert.ok(engine.providerPausedUntil() > Date.now(), 'image generation pauses for the limit');
  assert.strictEqual(store.nextToUpload(Date.now() + 61000, { maxSlot: Date.now() + 10 * 86400e3 }).id, id, 'uploads continue during the image limit');

  const r = store.createPost(dayKey(), Date.now() + 9000e3);
  store.updatePost(r, { status: 'generating', gen_attempts: 1 });
  await engine.handleError('gen', r, new UiError('ChatGPT did not create an image after 6 tries (I can not create that)'), null, quietLog);
  assert.strictEqual(store.getPost(r).status, 'scheduled', 'no image yet: generation keeps retrying (with a new concept)');
  store.close();
});

test('recovery: not confirmed -> uploaded again (original time if ahead, otherwise published now)', () => {
  const store = new Store(tmpDb());
  const engine = makeEngine(store);
  const now = Date.now();
  const future = store.createPost(dayKey(), now + 3 * 3600e3);
  store.updatePost(future, { status: 'posting', caption: 'c1', image_path: __filename });
  engine.recoverPost(store.getPost(future), 'Not confirmed by TikTok');
  assert.strictEqual(store.getPost(future).status, 'ready');
  assert.strictEqual(store.getPost(future).slot_at, now + 3 * 3600e3);
  const yesterday = dayKey(new Date(now - 86400e3));
  const past = store.createPost(yesterday, now - 86400e3);
  store.updatePost(past, { status: 'failed', caption: 'c2', image_path: __filename, error: 'Could not confirm on TikTok after 2 hours' });
  engine.recoverPost(store.getPost(past), 'Earlier post was never confirmed on TikTok');
  assert.strictEqual(store.getPost(past).day, dayKey());
  store.close();
});

test('retry timing: immediately, then 15 s, 30 s, never more than 1 minute', () => {
  const { retryDelayMs } = require('../src/main/engine');
  assert.strictEqual(retryDelayMs(1), 0);
  assert.ok(retryDelayMs(2) >= 12000 && retryDelayMs(2) <= 18000);
  assert.ok(retryDelayMs(3) >= 25000 && retryDelayMs(3) <= 35000);
  for (let n = 4; n < 20; n++) assert.ok(retryDelayMs(n) <= 60000);
});

test('slow internet: pages open despite network errors; uploads wait while active and fail only when stalled', async () => {
  const { gotoSafe, waitActive } = require('../src/main/automation/util');
  let calls = 0;
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn) => realSetTimeout(fn, 0); // skip waits in the test
  try {
    await gotoSafe({ goto: async () => { calls++; if (calls < 3) throw new Error('page.goto: net::ERR_CONNECTION_RESET'); } }, 'https://x');
  } finally { global.setTimeout = realSetTimeout; }
  assert.strictEqual(calls, 3, 'opened on the third try');

  const fakePage = {
    isClosed: () => false,
    evaluate: async () => null,
    title: async () => '',
    url: () => 'https://www.tiktok.com/tiktokstudio/upload',
    locator: () => ({ first: () => ({ isVisible: async () => false }) }),
  };
  // Active upload (a request in flight) for ~2.5 s with a 1 s idle timeout: must NOT fail, finishes when done.
  const busy = { inflight: 1, idleFor() { return this.inflight ? 0 : 5000; }, touch() {} };
  let done = false;
  realSetTimeout(() => { done = true; }, 2500);
  await waitActive(fakePage, busy, () => done, { idleTimeout: 1000, label: 'Uploading image to TikTok' });
  assert.ok(done, 'kept waiting while the upload was active');
  // Nothing moving at all: reported as stalled.
  const stalled = { idleFor: () => 5000, touch() {} };
  await assert.rejects(waitActive(fakePage, stalled, () => false, { idleTimeout: 1000, label: 'Uploading image to TikTok' }), /no upload activity/);
});


test('image generation and TikTok upload run at the same time (one never waits for the other)', async () => {
  const { Engine } = require('../src/main/engine');
  const store = new Store(tmpDb());
  store.addPrompt('p');
  store.setSetting('daily_quantity', '3');
  store.setSetting('running', '1');
  const engine = new Engine({ store, chrome: { isConnected: () => true, closePage: async () => {} }, dirs: {}, log: quietLog });
  const now = Date.now();
  store.createPost(dayKey(), now + 3600e3); // needs an image
  const ready = store.createPost(dayKey(), now + 7200e3);
  store.updatePost(ready, { status: 'ready', caption: 'c', image_path: __filename });
  store.setSetting('scheduling_mode', 'tiktok');
  let overlap = false;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  engine.generateOne = async () => { await wait(300); };
  engine.uploadOne = async () => { overlap = overlap || engine.workers['gen-0'].busy; await wait(300); };
  const g = engine.runGenWorker();
  const u = engine.runUploadWorker();
  await Promise.all([g, u]);
  store.setSetting('running', '0'); // stop follow-up runs
  assert.ok(overlap, 'upload ran while the image worker was busy');
  await wait(600);
  store.close();
});

test('sound: Urdu motivational lines - only Urdu-search results, spoken sounds preferred, random among the best', () => {
  const { rankSounds, collectMusic, URDU_SOUND_QUERIES } = require('../src/main/automation/tiktok');
  const m = new Map();
  collectMusic({ music_list: [{ id_str: 'm1', title: 'Party Hit', author: 'DJ', user_count: 9000000 }] }, 'recommended-for-this-photo', m);
  collectMusic({ data: [
    { music_info: { id_str: 'u1', title: 'original sound - motivator', author: 'Urdu Speaker', user_count: 45000, has_human_voice: true, language: 'ur' } },
    { music_info: { id_str: 'u2', title: 'Kamyabi ka raaz', author: 'Quotes', user_count: 12000, has_human_voice: true } },
    { music_info: { id_str: 'u3', title: 'Calm beat', author: 'Beats', user_count: 800000, has_human_voice: false } },
    { music_info: { id_str: 'u4', title: 'Tiny clip', author: 'x', user_count: 100, has_human_voice: true } },
  ] }, 'search:urdu motivation', m);
  const ranked = rankSounds(m, { keywords: ['urdu motivation'], topicKeywords: ['urdu', 'motivation'], recentSounds: [], style: 'urdu' });
  const ids = ranked.map((r) => r.id);
  assert.ok(!ids.includes('m1'), 'general music suggestions are not used for Urdu lines');
  assert.ok(!ids.includes('u4'), 'popularity must still be verifiable');
  assert.deepStrictEqual(ids.slice(0, 2).sort(), ['u1', 'u2'], 'spoken (human voice) sounds rank first');
  assert.strictEqual(ranked[0].query, 'urdu motivation', 'remembers the search that found it');
  assert.ok(URDU_SOUND_QUERIES.length >= 8);
});

test('sound: Urdu = TikTok search "motivation deep lines in urdu", random pick from the top 5 results', () => {
  const { pickUrduSounds, collectMusic, URDU_SOUND_SEARCH } = require('../src/main/automation/tiktok');
  assert.strictEqual(URDU_SOUND_SEARCH, 'motivation deep lines in urdu');
  const m = new Map();
  collectMusic({ music_list: [{ id_str: 'r1', title: 'Party Hit', author: 'DJ', user_count: 9000000 }] }, 'recommended-for-this-photo', m);
  collectMusic({ data: [
    { music_info: { id_str: 'a', title: 'Deep lines 1', author: 'A', user_count: 50 } },
    { music_info: { id_str: 'b', title: 'Deep lines 2', author: 'B', user_count: 120000 } },
    { music_info: { id_str: 'c', title: 'Deep lines 3', author: 'C', user_count: 7000 } },
    { music_info: { id_str: 'd', title: 'Blocked', author: 'D', user_count: 7000, can_not_reuse: true } },
    { music_info: { id_str: 'e', title: 'Deep lines 5', author: 'E', user_count: 10 } },
    { music_info: { id_str: 'f', title: 'Deep lines 6', author: 'F', user_count: 10 } },
    { music_info: { id_str: 'g', title: 'Deep lines 7', author: 'G', user_count: 9000000 } },
  ] }, `search:${URDU_SOUND_SEARCH}`, m);
  const firsts = new Set();
  for (let i = 0; i < 200; i++) {
    const list = pickUrduSounds(m, ['Deep lines 3 - C']);
    assert.deepStrictEqual(list.map((x) => x.id).slice().sort(), ['a', 'b', 'c', 'e', 'f'], 'the first 5 usable results in list order - not the 6th, no suggestions, no blocked');
    assert.strictEqual(list[list.length - 1].id, 'c', 'recently used sound only as last resort');
    assert.strictEqual(list[0].query, URDU_SOUND_SEARCH);
    firsts.add(list[0].id);
  }
  assert.deepStrictEqual([...firsts].sort(), ['a', 'b', 'e', 'f'], 'random choice each time');
});

test('switches: Generate and Auto upload work independently; both off pauses everything', async () => {
  const store = new Store(tmpDb());
  store.addPrompt('p');
  store.setSetting('daily_quantity', '3');
  const engine = new (require('../src/main/engine').Engine)({ store, chrome: { isConnected: () => true, closePage: async () => {}, connect: async () => {} }, dirs: {}, log: quietLog });
  const calls = [];
  engine.generateOne = async () => { calls.push('gen'); };
  engine.uploadOne = async () => { calls.push('upload'); };
  const now = Date.now();
  store.createPost(dayKey(), now + 3600e3);
  const ready = store.createPost(dayKey(), now - 60000);
  store.updatePost(ready, { status: 'ready', caption: 'c', image_path: __filename });
  store.setSetting('gen_enabled', '1'); store.setSetting('upload_enabled', '0');
  await engine.runGenWorker(); await engine.runUploadWorker();
  assert.deepStrictEqual(calls, ['gen'], 'Generate ON + Upload OFF: generate only');
  calls.length = 0;
  store.setSetting('gen_enabled', '0'); store.setSetting('upload_enabled', '1');
  await engine.runGenWorker(); await engine.runUploadWorker();
  assert.deepStrictEqual(calls, ['upload'], 'Generate OFF + Upload ON: upload existing posts only');
  store.setSetting('upload_enabled', '0');
  assert.strictEqual(engine.running, false, 'both OFF: paused');
  await new Promise((r) => setTimeout(r, 700));
  store.close();
});

test('no upload limit of our own: uploading continues even with 30+ posts scheduled on TikTok', () => {
  const store = new Store(tmpDb());
  const now = Date.now();
  for (let i = 0; i < 35; i++) {
    const id = store.createPost(dayKey(), now + (i + 1) * 3600e3);
    store.updatePost(id, { status: 'tiktok_scheduled', published_at: now + (i + 1) * 3600e3, caption_key: `k${i}` });
  }
  const engine = makeEngine(store);
  store.setSetting('scheduling_mode', 'tiktok');
  store.setSetting('upload_enabled', '1');
  const r = store.createPost(dayKey(), now + 2 * 3600e3);
  store.updatePost(r, { status: 'ready', caption: 'c', image_path: __filename });
  let picked = null;
  engine.runWorker = async (key, pick) => { picked = pick(); };
  engine.runUploadWorker();
  assert.ok(picked && picked.id === r, 'the next ready post is uploaded - TikTok itself decides');
  store.close();
});
test('continuous generation plans the next day when every planned post has its image', () => {
  const store = new Store(tmpDb());
  store.setSetting('daily_quantity', '4');
  const engine = makeEngine(store);
  const today = dayKey();
  const first = store.createPost(today, Date.now() + 3600e3);
  store.updatePost(first, { status: 'ready', caption: 'c', image_path: __filename });
  assert.ok(engine.planNextDay());
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
  assert.strictEqual(store.postsForDay(dayKey(tomorrow)).length, 4, 'next day planned with the daily quantity');
  assert.ok(engine.planNextDay());
  assert.ok(store.lastPlannedDay() > dayKey(tomorrow), 'keeps extending the queue');
  store.close();
});

test('export: every generated post is saved with its image, caption, hashtags and posting date', () => {
  const store = new Store(tmpDb());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-'));
  const engine = new (require('../src/main/engine').Engine)({ store, chrome: { isConnected: () => false }, dirs: { export: dir }, log: quietLog });
  const img = path.join(dir, 'src.png');
  fs.writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
  const id = store.createPost(dayKey(), Date.now() + 3600e3);
  store.updatePost(id, { status: 'ready', title: 'T', caption: 'Hello', hashtags: JSON.stringify(['#a', '#b']), image_path: img, image_hash: 'h' });
  engine.exportPost(id);
  const files = fs.readdirSync(dir).filter((x) => x.includes(`post-${id}`));
  assert.ok(files.some((x) => x.endsWith('.png')) && files.some((x) => x.endsWith('.json')) && files.some((x) => x.endsWith('.txt')));
  const data = JSON.parse(fs.readFileSync(path.join(dir, files.find((x) => x.endsWith('.json'))), 'utf8'));
  assert.deepStrictEqual([data.caption, data.hashtags.join(' ')], ['Hello', '#a #b']);
  assert.ok(data.postingDate);
  store.close();
});

test('parallel tabs: each tab takes a different post from one central queue, at the same time', async () => {
  const { Engine } = require('../src/main/engine');
  const store = new Store(tmpDb());
  store.addPrompt('p');
  store.setSetting('daily_quantity', '10');
  store.setSetting('gen_enabled', '1');
  const pages = [];
  const chrome = { isConnected: () => true, closePage: async (p) => { if (p) p.closed = true; }, newPage: async () => { const p = { closed: false, isClosed() { return this.closed; } }; pages.push(p); return p; } };
  const engine = new Engine({ store, chrome, dirs: {}, log: quietLog });
  engine.setGenMode('multi', 5);
  assert.strictEqual(engine.genKeys().length, 5, '5 image workers');
  const now = Date.now();
  for (let i = 0; i < 8; i++) store.createPost(dayKey(), now + (i + 1) * 3600e3);
  const taken = [];
  let concurrent = 0; let maxConcurrent = 0;
  engine.generateOne = async (post, key) => {
    taken.push(post.id);
    concurrent++; maxConcurrent = Math.max(maxConcurrent, concurrent);
    await new Promise((r) => setTimeout(r, 200));
    concurrent--;
    store.updatePost(post.id, { status: 'ready' });
  };
  await Promise.all(engine.genKeys().map((k) => engine.runGenWorker(k)));
  assert.strictEqual(new Set(taken).size, taken.length, 'no post was given to two tabs');
  assert.strictEqual(maxConcurrent, 5, 'all 5 tabs worked at the same time');
  store.setSetting('gen_enabled', '0');
  await new Promise((r) => setTimeout(r, 800));
  store.close();
});

test('generation mode: single <-> multiple switches instantly and is remembered; claims never double-assign', () => {
  const store = new Store(tmpDb());
  const engine = makeEngine(store);
  assert.strictEqual(engine.genKeys().length, 1, 'default: single tab');
  engine.setGenMode('multi', 7);
  assert.strictEqual(engine.genKeys().length, 7);
  engine.setGenMode('multi', 50);
  assert.strictEqual(engine.genTabs(), 10, 'at most 10 tabs');
  engine.setGenMode('single');
  assert.strictEqual(engine.genKeys().length, 1);
  assert.strictEqual(store.getSetting('gen_tabs'), '10', 'tab count remembered for the next switch to Multiple');
  const id = store.createPost(dayKey(), Date.now() + 3600e3);
  assert.strictEqual(store.claimForGeneration(id), true);
  assert.strictEqual(store.claimForGeneration(id), false, 'a second tab cannot claim the same post');
  store.close();
});


// ---------- TikTok Warmup (user-controlled assistant) ----------
test('warmup: 30-minute countdown with pause/resume, completes automatically', async () => {
  const { Warmup } = require('../src/main/warmup');
  let t = 1_000_000;
  const chrome = { newPage: async () => { throw new Error('no browser in test'); } };
  const w = new Warmup({ chrome, log: quietLog, now: () => t });
  await w.start();
  assert.strictEqual(w.state, 'running');
  assert.strictEqual(w.snapshot().remainingMs, 30 * 60e3);
  assert.ok(w.snapshot().errors.length > 0, 'browser problems are logged, the session keeps running');
  t += 10 * 60e3;
  assert.strictEqual(w.remainingMs(), 20 * 60e3);
  w.pause();
  t += 5 * 60e3;
  assert.strictEqual(w.remainingMs(), 20 * 60e3, 'paused time does not count');
  await w.resume();
  t += 20 * 60e3;
  w.onTick();
  assert.strictEqual(w.state, 'completed', 'stops by itself after 30 minutes');
  assert.strictEqual(w.timer, null);
});

test('warmup: closing the tab pauses the session; manual stop works', async () => {
  const { Warmup } = require('../src/main/warmup');
  let t = 0;
  const w = new Warmup({ chrome: { newPage: async () => { throw new Error('x'); } }, log: quietLog, now: () => t });
  await w.start();
  w.page = { isClosed: () => true, off() {} };
  w.onTick();
  assert.strictEqual(w.state, 'paused');
  assert.match(w.message, /tab was closed/);
  await w.resume();
  w.stop(false);
  assert.strictEqual(w.state, 'stopped');
  assert.strictEqual(w.timer, null);
});

test('warmup: niche videos are recognised from the lists TikTok loads', () => {
  const { extractVideos, nicheMatches, Warmup } = require('../src/main/warmup');
  const json = { item_list: [
    { id: '1', desc: 'Automate Excel with this Python script #python #automation', author: { uniqueId: 'coder' }, stats: { playCount: 5000 } },
    { id: '2', desc: 'My cat dancing', author: { uniqueId: 'catlover' } },
    { id: '3', desc: 'Top 5 AI tools for productivity', author: { uniqueId: 'techie' }, challenges: [{ title: 'aitools' }] },
  ] };
  const vids = extractVideos(json, 'Search');
  assert.strictEqual(vids.length, 3);
  assert.strictEqual(vids[0].url, 'https://www.tiktok.com/@coder/video/1');
  assert.ok(nicheMatches(vids[0].desc).includes('python'));
  assert.deepStrictEqual(nicheMatches(vids[1].desc), []);
  const w = new Warmup({ chrome: {}, log: quietLog });
  w.addVideos(vids);
  assert.strictEqual(w.relevantCount(), 2, 'cat video is not counted as relevant');
});

test('warmup: comments only with approval, only the short options, never rapid-fire', async () => {
  const { Warmup } = require('../src/main/warmup');
  const w = new Warmup({ chrome: {}, log: quietLog });
  assert.match((await w.comment('current', '🔥', {})).message, /approve/);
  assert.match((await w.comment('current', 'Check out my page!!!', { approved: true })).message, /short comments/);
  w.lastCommentAt = Date.now();
  assert.match((await w.comment('current', 'Nice', { approved: true })).message, /wait/);
});

// ---------- ChatGPT only, post management, new-account reset, posting times, TikTok capacity, cycle ----------
const pngFile = (dir, name) => { const p = path.join(dir, name); const b = Buffer.alloc(32); b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); b.writeUInt32BE(941, 16); b.writeUInt32BE(1672, 20); fs.writeFileSync(p, b); return p; };
const geminiJpg = (dir, name) => { const p = path.join(dir, name); fs.writeFileSync(p, Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x05, 0x60, 0x03, 0x00, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9])); return p; };

test('remove one pending post: gone from every queue, its image deleted, others untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-'));
  const store = new Store(tmpDb());
  const engine = makeEngine(store);
  const now = Date.now();
  const a = store.createPost(dayKey(), now - 1000);
  const b = store.createPost(dayKey(), now - 500);
  store.updatePost(a, { status: 'ready', caption: 'bad', image_path: pngFile(dir, 'a.png') });
  store.updatePost(b, { status: 'ready', caption: 'good', image_path: pngFile(dir, 'b.png') });
  assert.ok(engine.removePost(a).ok);
  assert.strictEqual(store.getPost(a).status, 'removed');
  assert.ok(!fs.existsSync(path.join(dir, 'a.png')), 'image file deleted');
  assert.ok(fs.existsSync(path.join(dir, 'b.png')), 'other post untouched');
  assert.strictEqual(store.nextToUpload(now + 1e9, { maxSlot: now + 1e9 }).id, b, 'removed post is never uploaded');
  assert.ok(!store.history().some((h) => h.id === a), 'not shown in the pending list');
  store.updatePost(b, { status: 'uploading' });
  assert.strictEqual(engine.removePost(b).ok, false, 'a post being uploaded right now is not removed');
  store.close();
});

test('Gemini clean-up: Gemini posts detected from their image, removed in bulk; ChatGPT posts never touched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gm-'));
  const store = new Store(tmpDb());
  const engine = makeEngine(store);
  const g = store.createPost(dayKey(), Date.now() + 3600e3);
  const c = store.createPost(dayKey(), Date.now() + 7200e3);
  const gPublished = store.createPost(dayKey(), Date.now() - 3600e3);
  store.updatePost(g, { status: 'ready', caption: 'g', image_path: geminiJpg(dir, 'g.jpg') });
  store.updatePost(c, { status: 'ready', caption: 'c', image_path: pngFile(dir, 'c.png') });
  store.updatePost(gPublished, { status: 'published', caption: 'gp', image_path: geminiJpg(dir, 'gp.jpg') });
  engine.backfillProviders();
  assert.strictEqual(store.getPost(g).ai_provider, 'gemini');
  assert.strictEqual(store.getPost(c).ai_provider, 'chatgpt');
  assert.strictEqual(engine.removeGeminiPosts().removed, 1);
  assert.strictEqual(store.getPost(g).status, 'removed');
  assert.strictEqual(store.getPost(c).status, 'ready', 'ChatGPT post kept');
  assert.ok(fs.existsSync(path.join(dir, 'c.png')));
  assert.strictEqual(store.getPost(gPublished).status, 'published', 'history of posts already on TikTok is kept');
  assert.strictEqual(engine.aiProvider(), 'chatgpt', 'ChatGPT is the only generator');
  store.close();
});

test('reset for a new TikTok account: content queued again, images kept, old history kept, new account starts clean', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-'));
  const store = new Store(tmpDb());
  store.setSetting('daily_quantity', '3');
  const engine = makeEngine(store);
  const now = Date.now();
  const img = pngFile(dir, 'p.png');
  const pub = store.createPost(dayKey(), now - 7200e3);
  store.updatePost(pub, { status: 'published', caption: 'hello', caption_key: 'k1', image_path: img, published_at: now - 7200e3 });
  const sch = store.createPost(dayKey(), now + 7200e3);
  store.updatePost(sch, { status: 'tiktok_scheduled', caption: 'world', caption_key: 'k2', image_path: pngFile(dir, 'q.png'), published_at: now + 7200e3 });
  assert.strictEqual(engine.resetForNewAccount('default').ok, false, 'refuses when the same account is still logged in');
  const r = engine.resetForNewAccount('newaccount');
  assert.ok(r.ok);
  assert.strictEqual(r.requeued, 2);
  assert.strictEqual(engine.currentAccount(), 'newaccount');
  assert.strictEqual(store.getPost(pub).status, 'published', 'previous account history kept');
  const clones = store.postsWithStatus(['ready']);
  assert.strictEqual(clones.length, 2);
  assert.ok(clones.every((p) => (p.slot_at || p.scheduled_at) >= now), 'scheduled again from now');
  assert.ok(fs.existsSync(img), 'generated images are not deleted');
  assert.strictEqual(store.stats(dayKey(), 'newaccount').totalPublished, 0, 'new account starts with a clean history');
  assert.strictEqual(store.stats(dayKey(), 'default').totalPublished, 1);
  const clone = clones.find((p) => p.caption === 'hello');
  store.updatePost(clone.id, { status: 'posting', tiktok_account: 'newaccount' });
  assert.strictEqual(store.getPost(clone.id).status, 'posting', 'same caption may be posted once per account');
  store.close();
});

test('posting times: TikTok analytics first, PKT fallback otherwise, used exactly by the planner', () => {
  const { pickPostingTimes } = require('../src/main/engine');
  const fallback = pickPostingTimes(null, 5);
  assert.strictEqual(fallback.length, 5);
  assert.ok(fallback.includes('20:00') && fallback.includes('13:00'), 'evening + lunch peaks for Pakistan');
  const hours = Array.from({ length: 24 }, (_, h) => (h === 21 ? 100 : h === 22 ? 95 : h === 14 ? 80 : h === 9 ? 60 : 1));
  assert.deepStrictEqual(pickPostingTimes(hours, 3), ['09:00', '14:00', '21:00'], 'most active hours, at least 2 h apart');
  const day = '2026-12-02';
  const r = planDay({ day, target: 3, existingActive: [], totalAttempts: 0, now: Date.UTC(2026, 11, 1), fixedTimes: ['09:00', '14:00', '21:00'] });
  assert.deepStrictEqual(r.add.map((t) => new Date(t + 5 * 3600e3).toISOString().slice(11, 16)), ['09:00', '14:00', '21:00'], 'times are PKT');
});

test("TikTok's own scheduling limit: detected, post kept, scheduling stops (no retry loop) and resumes when there is room", async () => {
  const { SCHEDULE_LIMIT_RE } = require('../src/main/automation/util');
  assert.ok(SCHEDULE_LIMIT_RE.test('You have reached the maximum number of scheduled posts'));
  assert.ok(!SCHEDULE_LIMIT_RE.test('Your video has been scheduled'));
  const tiktokMod = require('../src/main/automation/tiktok');
  const original = tiktokMod.publishPhotoPost;
  tiktokMod.publishPhotoPost = async () => ({ published: false, limitReached: true, message: 'TikTok scheduling limit: "maximum number of scheduled posts"' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const store = new Store(tmpDb());
  store.setSetting('daily_quantity', '5');
  store.setSetting('scheduling_mode', 'tiktok');
  store.setSetting('upload_enabled', '1');
  const page = { isClosed: () => false };
  const engine = new (require('../src/main/engine').Engine)({ store, chrome: { isConnected: () => true, newPage: async () => page, closePage: async () => {} }, dirs: { screenshots: dir }, log: quietLog });
  const id = store.createPost(dayKey(), Date.now() + 3 * 3600e3);
  store.updatePost(id, { status: 'ready', caption: 'c', image_path: pngFile(dir, 'x.png') });
  try {
    await engine.uploadOne(store.getPost(id));
  } finally { tiktokMod.publishPhotoPost = original; }
  assert.strictEqual(store.getPost(id).status, 'ready', 'not posted, kept for later');
  assert.strictEqual(engine.capacity().full, true);
  let picked = 'x';
  const realRun = engine.runWorker.bind(engine);
  engine.runWorker = async (key, pick) => { picked = pick(); };
  engine.runUploadWorker();
  assert.strictEqual(picked, null, 'no further uploads while TikTok is full');
  store.setSetting('capacity_full_at', String(Date.now() - 61 * 60e3));
  engine.runUploadWorker();
  assert.ok(picked && picked.id === id, 'tries again after the hourly re-check');
  engine.runWorker = realRun;
  store.close();
});

test('automation cycle: schedules while TikTok has room, generates when full or empty, then schedules again', async () => {
  const { decidePhase } = require('../src/main/engine');
  assert.strictEqual(decidePhase({ capacityAvailable: true, readyCount: 8, prev: 'scheduling' }), 'scheduling');
  assert.strictEqual(decidePhase({ capacityAvailable: false, readyCount: 8, prev: 'scheduling' }), 'generating', 'TikTok full -> generate');
  assert.strictEqual(decidePhase({ capacityAvailable: true, readyCount: 0, prev: 'scheduling' }), 'generating', 'nothing ready -> generate');
  assert.strictEqual(decidePhase({ capacityAvailable: true, readyCount: 2, prev: 'generating', target: 6 }), 'generating', 'builds a small reserve first');
  assert.strictEqual(decidePhase({ capacityAvailable: true, readyCount: 6, prev: 'generating', target: 6 }), 'scheduling', 'room again -> schedule');

  const store = new Store(tmpDb());
  store.addPrompt('p');
  store.setSetting('daily_quantity', '3');
  const engine = new (require('../src/main/engine').Engine)({ store, chrome: { isConnected: () => true, connect: async () => {}, newPage: async () => ({ isClosed: () => false }), closePage: async () => {} }, dirs: {}, log: quietLog });
  engine.generateOne = async () => {};
  engine.uploadOne = async () => {};
  await engine.startCycle();
  assert.strictEqual(store.getSetting('cycle_phase'), 'generating', 'empty library -> generation first');
  assert.ok(engine.genEnabled() && !engine.uploadEnabled());
  for (let i = 0; i < 6; i++) { const id = store.createPost(dayKey(), Date.now() + (i + 1) * 3600e3); store.updatePost(id, { status: 'ready', caption: `c${i}`, image_path: __filename }); }
  await engine.cycleStep();
  assert.strictEqual(store.getSetting('cycle_phase'), 'scheduling');
  assert.ok(engine.uploadEnabled() && !engine.genEnabled(), 'switched automatically, no manual tab switching');
  engine.markCapacityFull('TikTok scheduling limit');
  await engine.cycleStep();
  assert.strictEqual(store.getSetting('cycle_phase'), 'generating', 'TikTok full -> back to image generation');
  assert.ok(engine.pauseCycle().ok);
  assert.ok(!engine.genEnabled() && !engine.uploadEnabled(), 'pause stops both');
  await engine.resumeCycle();
  assert.strictEqual(engine.cycleState(), 'running');
  engine.stopCycle();
  assert.strictEqual(engine.cycleState(), 'off');
  assert.strictEqual(engine.timer, null);
  await new Promise((r) => setTimeout(r, 700));
  store.close();
});

test('daily posting times from ChatGPT: asked once for upcoming days, posts moved to those times, never blocks', async () => {
  const chatgptMod = require('../src/main/automation/chatgpt');
  const { normalizeTimes } = chatgptMod;
  assert.deepStrictEqual(normalizeTimes(['9:00', '1:30 PM', '13:45', '25:00'], 3), ['09:00', '13:30', '20:00'], 'cleaned, 30+ min apart, filled to the daily quantity');

  const store = new Store(tmpDb());
  store.addPrompt('AI automation tips');
  store.setSetting('daily_quantity', '2');
  store.setSetting('scheduling_mode', 'tiktok');
  store.setSetting('upload_enabled', '1');
  const engine = new (require('../src/main/engine').Engine)({ store, chrome: { isConnected: () => true, newPage: async () => ({ isClosed: () => false }), closePage: async () => {} }, dirs: {}, log: quietLog });
  // Two days ahead: the test must not depend on the time of day or the computer's timezone vs PKT.
  const ahead = new Date(); ahead.setHours(12, 0, 0, 0); ahead.setDate(ahead.getDate() + 2); const day = dayKey(ahead);
  const p1 = store.createPost(day, pktTime(day, '03:00'));
  const p2 = store.createPost(day, pktTime(day, '04:00'));
  store.updatePost(p2, { status: 'ready', caption: 'x', image_path: __filename });
  const onTikTok = store.createPost(day, pktTime(day, '05:00'));
  store.updatePost(onTikTok, { status: 'tiktok_scheduled', caption: 'y', published_at: pktTime(day, '05:00') });
  const original = chatgptMod.askPostingTimes;
  let asked = 0;
  chatgptMod.askPostingTimes = async (page, { days, qty }) => { asked++; const out = {}; days.forEach((d) => { out[d] = ['13:00', '21:00'].slice(0, qty); }); return { days: out, reason: 'Lunch and evening peaks in Pakistan' }; };
  try {
    await engine.ensureDailyTimes();
  } finally { chatgptMod.askPostingTimes = original; }
  assert.strictEqual(asked, 1, 'one ChatGPT request for all upcoming days');
  assert.deepStrictEqual(engine.postingTimesFor(day), ['13:00', '21:00']);
  const pkt = (id) => new Date(store.getPost(id).slot_at + 5 * 3600e3).toISOString().slice(11, 16);
  assert.deepStrictEqual([pkt(p1), pkt(p2)], ['13:00', '21:00'], 'posts of that day moved to ChatGPT times');
  assert.strictEqual(pkt(onTikTok), '05:00', 'posts already on TikTok are not touched');
  await engine.ensureDailyTimes();
  assert.strictEqual(asked, 1, 'not asked again for days that already have times');

  // failure: does not block, asked again only after an hour
  store.setSetting('posting_times_by_day', '{}');
  chatgptMod.askPostingTimes = async () => { throw new Error('ChatGPT unavailable'); };
  try {
    await engine.ensureDailyTimes();
    assert.ok(Number(store.getSetting('chatgpt_times_failed_at')) > 0);
    let called = false;
    chatgptMod.askPostingTimes = async () => { called = true; return { days: {}, reason: '' }; };
    await engine.ensureDailyTimes();
    assert.strictEqual(called, false, 'no retry loop - waits an hour');
  } finally { chatgptMod.askPostingTimes = original; }
  store.close();
});

test('reset (your case): old account already posted today - the new account starts NOW and is not blocked by the old posts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs2-'));
  const store = new Store(tmpDb());
  store.setSetting('daily_quantity', '3');
  const engine = makeEngine(store);
  const now = Date.now();
  const today = dayKey();
  for (let i = 0; i < 3; i++) {
    const id = store.createPost(today, now - (i + 1) * 3600e3);
    store.updatePost(id, { status: 'published', caption: `old ${i}`, caption_key: `k${i}`, image_path: pngFile(dir, `o${i}.png`), published_at: now - (i + 1) * 3600e3 });
  }
  const sched = store.createPost(today, now + 5 * 3600e3);
  store.updatePost(sched, { status: 'tiktok_scheduled', caption: 'old s', caption_key: 'ks', image_path: pngFile(dir, 's.png'), published_at: now + 5 * 3600e3 });
  const r = engine.resetForNewAccount('second_account');
  assert.ok(r.ok);
  const clones = store.postsWithStatus(['ready']).sort((x, y) => x.slot_at - y.slot_at);
  assert.strictEqual(clones.length, 4);
  assert.ok(clones[0].slot_at <= Date.now(), 'first post is due right now (published immediately)');
  assert.strictEqual(clones[0].day, today, 'starts today, not tomorrow');
  assert.ok(clones.slice(1).every((c, i) => c.slot_at > clones[i].slot_at), 'the rest follow one after another');
  // upload worker: today's old posts do not block the new account's daily quantity
  store.setSetting('upload_enabled', '1');
  let picked = null;
  engine.runWorker = async (key, pick) => { picked = pick(); };
  engine.runUploadWorker();
  assert.ok(picked && picked.id === clones[0].id, 'the first post is uploaded right away (software mode)');
  const done = store.postsForDay(today).filter((x) => ['posting', 'published', 'tiktok_scheduled'].includes(x.status) && engine.countsForAccount(x)).length;
  assert.strictEqual(done, 0, "the old account's posts do not count toward the new account's daily quantity");
  store.close();
});


test('delete all generated images: files + pending posts gone, TikTok history kept, slots refilled, export optional', () => {
  const media = fs.mkdtempSync(path.join(os.tmpdir(), 'media-'));
  const exp = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-'));
  const store = new Store(tmpDb());
  store.setSetting('daily_quantity', '2');
  const engine = new (require('../src/main/engine').Engine)({ store, chrome: { isConnected: () => false }, dirs: { media, export: exp }, log: quietLog });
  const now = Date.now();
  const tomorrow = new Date(now + 86400e3); const day = dayKey(tomorrow);
  const ready = store.createPost(day, now + 86400e3);
  store.updatePost(ready, { status: 'ready', caption: 'r', image_path: pngFile(media, 'r.png'), image_hash: 'h1' });
  const empty = store.createPost(day, now + 90000e3);
  const pub = store.createPost(dayKey(), now - 3600e3);
  store.updatePost(pub, { status: 'published', caption: 'p', caption_key: 'kp', image_path: pngFile(media, 'p.png'), image_hash: 'h2', published_at: now - 3600e3 });
  fs.writeFileSync(path.join(exp, `${day}_1200_post-${ready}.png`), 'x');
  fs.writeFileSync(path.join(exp, 'my-own-file.txt'), 'keep');

  store.setSetting('gen_enabled', '1');
  assert.strictEqual(engine.deleteAllImages().ok, false, 'refuses while Generate is on');
  store.setSetting('gen_enabled', '0');

  const r = engine.deleteAllImages({ includeExport: false });
  assert.ok(r.ok);
  assert.strictEqual(fs.readdirSync(media).length, 0, 'all image files deleted');
  assert.strictEqual(store.getPost(ready).status, 'removed');
  assert.strictEqual(store.getPost(empty).status, 'scheduled', 'empty planned slot kept - gets a new image');
  assert.strictEqual(store.getPost(pub).status, 'published', 'TikTok history kept');
  assert.strictEqual(store.stats(dayKey()).totalPublished, 1);
  assert.strictEqual(store.countImagesGenerated(), 0, 'images generated back to 0');
  assert.strictEqual(fs.readdirSync(exp).length, 2, 'Export folder untouched when not chosen');
  assert.ok(store.postsForDay(day).filter((p) => p.status === 'scheduled').length >= 1, 'slots ready to be filled with new images');
  assert.ok(store.nextToGenerate(now + 1e10), 'image generation has work again');

  engine.deleteAllImages({ includeExport: true });
  assert.deepStrictEqual(fs.readdirSync(exp), ['my-own-file.txt'], 'only the app\'s export files deleted');
  store.close();
});

// Fake ChatGPT tab: `state()` returns what lastTurn() would read from the page.
function fakeChatPage(state) {
  const calls = { goto: [], typed: [] };
  let url = 'https://chatgpt.com/c/abc';
  const loc = (sel) => {
    const l = {
      first: () => l, last: () => l, filter: () => l, or: () => l, getByRole: () => l,
      isVisible: async () => /ProseMirror/.test(sel) || (/Send/.test(sel)),
      isEnabled: async () => true,
      click: async () => {},
      innerText: async () => calls.typed[calls.typed.length - 1] || '',
    };
    return l;
  };
  const page = {
    calls,
    isClosed: () => false,
    url: () => url,
    title: async () => 'ChatGPT',
    goto: async (u) => { calls.goto.push(u); url = u; },
    locator: loc,
    getByRole: () => loc('role'),
    evaluate: async () => state(calls),
    keyboard: { press: async () => {}, insertText: async (t) => { calls.typed.push(t); } },
    addInitScript: async () => {},
    context: () => ({ newCDPSession: async () => ({ send: async () => {}, detach: async () => {} }) }),
    on() {}, off() {},
  };
  return page;
}
const turn = (o) => ({ count: 1, state: 'complete', hasBody: true, text: '', imageLabel: false, retryButton: false, turnText: '', alertText: '', ...o });

test('"No response from ChatGPT. Check your connection." - chat reloaded and the answer recovered automatically', { timeout: 60000 }, async () => {
  const { ask, CONNECTION_RE } = require('../src/main/automation/chatgpt');
  assert.ok(CONNECTION_RE.test('No response from ChatGPT. Check your connection.'));
  const problems = [];
  const page = fakeChatPage((calls) => {
    if (!calls.typed.length) return turn({ count: 0 });
    // Before the reload ChatGPT shows its connection error; after the reload the real answer is there.
    if (!calls.goto.length) return turn({ count: 2, text: '', alertText: 'No response from ChatGPT. Check your connection.', retryButton: true });
    return turn({ count: 2, text: '{"ok": true}' });
  });
  const r = await ask(page, 'hello', { onProblem: (m) => problems.push(m) });
  assert.deepStrictEqual(page.calls.goto, ['https://chatgpt.com/c/abc'], 'the same chat is reloaded (not a restart of the app)');
  assert.strictEqual(r.text, '{"ok": true}');
  assert.ok(!r.error);
  assert.strictEqual(problems.length, 1);
});

test('image: after "No response" the "generate anyway" message is sent; repeated drops get a fresh chat; the tab is replaced', { timeout: 60000 }, async () => {
  const { generatePostWith, FORCE_IMAGE_MESSAGE } = require('../src/main/automation/chatgpt');
  const sent = [];
  let chats = 0;
  const png = Buffer.alloc(40); png.writeUInt32BE(0x89504e47, 0); png.writeUInt32BE(1024, 16); png.writeUInt32BE(1024, 20);
  const replies = [
    { connectionError: true, error: true, retryButton: false, text: '' },
    { connectionError: true, error: true, retryButton: false, text: '' },
    { image: { body: png, size: { w: 1024, h: 1024 } }, text: '' },
  ];
  const d = {
    name: 'ChatGPT',
    openChat: async () => { chats++; },
    sendAndCaptureImage: async (_p, msg) => { sent.push(msg); return replies.shift(); },
    ask: async () => ({ text: '```json\n{"idea":"a sunrise","title":"Rise","caption":"New day","hashtags":["#a1","#b2","#c3"],"music_keywords":["calm"],"topic_keywords":["sun"]}\n```' }),
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tap-img-'));
  const res = await generatePostWith(d, { url: () => 'https://chatgpt.com/c/x1' }, { userPrompt: 'MY PROMPT', recent: [], isDuplicate: () => null, fileBase: path.join(dir, 'p'), log: quietLog });
  assert.deepStrictEqual(sent, ['MY PROMPT', FORCE_IMAGE_MESSAGE, 'MY PROMPT'], 'prompt -> "generate anyway" -> fresh chat with the prompt');
  assert.strictEqual(chats, 2, 'a fresh chat was opened after the connection dropped twice');
  assert.ok(fs.existsSync(res.image.file));

  // If it still fails, the worker drops that tab and retries at once in a brand-new tab (what a restart did).
  const { UiError } = require('../src/main/automation/util');
  const store = new Store(tmpDb());
  const engine = makeEngine(store);
  let closed = 0;
  engine.chrome.closePage = async () => { closed++; };
  engine.workers['gen-0'] = { name: 'ChatGPT tab 1', page: { isClosed: () => false }, cooldownUntil: 0 };
  const g = store.createPost(dayKey(), Date.now() + 7200e3);
  store.updatePost(g, { status: 'generating', gen_attempts: 3 });
  const err = new UiError('ChatGPT did not create an image after 6 tries ("No response from ChatGPT" (connection to the chat lost))');
  err.chatConnection = true;
  engine.runGenWorker = () => {};
  await engine.handleError('gen-0', g, err, null, quietLog);
  assert.strictEqual(closed, 1);
  assert.strictEqual(engine.workers['gen-0'].page, null);
  assert.ok(store.getPost(g).next_try_at <= Date.now() + 1000, 'retried immediately');
  store.close();
});

// Reads a ZIP back (local headers) and checks every file's CRC.
function readZip(file) {
  const zlib = require('zlib');
  const { crc32 } = require('../src/main/zip');
  const buf = fs.readFileSync(file);
  const out = {};
  let i = 0;
  while (buf.readUInt32LE(i) === 0x04034b50) {
    const method = buf.readUInt16LE(i + 8); const crc = buf.readUInt32LE(i + 14);
    const size = buf.readUInt32LE(i + 18); const nameLen = buf.readUInt16LE(i + 26); const extra = buf.readUInt16LE(i + 28);
    const name = buf.toString('utf8', i + 30, i + 30 + nameLen);
    const body = buf.subarray(i + 30 + nameLen + extra, i + 30 + nameLen + extra + size);
    const data = method === 8 ? zlib.inflateRawSync(body) : body;
    assert.strictEqual(crc32(data), crc, `CRC of ${name}`);
    out[name] = data;
    i += 30 + nameLen + extra + size;
  }
  assert.strictEqual(buf.readUInt32LE(buf.length - 22), 0x06054b50, 'end of central directory');
  assert.strictEqual(buf.readUInt16LE(buf.length - 12), Object.keys(out).length);
  return out;
}

test('export all as ZIP: only the PNG images of every generated post; removed posts left out', async () => {
  const { toPng } = require('../src/main/png');
  const png = Buffer.alloc(64); png.writeUInt32BE(0x89504e47, 0); png.writeUInt32BE(0x0d0a1a0a, 4); png.writeUInt32BE(1024, 16); png.writeUInt32BE(1024, 20);
  assert.strictEqual(await toPng(png, null), png, 'PNG stays as it is');
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  let asked = 0;
  const fakePage = { evaluate: async () => { asked++; return png.toString('base64'); } };
  assert.ok((await toPng(jpg, fakePage)).equals(png), 'a JPEG is converted to PNG in the Chrome tab');
  assert.strictEqual(asked, 1);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tap-zip-'));
  const store = new Store(tmpDb());
  const { Engine } = require('../src/main/engine');
  const engine = new Engine({ store, chrome: { isConnected: () => false, closePage: async () => {} }, dirs: { screenshots: dir, media: dir, export: path.join(dir, 'export') }, log: quietLog });
  assert.strictEqual(engine.exportZip().ok, false, 'nothing to export yet');
  const mk = (status, extra = {}) => {
    const id = store.createPost(dayKey(), Date.now() + 3600e3);
    const f = path.join(dir, `post-${id}.png`); fs.writeFileSync(f, png);
    store.updatePost(id, { status, image_path: f, title: `T${id}`, caption: `Caption ${id}`, hashtags: JSON.stringify(['#a', '#b']), ...extra });
    return id;
  };
  const ready = mk('ready');
  const pub = mk('published');
  const gone = mk('removed');
  const r = engine.exportZip();
  assert.ok(r.ok && fs.existsSync(r.file) && /\.zip$/.test(r.file));
  assert.strictEqual(r.count, 2);
  const files = readZip(r.file);
  const names = Object.keys(files);
  assert.strictEqual(names.length, 2, 'only the images - no .txt / .json');
  assert.ok(names.every((n) => n.endsWith('.png')), 'only PNG files');
  assert.ok(names.some((n) => n.includes(`post-${ready}.png`)) && names.some((n) => n.includes(`post-${pub}.png`)));
  assert.ok(!names.some((n) => n.includes(`post-${gone}.`)), 'removed posts are not exported');
  assert.ok(files[names.find((n) => n.endsWith(`post-${ready}.png`))].equals(png));
  store.close();
});

test('each tab reuses its own ChatGPT chat: next image in the same chat with a new concept; new chat only when needed', async () => {
  const { generatePostWith, nextImagePrompt, MAX_IMAGES_PER_CHAT } = require('../src/main/automation/chatgpt');
  const png = Buffer.alloc(40); png.writeUInt32BE(0x89504e47, 0); png.writeUInt32BE(1024, 16); png.writeUInt32BE(1024, 20);
  const mkDriver = () => {
    const d = {
      name: 'ChatGPT', sent: [], opened: 0, fail: false,
      openChat: async () => { d.opened++; },
      chatReady: async () => true,
      sendAndCaptureImage: async (_p, msg) => {
        d.sent.push(msg);
        if (d.fail) return { text: 'I cannot', error: true, retryButton: false };
        const body = Buffer.concat([png, Buffer.from(String(d.sent.length))]); // every image different
        return { image: { body, size: { w: 1024, h: 1024 } }, text: '' };
      },
      ask: async () => ({ text: `\`\`\`json\n{"idea":"idea ${Math.random()}","title":"T","caption":"C ${Math.random()}","hashtags":["#a1","#b2","#c3"],"music_keywords":["calm"],"topic_keywords":["x"]}\n\`\`\`` }),
    };
    return d;
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tap-reuse-'));
  const opts = (n, extra = {}) => ({ userPrompt: `PROMPT ${n}`, recent: [{ idea: 'a red sunrise over mountains' }], isDuplicate: () => null, fileBase: path.join(dir, `p${n}`), log: quietLog, ...extra });

  // Two tabs, each with its own conversation, three images each.
  const tab1 = { url: () => 'https://chatgpt.com/c/chat-1' };
  const tab2 = { url: () => 'https://chatgpt.com/c/chat-2' };
  const d1 = mkDriver(); const d2 = mkDriver();
  await Promise.all([
    (async () => { for (let i = 1; i <= 3; i++) await generatePostWith(d1, tab1, opts(`1-${i}`)); })(),
    (async () => { for (let i = 1; i <= 3; i++) await generatePostWith(d2, tab2, opts(`2-${i}`)); })(),
  ]);
  for (const [d, t] of [[d1, '1'], [d2, '2']]) {
    assert.strictEqual(d.opened, 1, `tab ${t}: only ONE chat opened for 3 images`);
    assert.strictEqual(d.sent[0], `PROMPT ${t}-1`, 'first image: the prompt exactly as written');
    assert.strictEqual(d.sent[1], nextImagePrompt(`PROMPT ${t}-2`, [{ idea: 'a red sunrise over mountains' }]));
    assert.ok(d.sent[1].includes(`PROMPT ${t}-2`) && /completely NEW and original concept/.test(d.sent[1]) && d.sent[1].includes('a red sunrise over mountains'));
  }

  // A failed post marks the chat as broken: the retry starts a fresh chat (no prompt sent twice into the stuck one).
  d1.fail = true;
  await assert.rejects(generatePostWith(d1, tab1, opts('1-4')));
  d1.fail = false;
  const before = d1.opened;
  await generatePostWith(d1, tab1, opts('1-5'));
  assert.strictEqual(d1.opened, before + 1, 'fresh chat after a failed post');
  assert.strictEqual(d1.sent[d1.sent.length - 1], 'PROMPT 1-5');

  // Chat gone / not ready (closed, navigated away): a new chat instead of typing into the wrong page.
  d2.chatReady = async () => false;
  await generatePostWith(d2, tab2, opts('2-4'));
  assert.strictEqual(d2.opened, 2);

  // Very long chat: a fresh one after MAX_IMAGES_PER_CHAT images.
  const d3 = mkDriver();
  const tab3 = { url: () => 'https://chatgpt.com/c/chat-3' };
  for (let i = 0; i <= MAX_IMAGES_PER_CHAT; i++) await generatePostWith(d3, tab3, opts(`3-${i}`));
  assert.strictEqual(d3.opened, 2, `new chat only after ${MAX_IMAGES_PER_CHAT} images`);
});

test('export: "new only" takes just images never exported before, "all" takes everything; earlier ZIPs are recognised', () => {
  const { Engine } = require('../src/main/engine');
  const { writeZip } = require('../src/main/zip');
  const png = Buffer.alloc(64); png.writeUInt32BE(0x89504e47, 0); png.writeUInt32BE(0x0d0a1a0a, 4);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tap-zipnew-'));
  const exp = path.join(dir, 'export'); fs.mkdirSync(exp);
  const store = new Store(tmpDb());
  const engine = new Engine({ store, chrome: { isConnected: () => false, closePage: async () => {} }, dirs: { screenshots: dir, media: dir, export: exp }, log: quietLog });
  let n = 0;
  const addImage = (id) => { const f = path.join(dir, `post-${id}-${++n}.png`); fs.writeFileSync(f, png); store.updatePost(id, { status: 'ready', image_path: f, caption: `c${id}` }); return f; };
  const mk = () => { const id = store.createPost(dayKey(), Date.now() + 3600e3); addImage(id); return id; };
  const ids = (r) => Object.keys(readZip(r.file)).map((x) => Number(x.match(/post-(\d+)\.png$/)[1])).sort((a, b) => a - b);
  let t = Date.now();
  const at = () => new Date(t += 1000); // separate file names

  const old = mk(); const a = mk();
  const oldZip = writeZip(path.join(exp, 'TikTok-Images_2026-12-01_100000.zip'), [{ name: `2026-12-01_1000_post-${old}.png`, data: png }]);
  fs.utimesSync(oldZip, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  assert.deepStrictEqual(ids(engine.exportZip({ onlyNew: true, now: at() })), [a], 'image from an earlier ZIP is not new');
  const none = engine.exportZip({ onlyNew: true, now: at() });
  assert.strictEqual(none.ok, false); assert.match(none.message, /No new images/);

  const b = mk();
  assert.deepStrictEqual(ids(engine.exportZip({ onlyNew: true, now: at() })), [b]);
  const c = mk();
  assert.deepStrictEqual(ids(engine.exportZip({ now: at() })), [old, a, b, c], '"all" = exported before + new');
  assert.strictEqual(engine.exportZip({ onlyNew: true, now: at() }).ok, false, '"all" marks its images as exported too');

  // Same image queued again for a new account is not new and not exported twice; a regenerated image is new.
  store.clonePostContent(store.getPost(a), { day: dayKey(), slot: Date.now() + 9e6, account: 'x' });
  assert.strictEqual(engine.exportZip({ onlyNew: true, now: at() }).ok, false);
  assert.strictEqual(engine.exportZip({ now: at() }).count, 4);
  addImage(b);
  assert.deepStrictEqual(ids(engine.exportZip({ onlyNew: true, now: at() })), [b]);
  store.close();
});
