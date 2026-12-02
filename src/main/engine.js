'use strict';
// Automation engine with two independent workers that share the user's Chrome (each in its own tab):
//
//   Image worker:  scheduled -> generating -> ready     (ChatGPT/Gemini: prompt -> image -> caption, saved at once)
//   Upload worker: ready -> uploading -> posting -> tiktok_scheduled | published   (TikTok upload + Post/Schedule)
//
// Image generation never waits for TikTok, and a slow or failing upload never blocks other posts: every post has its
// own retry time (next_try_at). Progress is stored after every step, so a restart continues where it stopped and a
// generated image is never generated again or left behind.

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { ACTIVE_STATUSES } = require('./db');
const { dayKey, planDay, pktTime, MIN_GAP_MS } = require('./scheduler');
const { ChromeUnavailableError, INSTRUCTIONS } = require('./automation/chrome');
const chatgpt = require('./automation/chatgpt');
const tiktok = require('./automation/tiktok');
const { imageSize, imageType } = require('./automation/chatgpt');
const { writeZip, listZip } = require('./zip');
const { convertWithElectron, isPng } = require('./png');
const {
  NeedsHumanError, RateLimitError, AbortedError, UiError, ScheduleLimitError, jaccard, sha256, captionKey, detectChallenge, screenshot,
} = require('./automation/util');

// Image + caption generators the user can choose from (same flow, different website).
const AI_PROVIDERS = {
  chatgpt: { name: 'ChatGPT', generatePost: chatgpt.generatePost, check: chatgpt.checkChatGPT },
};

const TICK_MS = 15000;
// Retry timing per post (never blocks other posts): first retry at once, then 15 s, 30 s, max 1 minute, with jitter.
function retryDelayMs(attempt) {
  if (attempt <= 1) return 0;
  const base = Math.min(60000, 15000 * 2 ** (attempt - 2));
  return Math.min(60000, Math.round(base * (0.85 + Math.random() * 0.3)));
}
// TikTok-based mode keeps this many days scheduled ahead (TikTok allows scheduling up to 10 days ahead).
const TIKTOK_DAYS_AHEAD = 10;
// Continuous generation plans new days ahead of time - at most this far (safety cap for disk space).
const MAX_QUEUE_DAYS = 365;
const BROWSER_GONE_RE = /Target (page, context or browser )?(has been )?closed|Browser has been closed|browser has disconnected|has been disconnected|Connection closed|WebSocket is not open/i;

// Worker = one job at a time. Image workers ("gen-0" ... "gen-9") each own one ChatGPT/Gemini tab that stays open and
// is reused (new chat per post, retries in the same tab); the upload worker uses its own TikTok tab per job.
const newWorker = (name) => ({ name, busy: false, state: 'idle', text: '', postId: null, attention: null, page: null, cooldownUntil: 0, retired: false });
const MIN_TABS = 2;
const MAX_TABS = 10;

class Engine extends EventEmitter {
  constructor({ store, chrome, dirs, log, notify }) {
    super();
    this.store = store;
    this.chrome = chrome;
    this.dirs = dirs;
    this.log = log;
    this.notify = notify || (() => {});
    this.timer = null;
    this.ticking = false;
    this.askingTimes = false;
    this.abort = { gen: false, upload: false };
    this.workers = { upload: newWorker('TikTok upload') };
    this.syncGenWorkers();
    this.status = { phase: 'stopped', step: '', message: '', instructions: '' };
  }

  // Two independent switches: "Generate images" and "Auto upload to TikTok". Automation runs while either is on.
  genEnabled() { return this.store.getSetting('gen_enabled', this.store.getSetting('running', '0')) === '1'; }

  uploadEnabled() { return this.store.getSetting('upload_enabled', this.store.getSetting('running', '0')) === '1'; }

  get running() { return this.genEnabled() || this.uploadEnabled(); }

  workerEnabled(key) {
    if (key === 'upload') return this.uploadEnabled();
    return this.genEnabled() && !!this.workers[key] && !this.workers[key].retired;
  }

  // ---------- image generation mode: one tab, or several tabs in parallel ----------
  genMode() { return this.store.getSetting('gen_mode', 'single') === 'multi' ? 'multi' : 'single'; }

  genTabs() { return Math.max(MIN_TABS, Math.min(MAX_TABS, Number(this.store.getSetting('gen_tabs', '5')) || 5)); }

  genCount() { return this.genMode() === 'multi' ? this.genTabs() : 1; }

  genKeys() { return Object.keys(this.workers).filter((k) => k.startsWith('gen-') && !this.workers[k].retired); }

  // Creates/retires image workers to match the selected mode. A retired worker finishes its current post first.
  syncGenWorkers() {
    const n = this.genCount();
    for (let i = 0; i < n; i++) {
      const k = `gen-${i}`;
      if (!this.workers[k]) this.workers[k] = newWorker(`Tab ${i + 1}`);
      else this.workers[k].retired = false;
    }
    for (const k of Object.keys(this.workers)) {
      if (k.startsWith('gen-') && Number(k.slice(4)) >= n) {
        this.workers[k].retired = true;
        if (!this.workers[k].busy) this.releaseWorker(k);
      }
    }
  }

  releaseWorker(k) {
    const w = this.workers[k];
    if (!w) return;
    if (w.page) this.chrome.closePage(w.page);
    w.page = null;
    if (w.retired) delete this.workers[k];
  }

  // Generate OFF: close the managed image tabs (a tab still busy is closed when its job stops).
  releaseGenTabs() {
    for (const k of Object.keys(this.workers)) {
      if (k.startsWith('gen-') && !this.workers[k].busy) {
        const w = this.workers[k];
        if (w.page) this.chrome.closePage(w.page);
        w.page = null;
        Object.assign(w, { state: 'idle', text: '', postId: null, cooldownUntil: 0 });
      }
    }
  }

  setGenMode(mode, tabs) {
    this.store.setSetting('gen_mode', mode === 'multi' ? 'multi' : 'single');
    if (tabs !== undefined && tabs !== null) this.store.setSetting('gen_tabs', String(Math.max(MIN_TABS, Math.min(MAX_TABS, Math.round(Number(tabs) || 5)))));
    this.syncGenWorkers();
    this.log.info(`Image generation: ${this.genMode() === 'multi' ? `${this.genTabs()} tabs in parallel` : 'single tab'}`);
    this.emit('change');
    if (this.genEnabled()) setTimeout(() => this.runGenWorkers(), 200);
    return { ok: true, mode: this.genMode(), tabs: this.genTabs() };
  }

  get busy() { return Object.values(this.workers).some((w) => w.busy); }

  dailyQuantity() { return Number(this.store.getSetting('daily_quantity', '3')) || 0; }

  setStatus(patch) {
    Object.assign(this.status, patch);
    this.emit('change');
  }

  setWorker(key, patch) {
    Object.assign(this.workers[key], patch);
    this.emit('change');
  }

  // ---------- lifecycle ----------
  init() {
    this.backfillProviders();
    this.store.markOldScheduledMissed(dayKey());
    // Work interrupted by a crash/reboot continues from the last completed step.
    for (const p of this.store.postsWithStatus(['generating'])) {
      this.store.updatePost(p.id, { status: 'scheduled', next_try_at: 0, step: 'Resuming after restart' });
    }
    for (const p of this.store.postsWithStatus(['uploading'])) {
      this.store.updatePost(p.id, { status: 'ready', next_try_at: 0, step: 'Resuming after restart' });
    }
    for (const p of this.store.postsWithStatus(['posting', 'unverified'])) this.recoverPost(p, 'Interrupted while publishing');
    // Posts that already have their image (older versions kept them as "scheduled") are ready for upload.
    for (const p of this.store.postsWithStatus(['scheduled'])) {
      if (p.caption && p.image_path && fs.existsSync(p.image_path)) this.store.updatePost(p.id, { status: 'ready', next_try_at: 0 });
    }
    if (this.running) {
      this.log.info('Resuming automation after restart.');
      this.start({ resume: true }).catch((e) => this.log.error(`Resume failed: ${e.message}`));
    }
  }

  // Legacy "Start" (tray / restart): both switches on. resume = restart after reboot with the saved switches.
  async start({ resume = false } = {}) {
    if (!resume) {
      const g = await this.setGenerate(true);
      if (!g.ok) return g;
      return this.setUpload(true);
    }
    return this.startLoop();
  }

  stop() {
    this.store.setSetting('gen_enabled', '0');
    this.store.setSetting('upload_enabled', '0');
    this.abort.gen = true;
    this.abort.upload = true;
    this.stopLoopIfIdle();
  }

  async setGenerate(on) {
    if (on) {
      if (!this.store.listPrompts().length) return { ok: false, message: 'Add at least one prompt first.' };
      if (this.dailyQuantity() < 1) return { ok: false, message: 'Set the number of posts per day first.' };
    }
    this.store.setSetting('gen_enabled', on ? '1' : '0');
    this.abort.gen = !on; // OFF: stops the current generation and all retries right away
    this.log.info(`Generate images: ${on ? 'ON' : 'OFF'}`);
    if (!on) { this.releaseGenTabs(); this.stopLoopIfIdle(); this.emit('change'); return { ok: true }; }
    return this.startLoop();
  }

  async setUpload(on) {
    if (on && this.dailyQuantity() < 1) return { ok: false, message: 'Set the number of posts per day first.' };
    this.store.setSetting('upload_enabled', on ? '1' : '0');
    this.abort.upload = !on; // OFF: no new uploads; an upload already being published is finished safely
    this.log.info(`Auto upload to TikTok: ${on ? 'ON' : 'OFF'}`);
    if (!on) { this.stopLoopIfIdle(); this.setWorker('upload', { state: 'idle', text: '', postId: null }); return { ok: true }; }
    return this.startLoop();
  }

  async startLoop() {
    this.store.setSetting('running', this.running ? '1' : '0');
    if (!this.running) return { ok: true };
    if (this.genEnabled()) this.abort.gen = false;
    if (this.uploadEnabled()) this.abort.upload = false;
    this.ensureSchedule();
    if (!this.timer) this.timer = setInterval(() => this.tick(), TICK_MS);
    if (!this.chrome.isConnected()) {
      this.setStatus({ phase: 'connecting', step: 'Connecting to your Chrome... if Chrome asks "Allow remote debugging?", click Allow', message: '', instructions: '' });
    }
    const conn = await this.ensureChrome();
    if (!this.running) return { ok: true };
    this.setStatus({ phase: conn ? 'running' : 'chrome', step: '' });
    setTimeout(() => this.tick(), 200);
    return conn ? { ok: true } : { ok: false, message: this.status.message, instructions: INSTRUCTIONS, started: true };
  }

  // Both switches off: pause all automation (current steps finish/abort safely).
  stopLoopIfIdle() {
    this.store.setSetting('running', this.running ? '1' : '0');
    if (this.running) { this.emit('change'); return; }
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.clearAttention();
    this.setStatus({ phase: this.busy ? 'stopping' : 'stopped', step: this.busy ? 'Stopping after the current step...' : '', message: '', instructions: '' });
  }

  setDailyQuantity(n) {
    this.store.setSetting('daily_quantity', String(n));
    if (this.running) this.ensureSchedule();
    this.emit('change');
  }

  // Images and captions are made with ChatGPT only (Gemini was removed).
  aiProvider() { return 'chatgpt'; }

  ai() { return AI_PROVIDERS.chatgpt; }

  // Sound on each post: 'urdu' = spoken Urdu motivational lines (default), 'music' = mood-matching music.
  soundStyle() { return this.store.getSetting('sound_style', 'urdu') === 'music' ? 'music' : 'urdu'; }

  setSoundStyle(style) {
    this.store.setSetting('sound_style', style === 'music' ? 'music' : 'urdu');
    this.log.info(`Sound: ${this.soundStyle() === 'urdu' ? 'Urdu motivational lines' : 'music'}`);
    this.emit('change');
  }

  // 'software' = the app publishes each post at its calculated time (default).
  // 'tiktok'   = posts are uploaded ahead of time and scheduled with TikTok's own "Schedule" option.
  schedulingMode() { return this.store.getSetting('scheduling_mode', 'software') === 'tiktok' ? 'tiktok' : 'software'; }

  setSchedulingMode(mode) {
    this.store.setSetting('scheduling_mode', mode === 'tiktok' ? 'tiktok' : 'software');
    this.log.info(`Scheduling mode: ${this.schedulingMode() === 'tiktok' ? 'TikTok-based (TikTok schedules the posts)' : 'Software-based'}`);
    this.emit('change');
    if (this.running) setTimeout(() => this.tick(), 200);
  }

  resumeAfterAttention() {
    this.clearAttention();
    this.setStatus({ phase: this.running ? 'running' : 'stopped', message: '' });
    setTimeout(() => this.tick(), 200);
  }

  clearAttention() {
    for (const w of Object.values(this.workers)) {
      if (w.attention && w.attention.page) this.chrome.closePage(w.attention.page);
      w.attention = null;
    }
  }

  // ---------- Chrome ----------
  async ensureChrome() {
    if (this.chrome.isConnected()) return true;
    try {
      await this.chrome.connect();
      if (this.status.phase === 'chrome') this.setStatus({ phase: this.running ? 'running' : 'stopped', message: '', instructions: '' });
      return true;
    } catch (e) {
      this.setStatus({ phase: 'chrome', message: e.message, instructions: INSTRUCTIONS });
      return false;
    }
  }

  async checkChrome() {
    const probe = await this.chrome.probe();
    if (!probe.available) return { ok: false, message: probe.reason, instructions: INSTRUCTIONS };
    try { await this.chrome.connect(); } catch (e) { return { ok: false, message: e.message, instructions: INSTRUCTIONS }; }
    const results = {};
    for (const [name, fn] of [['ai', this.ai().check], ['tiktok', tiktok.checkTikTok]]) {
      let page;
      try {
        // eslint-disable-next-line no-await-in-loop
        page = await this.chrome.newPage();
        // eslint-disable-next-line no-await-in-loop
        results[name] = await fn(page);
      } catch (e) {
        results[name] = { ok: false, detail: e.message };
      } finally {
        // eslint-disable-next-line no-await-in-loop
        await this.chrome.closePage(page);
      }
    }
    const ok = results.ai.ok && results.tiktok.ok;
    if (ok && this.status.phase === 'chrome') this.setStatus({ phase: this.running ? 'running' : 'stopped', message: '', instructions: '' });
    return { ok, mode: this.chrome.info && this.chrome.info.mode, aiName: this.ai().name, ai: results.ai, tiktok: results.tiktok };
  }

  // ---------- schedule ----------
  ensureSchedule() {
    const now = Date.now();
    const today = dayKey();
    this.store.markOldScheduledMissed(today);
    // Software-based: today only. TikTok-based: today + the next days (rolling window), so TikTok always has
    // the coming days scheduled and a new day is added every day - continuously until Stop.
    const days = this.schedulingMode() === 'tiktok' ? TIKTOK_DAYS_AHEAD : 1;
    for (let i = 0; i < days; i++) {
      const date = new Date(now);
      date.setHours(12, 0, 0, 0);
      date.setDate(date.getDate() + i);
      const day = dayKey(date);
      const posts = this.store.postsForDay(day);
      const active = posts.filter((p) => ACTIVE_STATUSES.includes(p.status) && this.countsForAccount(p));
      const plan = planDay({ day, target: this.dailyQuantity(), existingActive: active, totalAttempts: posts.filter((p) => p.status !== 'removed').length, now, fixedTimes: this.postingTimesFor(day) });
      for (const id of plan.remove) this.store.deletePost(id);
      for (const t of plan.add) this.store.createPost(day, t);
      if (plan.add.length || plan.remove.length) {
        this.log.info(`Schedule for ${day}: +${plan.add.length} / -${plan.remove.length} slots (${plan.add.map((t) => new Date(t).toTimeString().slice(0, 5)).join(', ')})`);
        this.emit('change');
      }
    }
  }

  // ---------- main loop: housekeeping, then both workers run independently ----------
  async tick() {
    if (!this.running || this.ticking) return;
    this.ticking = true;
    try {
      this.ensureSchedule();
      const now = Date.now();
      // Older versions' unconfirmed posts: upload again (no confirmation loops).
      for (const p of this.store.postsWithStatus(['unverified'])) this.recoverPost(p, 'Not confirmed by TikTok');
      const oldFailed = this.store.unconfirmedFailedWithContent();
      if (oldFailed) this.recoverPost(oldFailed, 'Earlier post was never confirmed on TikTok');
      // Posts scheduled on TikTok are published by TikTok at their time.
      if (this.store.promoteDueTikTokScheduled(now)) this.emit('change');
      this.cycleStep();
      if (!(await this.ensureChrome())) return;
      // Before the day's posts are scheduled: ask ChatGPT for that day's best posting times.
      await this.ensureDailyTimes();
      if (this.status.phase !== 'running' && !this.anyAttention()) this.setStatus({ phase: 'running', step: '' });
    } catch (e) {
      this.log.error(`Tick error: ${e.stack || e.message}`);
    } finally {
      this.ticking = false;
    }
    if (this.running && this.chrome.isConnected()) {
      this.runGenWorkers();
      this.runUploadWorker();
    }
  }

  anyAttention() { return Object.values(this.workers).some((w) => w.attention); }

  async attentionResolved(w) {
    const { page, kind } = w.attention;
    if (!page || page.isClosed()) return true;
    if (kind !== 'challenge') return false; // login problems: wait for the user to press Resume
    return !(await detectChallenge(page));
  }

  // Common worker wrapper: one job at a time per worker, then immediately looks for the next one.
  async runWorker(key, pick, job) {
    const w = this.workers[key];
    if (!w || w.busy || !this.workerEnabled(key) || !this.chrome.isConnected()) return;
    w.busy = true;
    let didWork = false;
    try {
      if (w.attention) {
        if (!(await this.attentionResolved(w))) return;
        this.log.info(`${w.name}: manual intervention resolved, continuing.`);
        if (w.attention.page) await this.chrome.closePage(w.attention.page);
        w.attention = null;
        if (!this.anyAttention()) this.setStatus({ phase: 'running', message: '', step: '' });
      }
      const post = pick();
      if (!post) return;
      didWork = true;
      await job(post);
    } catch (e) {
      this.log.error(`${w.name} error: ${e.stack || e.message}`);
    } finally {
      w.busy = false;
      if (!this.running && !this.busy && this.status.phase === 'stopping') this.setStatus({ phase: 'stopped', step: '' });
      this.emit('change');
      // Continue right away with the next post - no idle time between posts.
      if (w.retired) this.releaseWorker(key);
      if (didWork && this.workerEnabled(key)) setTimeout(() => (key === 'upload' ? this.runUploadWorker() : this.runGenWorker(key)), 500);
    }
  }

  // ---------- image worker ----------
  providerPausedUntil() {
    const until = Number(this.store.getSetting(`${this.aiProvider()}_pause_until`, '0')) || 0;
    return Date.now() < until ? until : 0;
  }

  // Starts every image worker (several tabs are opened a little apart, not all at the same moment).
  runGenWorkers() {
    this.syncGenWorkers();
    return Promise.all(this.genKeys().map((k, i) => {
      const w = this.workers[k];
      if (i > 0 && !w.page && !w.busy) return new Promise((r) => setTimeout(() => r(this.runGenWorker(k)), i * 2000));
      return this.runGenWorker(k);
    }));
  }

  runGenWorker(key = 'gen-0') {
    return this.runWorker(key, () => {
      const w = this.workers[key];
      const until = this.providerPausedUntil();
      if (until) {
        // The AI's limit is per account: every tab waits until it resets.
        this.setWorker(key, { state: 'paused', postId: null, text: `${this.ai().name} image limit reached - continues automatically at ${new Date(until).toTimeString().slice(0, 5)}` });
        return null;
      }
      if (Date.now() < w.cooldownUntil) {
        this.setWorker(key, { state: 'paused', postId: null, text: 'Pausing briefly after an error' });
        return null;
      }
      // Central queue: claim a post atomically, so no two tabs ever work on the same post.
      for (let i = 0; i < 5; i++) {
        let post = this.store.nextToGenerate(Date.now());
        // Continuous generation: when every planned post has its image, plan the next day and keep going.
        if (!post && !this.store.countByStatus().scheduled && this.planNextDay()) post = this.store.nextToGenerate(Date.now());
        if (!post) break;
        if (this.store.claimForGeneration(post.id)) return post;
      }
      const waiting = this.store.countByStatus().scheduled || 0;
      this.setWorker(key, { state: 'idle', postId: null, text: waiting ? `Retrying shortly (${waiting} waiting for an image)` : 'Nothing to generate right now' });
      return null;
    }, (post) => this.generateOne(post, key));
  }

  postLog(id) {
    return {
      info: (m) => this.log.info(`[post ${id}] ${m}`),
      warn: (m) => this.log.warn(`[post ${id}] ${m}`),
      error: (m) => this.log.error(`[post ${id}] ${m}`),
    };
  }

  async generateOne(post, key = 'gen-0') {
    const id = post.id;
    const log = this.postLog(id);
    const ai = this.ai();
    const w = this.workers[key];
    const step = (s) => { this.store.updatePost(id, { step: s }); this.setWorker(key, { state: 'working', text: s, postId: id }); log.info(`[${w.name}] ${s}`); };
    this.store.updatePost(id, { status: 'generating', gen_attempts: (post.gen_attempts || 0) + 1, error: null });
    step(`Generating image in ${ai.name}`);
    let page = null;
    let keepPage = false;
    try {
      // This worker's own tab: opened once, reused for every post and retry.
      if (!w.page || w.page.isClosed()) w.page = await this.chrome.newPage();
      page = w.page;
      const p = this.store.getPost(id);
      const prompt = (p.prompt_id && this.store.getPrompt(p.prompt_id)) || this.store.nextPrompt();
      if (!prompt) throw new UiError('No prompts configured');
      this.store.touchPrompt(prompt.id);
      this.store.updatePost(id, { prompt_id: prompt.id, prompt_text: prompt.text, caption: null, image_path: null });
      const recent = this.store.recentContent(40);
      fs.mkdirSync(this.dirs.media, { recursive: true });
      const c = await ai.generatePost(page, {
        userPrompt: prompt.text,
        recent,
        // Checked against the newest posts at that moment (other tabs may have just finished).
        isDuplicate: (x) => this.duplicateReason(x, this.store.recentContent(40), id),
        isDuplicateImage: (buf) => this.store.imageHashUsed(sha256(buf), id),
        fileBase: path.join(this.dirs.media, `post-${id}-${Date.now()}`),
        log,
        shouldAbort: () => this.abort.gen,
      });
      // Saved immediately: from here on this image is never generated again.
      this.store.updatePost(id, {
        idea: c.idea, title: c.title, caption: c.caption, hashtags: JSON.stringify(c.hashtags), image_prompt: c.prompt_sent,
        music_keywords: JSON.stringify(c.music_keywords), topic_keywords: JSON.stringify(c.topic_keywords), caption_key: captionKey(c.title, c.caption),
        image_path: c.image.file, image_hash: sha256(c.image.buffer),
        status: 'ready', next_try_at: 0, error: null, step: 'Image generated - waiting for upload', ai_provider: 'chatgpt',
      });
      log.info(`Image generated and saved: ${c.image.file}`);
      this.exportPost(id);
      setTimeout(() => this.runUploadWorker(), 200);
    } catch (e) {
      keepPage = await this.handleError(key, id, e, page, log);
    } finally {
      if (keepPage) w.page = null; // the tab now belongs to the "needs your attention" state
      else if (w.page && (!this.genEnabled() || w.retired || w.page.isClosed())) { await this.chrome.closePage(w.page); w.page = null; }
      this.setWorker(key, { state: w.attention ? 'attention' : 'idle', text: w.attention ? w.text : '', postId: null });
    }
  }

  // ---------- upload worker ----------
  runUploadWorker() {
    return this.runWorker('upload', () => {
      const now = Date.now();
      const tiktokMode = this.schedulingMode() === 'tiktok';
      // TikTok said its schedule is full: no uploads until TikTok has room again (a scheduled post went live) or the
      // hourly re-check - never a retry loop.
      if (tiktokMode && !this.capacityAvailable(now)) {
        this.setWorker('upload', { state: 'waiting', postId: null, text: `TikTok's schedule is full - continues when TikTok has room again (re-check ${new Date(this.capacity().recheckAt).toTimeString().slice(0, 5)})` });
        return null;
      }
      // TikTok-based: within TikTok's scheduling window (10 days); software-based: when the posting time has come.
      const maxSlot = tiktokMode ? now + TIKTOK_DAYS_AHEAD * 86400e3 - 3600e3 : now;
      const post = this.store.nextToUpload(now, { maxSlot });
      if (!post) {
        const next = this.store.nextScheduledPost();
        const ready = this.store.countByStatus().ready || 0;
        let text = 'Waiting for the next generated image';
        if (!tiktokMode && next && next.scheduled_at > now) text = `Next post at ${new Date(next.scheduled_at).toTimeString().slice(0, 5)}`;
        else if (ready) text = `${ready} image(s) ready - next upload shortly`;
        this.setWorker('upload', { state: 'idle', postId: null, text });
        return null;
      }
      if (!tiktokMode) {
        // Software-based: never publish posts back-to-back (e.g. after the computer was asleep).
        const last = this.store.lastPublishActivity(this.currentAccount());
        if (now - last < MIN_GAP_MS) {
          this.setWorker('upload', { state: 'waiting', postId: null, text: `Keeping a gap between posts - next at ${new Date(last + MIN_GAP_MS).toTimeString().slice(0, 5)}` });
          return null;
        }
      }
      return post;
    }, (post) => this.uploadOne(post));
  }

  async uploadOne(post) {
    const id = post.id;
    const log = this.postLog(id);
    // The image file must exist; if it was deleted, the post goes back to the image worker.
    if (!post.caption || !post.image_path || !fs.existsSync(post.image_path)) {
      this.store.updatePost(id, { status: 'scheduled', caption: null, image_path: null, caption_key: null, image_hash: null, next_try_at: 0, step: 'Image missing - generating again' });
      log.warn('Image file missing - sent back for generation.');
      return;
    }
    // Daily cap guard (never more than the target per day) - the generated image is kept for tomorrow.
    const done = this.store.postsForDay(post.day).filter((x) => ['posting', 'published', 'tiktok_scheduled'].includes(x.status) && this.countsForAccount(x)).length;
    if (done >= this.dailyQuantity()) {
      const tomorrow = (post.slot_at || post.scheduled_at) + 24 * 3600e3;
      this.store.updatePost(id, { day: dayKey(new Date(tomorrow)), slot_at: tomorrow, scheduled_at: tomorrow, step: 'Daily target reached - moved to tomorrow' });
      log.info('Daily target already reached - post (with its image) moved to tomorrow.');
      return;
    }

    const step = (s) => { this.store.updatePost(id, { step: s }); this.setWorker('upload', { state: 'working', text: s, postId: id }); log.info(s); };
    this.store.updatePost(id, { status: 'uploading', attempts: post.attempts + 1, error: null });
    let page = null;
    let keepPage = false;
    try {
      page = await this.chrome.newPage();
      const p = this.store.getPost(id);
      const recentSounds = this.store.recentContent(10).map((r) => r.sound_title).filter(Boolean);
      // TikTok-based: original time if still ahead (TikTok rules: >= 20 min, 5-minute steps), else publish now.
      const slot = p.slot_at || p.scheduled_at;
      const scheduleAt = this.schedulingMode() === 'tiktok' && slot > Date.now() ? tiktok.tiktokScheduleTime(slot) : null;
      if (this.schedulingMode() === 'tiktok' && !scheduleAt) log.info('Original time has passed - publishing now instead of scheduling in the past.');
      const res = await tiktok.publishPhotoPost(page, p, {
        log,
        shouldAbort: () => this.abort.upload,
        recentSounds,
        onProgress: step,
        scheduleAt,
        soundStyle: this.soundStyle(),
        beforePost: async (sound) => {
          // Persisted BEFORE clicking Post/Schedule. The unique index on caption_key throws if this caption was
          // already posted, so a post can never be submitted twice.
          this.store.updatePost(id, { status: 'posting', tiktok_account: this.currentAccount(), published_at: scheduleAt || Date.now(), sound_title: sound ? sound.title : null, sound_evidence: sound ? sound.evidence : 'No sound added (none relevant with verifiable popularity could be attached)' });
        },
      });
      if (res.published && scheduleAt) {
        this.store.updatePost(id, { status: 'tiktok_scheduled', step: res.signal, error: null });
        log.info(`SCHEDULED ON TIKTOK for ${new Date(scheduleAt).toLocaleString()} (${res.signal})`);
      } else if (res.published) {
        this.store.updatePost(id, { status: 'published', step: res.signal, error: null });
        log.info(`PUBLISHED (${res.signal})`);
        this.notify('Post published on TikTok', p.title || p.caption);
      } else if (res.limitReached) {
        // TikTok's own limit: not posted, keep the post ready and stop scheduling for now.
        this.store.updatePost(id, { status: 'ready', attempts: Math.max(0, p.attempts), next_try_at: 0, error: null, step: 'Waiting: TikTok schedule is full' });
        this.markCapacityFull(res.message);
      } else {
        // TikTok did not confirm (or reported a problem) after the click: upload it again right away.
        log.warn(res.message);
        this.recoverPost(this.store.getPost(id), res.message);
      }
    } catch (e) {
      keepPage = await this.handleError('upload', id, e, page, log);
    } finally {
      // The tab is closed only after the operation has finished or genuinely failed - never during an active upload.
      if (page && !keepPage) await this.chrome.closePage(page);
      const w = this.workers.upload;
      this.setWorker('upload', { state: w.attention ? 'attention' : 'idle', text: w.attention ? w.text : '', postId: null });
    }
  }

  // ---------- errors (per worker; a post's retry never blocks other posts) ----------
  // Returns true when the tab must stay open for the user.
  async handleError(key, id, e, page, log) {
    const post = this.store.getPost(id);
    const now = Date.now();
    const gen = key !== 'upload';
    const back = gen ? 'scheduled' : 'ready';
    const attempts = gen ? (post.gen_attempts || 0) : post.attempts;
    const undoAttempt = gen ? { gen_attempts: Math.max(0, attempts - 1) } : { attempts: Math.max(0, attempts - 1) };

    if (!gen && post.status === 'posting') {
      // Something failed while clicking Post/Schedule: upload it again.
      this.recoverPost(post, `Publishing was interrupted (${e.message.split('\n')[0]})`);
      return false;
    }
    if (/UNIQUE constraint failed/i.test(e.message)) {
      this.store.updatePost(id, { status: 'cancelled', error: 'Duplicate caption detected - not published twice' });
      log.warn('Duplicate caption blocked.');
      return false;
    }
    if (e instanceof AbortedError) {
      this.store.updatePost(id, { status: back, ...undoAttempt, next_try_at: 0, step: 'Stopped by user' });
      return false;
    }
    if (e instanceof NeedsHumanError) {
      // Login problems are not retried endlessly: this worker waits for the user (the other worker continues).
      const kind = /not logged in/i.test(e.message) ? 'login' : 'challenge';
      this.store.updatePost(id, { status: back, ...undoAttempt, next_try_at: 0, step: 'Waiting for you in Chrome' });
      const keep = e.page && !e.page.isClosed() ? e.page : page;
      this.workers[key].attention = { message: e.message, kind, page: keep };
      this.setWorker(key, { state: 'attention', text: kind === 'challenge' ? 'Solve the check in Chrome - continues automatically' : 'Log in in Chrome, then press Resume' });
      log.warn(`Needs manual intervention: ${e.message}`);
      if (keep) await keep.bringToFront().catch(() => {});
      this.setStatus({ phase: 'attention', message: e.message });
      this.notify('Action needed in Chrome', e.message);
      return true;
    }
    if (gen && this.workers[key] && (e instanceof ChromeUnavailableError || BROWSER_GONE_RE.test(e.message))) this.workers[key].page = null;
    if (e instanceof ChromeUnavailableError || BROWSER_GONE_RE.test(e.message)) {
      this.store.updatePost(id, { status: back, ...undoAttempt, next_try_at: now + 15000, error: `Chrome connection lost: ${e.message.split('\n')[0]}` });
      log.warn(`Chrome connection lost; will continue when Chrome is available. (${e.message.split('\n')[0]})`);
      this.setStatus({ phase: 'chrome', message: 'Chrome connection lost (closed or crashed). Reopen your Chrome with remote debugging; automation continues automatically.', instructions: INSTRUCTIONS });
      return false;
    }
    const shot = await screenshot(page, this.dirs.screenshots, `post-${id}-error`);
    // Readable error: the step that failed + Playwright's "waiting for ..." target (which element), + screenshot.
    const target = (e.message.match(/waiting for (locator\([^\n]{0,140}|getBy[^\n]{0,140})/) || [])[1];
    const where = post.step ? `${post.step}: ` : '';
    const msg = `${where}${e.message.split('\n')[0]}${target ? ` (waiting for ${target})` : ''}${shot ? ` [screenshot: ${shot}]` : ''}`;
    if (e instanceof ScheduleLimitError) {
      this.store.updatePost(id, { status: 'ready', ...undoAttempt, next_try_at: 0, error: null, step: 'Waiting: TikTok schedule is full' });
      this.markCapacityFull(e.message);
      return false;
    }
    if (e instanceof RateLimitError) {
      // The AI's image limit applies to every post: the image worker pauses until it resets (uploads continue).
      this.store.setSetting(`${this.aiProvider()}_pause_until`, String(now + e.retryAfterMs));
      this.store.updatePost(id, { status: 'scheduled', ...undoAttempt, next_try_at: now + e.retryAfterMs, error: msg });
      log.warn(`${this.ai().name} limit reached - image generation paused until ${new Date(now + e.retryAfterMs).toTimeString().slice(0, 5)}: ${msg}`);
      this.notify(`${this.ai().name} image limit reached`, `Image generation continues automatically at ${new Date(now + e.retryAfterMs).toTimeString().slice(0, 5)}.`);
      return false;
    }
    // ChatGPT lost its connection in this tab ("No response from ChatGPT"): the tab is replaced by a brand-new one
    // (what a restart did) and the post is retried right away.
    const chatConn = gen && (e.chatConnection || /no response from chatgpt|connection to the chat lost/i.test(e.message));
    if (chatConn && this.workers[key] && this.workers[key].page) {
      await this.chrome.closePage(this.workers[key].page);
      this.workers[key].page = null;
    }
    // Recoverable: retried on its own timer (at once, then 15 s, 30 s, max 1 min); other posts continue meanwhile.
    const delay = chatConn ? 0 : retryDelayMs(attempts);
    this.store.updatePost(id, { status: back, next_try_at: now + delay, error: msg });
    if (gen && this.workers[key]) {
      // This tab pauses briefly (the others continue) and then retries in the same tab.
      const pause = Math.max(5000, delay);
      this.workers[key].cooldownUntil = now + pause;
      setTimeout(() => this.runGenWorker(key), pause + 200);
    }
    log.warn(`${gen ? 'Image' : 'Upload'} attempt ${attempts} failed, retrying ${delay ? `in ${Math.round(delay / 1000)} s` : 'now'}: ${msg}`);
    return false;
  }

  // A post whose image/caption exist but which is not (confirmed) on TikTok: upload it again with the same content -
  // scheduled for its original time if still ahead, otherwise published immediately.
  recoverPost(post, reason) {
    const slot = post.slot_at || post.scheduled_at;
    const fields = { status: 'ready', next_try_at: 0, verify_checks: 0, error: `${reason} - uploading again`, step: 'Uploading again to TikTok' };
    if (slot <= Date.now()) fields.day = dayKey(); // time passed: it becomes one of today's posts (published now)
    this.store.updatePost(post.id, fields);
    this.log.warn(`[post ${post.id}] ${reason} - uploading it to TikTok again (${slot > Date.now() ? 'scheduled for its original time' : 'published now, its time has passed'}).`);
    this.emit('change');
  }

  // Continuous generation: adds the next not-yet-planned day (after the last planned one) to the queue.
  planNextDay() {
    const now = Date.now();
    const last = this.store.lastPlannedDay();
    const base = last ? new Date(`${last}T12:00:00`) : new Date(now);
    if (last) base.setDate(base.getDate() + 1);
    if (base.getTime() - now > MAX_QUEUE_DAYS * 86400e3) return false;
    const day = dayKey(base);
    const posts = this.store.postsForDay(day);
    const active = posts.filter((p) => ACTIVE_STATUSES.includes(p.status) && this.countsForAccount(p));
    const plan = planDay({ day, target: this.dailyQuantity(), existingActive: active, totalAttempts: posts.filter((p) => p.status !== 'removed').length, now, fixedTimes: this.postingTimesFor(day) });
    for (const t of plan.add) this.store.createPost(day, t);
    if (plan.add.length) this.log.info(`Queue: planned ${plan.add.length} posts for ${day} (continuous generation).`);
    return plan.add.length > 0;
  }

  // Saves every generated post to the Export folder: image + caption, hashtags, posting date and other data.
  exportPost(id) {
    if (!this.dirs.export) return;
    try {
      const p = this.store.getPost(id);
      fs.mkdirSync(this.dirs.export, { recursive: true });
      const when = new Date(p.slot_at || p.scheduled_at);
      const stamp = `${dayKey(when)}_${String(when.getHours()).padStart(2, '0')}${String(when.getMinutes()).padStart(2, '0')}`;
      const base = path.join(this.dirs.export, `${stamp}_post-${id}`);
      fs.copyFileSync(p.image_path, `${base}${path.extname(p.image_path)}`);
      const hashtags = p.hashtags ? JSON.parse(p.hashtags) : [];
      const data = {
        id, postingDate: when.toISOString(), postingDateLocal: when.toLocaleString(), title: p.title, caption: p.caption, hashtags,
        idea: p.idea, prompt: p.prompt_text, musicKeywords: p.music_keywords ? JSON.parse(p.music_keywords) : [],
        image: path.basename(`${base}${path.extname(p.image_path)}`), generatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(`${base}.json`, JSON.stringify(data, null, 2));
      fs.writeFileSync(`${base}.txt`, `${p.title || ''}\n\n${p.caption}\n\n${hashtags.join(' ')}\n\nPosting date: ${when.toLocaleString()}\n`);
    } catch (e) {
      this.log.warn(`[post ${id}] Export failed: ${e.message}`);
    }
  }

  // Once: images in ZIPs made by earlier versions (still in the export folder) count as already exported.
  backfillExported() {
    if (this.store.getSetting('export_backfilled', '0') === '1') return;
    const zips = fs.existsSync(this.dirs.export) ? fs.readdirSync(this.dirs.export).filter((f) => /^TikTok-(Images|Posts)_.*\.zip$/.test(f)) : [];
    for (const f of zips) {
      try {
        const file = path.join(this.dirs.export, f);
        const madeAt = fs.statSync(file).mtimeMs;
        const done = [];
        for (const name of listZip(file)) {
          const m = name.match(/_post-(\d+)\.(png|jpe?g|webp)$/);
          const p = m && this.store.getPost(Number(m[1]));
          // An image regenerated after that ZIP was made is a new one.
          if (p && p.image_path && fs.existsSync(p.image_path) && fs.statSync(p.image_path).mtimeMs <= madeAt) done.push(p.image_path);
        }
        this.store.markImagesExported(done, Math.round(madeAt));
      } catch (e) { this.log.warn(`Could not read the earlier export ${f}: ${e.message}`); }
    }
    this.store.setSetting('export_backfilled', '1');
  }

  // One ZIP with ONLY the PNG images (no text/json files), named by posting date, saved in the export folder:
  // every generated image, or with onlyNew just the ones that were never exported before.
  exportZip({ now = new Date(), onlyNew = false } = {}) {
    if (!this.dirs.export) return { ok: false, message: 'No export folder' };
    this.backfillExported();
    const exported = this.store.exportedImages();
    const seen = new Set(); // posts re-queued after a reset share one image file: it is exported once
    const statuses = ['ready', 'uploading', 'posting', 'failed', 'missed', 'scheduled', 'generating', 'tiktok_scheduled', 'published', 'unverified'];
    const all = this.store.postsWithStatus(statuses).filter((p) => {
      if (!p.image_path || seen.has(p.image_path) || !fs.existsSync(p.image_path)) return false;
      seen.add(p.image_path);
      return true;
    });
    if (!all.length) return { ok: false, message: 'There are no generated images to export yet.' };
    const posts = onlyNew ? all.filter((p) => !exported.has(p.image_path)) : all;
    if (!posts.length) return { ok: false, message: 'No new images - everything has already been exported.' };
    const done = [];
    const entries = [];
    let converted = 0;
    let skipped = 0;
    for (const p of posts) {
      const when = new Date(p.slot_at || p.scheduled_at);
      const stamp = `${dayKey(when)}_${String(when.getHours()).padStart(2, '0')}${String(when.getMinutes()).padStart(2, '0')}`;
      let img = fs.readFileSync(p.image_path);
      if (!isPng(img)) {
        const png = convertWithElectron(img);
        if (!png) { skipped++; continue; } // only PNG files go into the ZIP
        img = png; converted++;
      }
      entries.push({ name: `${stamp}_post-${p.id}.png`, data: img });
      done.push(p.image_path);
    }
    if (!entries.length) return { ok: false, message: 'No image could be exported as PNG.' };
    fs.mkdirSync(this.dirs.export, { recursive: true });
    const stamp = `${dayKey(now)}_${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
    const file = writeZip(path.join(this.dirs.export, `TikTok-Images_${onlyNew ? 'new_' : ''}${stamp}.zip`), entries);
    this.store.markImagesExported(done); // only after the ZIP was really written
    this.log.info(`Exported ${entries.length} ${onlyNew ? 'new ' : ''}PNG images as ZIP: ${file}${skipped ? ` - ${skipped} image(s) could not be converted to PNG and were left out` : ''}`);
    return { ok: true, file, count: entries.length, converted, skipped };
  }

  duplicateReason(c, recent, postId) {
    if (this.store.captionKeyUsed(captionKey(c.title, c.caption), postId)) return 'the caption is identical to an earlier post';
    const tagKey = [...c.hashtags].sort().join(' ');
    for (const r of recent) {
      if (r.id === postId) continue;
      if (r.idea && jaccard(c.idea, r.idea) >= 0.6) return `the idea is too similar to an earlier post ("${r.idea.slice(0, 70)}")`;
      if (r.caption && jaccard(`${c.title} ${c.caption}`, `${r.title || ''} ${r.caption}`) >= 0.55) return 'the caption is too similar to an earlier post';
      if (r.hashtags) {
        try { if ([...JSON.parse(r.hashtags)].sort().join(' ') === tagKey) return 'exactly the same hashtag set was used before'; } catch (_) { /* ignore */ }
      }
    }
    return null;
  }

  // ================= post management =================
  backfillProviders() {
    for (const p of this.store.postsWithStatus(['scheduled', 'ready', 'failed', 'uploading', 'posting', 'published', 'tiktok_scheduled', 'missed', 'cancelled'])) {
      if (p.ai_provider || !p.image_path) continue;
      let provider = this.store.getSetting('ai_provider', 'chatgpt') === 'gemini' ? 'gemini' : 'chatgpt';
      try {
        const buf = fs.readFileSync(p.image_path);
        const size = imageSize(buf);
        provider = imageType(buf) === 'jpg' && size && size.w === 768 && size.h === 1376 ? 'gemini' : 'chatgpt';
      } catch (_) { /* file gone: keep the setting-based guess */ }
      this.store.updatePost(p.id, { ai_provider: provider });
    }
  }

  // Deletes a post's image + its Export copies, unless another post still uses the same image.
  deleteFiles(post) {
    try {
      if (post.image_path && this.store.countImageUsers(post.image_path) === 0) fs.rmSync(post.image_path, { force: true });
      if (this.dirs.export && fs.existsSync(this.dirs.export)) {
        for (const f of fs.readdirSync(this.dirs.export)) if (f.includes(`_post-${post.id}.`)) fs.rmSync(path.join(this.dirs.export, f), { force: true });
      }
    } catch (e) { this.log.warn(`[post ${post.id}] Could not delete files: ${e.message}`); }
  }

  // Remove one unwanted post from the pending list: it is never scheduled or uploaded afterwards.
  removePost(id) {
    const p = this.store.getPost(id);
    if (!p) return { ok: false, message: 'Post not found' };
    if (['generating', 'uploading', 'posting'].includes(p.status)) return { ok: false, message: 'This post is being worked on right now - try again in a moment.' };
    if (['published', 'tiktok_scheduled'].includes(p.status)) return { ok: false, message: 'This post is already on TikTok.' };
    this.store.markRemoved(id, 'Removed by you');
    this.deleteFiles(p);
    this.log.info(`[post ${id}] Removed by you.`);
    this.emit('change');
    return { ok: true };
  }

  // Deletes ALL generated images to start fresh (e.g. for a new TikTok account): every image file in the media folder,
  // all posts not on TikTok that have content (pending, failed, ...), optionally the Export copies. Kept: history and
  // stats of posts already on TikTok (only their image file is deleted), prompts, settings and the planned time slots,
  // which are simply filled again by new ChatGPT images.
  deleteAllImages({ includeExport = false } = {}) {
    if (this.busy || this.genEnabled() || this.uploadEnabled() || this.cycleState() === 'running') {
      return { ok: false, message: 'Turn off Generate images and Auto upload (and stop/pause the automation cycle) first, then try again.' };
    }
    let removed = 0;
    for (const p of this.store.postsWithStatus(['scheduled', 'ready', 'failed', 'missed', 'cancelled', 'unverified'])) {
      if (!p.caption && !p.image_path) continue; // empty planned slot: kept, it gets a new image later
      this.store.markRemoved(p.id, 'All generated images deleted');
      removed++;
    }
    for (const p of this.store.postsWithStatus(['published', 'tiktok_scheduled'])) this.store.updatePost(p.id, { image_path: null, image_hash: null });
    let files = 0;
    const wipe = (dir, match) => {
      if (!dir || !fs.existsSync(dir)) return;
      for (const f of fs.readdirSync(dir)) {
        if (match && !match.test(f)) continue;
        try { fs.rmSync(path.join(dir, f), { force: true }); files++; } catch (_) { /* in use */ }
      }
    };
    wipe(this.dirs.media);
    if (includeExport) wipe(this.dirs.export, /_post-\d+\.(png|jpe?g|webp|json|txt)$/i);
    this.ensureSchedule();
    this.log.info(`Deleted all generated images: ${removed} post(s) removed, ${files} file(s) deleted${includeExport ? ' (incl. Export folder)' : ''}. History of posts on TikTok kept.`);
    this.emit('change');
    return { ok: true, removed, files };
  }

  // Bulk clean-up of Gemini-made posts that are not on TikTok (ChatGPT posts are never touched).
  removeGeminiPosts() {
    const list = this.store.removablePostsByProvider('gemini');
    for (const p of list) this.store.markRemoved(p.id, 'Gemini post removed');
    for (const p of list) this.deleteFiles(p);
    this.log.info(`Removed ${list.length} Gemini-generated post(s).`);
    this.emit('change');
    return { ok: true, removed: list.length };
  }

  // ================= TikTok account =================
  currentAccount() { return this.store.getSetting('tiktok_account', 'default'); }

  async detectAccount() {
    if (!(await this.ensureChrome())) return { ok: false, message: this.status.message };
    let page;
    try {
      page = await this.chrome.newPage();
      const name = await tiktok.detectAccount(page);
      if (name) this.store.setSetting('tiktok_account_detected', name);
      return { ok: true, detected: name, current: this.currentAccount() };
    } catch (e) {
      return { ok: false, message: e.message.split('\n')[0] };
    } finally {
      await this.chrome.closePage(page);
    }
  }

  // Start the publishing workflow again for a new TikTok account. The previous account's history stays stored
  // (and is no longer counted); everything that was posted for it becomes pending again for the new account.
  // Generated images and the content library are kept.
  resetForNewAccount(newAccount) {
    if (this.workers.upload.busy) return { ok: false, message: 'An upload is running - wait a moment and try again.' };
    const oldAccount = this.currentAccount();
    const name = String(newAccount || '').trim() || `account-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`;
    if (name === oldAccount) return { ok: false, message: `Chrome is still logged in to @${name}. Log in to the new TikTok account first.` };
    const posted = this.store.postsOnTikTok(oldAccount);
    // Re-plan from now: drop future empty slots, then give every pending post (old pending + re-used content) a new
    // time, in the original order, with the daily quantity per day.
    for (const p of this.store.postsWithStatus(['scheduled'])) if (!p.caption) this.store.deletePost(p.id);
    const pending = this.store.postsWithStatus(['ready']);
    // The new account counts from here on (the old account's posts no longer fill today's quantity).
    this.store.setSetting('tiktok_account', name);
    this.store.setSetting('capacity_full_at', '0');
    // Starts right away: the first post is published now, the rest are scheduled from today on.
    const now = Date.now();
    const total = posted.length + pending.length;
    const slots = total ? [now, ...this.allocateSlots(total - 1, [now])] : [];
    let k = 0;
    for (const p of posted) { const t = slots[k++]; this.store.clonePostContent(p, { day: dayKey(new Date(t)), slot: t, account: name }); }
    for (const p of pending) { const t = slots[k++]; this.store.updatePost(p.id, { day: dayKey(new Date(t)), slot_at: t, scheduled_at: t, next_try_at: 0, error: null, attempts: 0 }); }
    this.log.info(`Reset for new TikTok account @${name}: ${posted.length} post(s) of @${oldAccount} queued again, ${pending.length} pending post(s) re-planned. Images kept.`);
    this.emit('change');
    return { ok: true, account: name, requeued: posted.length, pending: pending.length };
  }

  // After a reset: start publishing for the new account right away (the cycle takes over if it is running).
  async startAfterReset() {
    if (this.cycleState() === 'running') return this.cycleStep(true);
    return this.setUpload(true);
  }

  // Posts on TikTok belong to the account they were posted to; everything not on TikTok yet counts for the current one.
  countsForAccount(p, account = this.currentAccount()) {
    if (!['posting', 'unverified', 'published', 'tiktok_scheduled'].includes(p.status)) return true;
    return (p.tiktok_account || 'default') === account;
  }

  // Next free posting times from now: daily quantity per day, using the confirmed posting times if set.
  allocateSlots(count, extraTaken = []) {
    const out = [];
    const now = Date.now();
    for (let i = 0; out.length < count && i < 400; i++) {
      const date = new Date(now); date.setHours(12, 0, 0, 0); date.setDate(date.getDate() + i);
      const day = dayKey(date);
      const active = this.store.postsForDay(day).filter((p) => ACTIVE_STATUSES.includes(p.status) && p.status !== 'ready' && this.countsForAccount(p))
        .concat(i === 0 ? extraTaken.map((t) => ({ status: 'ready', scheduled_at: t, slot_at: t })) : []);
      const plan = planDay({ day, target: this.dailyQuantity(), existingActive: active, totalAttempts: 0, now, fixedTimes: this.postingTimesFor(day) });
      out.push(...plan.add.slice(0, count - out.length));
    }
    return out;
  }

  // ================= posting times (PKT) =================
  postingTimes() {
    try { return JSON.parse(this.store.getSetting('posting_times', '[]')); } catch (_) { return []; }
  }

  // Looks at TikTok's real follower activity first; if TikTok has no such data for this account, uses clearly
  // labelled general recommendations for a Pakistan audience. Nothing is applied until the user confirms.
  async recommendPostingTimes() {
    const qty = this.dailyQuantity();
    let activity = null;
    let note = '';
    if (await this.ensureChrome()) {
      let page;
      try {
        page = await this.chrome.newPage();
        activity = await tiktok.readFollowerActivity(page);
      } catch (e) {
        note = `TikTok analytics could not be read (${e.message.split('\n')[0]})`;
      } finally {
        await this.chrome.closePage(page);
      }
    } else note = 'Chrome is not connected';
    const times = pickPostingTimes(activity ? activity.hours : null, qty);
    return activity
      ? { ok: true, times, source: 'analytics', label: `From your account's follower activity (${activity.source}); hours as TikTok shows them`, hours: activity.hours }
      : { ok: true, times, source: 'fallback', label: `TikTok has no follower-activity data for this account${note ? ` - ${note}` : ''}. General recommendation for a Pakistan audience (PKT, UTC+5): evening and lunch peaks.` };
  }

  applyPostingTimes(times, source) {
    const clean = [...new Set((times || []).filter((t) => /^\d{2}:\d{2}$/.test(t)))].sort();
    this.store.setSetting('posting_times', JSON.stringify(clean));
    this.store.setSetting('posting_times_source', source || 'manual');
    // Future empty slots are planned again with the new times.
    for (const p of this.store.postsWithStatus(['scheduled'])) if (!p.caption && (p.slot_at || p.scheduled_at) > Date.now()) this.store.deletePost(p.id);
    this.ensureSchedule();
    this.log.info(`Posting times (PKT) set: ${clean.join(', ') || 'automatic spread'}`);
    this.emit('change');
    return { ok: true, times: clean };
  }

  // ================= daily posting times from ChatGPT =================
  timesFromChatGPT() { return this.store.getSetting('times_from_chatgpt', '1') === '1'; }

  setTimesFromChatGPT(on) {
    this.store.setSetting('times_from_chatgpt', on ? '1' : '0');
    this.log.info(`Ask ChatGPT for posting times every day: ${on ? 'ON' : 'OFF'}`);
    this.emit('change');
    if (on && this.running) setTimeout(() => this.tick(), 200);
    return { ok: true };
  }

  timesByDay() {
    try { return JSON.parse(this.store.getSetting('posting_times_by_day', '{}')); } catch (_) { return {}; }
  }

  // Times used to plan a day: ChatGPT's times for that date (when on), otherwise the confirmed times (or spread).
  postingTimesFor(day) {
    if (this.timesFromChatGPT()) {
      const t = this.timesByDay()[day];
      if (t && t.length) return t;
    }
    return this.postingTimes();
  }

  // Days that are about to be scheduled: today (software-based) or TikTok's 10-day window (TikTok-based).
  upcomingDays() {
    const n = this.schedulingMode() === 'tiktok' ? TIKTOK_DAYS_AHEAD : 1;
    const out = [];
    for (let i = 0; i < n; i++) { const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() + i); out.push(dayKey(d)); }
    return out;
  }

  // Asks ChatGPT once for all upcoming days that have no times yet, then moves those days' not-yet-uploaded posts to
  // the new times. Never blocks scheduling: on failure the current times are used and it is asked again in an hour.
  async ensureDailyTimes() {
    if (!this.timesFromChatGPT() || this.askingTimes || !this.running) return;
    const byDay = this.timesByDay();
    const today = dayKey();
    for (const d of Object.keys(byDay)) if (d < today) delete byDay[d];
    const missing = this.upcomingDays().filter((d) => !byDay[d]);
    if (!missing.length) return;
    if (Date.now() - (Number(this.store.getSetting('chatgpt_times_failed_at', '0')) || 0) < 60 * 60 * 1000) return;
    this.askingTimes = true;
    this.emit('change');
    let page;
    try {
      page = await this.chrome.newPage();
      const prompts = this.store.listPrompts().map((p) => p.text).join(' | ').slice(0, 300);
      const res = await chatgpt.askPostingTimes(page, { days: missing, qty: this.dailyQuantity(), niche: prompts });
      for (const [day, times] of Object.entries(res.days)) {
        byDay[day] = times;
        this.applyDayTimes(day, times);
        this.log.info(`ChatGPT posting times for ${day} (PKT): ${times.join(', ')}`);
      }
      this.store.setSetting('posting_times_by_day', JSON.stringify(byDay));
      this.store.setSetting('chatgpt_times_reason', res.reason);
      this.store.setSetting('chatgpt_times_failed_at', '0');
    } catch (e) {
      this.store.setSetting('chatgpt_times_failed_at', String(Date.now()));
      this.log.warn(`Could not get posting times from ChatGPT (${e.message.split('\n')[0]}) - using the current times, asking again in 1 hour.`);
    } finally {
      this.askingTimes = false;
      await this.chrome.closePage(page);
      this.emit('change');
    }
  }

  // Moves a day's posts that are not on TikTok yet to the given PKT times (in their existing order).
  applyDayTimes(day, times) {
    const now = Date.now();
    const slots = times.map((t) => pktTime(day, t)).filter((t) => t > now + 20 * 60 * 1000).sort((a, b) => a - b);
    const posts = this.store.postsForDay(day)
      .filter((p) => ['scheduled', 'ready'].includes(p.status) && (p.slot_at || p.scheduled_at) > now)
      .sort((a, b) => (a.slot_at || a.scheduled_at) - (b.slot_at || b.scheduled_at));
    const taken = this.store.postsForDay(day).filter((p) => ['uploading', 'posting', 'tiktok_scheduled', 'published'].includes(p.status) && this.countsForAccount(p)).map((p) => p.slot_at || p.scheduled_at);
    const free = slots.filter((t) => !taken.some((x) => Math.abs(x - t) < 15 * 60 * 1000));
    posts.forEach((p, k) => { if (free[k]) this.store.updatePost(p.id, { slot_at: free[k], scheduled_at: free[k] }); });
  }

  // ================= TikTok scheduling capacity =================
  capacity() {
    const fullAt = Number(this.store.getSetting('capacity_full_at', '0')) || 0;
    return {
      full: !!fullAt,
      fullAt: fullAt || null,
      recheckAt: fullAt ? fullAt + 60 * 60 * 1000 : null,
      message: this.store.getSetting('capacity_message', ''),
      scheduled: this.store.countFutureTikTokScheduled(Date.now(), this.currentAccount()),
    };
  }

  markCapacityFull(message) {
    const first = !Number(this.store.getSetting('capacity_full_at', '0'));
    this.store.setSetting('capacity_full_at', String(Date.now()));
    this.store.setSetting('capacity_full_count', String(this.store.countFutureTikTokScheduled(Date.now(), this.currentAccount())));
    this.store.setSetting('capacity_message', message || "TikTok's schedule is full");
    this.log.warn(`TikTok scheduling limit reached: ${message}. Scheduling paused, progress saved.`);
    if (first) this.notify('TikTok schedule is full', 'Scheduling stopped automatically - it continues when TikTok has room again.');
    this.emit('change');
  }

  // Room again when a scheduled post went live (fewer scheduled than when it was full) or after the hourly re-check.
  capacityAvailable(now = Date.now()) {
    const c = this.capacity();
    if (!c.full) return true;
    const countAtFull = Number(this.store.getSetting('capacity_full_count', '0')) || 0;
    if (c.scheduled < countAtFull || now >= c.recheckAt) {
      this.store.setSetting('capacity_full_at', '0');
      this.log.info('TikTok scheduling capacity: checking again.');
      return true;
    }
    return false;
  }

  // ================= automation cycle: scheduling <-> image generation =================
  cycleState() { return this.store.getSetting('cycle_state', 'off'); }

  async startCycle() {
    if (!this.store.listPrompts().length) return { ok: false, message: 'Add at least one prompt first.' };
    if (this.dailyQuantity() < 1) return { ok: false, message: 'Set the number of posts per day first.' };
    this.store.setSetting('scheduling_mode', 'tiktok');
    this.store.setSetting('cycle_state', 'running');
    this.log.info('Automation cycle started (TikTok scheduling <-> ChatGPT image generation).');
    return this.cycleStep(true);
  }

  pauseCycle() {
    if (this.cycleState() !== 'running') return { ok: false };
    this.store.setSetting('cycle_state', 'paused');
    this.setGenerate(false);
    this.setUpload(false);
    this.log.info('Automation cycle paused.');
    this.emit('change');
    return { ok: true };
  }

  resumeCycle() {
    if (this.cycleState() !== 'paused') return { ok: false };
    this.store.setSetting('cycle_state', 'running');
    this.log.info('Automation cycle resumed.');
    return this.cycleStep(true);
  }

  stopCycle() {
    this.store.setSetting('cycle_state', 'off');
    this.store.setSetting('cycle_phase', '');
    this.stop();
    this.log.info('Automation cycle stopped.');
    this.emit('change');
    return { ok: true };
  }

  // Phase A (scheduling) while TikTok has room and posts are ready; Phase B (generation) when TikTok's schedule is
  // full or nothing is ready to schedule; Phase C: back to scheduling as soon as TikTok has room again.
  async cycleStep(force = false) {
    if (this.cycleState() !== 'running') return { ok: true };
    const prev = this.store.getSetting('cycle_phase', '');
    const phase = decidePhase({
      capacityAvailable: this.capacityAvailable(), readyCount: this.store.countByStatus().ready || 0, prev, target: Math.max(5, this.dailyQuantity() * 2),
    });
    if (phase === prev && !force) return { ok: true, phase };
    this.store.setSetting('cycle_phase', phase);
    this.log.info(phase === 'scheduling' ? 'Cycle: scheduling ready posts on TikTok.' : 'Cycle: generating new images in ChatGPT.');
    // Switch the new phase on first, then the old one off (automation never stops in between).
    if (phase === 'scheduling') {
      const r = await this.setUpload(true);
      await this.setGenerate(false);
      return r;
    }
    const r = await this.setGenerate(true);
    await this.setUpload(false);
    return r;
  }

  // One line for all image tabs (the dashboard also lists every tab).
  genSummary() {
    const ws = this.genKeys().map((k) => this.workers[k]);
    const working = ws.filter((w) => w.state === 'working').length;
    const state = ws.some((w) => w.attention) ? 'attention' : working ? 'working' : ws.length && ws.every((w) => w.state === 'paused') ? 'paused' : 'idle';
    const text = ws.length > 1 ? `${working} of ${ws.length} tabs generating` : (ws[0] ? ws[0].text : '');
    return { state, text, postId: ws.length === 1 && ws[0] ? ws[0].postId : null, busy: ws.some((w) => w.busy), attention: ws.some((w) => w.attention) };
  }

  // ---------- UI state ----------
  snapshot() {
    const today = dayKey();
    const next = this.store.nextScheduledPost();
    const counts = this.store.countByStatus();
    const worker = (w) => ({ state: w.state, text: w.text, postId: w.postId, busy: w.busy, attention: !!w.attention });
    return {
      running: this.running,
      status: { ...this.status, nextPostAt: next ? next.scheduled_at : null, chromeConnected: this.chrome.isConnected() },
      workers: { gen: this.genSummary(), upload: worker(this.workers.upload) },
      genTabs: this.genKeys().map((k) => ({ key: k, ...worker(this.workers[k]) })),
      genMode: { mode: this.genMode(), tabs: this.genTabs(), active: this.genKeys().length },
      queue: { waitingForImage: counts.scheduled || 0, generating: counts.generating || 0, ready: counts.ready || 0, uploading: (counts.uploading || 0) + (counts.posting || 0) },
      switches: { generate: this.genEnabled(), upload: this.uploadEnabled() },
      overview: {
        imagesGenerated: this.store.countImagesGenerated(),
        pendingUpload: counts.ready || 0,
        scheduledOnTikTok: this.store.countFutureTikTokScheduled(Date.now(), this.currentAccount()),
        published: this.store.stats(today, this.currentAccount()).totalPublished,
        publishedToday: this.store.stats(today, this.currentAccount()).todayPublished,
      },
      exportDir: this.dirs.export || null,
      dailyQuantity: this.dailyQuantity(),
      schedulingMode: this.schedulingMode(),
      aiProvider: this.aiProvider(),
      soundStyle: this.soundStyle(),
      stats: this.store.stats(today, this.currentAccount()),
      account: { name: this.currentAccount(), detected: this.store.getSetting('tiktok_account_detected', null) },
      geminiRemovable: this.store.removablePostsByProvider('gemini').length,
      postingTimes: {
        times: this.postingTimes(),
        source: this.store.getSetting('posting_times_source', ''),
        fromChatGPT: this.timesFromChatGPT(),
        byDay: Object.entries(this.timesByDay()).filter(([d]) => d >= today).sort().slice(0, 3).map(([day, times]) => ({ day, times })),
        reason: this.store.getSetting('chatgpt_times_reason', ''),
        asking: this.askingTimes,
      },
      capacity: this.capacity(),
      cycle: { state: this.cycleState(), phase: this.store.getSetting('cycle_phase', '') },
      prompts: this.store.listPrompts(),
      history: this.store.history(150).map((h) => ({ ...h, hashtags: h.hashtags ? JSON.parse(h.hashtags) : [] })),
    };
  }
}

// Picks the daily posting times (PKT "HH:MM"). With TikTok's follower activity (24 hourly values) the most active
// hours are used (at least 2 hours apart); without data, sensible windows for a Pakistan audience.
const PK_FALLBACK = ['20:00', '13:00', '22:00', '18:00', '09:00', '15:00', '23:00', '11:00', '17:00', '21:00', '12:00', '19:00', '08:00', '16:00', '14:00', '10:00', '00:00', '07:00', '01:00', '06:00'];
function pickPostingTimes(hours, qty) {
  const n = Math.max(1, Math.min(20, qty || 1));
  if (Array.isArray(hours) && hours.length === 24 && hours.some((v) => v > 0)) {
    const order = hours.map((v, h) => [h, v]).sort((a, b) => b[1] - a[1]).map(([h]) => h);
    const chosen = [];
    for (const gap of [2, 1, 0]) {
      for (const h of order) {
        if (chosen.length >= n) break;
        if (chosen.includes(h)) continue;
        if (chosen.every((c) => Math.min(Math.abs(c - h), 24 - Math.abs(c - h)) >= gap)) chosen.push(h);
      }
    }
    return chosen.slice(0, n).sort((a, b) => a - b).map((h) => `${String(h).padStart(2, '0')}:00`);
  }
  return PK_FALLBACK.slice(0, n).sort();
}

// Scheduling while TikTok has room and posts are ready. Generating when TikTok is full or nothing is ready - and when
// generating because the library ran empty, keep generating until a small reserve (target) is ready.
function decidePhase({ capacityAvailable, readyCount, prev, target = 5 }) {
  if (!capacityAvailable || readyCount === 0) return 'generating';
  if (prev === 'generating' && readyCount < target) return 'generating';
  return 'scheduling';
}

module.exports = { Engine, retryDelayMs, pickPostingTimes, decidePhase };
